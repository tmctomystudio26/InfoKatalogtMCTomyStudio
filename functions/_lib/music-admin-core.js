/**
 * Cloudflare Pages Edge Core: /api/music-admin (v139)
 *
 * Manages dedicated YT Music Bridge Operations Console:
 *  - Server-verified Admin Authentication (ADMIN_MASTER_SECRET / MUSIC_ADMIN_SECRET /
 *    YT_BRIDGE_SECRET / GitHub PAT, plus one-time PBKDF2 claim only when zero env secrets exist)
 *  - IP-hashed KV rate limiting (5 fails -> 15 min lockout) & HMAC-signed Bearer sessions
 *  - HMAC-SHA256 signed Edge -> Altare VPS telemetry, cookies inspector/updater,
 *    live extraction test, log clear, cache clear, and bridge/VPS restart
 *  - Website failover routing mode control (auto vs fallback_only) in KV
 */

import {
  VAULT_CONSTANTS,
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  checkRateLimit,
  extractClientIp,
  hashClientFingerprint,
  randomBytes,
  recordRateLimitFailure,
  timingSafeEqualBytes,
} from './store-vault-core.js';

export const MUSIC_ADMIN_CONSTANTS = Object.freeze({
  kvRoutingKey: 'yt_bridge:routing:v1',
  kvClaimKey: 'music_admin:claim:v1',
  kvCustomPasswordKey: 'music_admin:custom_password:v1',
  rateLimitPrefix: 'rl:music_admin:',
  csrfHeaderName: 'x-requested-with',
  csrfHeaderValue: 'Manifestudio-Music-Admin',
  cookieName: 'music_admin_session',
  revokedPrefix: 'music_admin:revoked:',
  sessionTtlSec: 30 * 24 * 3600, // 30 days persistent login
  pbkdf2Iterations: 100000,
  minClaimPasswordLength: 8,
  maxClaimPasswordLength: 128,
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const memoryState = new Map();
let volatileSessionKey = null;

function readEnv(env = {}, key = '') {
  if (env && typeof env[key] === 'string' && env[key].trim()) {
    return env[key].trim();
  }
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

async function kvGetJson(env, key) {
  const kv = getKv(env);
  let raw = null;
  if (kv) {
    raw = await kv.get(key);
  } else {
    raw = memoryState.get(key) || null;
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function kvPutJson(env, key, value) {
  const serialized = JSON.stringify(value);
  const kv = getKv(env);
  if (kv) {
    await kv.put(key, serialized);
  } else {
    memoryState.set(key, serialized);
  }
}

async function kvDeleteKey(env, key) {
  const kv = getKv(env);
  if (kv && typeof kv.delete === 'function') {
    await kv.delete(key);
  } else if (kv) {
    await kv.put(key, '');
  }
  memoryState.delete(key);
}

export function resetMusicAdminMemoryState() {
  memoryState.clear();
  volatileSessionKey = null;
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

function isSecureEdgeRequest(request) {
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

function buildSessionSetCookie(request, token, maxAgeSec = MUSIC_ADMIN_CONSTANTS.sessionTtlSec) {
  const secure = isSecureEdgeRequest(request);
  const attrs = [
    `${MUSIC_ADMIN_CONSTANTS.cookieName}=${encodeURIComponent(String(token || ''))}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${Math.max(0, Math.floor(Number(maxAgeSec) || 0))}`,
  ];
  if (secure) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  return attrs.join('; ');
}

function extractRequestToken(request) {
  const authHeader = (request.headers.get('authorization') || '').trim();
  const bearer = authHeader.match(/^Bearer\s+(.+)$/i)?.[1] || '';
  if (bearer) return bearer;
  const cookies = parseCookies(request.headers.get('cookie') || '');
  return String(cookies[MUSIC_ADMIN_CONSTANTS.cookieName] || '').trim();
}

async function kvPutJsonWithTtl(env, key, value, ttlSec) {
  const serialized = JSON.stringify(value);
  const kv = getKv(env);
  if (kv) {
    await kv.put(key, serialized, ttlSec ? { expirationTtl: Math.max(60, Math.floor(ttlSec)) } : undefined);
  } else {
    memoryState.set(key, serialized);
  }
}

async function revokeSessionJti(env, payload, nowSec) {
  const jti = String(payload?.jti || '').trim();
  if (!jti) return false;
  const ttl = Math.max(60, Number(payload.exp || nowSec + 3600) - nowSec);
  await kvPutJsonWithTtl(env, `${MUSIC_ADMIN_CONSTANTS.revokedPrefix}${jti}`, { revokedAt: nowSec }, ttl);
  return true;
}

async function isSessionJtiRevoked(env, payload) {
  const jti = String(payload?.jti || '').trim();
  if (!jti) return false;
  const rec = await kvGetJson(env, `${MUSIC_ADMIN_CONSTANTS.revokedPrefix}${jti}`);
  return Boolean(rec && rec.revokedAt);
}

function adminJsonResponse(request, data, status = 200, extraHeaders = {}) {
  const reqOrigin = (request.headers.get('origin') || '').trim();
  const urlOrigin = new URL(request.url).origin;
  const isExactSameOrigin = Boolean(reqOrigin && reqOrigin === urlOrigin);
  const allowOrigin = isExactSameOrigin ? reqOrigin : urlOrigin;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
    Vary: 'Origin',
    ...extraHeaders,
  };
  if (isExactSameOrigin) {
    headers['Access-Control-Allow-Credentials'] = 'true';
  }
  return new Response(JSON.stringify(data), { status, headers });
}

async function getSessionSigningBytes(env = {}) {
  const seed =
    readEnv(env, 'VAULT_SIGNING_SECRET') ||
    readEnv(env, 'ADMIN_MASTER_SECRET') ||
    readEnv(env, 'MUSIC_ADMIN_SECRET') ||
    readEnv(env, 'YT_BRIDGE_SECRET');
  if (seed) {
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`music-admin-session:${seed}`));
    return new Uint8Array(digest);
  }
  const kvKey = 'music_admin:ephemeral_signing_key:v1';
  const stored = await kvGetJson(env, kvKey);
  if (stored?.b64) {
    try {
      const bytes = base64UrlToBytes(stored.b64);
      if (bytes.length >= 32) return bytes;
    } catch {
      // Regenerate below
    }
  }
  if (!volatileSessionKey) {
    volatileSessionKey = randomBytes(32);
    await kvPutJson(env, kvKey, { b64: bytesToBase64Url(volatileSessionKey) });
  }
  return volatileSessionKey;
}

async function signSessionToken(payloadObj, signingBytes) {
  const withJti = { jti: bytesToHex(randomBytes(16)), ...payloadObj };
  const payloadB64 = bytesToBase64Url(encoder.encode(JSON.stringify(withJti)));
  const key = await crypto.subtle.importKey(
    'raw',
    signingBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(payloadB64));
  return `${payloadB64}.${bytesToBase64Url(new Uint8Array(sigBuf))}`;
}

async function verifySessionToken(token, signingBytes, reqHost, nowSec, minPwVer = 0) {
  const clean = String(token || '').trim();
  const dot = clean.indexOf('.');
  if (dot <= 0) return null;
  const payloadB64 = clean.slice(0, dot);
  const sigB64 = clean.slice(dot + 1);
  if (!payloadB64 || !sigB64) return null;

  try {
    const key = await crypto.subtle.importKey(
      'raw',
      signingBytes,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const expectedBuf = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(payloadB64)));
    const actualBuf = base64UrlToBytes(sigB64);
    if (!timingSafeEqualBytes(actualBuf, expectedBuf)) return null;
    const payload = JSON.parse(decoder.decode(base64UrlToBytes(payloadB64)));
    if (!payload || payload.scope !== 'music-admin') return null;
    if (Number(payload.exp || 0) <= nowSec) return null;
    if (payload.host && reqHost && payload.host !== reqHost) return null;
    if (minPwVer > 0 && Number(payload.pwv || 0) < minPwVer) return null;
    return payload;
  } catch {
    return null;
  }
}

async function hashPasswordPbkdf2(password, saltBytes, iterations = MUSIC_ADMIN_CONSTANTS.pbkdf2Iterations) {
  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return bytesToBase64Url(new Uint8Array(bits));
}

function getConfiguredEnvAdminSecrets(env = {}) {
  return [
    { name: 'ADMIN_MASTER_SECRET', val: readEnv(env, 'ADMIN_MASTER_SECRET') },
    { name: 'MUSIC_ADMIN_SECRET', val: readEnv(env, 'MUSIC_ADMIN_SECRET') },
    { name: 'YT_BRIDGE_SECRET', val: readEnv(env, 'YT_BRIDGE_SECRET') },
  ].filter((item) => item.val.length >= 6);
}

async function verifyCredentialAgainstServer(candidate, env, fetchImpl = fetch) {
  const clean = String(candidate || '').trim();
  if (!clean || clean.length < 6) return { ok: false, reason: 'invalid_credential' };

  const configuredSecrets = getConfiguredEnvAdminSecrets(env);
  for (const item of configuredSecrets) {
    if (timingSafeEqualBytes(encoder.encode(clean), encoder.encode(item.val))) {
      return { ok: true, actor: item.name.toLowerCase() };
    }
  }

  // Verify custom in-console admin password hash stored in KV (PBKDF2-SHA256)
  const customPw = await kvGetJson(env, MUSIC_ADMIN_CONSTANTS.kvCustomPasswordKey);
  if (customPw?.hash && customPw?.salt) {
    try {
      const saltBytes = base64UrlToBytes(customPw.salt);
      const actualHash = await hashPasswordPbkdf2(
        clean,
        saltBytes,
        Number(customPw.iterations) || MUSIC_ADMIN_CONSTANTS.pbkdf2Iterations
      );
      if (timingSafeEqualBytes(encoder.encode(actualHash), encoder.encode(customPw.hash))) {
        return { ok: true, actor: 'custom-password' };
      }
    } catch {
      // Ignore malformed stored hash
    }
  }

  // Fallback to locally claimed admin password ONLY if zero env admin secrets exist
  if (configuredSecrets.length === 0) {
    const claimed = await kvGetJson(env, MUSIC_ADMIN_CONSTANTS.kvClaimKey);
    if (claimed?.hash && claimed?.salt) {
      const saltBytes = base64UrlToBytes(claimed.salt);
      const actualHash = await hashPasswordPbkdf2(
        clean,
        saltBytes,
        Number(claimed.iterations) || MUSIC_ADMIN_CONSTANTS.pbkdf2Iterations
      );
      if (timingSafeEqualBytes(encoder.encode(actualHash), encoder.encode(claimed.hash))) {
        return { ok: true, actor: 'claimed-preview-admin' };
      }
    }
  }

  // GitHub Personal Access Token push permission check (same repo)
  const repoSlug = readEnv(env, 'GITHUB_REPO') || VAULT_CONSTANTS.defaultGithubRepo;
  if (/^(gh[pousr]_|github_pat_)/i.test(clean) && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoSlug)) {
    try {
      const ghRes = await fetchImpl(`https://api.github.com/repos/${repoSlug}`, {
        headers: {
          Authorization: `Bearer ${clean}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Manifestudio-MusicAdmin/1.0',
        },
      });
      if (ghRes.ok) {
        const repo = await ghRes.json().catch(() => null);
        if (repo?.permissions?.push || repo?.permissions?.admin) {
          return { ok: true, actor: 'github-pat' };
        }
      }
    } catch {
      // Ignore network errors
    }
  }

  return { ok: false, reason: 'unauthorized' };
}

export async function signAdminBridgeHeaders({ method = 'GET', pathname = '/', bodyText = '', secret, nowMs = Date.now() }) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) return null;
  const nonce = bytesToHex(randomBytes(12));
  const bodyDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(String(bodyText || ''))));
  const bodyHash = bytesToHex(bodyDigest);
  const payload = `${String(method).toUpperCase()}\n${pathname}\n${nowMs}\n${nonce}\n${bodyHash}`;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(cleanSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return {
    'X-Admin-Ts': String(nowMs),
    'X-Admin-Nonce': nonce,
    'X-Admin-Sig': bytesToBase64Url(new Uint8Array(sigBuf)),
  };
}

export function normalizeSafeBridgeUrl(rawUrl = '') {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  try {
    const u = new URL(clean);
    if (u.protocol === 'https:') return u.origin + u.pathname.replace(/\/+$/, '');
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      return u.origin + u.pathname.replace(/\/+$/, '');
    }
  } catch {
    // Invalid URL
  }
  return '';
}

export async function readBridgeRoutingConfig(env = {}) {
  const saved = await kvGetJson(env, MUSIC_ADMIN_CONSTANTS.kvRoutingKey);
  const mode = saved?.mode === 'fallback_only' ? 'fallback_only' : 'auto';
  return {
    mode,
    updatedAt: saved?.updatedAt || null,
    updatedBy: saved?.updatedBy || null,
  };
}

async function callBridgeAdminEndpoint(env, { method = 'GET', pathname = '/admin/telemetry', body = null, fetchImpl = fetch, timeoutMs = 4500 } = {}) {
  const baseUrl = normalizeSafeBridgeUrl(readEnv(env, 'YT_BRIDGE_URL'));
  const secret = readEnv(env, 'YT_BRIDGE_SECRET');
  if (!baseUrl || !secret) {
    return {
      configured: false,
      reachable: false,
      latencyMs: null,
      status: 0,
      data: null,
      error: !baseUrl ? 'YT_BRIDGE_URL belum diatur di server.' : 'YT_BRIDGE_SECRET belum diatur di server.',
    };
  }

  const bodyText = body ? JSON.stringify(body) : '';
  const sigHeaders = await signAdminBridgeHeaders({ method, pathname, bodyText, secret });
  const headers = {
    'User-Agent': 'Manifestudio-MusicAdmin-Edge/1.0',
    ...sigHeaders,
  };
  if (bodyText) headers['Content-Type'] = 'application/json';

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const startedMs = Date.now();
  try {
    const res = await fetchImpl(`${baseUrl}${pathname}`, {
      method,
      headers,
      body: method === 'POST' ? bodyText : undefined,
      signal: ac.signal,
    });
    const latencyMs = Date.now() - startedMs;
    const data = await res.json().catch(() => null);
    return {
      configured: true,
      reachable: true,
      latencyMs,
      status: res.status,
      data,
      error: res.ok ? null : data?.error || `Bridge HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      configured: true,
      reachable: false,
      latencyMs: Date.now() - startedMs,
      status: 0,
      data: null,
      error: err?.name === 'AbortError' ? 'Timeout menghubungi VPS tunnel' : err?.message || 'Tunnel tidak dapat dijangkau',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function triggerAltarePanelRestart(env, fetchImpl = fetch) {
  const apiUrl = normalizeSafeBridgeUrl(readEnv(env, 'ALTARE_API_URL'));
  const apiKey = readEnv(env, 'ALTARE_API_KEY');
  const serverId = readEnv(env, 'ALTARE_SERVER_ID').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!apiUrl || !apiKey || !serverId || !apiUrl.startsWith('https://')) {
    return { configured: false, ok: false };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5000);
  try {
    const res = await fetchImpl(`${apiUrl}/api/client/servers/${serverId}/power`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ signal: 'restart' }),
      signal: ac.signal,
    });
    return {
      configured: true,
      ok: res.ok || res.status === 204,
      status: res.status,
    };
  } catch (err) {
    return { configured: true, ok: false, error: err?.message || 'Panel API error' };
  } finally {
    clearTimeout(timer);
  }
}

function validateMutationOrigin(request) {
  const xrw = (request.headers.get(MUSIC_ADMIN_CONSTANTS.csrfHeaderName) || '').trim();
  if (xrw !== MUSIC_ADMIN_CONSTANTS.csrfHeaderValue) {
    return { ok: false, reason: 'missing_csrf_header' };
  }
  const urlOrigin = new URL(request.url).origin;
  const origin = (request.headers.get('origin') || '').trim();
  if (origin && origin !== urlOrigin) {
    return { ok: false, reason: 'cross_origin_blocked' };
  }
  return { ok: true };
}

export async function handleMusicAdminRequest(request, env = {}, deps = {}) {
  if (request.method === 'OPTIONS') {
    return adminJsonResponse(request, { ok: true }, 204);
  }

  const nowSec = deps.nowSec ?? Math.floor(Date.now() / 1000);
  const fetchImpl = deps.fetchImpl || fetch;
  const url = new URL(request.url);
  const reqHost = url.hostname.toLowerCase();
  const signingBytes = await getSessionSigningBytes(env);

  const envSecrets = getConfiguredEnvAdminSecrets(env);
  const hasEnvAuth = envSecrets.length > 0;
  const customPwRecord = await kvGetJson(env, MUSIC_ADMIN_CONSTANTS.kvCustomPasswordKey);
  const hasCustomPassword = Boolean(customPwRecord?.hash && customPwRecord?.salt);
  const currentPwVer = Number(customPwRecord?.pwVer || 0);
  const existingClaim = !hasEnvAuth ? await kvGetJson(env, MUSIC_ADMIN_CONSTANTS.kvClaimKey) : null;
  const needsBootstrapClaim = !hasEnvAuth && !existingClaim?.hash && !hasCustomPassword;
  const kvBound = Boolean(getKv(env));

  // Public auth status check (returns zero sensitive values)
  if (request.method === 'GET' && url.searchParams.get('action') === 'auth-status') {
    const token = extractRequestToken(request);
    const verified = token ? await verifySessionToken(token, signingBytes, reqHost, nowSec, currentPwVer) : null;
    const session = verified && !(await isSessionJtiRevoked(env, verified)) ? verified : null;
    return adminJsonResponse(request, {
      ok: true,
      authenticated: Boolean(session),
      actor: session?.actor || null,
      authMode: hasCustomPassword ? 'custom-password' : hasEnvAuth ? 'env-secret' : needsBootstrapClaim ? 'bootstrap-claim' : 'claimed-password',
      needsBootstrapClaim,
      hasCustomPassword,
      customPasswordUpdatedAt: customPwRecord?.updatedAt || null,
      hasEnvRecoverySecret: hasEnvAuth,
      kvBound,
      bridgeConfigured: Boolean(readEnv(env, 'YT_BRIDGE_URL') && readEnv(env, 'YT_BRIDGE_SECRET')),
    });
  }

  if (request.method === 'POST') {
    const csrf = validateMutationOrigin(request);
    if (!csrf.ok) {
      return adminJsonResponse(request, { ok: false, reason: csrf.reason }, 403);
    }
  }

  const ipHash = await hashClientFingerprint(extractClientIp(request), signingBytes);
  const rlKey = `${MUSIC_ADMIN_CONSTANTS.rateLimitPrefix}${ipHash}`;

  // Bootstrap Claim OR Login
  if (request.method === 'POST') {
    const action = url.searchParams.get('action') || '';
    if (action === 'logout') {
      const token = extractRequestToken(request);
      if (token) {
        const verified = await verifySessionToken(token, signingBytes, reqHost, nowSec, 0);
        if (verified) await revokeSessionJti(env, verified, nowSec);
      }
      return adminJsonResponse(
        request,
        { ok: true, loggedOut: true },
        200,
        { 'Set-Cookie': buildSessionSetCookie(request, '', 0) }
      );
    }
    if (action === 'claim' || action === 'login') {
      const rl = await checkRateLimit(env, rlKey, nowSec);
      if (rl.locked) {
        return adminJsonResponse(
          request,
          { ok: false, reason: 'rate_limited', retryAfterSec: rl.retryAfterSec },
          429,
          { 'Retry-After': String(rl.retryAfterSec) }
        );
      }

      const body = await request.json().catch(() => null);
      const password = String(body?.password || '').trim();

      if (action === 'claim') {
        if (!needsBootstrapClaim) {
          return adminJsonResponse(
            request,
            { ok: false, reason: 'claim_locked', error: 'Password admin sudah diklaim atau diatur via server secret.' },
            403
          );
        }
        if (
          password.length < MUSIC_ADMIN_CONSTANTS.minClaimPasswordLength ||
          password.length > MUSIC_ADMIN_CONSTANTS.maxClaimPasswordLength
        ) {
          return adminJsonResponse(
            request,
            { ok: false, reason: 'weak_password', error: 'Password minimal 8 karakter.' },
            400
          );
        }
        const saltBytes = randomBytes(16);
        const hash = await hashPasswordPbkdf2(password, saltBytes, MUSIC_ADMIN_CONSTANTS.pbkdf2Iterations);
        await kvPutJson(env, MUSIC_ADMIN_CONSTANTS.kvClaimKey, {
          hash,
          salt: bytesToBase64Url(saltBytes),
          iterations: MUSIC_ADMIN_CONSTANTS.pbkdf2Iterations,
          claimedAt: new Date(nowSec * 1000).toISOString(),
        });
        const sessionToken = await signSessionToken(
          { scope: 'music-admin', actor: 'claimed-preview-admin', host: reqHost, iat: nowSec, exp: nowSec + MUSIC_ADMIN_CONSTANTS.sessionTtlSec },
          signingBytes
        );
        return adminJsonResponse(
          request,
          {
            ok: true,
            token: sessionToken,
            actor: 'claimed-preview-admin',
            expiresInSec: MUSIC_ADMIN_CONSTANTS.sessionTtlSec,
          },
          200,
          { 'Set-Cookie': buildSessionSetCookie(request, sessionToken) }
        );
      }

      // action === 'login'
      const auth = await verifyCredentialAgainstServer(password, env, fetchImpl);
      if (!auth.ok) {
        const fail = await recordRateLimitFailure(env, rlKey, {
          maxFails: VAULT_CONSTANTS.adminMaxFails,
          lockoutSec: VAULT_CONSTANTS.adminLockoutSeconds,
          nowSec,
        });
        return adminJsonResponse(
          request,
          {
            ok: false,
            reason: fail.locked ? 'rate_limited' : 'invalid_credentials',
            attemptsRemaining: fail.attemptsRemaining,
            retryAfterSec: fail.retryAfterSec,
          },
          fail.locked ? 429 : 401
        );
      }

      const sessionToken = await signSessionToken(
        {
          scope: 'music-admin',
          actor: auth.actor,
          host: reqHost,
          pwv: currentPwVer,
          iat: nowSec,
          exp: nowSec + MUSIC_ADMIN_CONSTANTS.sessionTtlSec,
        },
        signingBytes
      );
      return adminJsonResponse(
        request,
        {
          ok: true,
          token: sessionToken,
          actor: auth.actor,
          expiresInSec: MUSIC_ADMIN_CONSTANTS.sessionTtlSec,
        },
        200,
        { 'Set-Cookie': buildSessionSetCookie(request, sessionToken) }
      );
    }
  }

  // All subsequent operations require valid HttpOnly cookie OR Bearer session token
  const token = extractRequestToken(request);
  const verified = token ? await verifySessionToken(token, signingBytes, reqHost, nowSec, currentPwVer) : null;
  const session = verified && !(await isSessionJtiRevoked(env, verified)) ? verified : null;
  if (!session) {
    return adminJsonResponse(request, { ok: false, reason: 'unauthorized' }, 401);
  }

  const action = (url.searchParams.get('action') || (request.method === 'GET' ? 'telemetry' : '')).trim();
  const routing = await readBridgeRoutingConfig(env);
  const altarePanelConfigured = Boolean(
    normalizeSafeBridgeUrl(readEnv(env, 'ALTARE_API_URL')).startsWith('https://') &&
      readEnv(env, 'ALTARE_API_KEY') &&
      readEnv(env, 'ALTARE_SERVER_ID')
  );

  if (request.method === 'GET' && (action === 'telemetry' || action === 'ping')) {
    const bridgeRes =
      action === 'ping'
        ? await (async () => {
            const baseUrl = normalizeSafeBridgeUrl(readEnv(env, 'YT_BRIDGE_URL'));
            if (!baseUrl) {
              return { configured: false, reachable: false, latencyMs: null, data: null, error: 'YT_BRIDGE_URL belum diatur.' };
            }
            const t0 = Date.now();
            try {
              const r = await fetchImpl(`${baseUrl}/health`, { headers: { 'User-Agent': 'Manifestudio-Ping/1.0' } });
              const latencyMs = Date.now() - t0;
              const d = await r.json().catch(() => null);
              return { configured: true, reachable: r.ok, latencyMs, status: r.status, data: d, error: r.ok ? null : `HTTP ${r.status}` };
            } catch (err) {
              return { configured: true, reachable: false, latencyMs: Date.now() - t0, status: 0, data: null, error: err?.message || 'Unreachable' };
            }
          })()
        : await callBridgeAdminEndpoint(env, { method: 'GET', pathname: '/admin/telemetry', fetchImpl });

    return adminJsonResponse(request, {
      ok: true,
      action,
      actor: session.actor,
      checkedAtIso: new Date(nowSec * 1000).toISOString(),
      bridgeConfigured: bridgeRes.configured,
      bridgeReachable: bridgeRes.reachable,
      edgeToVpsLatencyMs: bridgeRes.latencyMs,
      bridgeError: bridgeRes.error,
      bridgeStatus: bridgeRes.status,
      routing,
      altarePanelConfigured,
      security: {
        hasCustomPassword,
        customPasswordUpdatedAt: customPwRecord?.updatedAt || null,
        hasEnvRecoverySecret: hasEnvAuth,
        kvBound,
      },
      telemetry: bridgeRes.data,
    });
  }

  if (request.method !== 'POST') {
    return adminJsonResponse(request, { ok: false, reason: 'method_not_allowed' }, 405);
  }

  const body = await request.json().catch(() => ({}));

  if (action === 'password-change') {
    const rl = await checkRateLimit(env, rlKey, nowSec);
    if (rl.locked) {
      return adminJsonResponse(
        request,
        { ok: false, reason: 'rate_limited', error: `Terlalu banyak percobaan gagal. Coba lagi dalam ${rl.retryAfterSec} detik.` },
        429,
        { 'Retry-After': String(rl.retryAfterSec) }
      );
    }

    const currentPassword = String(body?.currentPassword || '').trim();
    const newPassword = String(body?.newPassword || '').trim();
    const confirmPassword = String(body?.confirmPassword || '').trim();

    if (!currentPassword) {
      return adminJsonResponse(request, { ok: false, error: 'Masukkan password atau kunci akses saat ini.' }, 400);
    }
    const authCheck = await verifyCredentialAgainstServer(currentPassword, env, fetchImpl);
    if (!authCheck.ok) {
      const fail = await recordRateLimitFailure(env, rlKey, {
        maxFails: VAULT_CONSTANTS.adminMaxFails,
        lockoutSec: VAULT_CONSTANTS.adminLockoutSeconds,
        nowSec,
      });
      return adminJsonResponse(
        request,
        {
          ok: false,
          reason: fail.locked ? 'rate_limited' : 'invalid_current_password',
          error: fail.locked
            ? `Terlalu banyak percobaan salah. Coba lagi dalam ${fail.retryAfterSec} detik.`
            : 'Password atau kunci saat ini tidak cocok.',
        },
        fail.locked ? 429 : 403
      );
    }

    if (
      newPassword.length < MUSIC_ADMIN_CONSTANTS.minClaimPasswordLength ||
      newPassword.length > MUSIC_ADMIN_CONSTANTS.maxClaimPasswordLength
    ) {
      return adminJsonResponse(
        request,
        { ok: false, error: `Password baru harus ${MUSIC_ADMIN_CONSTANTS.minClaimPasswordLength}-${MUSIC_ADMIN_CONSTANTS.maxClaimPasswordLength} karakter.` },
        400
      );
    }
    if (newPassword !== confirmPassword) {
      return adminJsonResponse(request, { ok: false, error: 'Konfirmasi password baru tidak cocok.' }, 400);
    }

    const saltBytes = randomBytes(16);
    const hash = await hashPasswordPbkdf2(newPassword, saltBytes, MUSIC_ADMIN_CONSTANTS.pbkdf2Iterations);
    const nextPwVer = Math.max(nowSec, currentPwVer + 1);
    const updatedAt = new Date(nowSec * 1000).toISOString();

    await kvPutJson(env, MUSIC_ADMIN_CONSTANTS.kvCustomPasswordKey, {
      hash,
      salt: bytesToBase64Url(saltBytes),
      iterations: MUSIC_ADMIN_CONSTANTS.pbkdf2Iterations,
      pwVer: nextPwVer,
      updatedAt,
      updatedBy: session.actor,
    });

    const refreshedToken = await signSessionToken(
      {
        scope: 'music-admin',
        actor: 'custom-password',
        host: reqHost,
        pwv: nextPwVer,
        iat: nowSec,
        exp: nowSec + MUSIC_ADMIN_CONSTANTS.sessionTtlSec,
      },
      signingBytes
    );

    return adminJsonResponse(
      request,
      {
        ok: true,
        token: refreshedToken,
        actor: 'custom-password',
        message: kvBound
          ? 'Password admin berhasil diperbarui dan sesi lama pada perangkat lain telah dicabut.'
          : 'Password diperbarui sementara di memori (tambahkan binding STORE_ACCESS_KV agar permanen lintas deploy).',
        security: {
          hasCustomPassword: true,
          customPasswordUpdatedAt: updatedAt,
          hasEnvRecoverySecret: hasEnvAuth,
          kvBound,
        },
      },
      200,
      { 'Set-Cookie': buildSessionSetCookie(request, refreshedToken) }
    );
  }

  if (action === 'password-reset') {
    if (!hasEnvAuth) {
      return adminJsonResponse(
        request,
        { ok: false, error: 'Reset tidak tersedia karena belum ada secret server (MUSIC_ADMIN_SECRET / YT_BRIDGE_SECRET).' },
        400
      );
    }
    const rl = await checkRateLimit(env, rlKey, nowSec);
    if (rl.locked) {
      return adminJsonResponse(
        request,
        { ok: false, reason: 'rate_limited', error: `Terlalu banyak percobaan gagal. Coba lagi dalam ${rl.retryAfterSec} detik.` },
        429,
        { 'Retry-After': String(rl.retryAfterSec) }
      );
    }
    const currentPassword = String(body?.currentPassword || '').trim();
    const authCheck = await verifyCredentialAgainstServer(currentPassword, env, fetchImpl);
    if (!authCheck.ok) {
      const fail = await recordRateLimitFailure(env, rlKey, {
        maxFails: VAULT_CONSTANTS.adminMaxFails,
        lockoutSec: VAULT_CONSTANTS.adminLockoutSeconds,
        nowSec,
      });
      return adminJsonResponse(
        request,
        { ok: false, error: fail.locked ? 'Terlalu banyak percobaan salah.' : 'Password atau kunci saat ini tidak cocok.' },
        fail.locked ? 429 : 403
      );
    }

    await kvDeleteKey(env, MUSIC_ADMIN_CONSTANTS.kvCustomPasswordKey);
    const refreshedToken = await signSessionToken(
      {
        scope: 'music-admin',
        actor: authCheck.actor === 'custom-password' ? 'env-secret' : authCheck.actor,
        host: reqHost,
        pwv: 0,
        iat: nowSec,
        exp: nowSec + MUSIC_ADMIN_CONSTANTS.sessionTtlSec,
      },
      signingBytes
    );

    return adminJsonResponse(
      request,
      {
        ok: true,
        token: refreshedToken,
        actor: authCheck.actor === 'custom-password' ? 'env-secret' : authCheck.actor,
        message: 'Password kustom dihapus. Login kembali memakai secret server Cloudflare Pages.',
        security: {
          hasCustomPassword: false,
          customPasswordUpdatedAt: null,
          hasEnvRecoverySecret: hasEnvAuth,
          kvBound,
        },
      },
      200,
      { 'Set-Cookie': buildSessionSetCookie(request, refreshedToken) }
    );
  }

  if (action === 'routing') {
    const mode = body?.mode === 'fallback_only' ? 'fallback_only' : 'auto';
    const nextCfg = {
      mode,
      updatedAt: new Date(nowSec * 1000).toISOString(),
      updatedBy: session.actor,
    };
    await kvPutJson(env, MUSIC_ADMIN_CONSTANTS.kvRoutingKey, nextCfg);
    return adminJsonResponse(request, { ok: true, routing: nextCfg });
  }

  if (action === 'cookies') {
    const cookiesText = String(body?.cookiesText || '');
    if (cookiesText.length < 32 || cookiesText.length > 400_000) {
      return adminJsonResponse(request, { ok: false, error: 'Ukuran file cookies tidak valid.' }, 400);
    }
    const bridgeRes = await callBridgeAdminEndpoint(env, {
      method: 'POST',
      pathname: '/admin/cookies',
      body: { cookiesText },
      fetchImpl,
      timeoutMs: 6000,
    });
    return adminJsonResponse(request, {
      ok: Boolean(bridgeRes.reachable && bridgeRes.data?.ok),
      latencyMs: bridgeRes.latencyMs,
      ...(bridgeRes.data || {}),
      error: bridgeRes.data?.error || bridgeRes.error || null,
    }, bridgeRes.reachable && bridgeRes.data?.ok ? 200 : bridgeRes.status || 502);
  }

  if (action === 'test-extract') {
    const videoId = String(body?.videoId || 'rsaOSb73mO0').trim().slice(0, 200);
    const bridgeRes = await callBridgeAdminEndpoint(env, {
      method: 'POST',
      pathname: '/admin/test-extract',
      body: { videoId },
      fetchImpl,
      timeoutMs: 18000,
    });
    const ok = Boolean(bridgeRes.reachable && bridgeRes.data?.ok);
    const outStatus = ok
      ? 200
      : bridgeRes.reachable && bridgeRes.data
        ? bridgeRes.status >= 500 || !bridgeRes.status
          ? 422
          : bridgeRes.status
        : 502;
    return adminJsonResponse(request, {
      ok,
      edgeToVpsMs: bridgeRes.latencyMs,
      ...(bridgeRes.data || {}),
      error: bridgeRes.data?.error || bridgeRes.error || null,
    }, outStatus);
  }

  if (action === 'probe-stream-url') {
    const rawId = String(body?.videoId || '').trim();
    const idMatch = rawId.match(/^[a-zA-Z0-9_-]{11}$/) ? rawId : '';
    const baseUrl = normalizeSafeBridgeUrl(readEnv(env, 'YT_BRIDGE_URL'));
    const secret = readEnv(env, 'YT_BRIDGE_SECRET');
    if (!idMatch || !baseUrl || !secret) {
      return adminJsonResponse(request, { ok: false, error: 'Video ID tidak valid atau bridge belum aktif.' }, 400);
    }
    const expSec = Math.floor(Date.now() / 1000) + 1800;
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(`${idMatch}.${expSec}`));
    const sig = bytesToBase64Url(new Uint8Array(sigBuf));
    return adminJsonResponse(request, {
      ok: true,
      streamUrl: `${baseUrl}/stream?v=${encodeURIComponent(idMatch)}&exp=${expSec}&sig=${encodeURIComponent(sig)}`,
      videoId: idMatch,
    });
  }

  if (action === 'cache-clear') {
    const bridgeRes = await callBridgeAdminEndpoint(env, {
      method: 'POST',
      pathname: '/admin/cache/clear',
      body: {},
      fetchImpl,
    });
    return adminJsonResponse(request, {
      ok: Boolean(bridgeRes.reachable && bridgeRes.data?.ok),
      ...(bridgeRes.data || {}),
      error: bridgeRes.data?.error || bridgeRes.error || null,
    });
  }

  if (action === 'logs-clear') {
    const bridgeRes = await callBridgeAdminEndpoint(env, {
      method: 'POST',
      pathname: '/admin/logs/clear',
      body: {},
      fetchImpl,
    });
    return adminJsonResponse(request, {
      ok: Boolean(bridgeRes.reachable && bridgeRes.data?.ok),
      ...(bridgeRes.data || {}),
      error: bridgeRes.data?.error || bridgeRes.error || null,
    });
  }

  if (action === 'restart') {
    const mode = body?.mode === 'vps' ? 'vps' : 'bridge';
    if (mode === 'vps') {
      const panelRes = await triggerAltarePanelRestart(env, fetchImpl);
      if (panelRes.configured) {
        return adminJsonResponse(request, {
          ok: panelRes.ok,
          mode: 'vps',
          via: 'altare-panel-api',
          message: panelRes.ok
            ? 'Sinyal restart kontainer dikirim via Altare Panel API.'
            : `Gagal kirim sinyal restart (${panelRes.error || panelRes.status}).`,
        }, panelRes.ok ? 200 : 502);
      }
      // Graceful note when Panel API key is not configured
      return adminJsonResponse(request, {
        ok: false,
        mode: 'vps',
        requiresPanelOrStartup: true,
        message:
          'Restart penuh kontainer memerlukan ALTARE_API_KEY di Cloudflare Pages atau tombol Power -> Restart di panel Altare. Gunakan "Restart Bridge" untuk me-refresh proses audio tanpa memutus kontainer.',
      }, 400);
    }

    const bridgeRes = await callBridgeAdminEndpoint(env, {
      method: 'POST',
      pathname: '/admin/restart',
      body: { mode: 'bridge' },
      fetchImpl,
    });
    return adminJsonResponse(request, {
      ok: Boolean(bridgeRes.reachable && bridgeRes.data?.ok),
      mode: 'bridge',
      ...(bridgeRes.data || {}),
      error: bridgeRes.data?.error || bridgeRes.error || null,
    });
  }

  return adminJsonResponse(request, { ok: false, error: 'Aksi admin tidak dikenal.' }, 400);
}
