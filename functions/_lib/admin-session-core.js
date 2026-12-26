/**
 * Cloudflare Pages Edge Core: /api/admin-session
 *
 * Provides persistent 30-day HttpOnly cookie sessions for manifestudio.my.id/admin
 * WITHOUT storing plaintext GitHub PAT tokens in localStorage or browser memory:
 *  - Encrypts { owner, repo, branch, token } with AES-256-GCM in STORE_ACCESS_KV
 *  - Server-side proxy for GitHub Contents API (?action=gh)
 *  - Server-side proxy for Store Vault Admin (?action=store-vault)
 *  - Full server-side KV session revocation + cookie clearing on logout
 */

import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  randomBytes,
} from './store-vault-core.js';
import { handleAdminRequest as handleStoreVaultAdminRequest } from './store-vault-core.js';

export const ADMIN_SESSION_CONSTANTS = Object.freeze({
  cookieName: 'ms_admin_session',
  kvSessionPrefix: 'admin_session:v1:',
  kvEncKey: 'admin_session:enc_key:v1',
  csrfHeaderName: 'x-requested-with',
  csrfHeaderValue: 'Manifestudio-Admin-Session',
  ttlSec: 30 * 24 * 3600, // 30 days persistent login
  storeVaultCsrfHeader: 'x-requested-with',
  storeVaultCsrfValue: 'Manifestudio-Store-Vault',
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const memoryStore = new Map();
let volatileEncKeyBytes = null;

function readEnv(env = {}, key = '') {
  if (env && typeof env[key] === 'string' && env[key].trim()) return env[key].trim();
  if (typeof process !== 'undefined' && process.env && typeof process.env[key] === 'string') {
    return process.env[key].trim();
  }
  return '';
}

function getKv(env = {}) {
  const kv = env?.STORE_ACCESS_KV;
  if (kv && typeof kv.get === 'function' && typeof kv.put === 'function') return kv;
  return null;
}

async function kvGet(env, key) {
  const kv = getKv(env);
  const raw = kv ? await kv.get(key) : memoryStore.get(key) || null;
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function kvPut(env, key, value, ttlSec = 0) {
  const serialized = JSON.stringify(value);
  const kv = getKv(env);
  if (kv) {
    await kv.put(key, serialized, ttlSec > 0 ? { expirationTtl: Math.max(60, Math.floor(ttlSec)) } : undefined);
  } else {
    memoryStore.set(key, serialized);
  }
}

async function kvDelete(env, key) {
  const kv = getKv(env);
  if (kv && typeof kv.delete === 'function') {
    await kv.delete(key);
  } else if (kv) {
    await kv.put(key, '');
  }
  memoryStore.delete(key);
}

export function resetAdminSessionMemoryState() {
  memoryStore.clear();
  volatileEncKeyBytes = null;
}

function parseCookies(headerValue = '') {
  const out = {};
  const raw = String(headerValue || '');
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function isSecureRequest(request) {
  try {
    if (new URL(request.url).protocol === 'https:') return true;
  } catch {
    // ignore
  }
  const fwdProto = (request.headers.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
  if (fwdProto === 'https') return true;
  const origin = (request.headers.get('origin') || '').trim().toLowerCase();
  return origin.startsWith('https://');
}

function buildCookieHeader(request, value, maxAgeSec) {
  const attrs = [
    `${ADMIN_SESSION_CONSTANTS.cookieName}=${encodeURIComponent(String(value || ''))}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${Math.max(0, Math.floor(Number(maxAgeSec) || 0))}`,
  ];
  if (isSecureRequest(request)) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  return attrs.join('; ');
}

function jsonResp(request, data, status = 200, extraHeaders = {}) {
  const reqOrigin = (request.headers.get('origin') || '').trim();
  const urlOrigin = new URL(request.url).origin;
  const isExactSameOrigin = Boolean(reqOrigin && reqOrigin === urlOrigin);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate, private',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
    'Access-Control-Allow-Origin': isExactSameOrigin ? reqOrigin : urlOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Requested-With',
    Vary: 'Origin',
    ...extraHeaders,
  };
  if (isExactSameOrigin) {
    headers['Access-Control-Allow-Credentials'] = 'true';
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function validateMutationCsrf(request) {
  const reqOrigin = (request.headers.get('origin') || '').trim();
  const urlOrigin = new URL(request.url).origin;
  if (reqOrigin && reqOrigin !== urlOrigin) {
    return { ok: false, reason: 'cross_origin_blocked' };
  }
  const referer = (request.headers.get('referer') || '').trim();
  if (!reqOrigin && referer) {
    try {
      if (new URL(referer).origin !== urlOrigin) {
        return { ok: false, reason: 'cross_origin_referer_blocked' };
      }
    } catch {
      return { ok: false, reason: 'invalid_referer' };
    }
  }
  const xrw = (request.headers.get(ADMIN_SESSION_CONSTANTS.csrfHeaderName) || '').trim();
  if (xrw !== ADMIN_SESSION_CONSTANTS.csrfHeaderValue) {
    return { ok: false, reason: 'missing_csrf_header' };
  }
  return { ok: true };
}

async function getAesKey(env = {}) {
  const seed =
    readEnv(env, 'ADMIN_SESSION_SECRET') ||
    readEnv(env, 'VAULT_SIGNING_SECRET') ||
    readEnv(env, 'ADMIN_MASTER_SECRET') ||
    readEnv(env, 'YT_BRIDGE_SECRET');
  let keyBytes = null;
  if (seed) {
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`ms-admin-session-v1:${seed}`));
    keyBytes = new Uint8Array(digest);
  } else {
    const stored = await kvGet(env, ADMIN_SESSION_CONSTANTS.kvEncKey);
    if (stored?.b64) {
      try {
        const parsed = base64UrlToBytes(stored.b64);
        if (parsed.length === 32) keyBytes = parsed;
      } catch {
        // Regenerate
      }
    }
    if (!keyBytes) {
      if (!volatileEncKeyBytes) {
        volatileEncKeyBytes = randomBytes(32);
        await kvPut(env, ADMIN_SESSION_CONSTANTS.kvEncKey, { b64: bytesToBase64Url(volatileEncKeyBytes) });
      }
      keyBytes = volatileEncKeyBytes;
    }
  }
  return crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptRecord(env, payloadObj) {
  const key = await getAesKey(env);
  const iv = randomBytes(12);
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoder.encode(JSON.stringify(payloadObj))
  );
  return {
    v: 1,
    iv: bytesToBase64Url(iv),
    ct: bytesToBase64Url(new Uint8Array(cipher)),
  };
}

async function decryptRecord(env, envelope) {
  if (!envelope?.iv || !envelope?.ct) return null;
  try {
    const key = await getAesKey(env);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64UrlToBytes(envelope.iv) },
      key,
      base64UrlToBytes(envelope.ct)
    );
    return JSON.parse(decoder.decode(plain));
  } catch {
    return null;
  }
}

function isValidRepoSlugPart(part) {
  return /^[A-Za-z0-9_.-]{1,100}$/.test(String(part || '')) && part !== '.' && part !== '..';
}

function isValidBranchName(branch) {
  const clean = String(branch || '').trim();
  return /^[A-Za-z0-9_./-]{1,120}$/.test(clean) && !clean.includes('..') && !clean.startsWith('/');
}

function sanitizeRepoFilePath(rawPath) {
  const clean = String(rawPath || '').trim().replace(/^\/+/, '');
  if (!clean || clean.length > 300) return '';
  if (/[\x00-\x1f\x7f\\?#]/.test(clean) || clean.includes('..') || clean.includes('//')) return '';
  const segments = clean.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || !/^[A-Za-z0-9_.-]+$/.test(s))) {
    return '';
  }
  return segments.join('/');
}

function encodePathSegments(filePath) {
  return filePath.split('/').map((s) => encodeURIComponent(s)).join('/');
}

async function readActiveSession(request, env, nowSec) {
  const cookies = parseCookies(request.headers.get('cookie') || '');
  const sid = String(cookies[ADMIN_SESSION_CONSTANTS.cookieName] || '').trim();
  if (!/^[a-f0-9]{64}$/.test(sid)) return null;
  const envelope = await kvGet(env, `${ADMIN_SESSION_CONSTANTS.kvSessionPrefix}${sid}`);
  if (!envelope) return null;
  const data = await decryptRecord(env, envelope);
  if (!data || !data.token || !data.owner || !data.repo) return null;
  if (Number(data.exp || 0) <= nowSec) {
    await kvDelete(env, `${ADMIN_SESSION_CONSTANTS.kvSessionPrefix}${sid}`);
    return null;
  }
  return { sid, ...data };
}

export async function handleAdminSessionRequest(request, env = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const nowSec = deps.nowSec ?? Math.floor(Date.now() / 1000);
  const url = new URL(request.url);
  const action = (url.searchParams.get('action') || '').trim();

  if (request.method === 'OPTIONS') {
    return jsonResp(request, { ok: true }, 204);
  }

  // GET ?action=status — check persistent HttpOnly session without exposing PAT
  if (request.method === 'GET' && action === 'status') {
    const session = await readActiveSession(request, env, nowSec);
    if (!session) {
      return jsonResp(request, {
        ok: true,
        authenticated: false,
        kvBound: Boolean(getKv(env)),
      });
    }
    return jsonResp(request, {
      ok: true,
      authenticated: true,
      owner: session.owner,
      repo: session.repo,
      branch: session.branch || 'main',
      kvBound: Boolean(getKv(env)),
      expiresAt: session.exp,
    });
  }

  if (request.method !== 'POST') {
    return jsonResp(request, { ok: false, error: 'Metode tidak diizinkan.' }, 405);
  }

  const csrf = validateMutationCsrf(request);
  if (!csrf.ok) {
    return jsonResp(request, { ok: false, error: 'Verifikasi keamanan origin gagal.', reason: csrf.reason }, 403);
  }

  // POST ?action=logout — revoke KV record and clear cookie
  if (action === 'logout') {
    const cookies = parseCookies(request.headers.get('cookie') || '');
    const sid = String(cookies[ADMIN_SESSION_CONSTANTS.cookieName] || '').trim();
    if (/^[a-f0-9]{64}$/.test(sid)) {
      await kvDelete(env, `${ADMIN_SESSION_CONSTANTS.kvSessionPrefix}${sid}`);
    }
    return jsonResp(
      request,
      { ok: true, loggedOut: true },
      200,
      { 'Set-Cookie': buildCookieHeader(request, '', 0) }
    );
  }

  const body = await request.json().catch(() => ({}));

  // POST ?action=save — verify GitHub PAT push access, encrypt server-side, set 30-day HttpOnly cookie
  if (action === 'save') {
    const owner = String(body?.owner || '').trim();
    const repo = String(body?.repo || '').trim();
    const branch = String(body?.branch || 'main').trim() || 'main';
    const token = String(body?.token || '').trim();

    if (!isValidRepoSlugPart(owner) || !isValidRepoSlugPart(repo) || !isValidBranchName(branch)) {
      return jsonResp(request, { ok: false, error: 'Format owner, nama repo, atau branch tidak valid.' }, 400);
    }
    if (!token || token.length < 16 || token.length > 400) {
      return jsonResp(request, { ok: false, error: 'Token GitHub tidak valid.' }, 400);
    }

    let ghRes;
    try {
      ghRes = await fetchImpl(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'Manifestudio-Admin-Session/1.0',
        },
      });
    } catch {
      return jsonResp(request, { ok: false, error: 'Gagal menghubungi GitHub API.' }, 502);
    }

    if (ghRes.status === 401) {
      return jsonResp(request, { ok: false, error: 'Token GitHub ditolak atau sudah kedaluwarsa.' }, 401);
    }
    if (ghRes.status === 404) {
      return jsonResp(request, { ok: false, error: 'Repositori tidak ditemukan atau token tidak memiliki akses.' }, 404);
    }
    if (!ghRes.ok) {
      return jsonResp(request, { ok: false, error: `Verifikasi GitHub gagal (HTTP ${ghRes.status}).` }, 403);
    }
    const repoMeta = await ghRes.json().catch(() => null);
    if (!repoMeta?.permissions?.push) {
      return jsonResp(request, { ok: false, error: 'Token tidak memiliki izin tulis (Contents: Read & Write).' }, 403);
    }

    // Revoke previous cookie session if replacing
    const prevCookies = parseCookies(request.headers.get('cookie') || '');
    const prevSid = String(prevCookies[ADMIN_SESSION_CONSTANTS.cookieName] || '').trim();
    if (/^[a-f0-9]{64}$/.test(prevSid)) {
      await kvDelete(env, `${ADMIN_SESSION_CONSTANTS.kvSessionPrefix}${prevSid}`);
    }

    const sid = bytesToHex(randomBytes(32));
    const exp = nowSec + ADMIN_SESSION_CONSTANTS.ttlSec;
    const envelope = await encryptRecord(env, {
      owner,
      repo,
      branch,
      token,
      iat: nowSec,
      exp,
    });
    await kvPut(env, `${ADMIN_SESSION_CONSTANTS.kvSessionPrefix}${sid}`, envelope, ADMIN_SESSION_CONSTANTS.ttlSec);

    return jsonResp(
      request,
      {
        ok: true,
        authenticated: true,
        owner,
        repo,
        branch,
        expiresAt: exp,
        kvBound: Boolean(getKv(env)),
      },
      200,
      { 'Set-Cookie': buildCookieHeader(request, sid, ADMIN_SESSION_CONSTANTS.ttlSec) }
    );
  }

  // All remaining actions require active encrypted HttpOnly session
  const session = await readActiveSession(request, env, nowSec);
  if (!session) {
    return jsonResp(request, { ok: false, error: 'Sesi admin berakhir. Silakan masuk kembali.' }, 401);
  }

  // POST ?action=gh — server-side GitHub Contents API proxy (PAT never leaves server)
  if (action === 'gh') {
    const method = String(body?.method || 'GET').toUpperCase();
    if (!['GET', 'PUT', 'DELETE'].includes(method)) {
      return jsonResp(request, { ok: false, error: 'Metode GitHub tidak diizinkan.' }, 400);
    }
    const safePath = sanitizeRepoFilePath(body?.path);
    if (!safePath) {
      return jsonResp(request, { ok: false, error: 'Path file repositori tidak valid.' }, 400);
    }
    const branch = isValidBranchName(body?.branch) ? String(body.branch).trim() : session.branch || 'main';
    const baseEndpoint = `https://api.github.com/repos/${encodeURIComponent(session.owner)}/${encodeURIComponent(session.repo)}/contents/${encodePathSegments(safePath)}`;
    const targetUrl = method === 'GET' ? `${baseEndpoint}?ref=${encodeURIComponent(branch)}` : baseEndpoint;

    const ghHeaders = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${session.token}`,
      'User-Agent': 'Manifestudio-Admin-Session/1.0',
    };

    let ghBody;
    if (method === 'PUT') {
      const content = String(body?.content ?? '');
      const message = String(body?.message || `chore: update ${safePath}`).slice(0, 240);
      const sha = body?.sha ? String(body.sha).trim() : '';
      if (!content || content.length > 6_000_000) {
        return jsonResp(request, { ok: false, error: 'Ukuran konten file tidak valid.' }, 400);
      }
      ghHeaders['Content-Type'] = 'application/json';
      ghBody = JSON.stringify({
        message,
        content,
        branch,
        ...(sha ? { sha } : {}),
      });
    } else if (method === 'DELETE') {
      const message = String(body?.message || `chore: delete ${safePath}`).slice(0, 240);
      const sha = String(body?.sha || '').trim();
      if (!sha) {
        return jsonResp(request, { ok: false, error: 'SHA file wajib disertakan untuk menghapus.' }, 400);
      }
      ghHeaders['Content-Type'] = 'application/json';
      ghBody = JSON.stringify({ message, sha, branch });
    }

    try {
      const ghRes = await fetchImpl(targetUrl, {
        method,
        headers: ghHeaders,
        body: ghBody,
      });
      const text = await ghRes.text();
      return new Response(text || '{}', {
        status: ghRes.status,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate, private',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch {
      return jsonResp(request, { ok: false, error: 'Gagal menghubungi GitHub API.' }, 502);
    }
  }

  // POST ?action=store-vault — server-side proxy to Store Access Vault Admin
  if (action === 'store-vault') {
    const subMethod = String(body?.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
    const subUrl = `${url.origin}/api/store-access/admin`;
    const subHeaders = new Headers({
      Accept: 'application/json',
      Authorization: `Bearer ${session.token}`,
      [ADMIN_SESSION_CONSTANTS.storeVaultCsrfHeader]: ADMIN_SESSION_CONSTANTS.storeVaultCsrfValue,
    });
    const reqOrigin = request.headers.get('origin');
    if (reqOrigin) subHeaders.set('Origin', reqOrigin);
    if (subMethod === 'POST') subHeaders.set('Content-Type', 'application/json');

    const forwardedReq = new Request(subUrl, {
      method: subMethod,
      headers: subHeaders,
      body: subMethod === 'POST' ? JSON.stringify(body?.payload ?? {}) : undefined,
    });
    return handleStoreVaultAdminRequest(forwardedReq, env, deps);
  }

  return jsonResp(request, { ok: false, error: 'Aksi tidak dikenal.' }, 400);
}
