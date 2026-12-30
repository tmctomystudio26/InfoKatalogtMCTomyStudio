// .repos/InfoKatalogtMCTomyStudio/js/tempmail-logic.js
var TEMPMAIL_CONSTANTS = Object.freeze({
  defaultDomain: "myrantau.my.id",
  defaultDomains: Object.freeze(["myrantau.my.id", "hoyongmamsangu.cv"]),
  retentionDays: 14,
  retentionSec: 14 * 24 * 3600,
  // 1,209,600 seconds
  minPrefixLen: 3,
  maxPrefixLen: 32,
  maxSavedInboxes: 5,
  maxMessageBytes: 512 * 1024,
  // 512 KB raw ceiling per incoming email
  maxTextBodyChars: 12e4,
  maxHtmlBodyChars: 18e4,
  maxSubjectChars: 240,
  maxMessagesPerInbox: 80,
  createLimitPerHour: 20,
  cookieName: "ms_tempmail_session",
  csrfHeaderName: "X-Requested-With",
  csrfHeaderValue: "Manifestudio-TempMail",
  reservedPrefixes: Object.freeze([
    "admin",
    "administrator",
    "root",
    "system",
    "support",
    "help",
    "info",
    "postmaster",
    "hostmaster",
    "webmaster",
    "abuse",
    "security",
    "noreply",
    "no-reply",
    "mailer-daemon",
    "billing",
    "finance",
    "payment",
    "legal",
    "privacy",
    "official",
    "owner",
    "contact",
    "sales",
    "cs",
    "dmarc",
    "bounce",
    "verify",
    "auth",
    "rootmail"
  ])
});
var RESERVED_SET = new Set(TEMPMAIL_CONSTANTS.reservedPrefixes);
function escapeHtml(str = "") {
  return String(str ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
function normalizeDomain(raw = "") {
  const clean = String(raw || TEMPMAIL_CONSTANTS.defaultDomain).trim().toLowerCase().replace(/^@+/, "").replace(/\.+$/, "");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(clean)) {
    return TEMPMAIL_CONSTANTS.defaultDomain;
  }
  return clean;
}
function isValidDomainName(raw = "") {
  const clean = String(raw || "").trim().toLowerCase().replace(/^@+/, "").replace(/\.+$/, "");
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(clean);
}
function parseAllowedDomains(rawList = "", fallbackSingle = "") {
  const tokens = [];
  const pushValid = (val) => {
    const clean = String(val || "").trim().toLowerCase().replace(/^@+/, "").replace(/\.+$/, "");
    if (isValidDomainName(clean) && !tokens.includes(clean)) {
      tokens.push(clean);
    }
  };
  if (Array.isArray(rawList)) {
    for (const item of rawList) pushValid(item);
  } else if (typeof rawList === "string" && rawList.trim()) {
    for (const part of rawList.split(/[,\s;]+/)) pushValid(part);
  }
  if (tokens.length === 0) {
    if (fallbackSingle) pushValid(fallbackSingle);
    for (const d of TEMPMAIL_CONSTANTS.defaultDomains) pushValid(d);
  }
  return tokens;
}
function validateCustomPrefix(raw = "") {
  const cleaned = String(raw || "").trim().toLowerCase();
  if (!cleaned) {
    return { ok: false, error: "Masukkan nama email sebelum @ terlebih dahulu." };
  }
  if (cleaned.includes("@")) {
    return { ok: false, error: "Cukup masukkan nama sebelum tanda @ saja." };
  }
  if (cleaned.length < TEMPMAIL_CONSTANTS.minPrefixLen) {
    return {
      ok: false,
      error: `Nama email minimal ${TEMPMAIL_CONSTANTS.minPrefixLen} karakter.`
    };
  }
  if (cleaned.length > TEMPMAIL_CONSTANTS.maxPrefixLen) {
    return {
      ok: false,
      error: `Nama email maksimal ${TEMPMAIL_CONSTANTS.maxPrefixLen} karakter.`
    };
  }
  if (!/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/.test(cleaned)) {
    return {
      ok: false,
      error: "Gunakan huruf kecil, angka, titik (.), strip (-), atau garis bawah (_) tanpa simbol di awal/akhir."
    };
  }
  if (/\.{2,}|-{2,}|_{2,}/.test(cleaned)) {
    return {
      ok: false,
      error: 'Hindari tanda baca berurutan seperti ".." atau "--".'
    };
  }
  if (RESERVED_SET.has(cleaned)) {
    return {
      ok: false,
      error: `Nama "${cleaned}" dicadangkan sistem. Silakan pilih nama lain (contoh: ${cleaned}24).`
    };
  }
  return { ok: true, prefix: cleaned };
}
function isValidTempMailAddress(address = "", expectedDomainOrList = TEMPMAIL_CONSTANTS.defaultDomain) {
  const clean = String(address || "").trim().toLowerCase();
  const atIdx = clean.indexOf("@");
  if (atIdx <= 0 || clean.indexOf("@", atIdx + 1) >= 0) return false;
  const prefix = clean.slice(0, atIdx);
  const addrDomain = clean.slice(atIdx + 1);
  if (Array.isArray(expectedDomainOrList)) {
    const allowed = expectedDomainOrList.map((d) => normalizeDomain(d));
    if (!allowed.includes(addrDomain)) return false;
  } else {
    const domain = normalizeDomain(expectedDomainOrList);
    if (addrDomain !== domain) return false;
  }
  return validateCustomPrefix(prefix).ok;
}
function extractOtpCode(subject = "", textBody = "") {
  const cleanSub = String(subject || "").replace(/\s+/g, " ").trim();
  const cleanBody = String(textBody || "").replace(/https?:\/\/\S+/gi, " ").replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, " ").replace(/\s+/g, " ").trim();
  const combined = `${cleanSub}
${cleanBody.slice(0, 4e3)}`;
  const normalizeCandidate = (raw = "") => String(raw).replace(/[\s-]/g, "").toUpperCase();
  const isReasonableOtp = (code, rawMatch = "") => {
    if (!code || code.length < 4 || code.length > 8) return false;
    if (/^\d{4}$/.test(code)) {
      const yr = Number(code);
      if (yr >= 1990 && yr <= 2099) return false;
    }
    if (/^[A-F]{4,8}$/i.test(code)) return false;
    if (!/\d/.test(code)) return false;
    if (/^(?:RP|IDR|USD|EUR)\s*/i.test(rawMatch)) return false;
    return true;
  };
  const keywordPatterns = [
    /(?:kode\s*(?:otp|verifikasi|keamanan|akses|masuk|konfirmasi|validasi|aktivasi)|otp\s*(?:code)?|verification\s*code|security\s*code|login\s*code|one[\s-]?time\s*(?:password|passcode|code)|confirmation\s*code|auth(?:entication)?\s*code|passcode|2fa\s*code|pin\s*code|your\s*code|is\s*your\s*code|use\s*code|enter\s*code|kode\s*anda|kode\s*rahasia)(?:\s+(?:is|adalah|yaitu|merupakan|anda|kamu|untuk|masuk|login|ini|terbaru|berikut))*\s*(?::|=|-|\s){0,12}([0-9]{3}[\s-][0-9]{3}|[0-9]{4}[\s-][0-9]{4}|[0-9]{4,8}|(?=[A-Z0-9]*\d)[A-Z0-9]{5,8})\b/gi,
    /\b([0-9]{3}[\s-][0-9]{3}|[0-9]{4,8})\b\s*(?:is|adalah|merupakan)\s*(?:your|kode|the)\s*(?:otp|verifikasi|verification|security|login|one[\s-]?time|confirmation|code)/gi
  ];
  for (const re of keywordPatterns) {
    let m;
    while ((m = re.exec(combined)) !== null) {
      const rawCode = String(m[1] || "").trim();
      const norm = normalizeCandidate(rawCode);
      if (isReasonableOtp(norm, rawCode)) {
        return rawCode.includes("-") ? rawCode.replace(/\s+/g, "") : norm;
      }
    }
  }
  const subRe = /(?:^|[\s:([{-])([0-9]{3}-[0-9]{3}|[0-9]{4,8})(?=$|[\s.,:;!)\]}])/g;
  let sm;
  while ((sm = subRe.exec(cleanSub)) !== null) {
    const rawCode = String(sm[1] || "").trim();
    const norm = normalizeCandidate(rawCode);
    const before = cleanSub.slice(Math.max(0, sm.index - 6), sm.index + 1);
    if (/(?:rp|idr|\$|€|£|#)\s*$/i.test(before)) continue;
    if (isReasonableOtp(norm, rawCode)) {
      return rawCode;
    }
  }
  const lineMatch = String(textBody || "").match(/^\s*([0-9]{3}-[0-9]{3}|[0-9]{4,8})\s*$/m);
  if (lineMatch) {
    const rawCode = lineMatch[1].trim();
    const norm = normalizeCandidate(rawCode);
    if (isReasonableOtp(norm, rawCode)) return rawCode;
  }
  return "";
}
function sanitizeEmailHtml(rawHtml = "", { allowRemoteImages = false } = {}) {
  let html = String(rawHtml || "");
  if (!html.trim()) return "";
  if (html.length > TEMPMAIL_CONSTANTS.maxHtmlBodyChars) {
    html = html.slice(0, TEMPMAIL_CONSTANTS.maxHtmlBodyChars);
  }
  html = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<\s*(script|style|iframe|frame|frameset|object|embed|applet|svg|math|base|link|meta|form|input|button|select|textarea|noscript|template)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "").replace(/<\s*(script|style|iframe|frame|frameset|object|embed|applet|svg|math|base|link|meta|form|input|button|select|textarea|noscript|template)\b[^>]*\/?\s*>/gi, "");
  html = html.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "").replace(/\s+(?:srcdoc|formaction|xlink:href)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  html = html.replace(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (_m, d, s) => {
    const css = String(d ?? s ?? "").replace(/expression\s*\([^)]*\)/gi, "").replace(/url\s*\([^)]*\)/gi, "").replace(/-moz-binding\s*:[^;]*/gi, "").replace(/behavior\s*:[^;]*/gi, "").replace(/javascript\s*:[^;]*/gi, "").trim();
    return css ? ` style="${escapeHtml(css)}"` : "";
  });
  html = html.replace(/\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (_m, d, s, u) => {
    const rawUrl = String(d ?? s ?? u ?? "").trim();
    const lower = rawUrl.replace(/[\x00-\x20]/g, "").toLowerCase();
    if (lower.startsWith("https://") || lower.startsWith("http://") || lower.startsWith("mailto:") || lower.startsWith("#")) {
      return ` href="${escapeHtml(rawUrl)}" target="_blank" rel="noopener noreferrer nofollow"`;
    }
    return ' href="#"';
  });
  html = html.replace(/<img\b([^>]*?)>/gi, (_m, attrs) => {
    const srcMatch = String(attrs || "").match(/\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const altMatch = String(attrs || "").match(/\salt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const alt = altMatch ? escapeHtml(String(altMatch[1] ?? altMatch[2] ?? "").slice(0, 80)) : "gambar";
    const rawSrc = srcMatch ? String(srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? "").trim() : "";
    const lower = rawSrc.replace(/[\x00-\x20]/g, "").toLowerCase();
    if (allowRemoteImages && (lower.startsWith("https://") || lower.startsWith("http://"))) {
      return `<img src="${escapeHtml(rawSrc)}" alt="${alt}" referrerpolicy="no-referrer" loading="lazy" style="max-width:100%;height:auto;" />`;
    }
    return `<span style="display:inline-block;padding:2px 6px;border:1px dashed #94a3b8;border-radius:4px;font-size:11px;color:#64748b;">[Gambar luar diblokir: ${alt}]</span>`;
  });
  return html.trim();
}
function htmlToPlainText(html = "") {
  return String(html || "").replace(/<\s*(script|style|head|title)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "").replace(/<\s*br\s*\/?\s*>/gi, "\n").replace(/<\s*\/?\s*(?:p|div|tr|li|h[1-6]|blockquote)\b[^>]*>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;/gi, "'").replace(/&#(\d+);/g, (_m, n) => {
    const code = Number(n);
    return Number.isFinite(code) && code > 0 && code < 1114112 ? String.fromCodePoint(code) : "";
  }).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
function decodeBase64ToUtf8(b64 = "", charset = "utf-8") {
  const clean = String(b64 || "").replace(/[^A-Za-z0-9+/=]/g, "");
  if (!clean) return "";
  try {
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const dec = new TextDecoder(charset === "latin1" ? "iso-8859-1" : charset, { fatal: false });
    return dec.decode(bytes);
  } catch {
    try {
      const bin = atob(clean);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch {
      return "";
    }
  }
}
function decodeQuotedPrintable(input = "", charset = "utf-8") {
  const unfolded = String(input || "").replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    if (unfolded[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const chCode = unfolded.charCodeAt(i);
      if (chCode <= 255) {
        bytes.push(chCode);
      } else {
        const enc = new TextEncoder().encode(unfolded[i]);
        for (const b of enc) bytes.push(b);
      }
    }
  }
  try {
    return new TextDecoder(charset === "latin1" ? "iso-8859-1" : charset, { fatal: false }).decode(
      new Uint8Array(bytes)
    );
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes));
  }
}
function decodeMimeWords(value = "") {
  return String(value || "").replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_m, charset, enc, text) => {
    const cs = String(charset || "utf-8").trim().toLowerCase();
    if (String(enc).toUpperCase() === "B") {
      return decodeBase64ToUtf8(text, cs);
    }
    return decodeQuotedPrintable(text.replaceAll("_", " "), cs);
  });
}
function parseHeadersBlock(rawHeaders = "") {
  const unfolded = String(rawHeaders || "").replace(/\r?\n[ \t]+/g, " ");
  const map = /* @__PURE__ */ new Map();
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (!map.has(key)) map.set(key, val);
  }
  return map;
}
function extractHeaderParam(headerVal = "", paramName = "") {
  const re = new RegExp(`(?:;|^)\\s*${paramName}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i");
  const m = String(headerVal || "").match(re);
  return m ? String(m[1] ?? m[2] ?? "").trim() : "";
}
function decodeBodyByEncoding(body = "", encoding = "", charset = "utf-8") {
  const enc = String(encoding || "").trim().toLowerCase();
  if (enc === "base64") return decodeBase64ToUtf8(body, charset);
  if (enc === "quoted-printable") return decodeQuotedPrintable(body, charset);
  return String(body || "");
}
function parseAddressDisplay(raw = "") {
  const decoded = decodeMimeWords(raw).trim();
  const angle = decoded.match(/^(.*?)<([^>]+)>/);
  if (angle) {
    return {
      name: angle[1].trim().replace(/^["']|["']$/g, "").slice(0, 120),
      addr: angle[2].trim().toLowerCase().slice(0, 160)
    };
  }
  return { name: "", addr: decoded.toLowerCase().slice(0, 160) };
}
function walkMimeEntity(rawEntity = "", out = { text: [], html: [] }, depth = 0) {
  if (depth > 6) return;
  const splitMatch = String(rawEntity || "").match(/\r?\n\r?\n/);
  if (!splitMatch) {
    if (depth === 0 && rawEntity.trim()) out.text.push(rawEntity.trim());
    return;
  }
  const sepIdx = splitMatch.index;
  const headerPart = rawEntity.slice(0, sepIdx);
  const bodyPart = rawEntity.slice(sepIdx + splitMatch[0].length);
  const headers = parseHeadersBlock(headerPart);
  const contentType = headers.get("content-type") || "text/plain; charset=utf-8";
  const disposition = (headers.get("content-disposition") || "").toLowerCase();
  if (disposition.startsWith("attachment")) return;
  const encoding = headers.get("content-transfer-encoding") || "7bit";
  const lowerCt = contentType.toLowerCase();
  if (lowerCt.includes("multipart/")) {
    const boundary = extractHeaderParam(contentType, "boundary");
    if (!boundary) return;
    const escapedBoundary = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const parts = bodyPart.split(new RegExp(`--${escapedBoundary}(?:--)?\\r?\\n?`));
    for (let i = 1; i < parts.length; i += 1) {
      const part = parts[i].trim();
      if (!part || part === "--") continue;
      walkMimeEntity(part, out, depth + 1);
    }
    return;
  }
  const charset = (extractHeaderParam(contentType, "charset") || "utf-8").toLowerCase();
  const decoded = decodeBodyByEncoding(bodyPart, encoding, charset).trim();
  if (!decoded) return;
  if (lowerCt.includes("text/html")) {
    out.html.push(decoded);
  } else if (lowerCt.includes("text/plain") || !lowerCt.includes("/")) {
    out.text.push(decoded);
  }
}
function parseRawMimeEmail(rawInput = "") {
  const limited = String(rawInput || "").slice(0, TEMPMAIL_CONSTANTS.maxMessageBytes);
  const splitMatch = limited.match(/\r?\n\r?\n/);
  const headers = splitMatch ? parseHeadersBlock(limited.slice(0, splitMatch.index)) : /* @__PURE__ */ new Map();
  const fromParsed = parseAddressDisplay(headers.get("from") || "");
  const toParsed = parseAddressDisplay(headers.get("to") || "");
  const subject = decodeMimeWords(headers.get("subject") || "").replace(/[\r\n]+/g, " ").trim().slice(0, TEMPMAIL_CONSTANTS.maxSubjectChars);
  const collected = { text: [], html: [] };
  walkMimeEntity(limited, collected, 0);
  const rawHtml = collected.html.join("\n\n").slice(0, TEMPMAIL_CONSTANTS.maxHtmlBodyChars);
  const safeHtml = sanitizeEmailHtml(rawHtml, { allowRemoteImages: false });
  const rawText = (collected.text.join("\n\n") || (rawHtml ? htmlToPlainText(rawHtml) : "")).trim().slice(0, TEMPMAIL_CONSTANTS.maxTextBodyChars);
  const otpCode = extractOtpCode(subject, rawText);
  return {
    fromAddr: fromParsed.addr,
    fromName: fromParsed.name,
    toAddr: toParsed.addr,
    subject: subject || "(Tanpa Subjek)",
    textBody: rawText,
    htmlBodySafe: safeHtml,
    otpCode,
    sizeBytes: limited.length
  };
}

// .repos/InfoKatalogtMCTomyStudio/functions/_lib/tempmail-core.js
var encoder = new TextEncoder();
var decoder = new TextDecoder();
var schemaBootstrapped = false;
function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}
function randomHex(byteLen = 24) {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}
async function ensureTempMailSchema(db) {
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
    `CREATE INDEX IF NOT EXISTS idx_tm_rate_limits_expires_at ON tm_rate_limits (expires_at)`
  ];
  for (const sql of statements) {
    await db.prepare(sql).run();
  }
  schemaBootstrapped = true;
}
async function purgeExpiredTempMail(db, nowSec = Math.floor(Date.now() / 1e3)) {
  if (!db) return { ok: false };
  await ensureTempMailSchema(db);
  await db.prepare("DELETE FROM tm_messages WHERE expires_at <= ?").bind(nowSec).run();
  await db.prepare("DELETE FROM tm_inboxes WHERE expires_at <= ?").bind(nowSec).run();
  await db.prepare("DELETE FROM tm_rate_limits WHERE expires_at <= ?").bind(nowSec).run();
  return { ok: true, purgedAt: nowSec };
}
async function ingestIncomingEmail(db, { recipient, rawEmail, domain = "", domains = null, nowSec = Math.floor(Date.now() / 1e3) }) {
  if (!db) return { stored: false, reason: "db_unbound" };
  await ensureTempMailSchema(db);
  const allowedDomains = Array.isArray(domains) && domains.length > 0 ? parseAllowedDomains(domains) : parseAllowedDomains("", domain);
  const cleanTo = String(recipient || "").trim().toLowerCase();
  if (!isValidTempMailAddress(cleanTo, allowedDomains)) {
    return { stored: false, reason: "invalid_recipient" };
  }
  const inbox = await db.prepare("SELECT address, expires_at FROM tm_inboxes WHERE address = ?").bind(cleanTo).first();
  if (!inbox || Number(inbox.expires_at || 0) <= nowSec) {
    return { stored: false, reason: "inbox_not_registered" };
  }
  const countRow = await db.prepare("SELECT COUNT(*) AS cnt FROM tm_messages WHERE address = ? AND expires_at > ?").bind(cleanTo, nowSec).first();
  if (Number(countRow?.cnt || 0) >= TEMPMAIL_CONSTANTS.maxMessagesPerInbox) {
    await db.prepare(
      `DELETE FROM tm_messages WHERE id IN (
          SELECT id FROM tm_messages WHERE address = ? ORDER BY received_at ASC LIMIT 1
        )`
    ).bind(cleanTo).run();
  }
  const parsed = parseRawMimeEmail(rawEmail);
  const safeHtml = sanitizeEmailHtml(parsed.htmlBodySafe, { allowRemoteImages: false });
  const otpCode = parsed.otpCode || extractOtpCode(parsed.subject, parsed.textBody);
  const msgId = `tm_${nowSec}_${randomHex(8)}`;
  const expiresAt = nowSec + TEMPMAIL_CONSTANTS.retentionSec;
  await db.prepare(
    `INSERT INTO tm_messages (
        id, address, from_addr, from_name, to_addr, subject, text_body, html_body_safe, otp_code, size_bytes, received_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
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
  ).run();
  return {
    stored: true,
    id: msgId,
    address: cleanTo,
    hasOtp: Boolean(otpCode),
    expiresAt
  };
}

// .repos/InfoKatalogtMCTomyStudio/workers/manifestudio-tempmail-worker.js
async function readStreamToText(stream, maxBytes = TEMPMAIL_CONSTANTS.maxMessageBytes) {
  if (!stream || typeof stream.getReader !== "function") return "";
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.slice(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {
        });
        break;
      }
    }
  } finally {
    reader.releaseLock?.();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    combined.set(ch, offset);
    offset += ch.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}
var manifestudio_tempmail_worker_default = {
  async email(message, env, ctx) {
    const recipient = String(message?.to || "").trim().toLowerCase();
    const db = env?.TEMPMAIL_DB;
    if (!db) {
      console.error("[tempmail] TEMPMAIL_DB binding missing for recipient:", recipient);
      return;
    }
    const domains = parseAllowedDomains(env?.TEMPMAIL_DOMAINS || "", env?.TEMPMAIL_DOMAIN || "");
    try {
      const rawEmail = await readStreamToText(message?.raw, TEMPMAIL_CONSTANTS.maxMessageBytes);
      const res = await ingestIncomingEmail(db, { recipient, rawEmail, domains });
      console.log("[tempmail] email processed:", JSON.stringify({ recipient, domains, rawLen: rawEmail.length, ...res }));
    } catch (err) {
      console.error("[tempmail] email failed:", recipient, err?.message || String(err));
      throw err;
    }
    void ctx;
  },
  async scheduled(_event, env, ctx) {
    const db = env?.TEMPMAIL_DB;
    if (!db) {
      console.error("[tempmail] scheduled purge skipped: TEMPMAIL_DB missing");
      return;
    }
    const task = purgeExpiredTempMail(db).then((res) => console.log("[tempmail] purge done:", JSON.stringify(res))).catch((err) => console.error("[tempmail] purge failed:", err?.message || String(err)));
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },
  async fetch(_request, env) {
    const domains = parseAllowedDomains(env?.TEMPMAIL_DOMAINS || "", env?.TEMPMAIL_DOMAIN || "");
    return new Response(
      JSON.stringify({ ok: true, service: "manifestudio-tempmail-worker", mode: "receive-only", domains }),
      {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" }
      }
    );
  }
};
export {
  manifestudio_tempmail_worker_default as default
};
