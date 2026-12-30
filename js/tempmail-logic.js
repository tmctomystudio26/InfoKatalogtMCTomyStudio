/**
 * Manifestudio Temp Mail — Pure Shared Logic (Client, Edge API, Email Worker & Tests)
 *
 * Domains: myrantau.my.id, hoyongmamsangu.cv (configurable via TEMPMAIL_DOMAINS env var)
 * Retention: 14 days (2 weeks = 1,209,600 seconds)
 */

export const TEMPMAIL_CONSTANTS = Object.freeze({
  defaultDomain: 'myrantau.my.id',
  defaultDomains: Object.freeze(['myrantau.my.id', 'hoyongmamsangu.cv']),
  retentionDays: 14,
  retentionSec: 14 * 24 * 3600, // 1,209,600 seconds
  minPrefixLen: 3,
  maxPrefixLen: 32,
  maxSavedInboxes: 5,
  maxMessageBytes: 512 * 1024, // 512 KB raw ceiling per incoming email
  maxTextBodyChars: 120_000,
  maxHtmlBodyChars: 180_000,
  maxSubjectChars: 240,
  maxMessagesPerInbox: 80,
  createLimitPerHour: 20,
  cookieName: 'ms_tempmail_session',
  csrfHeaderName: 'X-Requested-With',
  csrfHeaderValue: 'Manifestudio-TempMail',
  reservedPrefixes: Object.freeze([
    'admin',
    'administrator',
    'root',
    'system',
    'support',
    'help',
    'info',
    'postmaster',
    'hostmaster',
    'webmaster',
    'abuse',
    'security',
    'noreply',
    'no-reply',
    'mailer-daemon',
    'billing',
    'finance',
    'payment',
    'legal',
    'privacy',
    'official',
    'owner',
    'contact',
    'sales',
    'cs',
    'dmarc',
    'bounce',
    'verify',
    'auth',
    'rootmail',
  ]),
});

const RESERVED_SET = new Set(TEMPMAIL_CONSTANTS.reservedPrefixes);

const RANDOM_WORDS = [
  'awan',
  'senja',
  'bintang',
  'laut',
  'hujan',
  'angin',
  'rimba',
  'surya',
  'fajar',
  'embun',
  'komet',
  'nebula',
  'orbit',
  'pelangi',
  'samudra',
  'mentari',
  'pantai',
  'gunung',
  'lembah',
  'danau',
  'nusa',
  'sagara',
  'kirana',
  'cahaya',
];

export function escapeHtml(str = '') {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function normalizeDomain(raw = '') {
  const clean = String(raw || TEMPMAIL_CONSTANTS.defaultDomain)
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/\.+$/, '');
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(clean)) {
    return TEMPMAIL_CONSTANTS.defaultDomain;
  }
  return clean;
}

export function isValidDomainName(raw = '') {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/\.+$/, '');
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(clean);
}

/**
 * Parse a comma/whitespace-separated domain list (or array) into a deduplicated,
 * validated allowlist. Falls back to TEMPMAIL_CONSTANTS.defaultDomains when empty.
 */
export function parseAllowedDomains(rawList = '', fallbackSingle = '') {
  const tokens = [];
  const pushValid = (val) => {
    const clean = String(val || '')
      .trim()
      .toLowerCase()
      .replace(/^@+/, '')
      .replace(/\.+$/, '');
    if (isValidDomainName(clean) && !tokens.includes(clean)) {
      tokens.push(clean);
    }
  };

  if (Array.isArray(rawList)) {
    for (const item of rawList) pushValid(item);
  } else if (typeof rawList === 'string' && rawList.trim()) {
    for (const part of rawList.split(/[,\s;]+/)) pushValid(part);
  }

  if (tokens.length === 0) {
    if (fallbackSingle) pushValid(fallbackSingle);
    for (const d of TEMPMAIL_CONSTANTS.defaultDomains) pushValid(d);
  }

  return tokens;
}

export function extractDomainFromAddress(address = '') {
  const clean = String(address || '').trim().toLowerCase();
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0 || clean.indexOf('@', atIdx + 1) >= 0) return '';
  return clean.slice(atIdx + 1);
}

export function normalizePrefixInput(raw = '') {
  const value = String(raw || '').trim().toLowerCase();
  const atIdx = value.indexOf('@');
  const local = atIdx >= 0 ? value.slice(0, atIdx) : value;
  return local.replace(/\s+/g, '').replace(/[^a-z0-9._-]/g, '');
}

export function validateCustomPrefix(raw = '') {
  const cleaned = String(raw || '').trim().toLowerCase();
  if (!cleaned) {
    return { ok: false, error: 'Masukkan nama email sebelum @ terlebih dahulu.' };
  }
  if (cleaned.includes('@')) {
    return { ok: false, error: 'Cukup masukkan nama sebelum tanda @ saja.' };
  }
  if (cleaned.length < TEMPMAIL_CONSTANTS.minPrefixLen) {
    return {
      ok: false,
      error: `Nama email minimal ${TEMPMAIL_CONSTANTS.minPrefixLen} karakter.`,
    };
  }
  if (cleaned.length > TEMPMAIL_CONSTANTS.maxPrefixLen) {
    return {
      ok: false,
      error: `Nama email maksimal ${TEMPMAIL_CONSTANTS.maxPrefixLen} karakter.`,
    };
  }
  if (!/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/.test(cleaned)) {
    return {
      ok: false,
      error: 'Gunakan huruf kecil, angka, titik (.), strip (-), atau garis bawah (_) tanpa simbol di awal/akhir.',
    };
  }
  if (/\.{2,}|-{2,}|_{2,}/.test(cleaned)) {
    return {
      ok: false,
      error: 'Hindari tanda baca berurutan seperti ".." atau "--".',
    };
  }
  if (RESERVED_SET.has(cleaned)) {
    return {
      ok: false,
      error: `Nama "${cleaned}" dicadangkan sistem. Silakan pilih nama lain (contoh: ${cleaned}24).`,
    };
  }
  return { ok: true, prefix: cleaned };
}

export function generateRandomPrefix(cryptoObj = globalThis.crypto) {
  const buf = new Uint32Array(2);
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(buf);
  } else {
    buf[0] = Math.floor(Math.random() * 0xffffffff);
    buf[1] = Math.floor(Math.random() * 0xffffffff);
  }
  const word = RANDOM_WORDS[buf[0] % RANDOM_WORDS.length];
  const digits = String(1000 + (buf[1] % 9000));
  return `${word}${digits}`;
}

export function isValidTempMailAddress(address = '', expectedDomainOrList = TEMPMAIL_CONSTANTS.defaultDomain) {
  const clean = String(address || '').trim().toLowerCase();
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0 || clean.indexOf('@', atIdx + 1) >= 0) return false;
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

export function formatEmailAddress(prefix, domain = TEMPMAIL_CONSTANTS.defaultDomain) {
  const check = validateCustomPrefix(prefix);
  if (!check.ok) return '';
  return `${check.prefix}@${normalizeDomain(domain)}`;
}

/**
 * Extract likely 4-8 character OTP / verification code from subject & plain body.
 * Filters out years (1990-2099), currency amounts, CSS hex colors, and long phone numbers.
 */
export function extractOtpCode(subject = '', textBody = '') {
  const cleanSub = String(subject || '').replace(/\s+/g, ' ').trim();
  const cleanBody = String(textBody || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const combined = `${cleanSub}\n${cleanBody.slice(0, 4000)}`;

  const normalizeCandidate = (raw = '') => String(raw).replace(/[\s-]/g, '').toUpperCase();
  const isReasonableOtp = (code, rawMatch = '') => {
    if (!code || code.length < 4 || code.length > 8) return false;
    if (/^\d{4}$/.test(code)) {
      const yr = Number(code);
      if (yr >= 1990 && yr <= 2099) return false;
    }
    if (/^[A-F]{4,8}$/i.test(code)) return false; // Skip plain words / hex fragments without digits
    if (!/\d/.test(code)) return false;
    if (/^(?:RP|IDR|USD|EUR)\s*/i.test(rawMatch)) return false;
    return true;
  };

  // Priority 1: Explicit OTP/verification keyword followed closely by code (digits or hyphenated digits)
  const keywordPatterns = [
    /(?:kode\s*(?:otp|verifikasi|keamanan|akses|masuk|konfirmasi|validasi|aktivasi)|otp\s*(?:code)?|verification\s*code|security\s*code|login\s*code|one[\s-]?time\s*(?:password|passcode|code)|confirmation\s*code|auth(?:entication)?\s*code|passcode|2fa\s*code|pin\s*code|your\s*code|is\s*your\s*code|use\s*code|enter\s*code|kode\s*anda|kode\s*rahasia)(?:\s+(?:is|adalah|yaitu|merupakan|anda|kamu|untuk|masuk|login|ini|terbaru|berikut))*\s*(?::|=|-|\s){0,12}([0-9]{3}[\s-][0-9]{3}|[0-9]{4}[\s-][0-9]{4}|[0-9]{4,8}|(?=[A-Z0-9]*\d)[A-Z0-9]{5,8})\b/gi,
    /\b([0-9]{3}[\s-][0-9]{3}|[0-9]{4,8})\b\s*(?:is|adalah|merupakan)\s*(?:your|kode|the)\s*(?:otp|verifikasi|verification|security|login|one[\s-]?time|confirmation|code)/gi,
  ];

  for (const re of keywordPatterns) {
    let m;
    while ((m = re.exec(combined)) !== null) {
      const rawCode = String(m[1] || '').trim();
      const norm = normalizeCandidate(rawCode);
      if (isReasonableOtp(norm, rawCode)) {
        return rawCode.includes('-') ? rawCode.replace(/\s+/g, '') : norm;
      }
    }
  }

  // Priority 2: Standalone 4-8 digit code in Subject (avoid years & numbers preceded by currency)
  const subRe = /(?:^|[\s:([{-])([0-9]{3}-[0-9]{3}|[0-9]{4,8})(?=$|[\s.,:;!)\]}])/g;
  let sm;
  while ((sm = subRe.exec(cleanSub)) !== null) {
    const rawCode = String(sm[1] || '').trim();
    const norm = normalizeCandidate(rawCode);
    const before = cleanSub.slice(Math.max(0, sm.index - 6), sm.index + 1);
    if (/(?:rp|idr|\$|€|£|#)\s*$/i.test(before)) continue;
    if (isReasonableOtp(norm, rawCode)) {
      return rawCode;
    }
  }

  // Priority 3: Short 6-digit standalone code line in body
  const lineMatch = String(textBody || '').match(/^\s*([0-9]{3}-[0-9]{3}|[0-9]{4,8})\s*$/m);
  if (lineMatch) {
    const rawCode = lineMatch[1].trim();
    const norm = normalizeCandidate(rawCode);
    if (isReasonableOtp(norm, rawCode)) return rawCode;
  }

  return '';
}

/**
 * Strip dangerous HTML elements, scripts, event handlers, forms, and unsafe URL schemes.
 * External images are replaced with blocked placeholders by default to prevent tracking pixels.
 */
export function sanitizeEmailHtml(rawHtml = '', { allowRemoteImages = false } = {}) {
  let html = String(rawHtml || '');
  if (!html.trim()) return '';
  if (html.length > TEMPMAIL_CONSTANTS.maxHtmlBodyChars) {
    html = html.slice(0, TEMPMAIL_CONSTANTS.maxHtmlBodyChars);
  }

  // Strip comments and dangerous block tags entirely
  html = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\s*(script|style|iframe|frame|frameset|object|embed|applet|svg|math|base|link|meta|form|input|button|select|textarea|noscript|template)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*(script|style|iframe|frame|frameset|object|embed|applet|svg|math|base|link|meta|form|input|button|select|textarea|noscript|template)\b[^>]*\/?\s*>/gi, '');

  // Strip inline event handlers (onclick, onerror, onload, etc.) & srcdoc/formaction
  html = html
    .replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s+(?:srcdoc|formaction|xlink:href)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Block dangerous CSS expressions / url() calls inside inline style attributes
  html = html.replace(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (_m, d, s) => {
    const css = String(d ?? s ?? '')
      .replace(/expression\s*\([^)]*\)/gi, '')
      .replace(/url\s*\([^)]*\)/gi, '')
      .replace(/-moz-binding\s*:[^;]*/gi, '')
      .replace(/behavior\s*:[^;]*/gi, '')
      .replace(/javascript\s*:[^;]*/gi, '')
      .trim();
    return css ? ` style="${escapeHtml(css)}"` : '';
  });

  // Sanitize href values (allow only http:, https:, mailto:, #)
  html = html.replace(/\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (_m, d, s, u) => {
    const rawUrl = String(d ?? s ?? u ?? '').trim();
    const lower = rawUrl.replace(/[\x00-\x20]/g, '').toLowerCase();
    if (
      lower.startsWith('https://') ||
      lower.startsWith('http://') ||
      lower.startsWith('mailto:') ||
      lower.startsWith('#')
    ) {
      return ` href="${escapeHtml(rawUrl)}" target="_blank" rel="noopener noreferrer nofollow"`;
    }
    return ' href="#"';
  });

  // Sanitize img src (block remote tracking images by default)
  html = html.replace(/<img\b([^>]*?)>/gi, (_m, attrs) => {
    const srcMatch = String(attrs || '').match(/\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const altMatch = String(attrs || '').match(/\salt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const alt = altMatch ? escapeHtml(String(altMatch[1] ?? altMatch[2] ?? '').slice(0, 80)) : 'gambar';
    const rawSrc = srcMatch ? String(srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '').trim() : '';
    const lower = rawSrc.replace(/[\x00-\x20]/g, '').toLowerCase();
    if (allowRemoteImages && (lower.startsWith('https://') || lower.startsWith('http://'))) {
      return `<img src="${escapeHtml(rawSrc)}" alt="${alt}" referrerpolicy="no-referrer" loading="lazy" style="max-width:100%;height:auto;" />`;
    }
    return `<span style="display:inline-block;padding:2px 6px;border:1px dashed #94a3b8;border-radius:4px;font-size:11px;color:#64748b;">[Gambar luar diblokir: ${alt}]</span>`;
  });

  return html.trim();
}

export function buildSandboxedEmailSrcDoc(safeHtml = '', { isDark = false } = {}) {
  const bg = isDark ? '#0f172a' : '#ffffff';
  const fg = isDark ? '#e2e8f0' : '#0f172a';
  const link = isDark ? '#38bdf8' : '#0284c7';
  const clean = sanitizeEmailHtml(safeHtml, { allowRemoteImages: false });
  return `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none';"><style>body{margin:0;padding:14px;font-family:system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.6;color:${fg};background:${bg};word-break:break-word;overflow-wrap:anywhere;}a{color:${link};}img,table{max-width:100%!important;height:auto!important;}pre{white-space:pre-wrap;overflow-x:auto;}</style></head><body>${clean}</body></html>`;
}

export function htmlToPlainText(html = '') {
  return String(html || '')
    .replace(/<\s*(script|style|head|title)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<\s*\/?\s*(?:p|div|tr|li|h[1-6]|blockquote)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeBase64ToUtf8(b64 = '', charset = 'utf-8') {
  const clean = String(b64 || '').replace(/[^A-Za-z0-9+/=]/g, '');
  if (!clean) return '';
  try {
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const dec = new TextDecoder(charset === 'latin1' ? 'iso-8859-1' : charset, { fatal: false });
    return dec.decode(bytes);
  } catch {
    try {
      const bin = atob(clean);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    } catch {
      return '';
    }
  }
}

function decodeQuotedPrintable(input = '', charset = 'utf-8') {
  const unfolded = String(input || '').replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    if (unfolded[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const chCode = unfolded.charCodeAt(i);
      if (chCode <= 0xff) {
        bytes.push(chCode);
      } else {
        const enc = new TextEncoder().encode(unfolded[i]);
        for (const b of enc) bytes.push(b);
      }
    }
  }
  try {
    return new TextDecoder(charset === 'latin1' ? 'iso-8859-1' : charset, { fatal: false }).decode(
      new Uint8Array(bytes)
    );
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes));
  }
}

export function decodeMimeWords(value = '') {
  return String(value || '').replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_m, charset, enc, text) => {
    const cs = String(charset || 'utf-8').trim().toLowerCase();
    if (String(enc).toUpperCase() === 'B') {
      return decodeBase64ToUtf8(text, cs);
    }
    return decodeQuotedPrintable(text.replaceAll('_', ' '), cs);
  });
}

function parseHeadersBlock(rawHeaders = '') {
  const unfolded = String(rawHeaders || '').replace(/\r?\n[ \t]+/g, ' ');
  const map = new Map();
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (!map.has(key)) map.set(key, val);
  }
  return map;
}

function extractHeaderParam(headerVal = '', paramName = '') {
  const re = new RegExp(`(?:;|^)\\s*${paramName}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i');
  const m = String(headerVal || '').match(re);
  return m ? String(m[1] ?? m[2] ?? '').trim() : '';
}

function decodeBodyByEncoding(body = '', encoding = '', charset = 'utf-8') {
  const enc = String(encoding || '').trim().toLowerCase();
  if (enc === 'base64') return decodeBase64ToUtf8(body, charset);
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body, charset);
  return String(body || '');
}

function parseAddressDisplay(raw = '') {
  const decoded = decodeMimeWords(raw).trim();
  const angle = decoded.match(/^(.*?)<([^>]+)>/);
  if (angle) {
    return {
      name: angle[1].trim().replace(/^["']|["']$/g, '').slice(0, 120),
      addr: angle[2].trim().toLowerCase().slice(0, 160),
    };
  }
  return { name: '', addr: decoded.toLowerCase().slice(0, 160) };
}

function walkMimeEntity(rawEntity = '', out = { text: [], html: [] }, depth = 0) {
  if (depth > 6) return;
  const splitMatch = String(rawEntity || '').match(/\r?\n\r?\n/);
  if (!splitMatch) {
    if (depth === 0 && rawEntity.trim()) out.text.push(rawEntity.trim());
    return;
  }
  const sepIdx = splitMatch.index;
  const headerPart = rawEntity.slice(0, sepIdx);
  const bodyPart = rawEntity.slice(sepIdx + splitMatch[0].length);
  const headers = parseHeadersBlock(headerPart);

  const contentType = headers.get('content-type') || 'text/plain; charset=utf-8';
  const disposition = (headers.get('content-disposition') || '').toLowerCase();
  if (disposition.startsWith('attachment')) return; // Ignore binary attachments for D1 safety

  const encoding = headers.get('content-transfer-encoding') || '7bit';
  const lowerCt = contentType.toLowerCase();

  if (lowerCt.includes('multipart/')) {
    const boundary = extractHeaderParam(contentType, 'boundary');
    if (!boundary) return;
    const escapedBoundary = boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const parts = bodyPart.split(new RegExp(`--${escapedBoundary}(?:--)?\\r?\\n?`));
    for (let i = 1; i < parts.length; i += 1) {
      const part = parts[i].trim();
      if (!part || part === '--') continue;
      walkMimeEntity(part, out, depth + 1);
    }
    return;
  }

  const charset = (extractHeaderParam(contentType, 'charset') || 'utf-8').toLowerCase();
  const decoded = decodeBodyByEncoding(bodyPart, encoding, charset).trim();
  if (!decoded) return;

  if (lowerCt.includes('text/html')) {
    out.html.push(decoded);
  } else if (lowerCt.includes('text/plain') || !lowerCt.includes('/')) {
    out.text.push(decoded);
  }
}

export function parseRawMimeEmail(rawInput = '') {
  const limited = String(rawInput || '').slice(0, TEMPMAIL_CONSTANTS.maxMessageBytes);
  const splitMatch = limited.match(/\r?\n\r?\n/);
  const headers = splitMatch ? parseHeadersBlock(limited.slice(0, splitMatch.index)) : new Map();

  const fromParsed = parseAddressDisplay(headers.get('from') || '');
  const toParsed = parseAddressDisplay(headers.get('to') || '');
  const subject = decodeMimeWords(headers.get('subject') || '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, TEMPMAIL_CONSTANTS.maxSubjectChars);

  const collected = { text: [], html: [] };
  walkMimeEntity(limited, collected, 0);

  const rawHtml = collected.html.join('\n\n').slice(0, TEMPMAIL_CONSTANTS.maxHtmlBodyChars);
  const safeHtml = sanitizeEmailHtml(rawHtml, { allowRemoteImages: false });
  const rawText = (collected.text.join('\n\n') || (rawHtml ? htmlToPlainText(rawHtml) : ''))
    .trim()
    .slice(0, TEMPMAIL_CONSTANTS.maxTextBodyChars);

  const otpCode = extractOtpCode(subject, rawText);

  return {
    fromAddr: fromParsed.addr,
    fromName: fromParsed.name,
    toAddr: toParsed.addr,
    subject: subject || '(Tanpa Subjek)',
    textBody: rawText,
    htmlBodySafe: safeHtml,
    otpCode,
    sizeBytes: limited.length,
  };
}

export function formatRelativeTimeId(epochSec, nowSec = Math.floor(Date.now() / 1000)) {
  const diff = Math.max(0, Math.floor(Number(nowSec) - Number(epochSec || nowSec)));
  if (diff < 60) return 'Baru saja';
  if (diff < 3600) return `${Math.floor(diff / 60)} mnt lalu`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} jam lalu`;
  const days = Math.floor(diff / 86400);
  if (days < 14) return `${days} hari lalu`;
  return new Date(Number(epochSec) * 1000).toLocaleDateString('id-ID', {
    day: '2-digit',
    month: 'short',
  });
}

export function formatRemainingExpiry(expiresAt, nowSec = Math.floor(Date.now() / 1000)) {
  const remain = Math.max(0, Math.floor(Number(expiresAt || 0) - Number(nowSec)));
  if (remain <= 0) return 'Kedaluwarsa';
  const days = Math.floor(remain / 86400);
  const hours = Math.floor((remain % 86400) / 3600);
  if (days >= 1) return `${days} hari ${hours} jam lagi`;
  const mins = Math.max(1, Math.floor((remain % 3600) / 60));
  if (hours >= 1) return `${hours} jam ${mins} mnt lagi`;
  return `${mins} mnt lagi`;
}

export function formatFullDateId(epochSec) {
  if (!epochSec) return '-';
  try {
    return new Date(Number(epochSec) * 1000).toLocaleString('id-ID', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '-';
  }
}
