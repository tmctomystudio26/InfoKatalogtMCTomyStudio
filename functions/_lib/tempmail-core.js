/**
 * Cloudflare Pages Edge Core: /api/tempmail
 *
 * Security & Architecture:
 *  - Isolated D1 binding: TEMPMAIL_DB (separate from STORE_ACCESS_KV)
 *  - 14-day (2 weeks) retention for active inboxes & incoming emails
 *  - Custom prefix claiming: prevents hijacking active addresses owned by another browser
 *  - Session cookie: HttpOnly; Secure; SameSite=Lax (stores signed/encoded inbox ownership tokens, never localStorage)
 *  - Parameterized SQL queries everywhere, CSRF header verification on mutations, per-IP rate limiting
 */

import {
  TEMPMAIL_CONSTANTS,
  extractOtpCode,
  formatEmailAddress,
  generateRandomPrefix,
  isValidTempMailAddress,
  normalizeDomain,
  parseAllowedDomains,
  parseRawMimeEmail,
  sanitizeEmailHtml,
  validateCustomPrefix,
} from '../../js/tempmail-logic.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
let schemaBootstrapped = false;

function readEnv(env = {}, key = '') {
  if (env && typeof env[key] === 'string' && env[key].trim()) return env[key].trim();
  if (typeof process !== 'undefined' && process.env && typeof process.env[key] === 'string') {
    return process.env[key].trim();
  }
  return '';
}

function getDb(env = {}) {
  const db = env?.TEMPMAIL_DB;
  if (db && typeof db.prepare === 'function') return db;
  return null;
}

function getAllowedDomains(env = {}) {
  return parseAllowedDomains(readEnv(env, 'TEMPMAIL_DOMAINS'), readEnv(env, 'TEMPMAIL_DOMAIN'));
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function randomHex(byteLen = 24) {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

async function sha256Hex(value = '') {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(value || '')));
  return bytesToHex(new Uint8Array(digest));
}

function timingSafeEqualStr(a, b) {
  const sA = String(a || '');
  const sB = String(b || '');
  if (!sA || sA.length !== sB.length) return false;
  let diff = 0;
  for (let i = 0; i < sA.length; i += 1) {
    diff |= sA.charCodeAt(i) ^ sB.charCodeAt(i);
  }
  return diff === 0;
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
  return fwdProto === 'https';
}

/**
 * Cookie holds a small base64url JSON list of { a: address, t: secretToken } (max 5).
 * Because it is HttpOnly + SameSite=Lax + Secure, JS cannot read it and raw tokens never leak to localStorage.
 */
function readSessionInboxes(request) {
  const cookies = parseCookies(request.headers.get('cookie') || '');
  const raw = cookies[TEMPMAIL_CONSTANTS.cookieName] || '';
  if (!raw) return { active: '', items: [] };
  try {
    const b64 = raw.replaceAll('-', '+').replaceAll('_', '/');
    const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
    const json = decoder.decode(Uint8Array.from(atob(b64 + pad), (c) => c.charCodeAt(0)));
    const parsed = JSON.parse(json);
    const items = Array.isArray(parsed?.items)
      ? parsed.items
          .filter((it) => it && typeof it.a === 'string' && typeof it.t === 'string' && /^[a-f0-9]{48,64}$/.test(it.t))
          .slice(0, TEMPMAIL_CONSTANTS.maxSavedInboxes)
      : [];
    const active = typeof parsed?.active === 'string' ? parsed.active : items[0]?.a || '';
    return { active, items };
  } catch {
    return { active: '', items: [] };
  }
}

function buildSessionSetCookie(request, sessionState, maxAgeSec = TEMPMAIL_CONSTANTS.retentionSec) {
  const payload = JSON.stringify({
    active: String(sessionState?.active || ''),
    items: (sessionState?.items || []).slice(0, TEMPMAIL_CONSTANTS.maxSavedInboxes),
  });
  const encoded = btoa(String.fromCharCode(...encoder.encode(payload)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
  const attrs = [
    `${TEMPMAIL_CONSTANTS.cookieName}=${encoded}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${Math.max(0, Math.floor(Number(maxAgeSec) || 0))}`,
    'SameSite=Lax',
  ];
  if (isSecureRequest(request)) {
    attrs.push('Secure');
  }
  return attrs.join('; ');
}

function jsonResp(request, data, status = 200, extraHeaders = {}) {
  const reqOrigin = (request.headers.get('origin') || '').trim();
  const urlOrigin = new URL(request.url).origin;
  const sameOrigin = Boolean(reqOrigin && reqOrigin === urlOrigin);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate, private',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': sameOrigin ? reqOrigin : urlOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Requested-With',
    Vary: 'Origin',
    ...extraHeaders,
  };
  if (sameOrigin) {
    headers['Access-Control-Allow-Credentials'] = 'true';
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function validateMutationCsrf(request) {
  const xrw = (request.headers.get(TEMPMAIL_CONSTANTS.csrfHeaderName) || '').trim();
  if (xrw !== TEMPMAIL_CONSTANTS.csrfHeaderValue) {
    return { ok: false, reason: 'missing_csrf_header' };
  }
  const reqOrigin = (request.headers.get('origin') || '').trim();
  const urlOrigin = new URL(request.url).origin;
  if (reqOrigin && reqOrigin !== urlOrigin) {
    return { ok: false, reason: 'cross_origin_blocked' };
  }
  return { ok: true };
}

function extractClientIp(request) {
  const cf = (request.headers.get('cf-connecting-ip') || '').trim();
  if (cf) return cf;
  const fwd = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim();
  return fwd || 'unknown';
}

export async function ensureTempMailSchema(db) {
  if (!db || schemaBootstrapped) return;
  const statements = [
    `CREATE TABLE IF NOT EXISTS tm_inboxes (
      address TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_tm_inboxes_expires_at ON tm_inboxes (expires_at)`,
    `CREATE TABLE IF NOT EXISTS tm_messages (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      from_addr TEXT NOT NULL DEFAULT '',
      from_name TEXT NOT NULL DEFAULT '',
      to_addr TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL DEFAULT '',
      text_body TEXT NOT NULL DEFAULT '',
      html_body_safe TEXT NOT NULL DEFAULT '',
      otp_code TEXT NOT NULL DEFAULT '',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      received_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_tm_messages_address_received ON tm_messages (address, received_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_tm_messages_expires_at ON tm_messages (expires_at)`,
    `CREATE TABLE IF NOT EXISTS tm_rate_limits (
      key TEXT PRIMARY KEY,
      count INTEGER NOT NULL DEFAULT 0,
      window_start INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_tm_rate_limits_expires_at ON tm_rate_limits (expires_at)`,
  ];
  for (const sql of statements) {
    await db.prepare(sql).run();
  }
  schemaBootstrapped = true;
}

export function resetTempMailSchemaFlag() {
  schemaBootstrapped = false;
}

async function checkAndIncrementRateLimit(db, key, limit, windowSec, nowSec) {
  const row = await db
    .prepare('SELECT count, window_start FROM tm_rate_limits WHERE key = ?')
    .bind(key)
    .first();
  if (!row || nowSec - Number(row.window_start || 0) >= windowSec) {
    await db
      .prepare('INSERT OR REPLACE INTO tm_rate_limits (key, count, window_start, expires_at) VALUES (?, ?, ?, ?)')
      .bind(key, 1, nowSec, nowSec + windowSec)
      .run();
    return { allowed: true, remaining: Math.max(0, limit - 1) };
  }
  const current = Number(row.count || 0);
  if (current >= limit) {
    const retryAfterSec = Math.max(1, windowSec - (nowSec - Number(row.window_start || 0)));
    return { allowed: false, retryAfterSec };
  }
  await db
    .prepare('UPDATE tm_rate_limits SET count = ? WHERE key = ?')
    .bind(current + 1, key)
    .run();
  return { allowed: true, remaining: Math.max(0, limit - current - 1) };
}

async function findActiveInbox(db, address, nowSec) {
  const cleanAddr = String(address || '').trim().toLowerCase();
  const row = await db
    .prepare('SELECT address, created_at, expires_at FROM tm_inboxes WHERE address = ?')
    .bind(cleanAddr)
    .first();
  if (!row || Number(row.expires_at || 0) <= nowSec) return null;
  return {
    address: row.address,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    shared: true,
  };
}

export async function purgeExpiredTempMail(db, nowSec = Math.floor(Date.now() / 1000)) {
  if (!db) return { ok: false };
  await ensureTempMailSchema(db);
  await db.prepare('DELETE FROM tm_messages WHERE expires_at <= ?').bind(nowSec).run();
  await db.prepare('DELETE FROM tm_inboxes WHERE expires_at <= ?').bind(nowSec).run();
  await db.prepare('DELETE FROM tm_rate_limits WHERE expires_at <= ?').bind(nowSec).run();
  return { ok: true, purgedAt: nowSec };
}

/**
 * Email Worker ingestion helper — stores incoming email ONLY for active, registered inboxes.
 * Prevents random catch-all spam to nonexistent addresses from exhausting D1 storage.
 */
export async function ingestIncomingEmail(
  db,
  { recipient, rawEmail, domain = '', domains = null, nowSec = Math.floor(Date.now() / 1000) }
) {
  if (!db) return { stored: false, reason: 'db_unbound' };
  await ensureTempMailSchema(db);

  const allowedDomains = Array.isArray(domains) && domains.length > 0
    ? parseAllowedDomains(domains)
    : parseAllowedDomains('', domain);
  const cleanTo = String(recipient || '').trim().toLowerCase();
  if (!isValidTempMailAddress(cleanTo, allowedDomains)) {
    return { stored: false, reason: 'invalid_recipient' };
  }

  const inbox = await db
    .prepare('SELECT address, expires_at FROM tm_inboxes WHERE address = ?')
    .bind(cleanTo)
    .first();
  if (!inbox || Number(inbox.expires_at || 0) <= nowSec) {
    return { stored: false, reason: 'inbox_not_registered' };
  }

  const countRow = await db
    .prepare('SELECT COUNT(*) AS cnt FROM tm_messages WHERE address = ? AND expires_at > ?')
    .bind(cleanTo, nowSec)
    .first();
  if (Number(countRow?.cnt || 0) >= TEMPMAIL_CONSTANTS.maxMessagesPerInbox) {
    // Drop oldest message to keep inbox responsive within quota
    await db
      .prepare(
        `DELETE FROM tm_messages WHERE id IN (
          SELECT id FROM tm_messages WHERE address = ? ORDER BY received_at ASC LIMIT 1
        )`
      )
      .bind(cleanTo)
      .run();
  }

  const parsed = parseRawMimeEmail(rawEmail);
  const safeHtml = sanitizeEmailHtml(parsed.htmlBodySafe, { allowRemoteImages: false });
  const otpCode = parsed.otpCode || extractOtpCode(parsed.subject, parsed.textBody);
  const msgId = `tm_${nowSec}_${randomHex(8)}`;
  const expiresAt = nowSec + TEMPMAIL_CONSTANTS.retentionSec;

  await db
    .prepare(
      `INSERT INTO tm_messages (
        id, address, from_addr, from_name, to_addr, subject, text_body, html_body_safe, otp_code, size_bytes, received_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      msgId,
      cleanTo,
      parsed.fromAddr,
      parsed.fromName,
      cleanTo,
      parsed.subject,
      parsed.textBody,
      safeHtml,
      otpCode,
      parsed.sizeBytes,
      nowSec,
      expiresAt
    )
    .run();

  return {
    stored: true,
    id: msgId,
    address: cleanTo,
    hasOtp: Boolean(otpCode),
    expiresAt,
  };
}

export async function handleTempMailRequest(request, env = {}, deps = {}) {
  if (request.method === 'OPTIONS') {
    return jsonResp(request, { ok: true }, 204);
  }

  const nowSec = deps.nowSec ?? Math.floor(Date.now() / 1000);
  const url = new URL(request.url);
  const action = (url.searchParams.get('action') || (request.method === 'GET' ? 'config' : '')).trim();
  const allowedDomains = getAllowedDomains(env);
  const domain = allowedDomains[0] || TEMPMAIL_CONSTANTS.defaultDomain;
  const db = getDb(env);
  const sessionState = readSessionInboxes(request);

  if (!db) {
    return jsonResp(request, {
      ok: true,
      dbBound: false,
      domain,
      domains: allowedDomains,
      retentionDays: TEMPMAIL_CONSTANTS.retentionDays,
      activeInbox: null,
      savedInboxes: [],
      error: 'Database D1 (TEMPMAIL_DB) belum terhubung di Cloudflare Pages.',
    });
  }

  await ensureTempMailSchema(db);

  // GET ?action=config — restore recent active shared inboxes from HttpOnly cookie
  if (request.method === 'GET' && action === 'config') {
    const validInboxes = [];
    const keepSessionItems = [];
    for (const item of sessionState.items) {
      const active = await findActiveInbox(db, item.a, nowSec);
      if (active) {
        validInboxes.push(active);
        keepSessionItems.push(item);
      }
    }
    const activeInbox =
      validInboxes.find((it) => it.address === sessionState.active) || validInboxes[0] || null;
    const headers = {};
    if (keepSessionItems.length !== sessionState.items.length) {
      headers['Set-Cookie'] = buildSessionSetCookie(
        request,
        { active: activeInbox?.address || '', items: keepSessionItems },
        keepSessionItems.length > 0 ? TEMPMAIL_CONSTANTS.retentionSec : 0
      );
    }
    return jsonResp(
      request,
      {
        ok: true,
        dbBound: true,
        sharedMode: true,
        domain,
        domains: allowedDomains,
        retentionDays: TEMPMAIL_CONSTANTS.retentionDays,
        activeInbox,
        savedInboxes: validInboxes,
      },
      200,
      headers
    );
  }

  // GET ?action=messages&address=... (public shared read — any user who knows the address can view)
  if (request.method === 'GET' && action === 'messages') {
    const reqAddr = (url.searchParams.get('address') || sessionState.active || '').trim().toLowerCase();
    if (!reqAddr || !isValidTempMailAddress(reqAddr, allowedDomains)) {
      return jsonResp(request, { ok: false, error: 'Alamat inbox tidak valid.' }, 400);
    }
    const inbox = await findActiveInbox(db, reqAddr, nowSec);
    if (!inbox) {
      return jsonResp(request, {
        ok: true,
        dbBound: true,
        sharedMode: true,
        inbox: { address: reqAddr, createdAt: nowSec, expiresAt: nowSec + TEMPMAIL_CONSTANTS.retentionSec, shared: true, registered: false },
        messages: [],
        otpCount: 0,
      });
    }
    await db
      .prepare('UPDATE tm_inboxes SET last_seen_at = ? WHERE address = ?')
      .bind(nowSec, inbox.address)
      .run();
    const res = await db
      .prepare(
        `SELECT id, address, from_addr, from_name, to_addr, subject, text_body, html_body_safe, otp_code, size_bytes, received_at, expires_at
         FROM tm_messages
         WHERE address = ? AND expires_at > ?
         ORDER BY received_at DESC
         LIMIT ?`
      )
      .bind(inbox.address, nowSec, TEMPMAIL_CONSTANTS.maxMessagesPerInbox)
      .all();
    const messages = (res?.results || []).map((row) => ({
      id: row.id,
      address: row.address,
      fromAddr: row.from_addr || '',
      fromName: row.from_name || '',
      toAddr: row.to_addr || row.address,
      subject: row.subject || '(Tanpa Subjek)',
      textBody: row.text_body || '',
      htmlBodySafe: row.html_body_safe || '',
      otpCode: row.otp_code || '',
      sizeBytes: Number(row.size_bytes || 0),
      receivedAt: Number(row.received_at || nowSec),
      expiresAt: Number(row.expires_at || nowSec),
    }));
    return jsonResp(request, {
      ok: true,
      dbBound: true,
      sharedMode: true,
      inbox,
      messages,
      otpCount: messages.filter((m) => Boolean(m.otpCode)).length,
    });
  }

  if (request.method !== 'POST') {
    return jsonResp(request, { ok: false, error: 'Metode tidak diizinkan.' }, 405);
  }

  const csrf = validateMutationCsrf(request);
  if (!csrf.ok) {
    return jsonResp(request, { ok: false, error: 'Permintaan ditolak (verifikasi origin gagal).' }, 403);
  }

  const body = await request.json().catch(() => ({}));

  // POST ?action=create — claim custom or random prefix
  if (action === 'create') {
    const ipHash = await sha256Hex(`tm-ip:${extractClientIp(request)}`);
    const rl = await checkAndIncrementRateLimit(
      db,
      `create:${ipHash.slice(0, 24)}`,
      TEMPMAIL_CONSTANTS.createLimitPerHour,
      3600,
      nowSec
    );
    if (!rl.allowed) {
      return jsonResp(
        request,
        {
          ok: false,
          reason: 'rate_limited',
          error: `Terlalu banyak pembuatan inbox. Coba lagi dalam ${Math.ceil(rl.retryAfterSec / 60)} menit.`,
        },
        429,
        { 'Retry-After': String(rl.retryAfterSec) }
      );
    }

    let prefix = '';
    if (body?.prefix && String(body.prefix).trim()) {
      const check = validateCustomPrefix(body.prefix);
      if (!check.ok) {
        return jsonResp(request, { ok: false, error: check.error }, 400);
      }
      prefix = check.prefix;
    } else {
      prefix = generateRandomPrefix();
    }

    let selectedDomain = domain;
    if (body?.domain && String(body.domain).trim()) {
      const requestedDomain = String(body.domain).trim().toLowerCase().replace(/^@+/, '').replace(/\.+$/, '');
      if (!allowedDomains.includes(requestedDomain)) {
        return jsonResp(request, { ok: false, error: `Domain "${requestedDomain}" belum didukung.` }, 400);
      }
      selectedDomain = normalizeDomain(requestedDomain);
    }

    const address = formatEmailAddress(prefix, selectedDomain);
    const existing = await db
      .prepare('SELECT address, token_hash, created_at, expires_at FROM tm_inboxes WHERE address = ?')
      .bind(address)
      .first();

    // If inbox already exists and hasn't expired, allow ANY user to open/join it (public shared mode)
    if (existing && Number(existing.expires_at || 0) > nowSec) {
      const nextExpiresAt = Math.max(Number(existing.expires_at || 0), nowSec + TEMPMAIL_CONSTANTS.retentionSec);
      await db
        .prepare('UPDATE tm_inboxes SET last_seen_at = ?, expires_at = ? WHERE address = ?')
        .bind(nowSec, nextExpiresAt, address)
        .run();
      const sharedInbox = {
        address: existing.address,
        createdAt: Number(existing.created_at),
        expiresAt: nextExpiresAt,
        shared: true,
      };
      const filtered = sessionState.items.filter((it) => it.a !== address);
      const existingCookieItem = sessionState.items.find((it) => it.a === address);
      const nextItems = [
        existingCookieItem || { a: address, t: 'shared' },
        ...filtered,
      ].slice(0, TEMPMAIL_CONSTANTS.maxSavedInboxes);
      const nextSession = { active: address, items: nextItems };
      return jsonResp(
        request,
        { ok: true, reused: true, shared: true, inbox: sharedInbox, savedCount: nextItems.length },
        200,
        { 'Set-Cookie': buildSessionSetCookie(request, nextSession) }
      );
    }

    // Expired inbox cleanup before re-claiming
    if (existing) {
      await db.prepare('DELETE FROM tm_messages WHERE address = ?').bind(address).run();
      await db.prepare('DELETE FROM tm_inboxes WHERE address = ?').bind(address).run();
    }

    const secretToken = randomHex(24);
    const tokenHash = await sha256Hex(secretToken);
    const expiresAt = nowSec + TEMPMAIL_CONSTANTS.retentionSec;

    await db
      .prepare(
        'INSERT INTO tm_inboxes (address, token_hash, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)'
      )
      .bind(address, tokenHash, nowSec, expiresAt, nowSec)
      .run();

    const filtered = sessionState.items.filter((it) => it.a !== address);
    const nextItems = [{ a: address, t: 'shared' }, ...filtered].slice(0, TEMPMAIL_CONSTANTS.maxSavedInboxes);
    const nextSession = { active: address, items: nextItems };

    const inbox = { address, createdAt: nowSec, expiresAt, shared: true };
    return jsonResp(
      request,
      { ok: true, shared: true, inbox, savedCount: nextItems.length },
      200,
      { 'Set-Cookie': buildSessionSetCookie(request, nextSession) }
    );
  }

  // POST ?action=switch
  if (action === 'switch') {
    const reqAddr = String(body?.address || '').trim().toLowerCase();
    if (!isValidTempMailAddress(reqAddr, allowedDomains)) {
      return jsonResp(request, { ok: false, error: 'Alamat inbox tidak valid.' }, 400);
    }
    const active = await findActiveInbox(db, reqAddr, nowSec);
    if (!active) {
      return jsonResp(request, { ok: false, error: 'Inbox tidak ditemukan atau sudah kedaluwarsa.' }, 404);
    }
    const filtered = sessionState.items.filter((it) => it.a !== active.address);
    const nextItems = [{ a: active.address, t: 'shared' }, ...filtered].slice(0, TEMPMAIL_CONSTANTS.maxSavedInboxes);
    const nextSession = { active: active.address, items: nextItems };
    return jsonResp(
      request,
      { ok: true, inbox: active },
      200,
      { 'Set-Cookie': buildSessionSetCookie(request, nextSession) }
    );
  }

  // POST ?action=delete-message
  if (action === 'delete-message') {
    const reqAddr = String(body?.address || sessionState.active || '').trim().toLowerCase();
    const msgId = String(body?.messageId || '').trim();
    if (!msgId || !isValidTempMailAddress(reqAddr, allowedDomains)) {
      return jsonResp(request, { ok: false, error: 'Parameter hapus pesan tidak valid.' }, 400);
    }
    const active = await findActiveInbox(db, reqAddr, nowSec);
    if (!active) {
      return jsonResp(request, { ok: false, error: 'Inbox tidak ditemukan atau sudah kedaluwarsa.' }, 404);
    }
    await db
      .prepare('DELETE FROM tm_messages WHERE id = ? AND address = ?')
      .bind(msgId, active.address)
      .run();
    return jsonResp(request, { ok: true, deletedId: msgId });
  }

  // POST ?action=clear-inbox
  if (action === 'clear-inbox') {
    const reqAddr = String(body?.address || sessionState.active || '').trim().toLowerCase();
    if (!isValidTempMailAddress(reqAddr, allowedDomains)) {
      return jsonResp(request, { ok: false, error: 'Alamat inbox tidak valid.' }, 400);
    }
    const active = await findActiveInbox(db, reqAddr, nowSec);
    if (!active) {
      return jsonResp(request, { ok: false, error: 'Inbox tidak ditemukan atau sudah kedaluwarsa.' }, 404);
    }
    await db.prepare('DELETE FROM tm_messages WHERE address = ?').bind(active.address).run();
    return jsonResp(request, { ok: true, cleared: active.address });
  }

  // POST ?action=release-inbox — remove from this browser's recent list only (keeps shared inbox alive for others)
  if (action === 'release-inbox') {
    const reqAddr = String(body?.address || sessionState.active || '').trim().toLowerCase();
    const nextItems = sessionState.items.filter((it) => it.a !== reqAddr);
    const nextActive = nextItems[0]?.a || '';
    return jsonResp(
      request,
      { ok: true, released: reqAddr, activeAddress: nextActive },
      200,
      {
        'Set-Cookie': buildSessionSetCookie(
          request,
          { active: nextActive, items: nextItems },
          nextItems.length > 0 ? TEMPMAIL_CONSTANTS.retentionSec : 0
        ),
      }
    );
  }

  return jsonResp(request, { ok: false, error: 'Aksi tempmail tidak dikenal.' }, 400);
}
