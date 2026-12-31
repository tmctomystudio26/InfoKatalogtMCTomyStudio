/**
 * Manifest Drop — Pure P2P Logic & Security Helpers
 *
 * Decoupled, DOM-free helpers for room codes, SAS verification fingerprints,
 * risky-file safety warnings, chunking constants, offline compact signaling,
 * and control frame validation.
 */

export const LANDROP_CONSTANTS = Object.freeze({
  roomCodeAlphabet: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789',
  roomCodeLength: 6,
  roomTtlSec: 300,
  chunkBytes: 64 * 1024, // 64 KiB safe across Chrome, Firefox, Safari, Android
  highWaterMarkBytes: 1024 * 1024, // 1 MiB pause threshold
  lowWaterMarkBytes: 256 * 1024, // 256 KiB resume threshold
  maxTextChars: 32_000,
  maxSignalChars: 16_000,
  csrfHeaderName: 'X-Requested-With',
  csrfHeaderValue: 'Manifestudio-Drop',
});

const RISKY_EXTENSIONS = new Set([
  'exe', 'msi', 'bat', 'cmd', 'com', 'scr', 'pif', 'ps1', 'vbs', 'vbe', 'wsf',
  'apk', 'aab', 'ipa', 'dmg', 'pkg', 'appimage', 'deb', 'rpm', 'sh', 'bash',
  'jar', 'js', 'jse', 'mjs', 'cjs', 'html', 'htm', 'xhtml', 'svg', 'reg', 'lnk',
]);

const ALLOWED_CONTROL_TYPES = new Set([
  'hello',
  'text',
  'file-offer',
  'file-accept',
  'file-reject',
  'file-done',
  'file-cancel',
  'screen-start',
  'screen-stop',
  'audio-state',
  'rtc-offer',
  'rtc-answer',
  'rtc-ice',
  'laser',
  'bye',
]);

export function generateRoomCode(length = LANDROP_CONSTANTS.roomCodeLength) {
  const alpha = LANDROP_CONSTANTS.roomCodeAlphabet;
  const safeLen = Math.max(6, Math.min(8, Math.floor(Number(length) || 6)));
  const bytes = new Uint8Array(safeLen);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < safeLen; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = '';
  for (let i = 0; i < safeLen; i += 1) {
    out += alpha[bytes[i] % alpha.length];
  }
  return out;
}

export function normalizeRoomCode(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
}

export function isValidRoomCode(raw) {
  const code = normalizeRoomCode(raw);
  if (code.length < 6 || code.length > 8) return false;
  for (let i = 0; i < code.length; i += 1) {
    if (!LANDROP_CONSTANTS.roomCodeAlphabet.includes(code[i])) return false;
  }
  return true;
}

export function sanitizeDisplayFileName(rawName, fallback = 'file-transfer') {
  const base = String(rawName || '')
    .replace(/^.*[/\\]/, '') // strip any directory traversal
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '')
    .trim();
  if (!base || base === '.' || base === '..') return fallback;
  return base.slice(0, 180);
}

export function extractFileExtension(filename) {
  const clean = sanitizeDisplayFileName(filename, '');
  const idx = clean.lastIndexOf('.');
  if (idx <= 0 || idx === clean.length - 1) return '';
  return clean.slice(idx + 1).toLowerCase();
}

export function assessFileSafety(filename) {
  const ext = extractFileExtension(filename);
  if (ext && RISKY_EXTENSIONS.has(ext)) {
    return {
      level: 'risk',
      ext,
      warning: `Ekstensi .${ext} berpotensi menjalankan kode/aplikasi. Pastikan Anda mengenal pengirim sebelum membukanya.`,
    };
  }
  return {
    level: 'safe',
    ext,
    warning: '',
  };
}

export function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${Math.max(0, Math.round(n))} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(n < 100 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatTransferSpeed(bytesPerSec) {
  const bps = Number(bytesPerSec) || 0;
  if (bps <= 0) return '0 KB/s';
  if (bps < 1024 * 1024) return `${Math.round(bps / 1024)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
}

export function formatEta(seconds) {
  const sec = Number(seconds);
  if (!Number.isFinite(sec) || sec <= 0) return 'Selesai';
  if (sec < 60) return `${Math.max(1, Math.round(sec))} dtk`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s > 0 ? `${m} mnt ${s} dtk` : `${m} mnt`;
}

export function extractSdpFingerprint(sdp) {
  const match = String(sdp || '').match(/a=fingerprint:sha-256\s+([A-Fa-f0-9:]+)/);
  return match ? match[1].toUpperCase() : '';
}

/**
 * Deterministic 4-digit SAS verification code shared by both peers from their
 * sorted DTLS fingerprints so users can verify there is no MITM interception.
 */
export function computeSasCode(localSdp, remoteSdp) {
  const fpA = extractSdpFingerprint(localSdp);
  const fpB = extractSdpFingerprint(remoteSdp);
  if (!fpA || !fpB) return '';
  const combined = [fpA, fpB].sort().join('|');
  // FNV-1a 32-bit hash for instant synchronous deterministic code
  let h = 0x811c9dc5;
  for (let i = 0; i < combined.length; i += 1) {
    h ^= combined.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return String(h % 10000).padStart(4, '0');
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 = typeof btoa === 'function' ? btoa(binary) : Buffer.from(binary, 'binary').toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(b64u) {
  const padded = String(b64u || '')
    .trim()
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(String(b64u || '').trim().length / 4) * 4, '=');
  const binary = typeof atob === 'function' ? atob(padded) : Buffer.from(padded, 'base64').toString('binary');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function encodeCompactSignal(payload) {
  const json = JSON.stringify({
    v: 1,
    t: payload.type,
    s: payload.sdp,
    l: String(payload.label || 'Perangkat').slice(0, 32),
  });
  if (json.length > LANDROP_CONSTANTS.maxSignalChars) {
    throw new Error('Kode pairing terlalu besar.');
  }
  const bytes = new TextEncoder().encode(json);
  return `MD1.${bytesToBase64Url(bytes)}`;
}

export function decodeCompactSignal(rawCode) {
  const trimmed = String(rawCode || '').trim().replace(/\s+/g, '');
  if (!trimmed.startsWith('MD1.') || trimmed.length > LANDROP_CONSTANTS.maxSignalChars + 128) {
    throw new Error('Format kode pairing tidak dikenali.');
  }
  try {
    const json = new TextDecoder().decode(base64UrlToBytes(trimmed.slice(4)));
    const parsed = JSON.parse(json);
    if (parsed?.v !== 1 || (parsed.t !== 'offer' && parsed.t !== 'answer') || typeof parsed.s !== 'string' || !parsed.s) {
      throw new Error('Isi kode pairing tidak lengkap.');
    }
    return {
      type: parsed.t,
      sdp: parsed.s,
      label: String(parsed.l || 'Perangkat').slice(0, 32),
    };
  } catch {
    throw new Error('Kode pairing rusak atau tidak lengkap. Pastikan seluruh kode tersalin.');
  }
}

export function parseControlFrame(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return null;
    if (!ALLOWED_CONTROL_TYPES.has(obj.type)) return null;
    return obj;
  } catch {
    return null;
  }
}

export function buildFileOfferFrame({ id, name, size, mimeType }) {
  const safeName = sanitizeDisplayFileName(name);
  const safety = assessFileSafety(safeName);
  return {
    type: 'file-offer',
    id: String(id || '').slice(0, 48),
    name: safeName,
    size: Math.max(0, Math.floor(Number(size) || 0)),
    mimeType: String(mimeType || 'application/octet-stream').slice(0, 120),
    riskLevel: safety.level,
  };
}

export function detectDeviceSummary(env = {}) {
  const ua = String(env.userAgent || (typeof navigator !== 'undefined' ? navigator.userAgent : '') || '');
  let os = 'Perangkat';
  if (/iPhone/i.test(ua)) os = 'iPhone';
  else if (/iPad/i.test(ua)) os = 'iPad';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Windows/i.test(ua)) os = 'Windows PC';
  else if (/Macintosh|Mac OS X/i.test(ua)) os = 'Mac';
  else if (/Linux/i.test(ua)) os = 'Linux PC';

  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\//i.test(ua)) browser = 'Opera';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';

  return `${os} · ${browser}`;
}

export function canCaptureFullScreen(nav = typeof navigator !== 'undefined' ? navigator : null) {
  return Boolean(nav?.mediaDevices && typeof nav.mediaDevices.getDisplayMedia === 'function');
}

export function canCaptureCamera(nav = typeof navigator !== 'undefined' ? navigator : null) {
  return Boolean(nav?.mediaDevices && typeof nav.mediaDevices.getUserMedia === 'function');
}

export function buildLandropShareUrl(roomCode, baseUrl = 'https://manifestudio.my.id/tools.html') {
  const clean = normalizeRoomCode(roomCode);
  const url = new URL(baseUrl);
  url.searchParams.set('tab', 'landrop');
  if (clean) url.searchParams.set('room', clean);
  return url.toString();
}

export function extractRoomCodeFromLocation(search = '') {
  try {
    const params = new URLSearchParams(search || (typeof window !== 'undefined' ? window.location.search : ''));
    const raw = params.get('room') || '';
    const norm = normalizeRoomCode(raw);
    return isValidRoomCode(norm) ? norm : '';
  } catch {
    return '';
  }
}

export function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const ALIAS_NOUNS = [
  'Kucing', 'Elang', 'Kelinci', 'Panda', 'Rusa', 'Lumba', 'Beruang', 'Kupu', 'Rubah', 'Pinguin',
];
const ALIAS_ADJS = [
  'Cepat', 'Ramah', 'Cerdas', 'Tenang', 'Biru', 'Hemat', 'Lincah', 'Manis', 'Keren', 'Jernih',
];

export function generateFriendlyAlias() {
  const arr = new Uint8Array(3);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(arr);
  } else {
    arr[0] = Math.floor(Math.random() * 256);
    arr[1] = Math.floor(Math.random() * 256);
    arr[2] = Math.floor(Math.random() * 256);
  }
  const noun = ALIAS_NOUNS[arr[0] % ALIAS_NOUNS.length];
  const adj = ALIAS_ADJS[arr[1] % ALIAS_ADJS.length];
  const tag = String(10 + (arr[2] % 89));
  return { name: `${noun} ${adj}`, tag: `#${tag}` };
}

export function classifyFileKind(filename, mimeType = '') {
  const ext = extractFileExtension(filename);
  const mime = String(mimeType || '').toLowerCase();
  if (mime.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'bmp'].includes(ext)) return 'image';
  if (mime.startsWith('video/') || ['mp4', 'mkv', 'mov', 'webm', 'avi', 'm4v'].includes(ext)) return 'video';
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'flac', 'ogg', 'aac'].includes(ext)) return 'audio';
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return 'archive';
  if (RISKY_EXTENSIONS.has(ext)) return 'app';
  if (['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'csv'].includes(ext)) return 'doc';
  return 'file';
}

/**
 * Tunes Opus SDP fmtp for crisp stereo media/tab audio (e.g., YouTube/movie playback)
 * without corrupting SDP structure. Safe no-op when Opus isn't present.
 */
export function preferOpusStereoSdp(sdp) {
  const text = String(sdp || '');
  if (!text || !/a=rtpmap:\d+\s+opus\/48000/i.test(text)) return text;
  const ptMatch = text.match(/a=rtpmap:(\d+)\s+opus\/48000/i);
  if (!ptMatch) return text;
  const pt = ptMatch[1];
  const fmtpRe = new RegExp(`(a=fmtp:${pt}\\s+[^\\r\\n]+)`, 'i');
  if (!fmtpRe.test(text)) return text;
  return text.replace(fmtpRe, (line) => {
    let out = line;
    if (!/stereo=/i.test(out)) out += ';stereo=1';
    if (!/sprop-stereo=/i.test(out)) out += ';sprop-stereo=1';
    if (!/maxaveragebitrate=/i.test(out)) out += ';maxaveragebitrate=128000';
    return out;
  });
}

