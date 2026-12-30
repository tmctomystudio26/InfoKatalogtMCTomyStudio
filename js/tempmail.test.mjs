import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TEMPMAIL_CONSTANTS,
  validateCustomPrefix,
  generateRandomPrefix,
  isValidTempMailAddress,
  normalizePrefixInput,
  parseAllowedDomains,
  extractDomainFromAddress,
  extractOtpCode,
  sanitizeEmailHtml,
  buildSandboxedEmailSrcDoc,
  decodeMimeWords,
  parseRawMimeEmail,
} from './tempmail-logic.js';
import {
  handleTempMailRequest,
  ingestIncomingEmail,
  purgeExpiredTempMail,
  resetTempMailSchemaFlag,
} from '../functions/_lib/tempmail-core.js';

function createFakeD1() {
  const inboxes = new Map();
  const messages = new Map();
  const rateLimits = new Map();

  function makeStmt(sql) {
    const cleanSql = sql.replace(/\s+/g, ' ').trim();
    let params = [];
    const stmt = {
      bind(...args) {
        params = args;
        return stmt;
      },
      async first() {
        if (/^SELECT address, (?:token_hash, )?created_at, expires_at FROM tm_inboxes WHERE address = \?/i.test(cleanSql)) {
          return inboxes.get(params[0]) || null;
        }
        if (/^SELECT address, expires_at FROM tm_inboxes WHERE address = \?/i.test(cleanSql)) {
          const row = inboxes.get(params[0]);
          return row ? { address: row.address, expires_at: row.expires_at } : null;
        }
        if (/^SELECT COUNT\(\*\) AS cnt FROM tm_messages WHERE address = \? AND expires_at > \?/i.test(cleanSql)) {
          const [addr, now] = params;
          let cnt = 0;
          for (const m of messages.values()) {
            if (m.address === addr && m.expires_at > now) cnt++;
          }
          return { cnt };
        }
        if (/^SELECT count, window_start FROM tm_rate_limits WHERE key = \?/i.test(cleanSql)) {
          return rateLimits.get(params[0]) || null;
        }
        return null;
      },
      async all() {
        if (/FROM tm_messages WHERE address = \? AND expires_at > \? ORDER BY received_at DESC LIMIT \?/i.test(cleanSql)) {
          const [addr, now, limit] = params;
          const results = [...messages.values()]
            .filter((m) => m.address === addr && m.expires_at > now)
            .sort((a, b) => b.received_at - a.received_at)
            .slice(0, limit);
          return { results };
        }
        return { results: [] };
      },
      async run() {
        if (/^(CREATE TABLE|CREATE INDEX)/i.test(cleanSql)) {
          return { success: true };
        }
        if (/^INSERT INTO tm_inboxes/i.test(cleanSql)) {
          const [address, token_hash, created_at, expires_at, last_seen_at] = params;
          inboxes.set(address, { address, token_hash, created_at, expires_at, last_seen_at });
          return { success: true };
        }
        if (/^UPDATE tm_inboxes SET last_seen_at = \?, expires_at = \? WHERE address = \?/i.test(cleanSql)) {
          const row = inboxes.get(params[2]);
          if (row) {
            row.last_seen_at = params[0];
            row.expires_at = params[1];
          }
          return { success: true };
        }
        if (/^UPDATE tm_inboxes SET last_seen_at = \? WHERE address = \?/i.test(cleanSql)) {
          const row = inboxes.get(params[1]);
          if (row) row.last_seen_at = params[0];
          return { success: true };
        }
        if (/^DELETE FROM tm_inboxes WHERE address = \?/i.test(cleanSql)) {
          inboxes.delete(params[0]);
          return { success: true };
        }
        if (/^DELETE FROM tm_inboxes WHERE expires_at <= \?/i.test(cleanSql)) {
          for (const [k, v] of inboxes) {
            if (v.expires_at <= params[0]) inboxes.delete(k);
          }
          return { success: true };
        }
        if (/^INSERT INTO tm_messages/i.test(cleanSql)) {
          const [id, address, from_addr, from_name, to_addr, subject, text_body, html_body_safe, otp_code, size_bytes, received_at, expires_at] = params;
          messages.set(id, { id, address, from_addr, from_name, to_addr, subject, text_body, html_body_safe, otp_code, size_bytes, received_at, expires_at });
          return { success: true };
        }
        if (/^DELETE FROM tm_messages WHERE id = \? AND address = \?/i.test(cleanSql)) {
          const m = messages.get(params[0]);
          if (m && m.address === params[1]) messages.delete(params[0]);
          return { success: true };
        }
        if (/^DELETE FROM tm_messages WHERE address = \?/i.test(cleanSql)) {
          for (const [k, v] of messages) {
            if (v.address === params[0]) messages.delete(k);
          }
          return { success: true };
        }
        if (/^DELETE FROM tm_messages WHERE expires_at <= \?/i.test(cleanSql)) {
          for (const [k, v] of messages) {
            if (v.expires_at <= params[0]) messages.delete(k);
          }
          return { success: true };
        }
        if (/^DELETE FROM tm_messages WHERE id IN/i.test(cleanSql)) {
          const oldest = [...messages.values()]
            .filter((m) => m.address === params[0])
            .sort((a, b) => a.received_at - b.received_at)[0];
          if (oldest) messages.delete(oldest.id);
          return { success: true };
        }
        if (/^INSERT INTO tm_rate_limits/i.test(cleanSql) || /^INSERT OR REPLACE INTO tm_rate_limits/i.test(cleanSql)) {
          const [key, count, window_start, expires_at] = params;
          rateLimits.set(key, { key, count, window_start, expires_at });
          return { success: true };
        }
        if (/^UPDATE tm_rate_limits SET count = \? WHERE key = \?/i.test(cleanSql)) {
          const row = rateLimits.get(params[1]);
          if (row) row.count = params[0];
          return { success: true };
        }
        if (/^UPDATE tm_rate_limits SET window_start = \?/i.test(cleanSql)) {
          const [window_start, count, expires_at, key] = params;
          rateLimits.set(key, { key, window_start, count, expires_at });
          return { success: true };
        }
        if (/^DELETE FROM tm_rate_limits WHERE expires_at <= \?/i.test(cleanSql)) {
          for (const [k, v] of rateLimits) {
            if (v.expires_at <= params[0]) rateLimits.delete(k);
          }
          return { success: true };
        }
        return { success: true };
      },
    };
    return stmt;
  }

  return {
    inboxes,
    messages,
    rateLimits,
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}

function cookiePairFromSetCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0].trim();
}

test('validateCustomPrefix, generateRandomPrefix & isValidTempMailAddress enforce domain and safety rules', () => {
  assert.equal(TEMPMAIL_CONSTANTS.defaultDomain, 'myrantau.my.id');
  assert.equal(TEMPMAIL_CONSTANTS.retentionDays, 14);
  assert.equal(TEMPMAIL_CONSTANTS.retentionSec, 1209600);

  // Valid custom prefixes (lowercased + auto-strip pasted full @myrantau.my.id email)
  const ok1 = validateCustomPrefix('Budi.Santoso_26');
  assert.equal(ok1.ok, true);
  assert.equal(ok1.prefix, 'budi.santoso_26');
  assert.equal(normalizePrefixInput('Pelangi7755@myrantau.my.id'), 'pelangi7755');

  // Reject too short, too long, invalid chars, double dots, reserved names
  assert.equal(validateCustomPrefix('ab').ok, false);
  assert.equal(validateCustomPrefix('a'.repeat(33)).ok, false);
  assert.equal(validateCustomPrefix('budi@gmail').ok, false);
  assert.equal(validateCustomPrefix('budi..mail').ok, false);
  assert.equal(validateCustomPrefix('.budi').ok, false);
  assert.equal(validateCustomPrefix('budi.').ok, false);
  assert.equal(validateCustomPrefix('admin').ok, false);
  assert.equal(validateCustomPrefix('postmaster').ok, false);
  assert.equal(validateCustomPrefix('support').ok, false);

  // Random prefix always valid
  for (let i = 0; i < 10; i++) {
    const p = generateRandomPrefix();
    assert.equal(validateCustomPrefix(p).ok, true);
    assert.equal(isValidTempMailAddress(`${p}@myrantau.my.id`, 'myrantau.my.id'), true);
  }
  assert.equal(isValidTempMailAddress('budi@evil.com', 'myrantau.my.id'), false);
});

test('extractOtpCode captures Indonesian/English OTP codes and ignores years/prices/words', () => {
  assert.equal(extractOtpCode('Kode Verifikasi Anda', 'Masukkan kode OTP: 482915 dalam 5 menit.'), '482915');
  assert.equal(extractOtpCode('Your verification code is 739-104', 'Please enter it promptly.'), '739-104');
  assert.equal(extractOtpCode('PIN login', 'Gunakan kode rahasia AB49K2 untuk masuk.'), 'AB49K2');
  assert.equal(extractOtpCode('Invoice Pembelian', 'Total Rp 50000 pada tahun 2026. Terima kasih.'), '');
  assert.equal(extractOtpCode('Update Promo', 'Halo selamat datang di layanan kami bulan ini.'), '');
});

test('sanitizeEmailHtml strips scripts, iframes, event handlers, dangerous schemes, and remote images by default', () => {
  const dirty = [
    '<script>alert(1)</script>',
    '<style>body{background:url(https://evil.test/x)}</style>',
    '<iframe src="https://evil.test"></iframe>',
    '<svg onload="alert(2)"></svg>',
    '<p onclick="alert(3)" style="color:red;background:url(javascript:alert(4))">Halo</p>',
    '<a href="javascript:alert(5)">Bad Link</a>',
    '<a href="https://example.com/verify">Verify</a>',
    '<img src="https://tracker.evil/pixel.png" alt="px" />',
  ].join('');

  const safe = sanitizeEmailHtml(dirty, { allowRemoteImages: false });
  assert.doesNotMatch(safe, /<script|<iframe|<svg|<style/i);
  assert.doesNotMatch(safe, /onclick|onload|onerror/i);
  assert.doesNotMatch(safe, /javascript:/i);
  assert.doesNotMatch(safe, /tracker\.evil\/pixel\.png/i);
  assert.match(safe, /https:\/\/example\.com\/verify/);
  assert.match(safe, /Halo/);

  const srcDoc = buildSandboxedEmailSrcDoc(safe, { isDark: true });
  assert.match(srcDoc, /default-src 'none'/i);
  assert.match(srcDoc, /Halo/);
});

test('decodeMimeWords & parseRawMimeEmail decode multipart base64 + QP + UTF-8 and skip attachments', () => {
  assert.equal(decodeMimeWords('=?UTF-8?B?S29kZSBPVFAgTWFuaWZlc3R1ZGlv?='), 'Kode OTP Manifestudio');

  const rawMime = [
    'From: "Tim Keamanan" <no-reply@example.com>',
    'To: budi@myrantau.my.id',
    'Subject: =?UTF-8?B?S29kZSBWZXJpZmlrYXNp?=',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="BOUND"',
    '',
    '--BOUND',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Kode OTP Anda adalah 618204=20',
    'Berlaku 5 menit.',
    '--BOUND',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('<p>Kode OTP: <b>618204</b></p><script>evil()</script>').toString('base64'),
    '--BOUND',
    'Content-Type: application/pdf; name="secret.pdf"',
    'Content-Disposition: attachment; filename="secret.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('%PDF-1.4 fake').toString('base64'),
    '--BOUND--',
  ].join('\r\n');

  const parsed = parseRawMimeEmail(rawMime);
  assert.equal(parsed.fromAddr, 'no-reply@example.com');
  assert.equal(parsed.fromName, 'Tim Keamanan');
  assert.equal(parsed.subject, 'Kode Verifikasi');
  assert.match(parsed.textBody, /618204/);
  assert.doesNotMatch(parsed.textBody, /%PDF-1\.4/);
  assert.doesNotMatch(parsed.htmlBodySafe, /<script/i);
  assert.equal(parsed.otpCode, '618204');
});

test('handleTempMailRequest & ingestIncomingEmail enforce DB binding, public shared inbox join, CSRF, rate limit, and 14-day purge', async () => {
  resetTempMailSchemaFlag();
  const baseUrl = 'https://manifestudio.my.id/api/tempmail';
  const nowSec = 1767000000;

  // 1) Unbound DB returns clear dbBound: false
  const unboundRes = await handleTempMailRequest(new Request(`${baseUrl}?action=config`), {}, { nowSec });
  const unboundJson = await unboundRes.json();
  assert.equal(unboundJson.dbBound, false);
  assert.equal(unboundJson.domain, 'myrantau.my.id');
  assert.equal(unboundJson.retentionDays, 14);

  const db = createFakeD1();
  const env = { TEMPMAIL_DB: db, TEMPMAIL_DOMAIN: 'myrantau.my.id' };

  // 2) Missing CSRF header rejected (403)
  const badCsrfRes = await handleTempMailRequest(
    new Request(`${baseUrl}?action=create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ prefix: 'budi.test' }),
    }),
    env,
    { nowSec }
  );
  assert.equal(badCsrfRes.status, 403);

  // 3) Create custom prefix inbox -> sets HttpOnly SameSite=Lax cookie
  const createRes = await handleTempMailRequest(
    new Request(`${baseUrl}?action=create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://manifestudio.my.id',
        'X-Requested-With': 'Manifestudio-TempMail',
        'CF-Connecting-IP': '103.10.10.1',
      },
      body: JSON.stringify({ prefix: 'Budi.Test' }),
    }),
    env,
    { nowSec }
  );
  assert.equal(createRes.status, 200);
  const setCookie = createRes.headers.get('Set-Cookie') || '';
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  const cookieHeader = cookiePairFromSetCookie(setCookie);
  const createJson = await createRes.json();
  assert.equal(createJson.inbox.address, 'budi.test@myrantau.my.id');
  assert.equal(createJson.inbox.expiresAt, nowSec + TEMPMAIL_CONSTANTS.retentionSec);

  // 4) Another browser session opening the same public inbox succeeds (shared mode for account sharing!)
  const laterNowSec = nowSec + 3600;
  const joinRes = await handleTempMailRequest(
    new Request(`${baseUrl}?action=create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://manifestudio.my.id',
        'X-Requested-With': 'Manifestudio-TempMail',
        'CF-Connecting-IP': '103.10.10.2',
      },
      body: JSON.stringify({ prefix: 'budi.test' }),
    }),
    env,
    { nowSec: laterNowSec }
  );
  assert.equal(joinRes.status, 200);
  const joinJson = await joinRes.json();
  assert.equal(joinJson.reused, true);
  assert.equal(joinJson.shared, true);
  assert.equal(joinJson.inbox.address, 'budi.test@myrantau.my.id');
  assert.equal(joinJson.inbox.expiresAt, laterNowSec + TEMPMAIL_CONSTANTS.retentionSec);
  assert.equal(db.inboxes.get('budi.test@myrantau.my.id').expires_at, laterNowSec + TEMPMAIL_CONSTANTS.retentionSec);

  // 5) Email ingestion drops unregistered address & stores registered address
  const dropResult = await ingestIncomingEmail(db, {
    recipient: 'nobody@myrantau.my.id',
    rawEmail: 'From: a@b.com\r\nSubject: Spam\r\n\r\nHi',
    nowSec,
  });
  assert.equal(dropResult.stored, false);
  assert.equal(dropResult.reason, 'inbox_not_registered');

  const storeResult = await ingestIncomingEmail(db, {
    recipient: 'budi.test@myrantau.my.id',
    rawEmail: 'From: Auth <otp@service.test>\r\nSubject: Kode Verifikasi 904211\r\nContent-Type: text/plain\r\n\r\nKode OTP Anda: 904211',
    nowSec,
  });
  assert.equal(storeResult.stored, true);
  assert.equal(storeResult.hasOtp, true);

  // 6) Reading messages works for ANY user without cookie (public shared inbox)
  const publicMsgRes = await handleTempMailRequest(
    new Request(`${baseUrl}?action=messages&address=budi.test@myrantau.my.id`),
    env,
    { nowSec }
  );
  assert.equal(publicMsgRes.status, 200);
  const publicMsgJson = await publicMsgRes.json();
  assert.equal(publicMsgJson.messages.length, 1);
  assert.equal(publicMsgJson.messages[0].otpCode, '904211');

  // 7) Original session also reads message & OTP code cleanly
  const authMsgRes = await handleTempMailRequest(
    new Request(`${baseUrl}?action=messages&address=budi.test@myrantau.my.id`, {
      headers: { Cookie: cookieHeader },
    }),
    env,
    { nowSec }
  );
  assert.equal(authMsgRes.status, 200);
  const authMsgJson = await authMsgRes.json();
  assert.equal(authMsgJson.messages.length, 1);
  assert.equal(authMsgJson.messages[0].otpCode, '904211');
  assert.equal(authMsgJson.otpCount, 1);

  // 8) Owner deletes message
  const delRes = await handleTempMailRequest(
    new Request(`${baseUrl}?action=delete-message`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://manifestudio.my.id',
        'X-Requested-With': 'Manifestudio-TempMail',
        Cookie: cookieHeader,
      },
      body: JSON.stringify({
        address: 'budi.test@myrantau.my.id',
        messageId: authMsgJson.messages[0].id,
      }),
    }),
    env,
    { nowSec }
  );
  assert.equal(delRes.status, 200);
  assert.equal(db.messages.size, 0);

  // 9) Extended inbox survives original expiry and purges past extended 14-day retention
  await ingestIncomingEmail(db, {
    recipient: 'budi.test@myrantau.my.id',
    rawEmail: 'From: a@b.com\r\nSubject: Old\r\n\r\nOld msg',
    nowSec,
  });
  await purgeExpiredTempMail(db, nowSec + TEMPMAIL_CONSTANTS.retentionSec + 10);
  assert.equal(db.inboxes.size, 1);
  assert.equal(db.messages.size, 0);
  await purgeExpiredTempMail(db, laterNowSec + TEMPMAIL_CONSTANTS.retentionSec + 10);
  assert.equal(db.inboxes.size, 0);
  assert.equal(db.messages.size, 0);

  // 10) Rate limit kicks in at 21st create/hour from same IP
  let lastStatus = 200;
  for (let i = 0; i < TEMPMAIL_CONSTANTS.createLimitPerHour + 1; i++) {
    const r = await handleTempMailRequest(
      new Request(`${baseUrl}?action=create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://manifestudio.my.id',
          'X-Requested-With': 'Manifestudio-TempMail',
          'CF-Connecting-IP': '103.99.99.99',
        },
        body: JSON.stringify({ prefix: `user.rl.${i}` }),
      }),
      env,
      { nowSec }
    );
    lastStatus = r.status;
  }
  assert.equal(lastStatus, 429);
});

test('Temp Mail supports multi-domain allowlist (myrantau.my.id + hoyongmamsangu.cv) and rejects spoofed domains', async () => {
  resetTempMailSchemaFlag();
  assert.deepEqual(parseAllowedDomains(''), ['myrantau.my.id', 'hoyongmamsangu.cv']);
  assert.deepEqual(parseAllowedDomains('hoyongmamsangu.cv, myrantau.my.id, hoyongmamsangu.cv, bad domain!'), [
    'hoyongmamsangu.cv',
    'myrantau.my.id',
  ]);
  assert.deepEqual(parseAllowedDomains('', 'myrantau.my.id'), ['myrantau.my.id', 'hoyongmamsangu.cv']);
  assert.equal(extractDomainFromAddress('Akun@HoyongMamSangu.cv'), 'hoyongmamsangu.cv');
  assert.equal(
    isValidTempMailAddress('netflix.vip@hoyongmamsangu.cv', ['myrantau.my.id', 'hoyongmamsangu.cv']),
    true
  );
  assert.equal(
    isValidTempMailAddress('netflix.vip@evil.example', ['myrantau.my.id', 'hoyongmamsangu.cv']),
    false
  );

  const baseUrl = 'https://manifestudio.my.id/api/tempmail';
  const nowSec = 1767050000;
  const db = createFakeD1();
  const env = { TEMPMAIL_DB: db, TEMPMAIL_DOMAIN: 'myrantau.my.id' };

  // Config returns both domains
  const cfgRes = await handleTempMailRequest(new Request(`${baseUrl}?action=config`), env, { nowSec });
  const cfgJson = await cfgRes.json();
  assert.deepEqual(cfgJson.domains, ['myrantau.my.id', 'hoyongmamsangu.cv']);

  // Unsupported domain rejected (400)
  const badDomRes = await handleTempMailRequest(
    new Request(`${baseUrl}?action=create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://manifestudio.my.id',
        'X-Requested-With': 'Manifestudio-TempMail',
        'CF-Connecting-IP': '103.50.50.1',
      },
      body: JSON.stringify({ prefix: 'akun.satu', domain: 'spoof.evil' }),
    }),
    env,
    { nowSec }
  );
  assert.equal(badDomRes.status, 400);

  // Create inbox on hoyongmamsangu.cv
  const createRes = await handleTempMailRequest(
    new Request(`${baseUrl}?action=create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://manifestudio.my.id',
        'X-Requested-With': 'Manifestudio-TempMail',
        'CF-Connecting-IP': '103.50.50.2',
      },
      body: JSON.stringify({ prefix: 'netflix.vip', domain: 'hoyongmamsangu.cv' }),
    }),
    env,
    { nowSec }
  );
  assert.equal(createRes.status, 200);
  const createJson = await createRes.json();
  assert.equal(createJson.inbox.address, 'netflix.vip@hoyongmamsangu.cv');

  // Ingest email arriving at @hoyongmamsangu.cv
  const ingested = await ingestIncomingEmail(db, {
    recipient: 'netflix.vip@hoyongmamsangu.cv',
    rawEmail: 'From: Netflix <info@account.netflix.com>\r\nSubject: Kode Masuk 774219\r\nContent-Type: text/plain\r\n\r\nKode verifikasi Anda: 774219',
    domains: ['myrantau.my.id', 'hoyongmamsangu.cv'],
    nowSec,
  });
  assert.equal(ingested.stored, true);
  assert.equal(ingested.hasOtp, true);

  // Read messages on @hoyongmamsangu.cv
  const msgRes = await handleTempMailRequest(
    new Request(`${baseUrl}?action=messages&address=netflix.vip@hoyongmamsangu.cv`),
    env,
    { nowSec }
  );
  assert.equal(msgRes.status, 200);
  const msgJson = await msgRes.json();
  assert.equal(msgJson.messages.length, 1);
  assert.equal(msgJson.messages[0].otpCode, '774219');

  // Delete message on @hoyongmamsangu.cv
  const delRes = await handleTempMailRequest(
    new Request(`${baseUrl}?action=delete-message`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://manifestudio.my.id',
        'X-Requested-With': 'Manifestudio-TempMail',
      },
      body: JSON.stringify({
        address: 'netflix.vip@hoyongmamsangu.cv',
        messageId: msgJson.messages[0].id,
      }),
    }),
    env,
    { nowSec }
  );
  assert.equal(delRes.status, 200);
  assert.equal(db.messages.size, 0);
});

