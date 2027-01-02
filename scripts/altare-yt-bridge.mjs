#!/usr/bin/env node
/**
 * Manifestudio Altare YT Audio Bridge (v147 — Zero-Dependency Node 22+ Agent)
 *
 * Runs locally on the Altare VPS (bound to 127.0.0.1:8787 behind Cloudflare Tunnel).
 * Capabilities:
 *  - Full-length YouTube audio extraction (yt-dlp + spare cookies) & HTTP 206 Range streaming
 *  - Optional local bgutil-pot + Cloudflare WARP IPv4 (tv_simply) fallback with matched SOCKS5 streaming
 *  - Fast fail-through on WARP 403 (no wasted 12-18s yt-dlp retry loop) & client-matched headers
 *  - HMAC-SHA256 signed /stream & /prefetch URL verification
 *  - HMAC-SHA256 signed /admin/* telemetry, log viewer, cookies updater, probe & restart endpoints
 *  - Bounded ring-buffered logs & rolling metrics (auto-cleaning, zero disk/RAM bloat)
 */

import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
const DEFAULT_ALLOWED_ORIGINS = [
  'https://manifestudio.my.id',
  'https://www.manifestudio.my.id',
  'https://manifestore.my.id',
  'https://www.manifestore.my.id',
  'https://music-admin.manifestudio.my.id',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];

const MAX_LOGS = 150;
const LOG_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_HISTORY_SAMPLES = 60;
const SAMPLE_INTERVAL_MS = 3000;
const ADMIN_SIG_WINDOW_MS = 90_000;
const MAX_LOG_FILE_BYTES = 256 * 1024;
export const DEFAULT_YTDLP_TIMEOUT_MS = 30_000;
const CRITICAL_YT_COOKIE_NAMES = [
  '__Secure-1PAPISID',
  '__Secure-3PAPISID',
  'SAPISID',
  'SID',
  'HSID',
  'SSID',
  'LOGIN_INFO',
];

export function parseBridgeEnvText(rawText = '') {
  const out = {};
  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

export function loadBridgeEnv(baseEnv = process.env) {
  const envCandidates = [
    baseEnv.BRIDGE_ENV_FILE,
    '/root/bridge.env',
    '/bridge.env',
    './bridge.env',
  ].filter(Boolean);

  let fileEnv = {};
  for (const candidate of envCandidates) {
    try {
      if (fs.existsSync(candidate)) {
        fileEnv = parseBridgeEnvText(fs.readFileSync(candidate, 'utf8'));
        break;
      }
    } catch {
      // Ignore unreadable env file
    }
  }
  return { ...fileEnv, ...baseEnv };
}

export function isValidYouTubeVideoId(videoId = '') {
  return VIDEO_ID_RE.test(String(videoId || '').trim());
}

export function extractYouTubeVideoIdInput(raw = '') {
  const clean = String(raw || '').trim();
  if (isValidYouTubeVideoId(clean)) return clean;
  try {
    const u = new URL(clean);
    if (u.hostname.includes('youtu.be')) {
      const id = u.pathname.replace(/^\/+/, '').split('/')[0];
      if (isValidYouTubeVideoId(id)) return id;
    }
    const v = u.searchParams.get('v') || '';
    if (isValidYouTubeVideoId(v)) return v;
    const m = u.pathname.match(/\/(?:shorts|embed|live)\/([a-zA-Z0-9_-]{11})/);
    if (m && isValidYouTubeVideoId(m[1])) return m[1];
  } catch {
    // Fall through
  }
  return '';
}

export function signBridgeToken({ videoId, expSec, secret }) {
  const cleanId = String(videoId || '').trim();
  const cleanExp = Math.floor(Number(expSec) || 0);
  const cleanSecret = String(secret || '');
  if (!isValidYouTubeVideoId(cleanId) || cleanExp <= 0 || !cleanSecret) return '';
  return crypto
    .createHmac('sha256', cleanSecret)
    .update(`${cleanId}.${cleanExp}`)
    .digest('base64url');
}

export function verifyBridgeToken({ videoId, exp, sig, secret, nowMs = Date.now() } = {}) {
  const cleanId = String(videoId || '').trim();
  const cleanSecret = String(secret || '');
  if (!cleanSecret) return { ok: false, reason: 'secret-missing' };
  if (!isValidYouTubeVideoId(cleanId)) return { ok: false, reason: 'invalid-video-id' };

  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum <= 0) return { ok: false, reason: 'invalid-exp' };
  const nowSec = Math.floor(Number(nowMs) / 1000);
  if (nowSec > expNum) return { ok: false, reason: 'expired' };

  const cleanSig = String(sig || '').trim();
  if (!cleanSig || !/^[A-Za-z0-9_-]{32,128}$/.test(cleanSig)) {
    return { ok: false, reason: 'invalid-sig-format' };
  }

  const expected = signBridgeToken({ videoId: cleanId, expSec: expNum, secret: cleanSecret });
  const bufActual = Buffer.from(cleanSig);
  const bufExpected = Buffer.from(expected);
  if (bufActual.length !== bufExpected.length) {
    return { ok: false, reason: 'sig-mismatch' };
  }
  if (!crypto.timingSafeEqual(bufActual, bufExpected)) {
    return { ok: false, reason: 'sig-mismatch' };
  }
  return { ok: true, expSec: expNum };
}

export function signAdminBridgeRequest({ method = 'GET', pathname = '/', tsMs, nonce, bodyText = '', secret }) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) return '';
  const bodyHash = crypto
    .createHash('sha256')
    .update(String(bodyText || ''))
    .digest('hex');
  const payload = `${String(method).toUpperCase()}\n${pathname}\n${tsMs}\n${nonce}\n${bodyHash}`;
  return crypto.createHmac('sha256', cleanSecret).update(payload).digest('base64url');
}

export function verifyAdminBridgeRequest({
  method = 'GET',
  pathname = '/',
  tsMs,
  nonce,
  sig,
  bodyText = '',
  secret,
  nowMs = Date.now(),
  seenNonces = null,
} = {}) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret) return { ok: false, reason: 'secret-missing' };

  const tsNum = Number(tsMs);
  if (!Number.isFinite(tsNum) || Math.abs(nowMs - tsNum) > ADMIN_SIG_WINDOW_MS) {
    return { ok: false, reason: 'ts-expired' };
  }
  const cleanNonce = String(nonce || '').trim();
  if (!/^[a-zA-Z0-9_-]{12,80}$/.test(cleanNonce)) {
    return { ok: false, reason: 'invalid-nonce' };
  }
  if (seenNonces && seenNonces.has(cleanNonce)) {
    return { ok: false, reason: 'replay-detected' };
  }

  const cleanSig = String(sig || '').trim();
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(cleanSig)) {
    return { ok: false, reason: 'invalid-sig' };
  }
  const expected = signAdminBridgeRequest({ method, pathname, tsMs: tsNum, nonce: cleanNonce, bodyText, secret: cleanSecret });
  const bufActual = Buffer.from(cleanSig);
  const bufExpected = Buffer.from(expected);
  if (bufActual.length !== bufExpected.length || !crypto.timingSafeEqual(bufActual, bufExpected)) {
    return { ok: false, reason: 'sig-mismatch' };
  }

  if (seenNonces) {
    seenNonces.set(cleanNonce, nowMs);
    if (seenNonces.size > 400) {
      for (const [k, createdAt] of seenNonces.entries()) {
        if (nowMs - createdAt > ADMIN_SIG_WINDOW_MS || seenNonces.size > 400) {
          seenNonces.delete(k);
        }
      }
    }
  }
  return { ok: true };
}

export function resolveCookiesPath(explicitPath = '') {
  const candidates = Array.from(
    new Set([explicitPath, '/root/c.txt', '/tmp/c', '/c.txt', './c.txt'].filter(Boolean))
  );

  let firstExisting = '';
  for (const p of candidates) {
    try {
      const stat = fs.statSync(p);
      if (!stat.isFile() || stat.size <= 32) continue;
      if (!firstExisting) firstExisting = p;
      const raw = fs.readFileSync(p, 'utf8');
      const parsed = parseAndValidateNetscapeCookies(raw);
      if (parsed.valid && (parsed.status === 'healthy' || parsed.status === 'expiring_soon')) {
        return p;
      }
    } catch {
      // Try next candidate
    }
  }
  return firstExisting;
}

/**
 * yt-dlp mutates the file passed via --cookies on exit (often stripping YouTube
 * login cookies on datacenter IPs). Always pass a disposable 0600 copy so the
 * master cookies file remains byte-for-byte intact.
 */
export async function withReadOnlyCookiesCopy(masterPath, fn, { tempDir = os.tmpdir() } = {}) {
  const cleanMaster = String(masterPath || '').trim();
  if (!cleanMaster) {
    return fn('');
  }
  const scratchPath = path.join(
    tempDir,
    `yt-ck-${process.pid}-${crypto.randomBytes(6).toString('hex')}.txt`
  );
  fs.copyFileSync(cleanMaster, scratchPath);
  try {
    fs.chmodSync(scratchPath, 0o600);
  } catch {
    // Ignore chmod error on filesystems without POSIX perms
  }
  try {
    return await fn(scratchPath);
  } finally {
    try {
      fs.unlinkSync(scratchPath);
    } catch {
      // Ignore cleanup error if already removed
    }
  }
}

export function parseAndValidateNetscapeCookies(rawText = '', { nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const entries = [];
  const youtubeDomains = new Set();
  const presentCriticalNames = new Set();
  let minExpSec = 0;
  let maxExpSec = 0;
  let expiredCriticalCount = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#') && !trimmed.startsWith('#HttpOnly_')) continue;
    const cleanLine = trimmed.startsWith('#HttpOnly_') ? trimmed.slice('#HttpOnly_'.length) : trimmed;
    const cols = cleanLine.split('\t');
    if (cols.length < 7) continue;

    const domain = String(cols[0] || '').trim().toLowerCase();
    const expSec = Number(cols[4] || 0) || 0;
    const name = String(cols[5] || '').trim();
    if (!domain || !name) continue;

    entries.push({ domain, name, expSec });
    if (domain.includes('youtube.com') || domain.includes('google.com')) {
      youtubeDomains.add(domain);
      if (CRITICAL_YT_COOKIE_NAMES.includes(name)) {
        presentCriticalNames.add(name);
        if (expSec > 0) {
          if (!minExpSec || expSec < minExpSec) minExpSec = expSec;
          if (expSec > maxExpSec) maxExpSec = expSec;
          if (expSec <= nowSec) expiredCriticalCount += 1;
        }
      }
    }
  }

  const hasYoutubeDomain = youtubeDomains.size > 0;
  const criticalCount = presentCriticalNames.size;
  const valid = entries.length >= 4 && hasYoutubeDomain && criticalCount >= 2;
  const daysRemaining =
    minExpSec > 0 ? Math.round(((minExpSec - nowSec) / 86400) * 10) / 10 : null;

  let status = 'missing';
  if (entries.length > 0 && valid) {
    if (expiredCriticalCount > 0 || (daysRemaining !== null && daysRemaining <= 0)) {
      status = 'expired';
    } else if (daysRemaining !== null && daysRemaining <= 14) {
      status = 'expiring_soon';
    } else {
      status = 'healthy';
    }
  } else if (entries.length > 0) {
    status = 'incomplete';
  }

  return {
    valid,
    status,
    totalCookies: entries.length,
    youtubeCookies: entries.filter((e) => e.domain.includes('youtube.com') || e.domain.includes('google.com')).length,
    criticalCookiesPresent: Array.from(presentCriticalNames),
    missingCriticalCookies: CRITICAL_YT_COOKIE_NAMES.filter((n) => !presentCriticalNames.has(n)),
    earliestExpiryIso: minExpSec > 0 ? new Date(minExpSec * 1000).toISOString() : null,
    latestExpiryIso: maxExpSec > 0 ? new Date(maxExpSec * 1000).toISOString() : null,
    daysRemaining,
  };
}

export function resolveYtDlpBinary(explicitBin = '') {
  const candidates = [
    explicitBin,
    '/bin/yt',
    '/usr/local/bin/yt',
    '/usr/local/bin/yt-dlp',
    '/usr/bin/yt-dlp',
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // Continue
    }
  }
  return 'yt-dlp';
}

export function extractGoogleVideoExpiryMs(rawUrl = '') {
  try {
    const u = new URL(String(rawUrl || '').trim());
    const expSec = Number(u.searchParams.get('expire') || 0);
    if (Number.isFinite(expSec) && expSec > 1_000_000_000) {
      return expSec * 1000;
    }
  } catch {
    // Ignore invalid URL
  }
  return 0;
}

export function resolveCorsOrigin(requestOrigin = '', allowedList = DEFAULT_ALLOWED_ORIGINS) {
  const origin = String(requestOrigin || '').trim();
  if (!origin) return allowedList[0] || '*';
  if (allowedList.includes('*')) return '*';
  if (allowedList.includes(origin)) return origin;
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    if (
      (parsed.protocol === 'https:' &&
        (host === 'manifestudio.my.id' ||
          host.endsWith('.manifestudio.my.id') ||
          host === 'manifestore.my.id' ||
          host.endsWith('.manifestore.my.id') ||
          host.endsWith('.pages.dev'))) ||
      ((host === 'localhost' || host === '127.0.0.1') && parsed.protocol === 'http:')
    ) {
      return origin;
    }
  } catch {
    // Ignore malformed Origin
  }
  return '';
}

export function buildBridgeCorsHeaders(origin = '*', extra = {}) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type, Accept-Ranges, X-Bridge-Error-Code, Retry-After',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    Vary: 'Origin',
    ...extra,
  };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

export function buildYtDlpExtractArgs(
  videoId,
  cookiesPath = '',
  { usePotAlways = false, proxyUrl = '', playerClient = '' } = {}
) {
  const args = [];
  if (proxyUrl) {
    args.push('--proxy', proxyUrl);
  }
  if (cookiesPath) {
    args.push('--cookies', cookiesPath);
  }
  const ytExtractorParts = [];
  if (playerClient) {
    ytExtractorParts.push(`player_client=${playerClient}`);
  }
  if (usePotAlways) {
    ytExtractorParts.push('fetch_pot=always');
  }
  if (ytExtractorParts.length > 0) {
    args.push('--extractor-args', `youtube:${ytExtractorParts.join(';')}`);
  }
  args.push(
    '--ignore-config',
    '--no-cache-dir',
    '--no-playlist',
    '--socket-timeout',
    '8',
    '--retries',
    '1',
    '--js-runtimes',
    'node',
    '-f',
    'ba[ext=m4a]/ba[acodec!=none]/ba',
    '-g',
    `https://www.youtube.com/watch?v=${videoId}`
  );
  return args;
}

export function parseCurlHeaderBlock(rawBlock = '') {
  const lines = String(rawBlock || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const statusLine = lines[0] || '';
  const m = statusLine.match(/^HTTP\/[0-9.]+\s+(\d{3})/i);
  const status = m ? Number(m[1]) : 0;
  const headers = new Headers();
  for (let i = 1; i < lines.length; i += 1) {
    const colon = lines[i].indexOf(':');
    if (colon <= 0) continue;
    const key = lines[i].slice(0, colon).trim();
    const val = lines[i].slice(colon + 1).trim();
    if (key) {
      try {
        headers.set(key, val);
      } catch {
        // Ignore invalid header names/values
      }
    }
  }
  return { status, ok: status >= 200 && status < 300, headers };
}

export function extractFetchErrorMessage(err) {
  const base = String(err?.message || 'fetch failed').trim();
  const causeCode = String(err?.cause?.code || '').trim();
  const causeMsg = String(err?.cause?.message || '').trim();
  const parts = [base];
  if (causeCode && !base.includes(causeCode)) parts.push(causeCode);
  if (causeMsg && causeMsg !== base && !base.includes(causeMsg)) parts.push(causeMsg);
  return parts.join(' — ');
}

export function buildUpstreamRequestHeaders({
  rangeHeader = '',
  viaWarp = false,
  defaultUserAgent = DEFAULT_USER_AGENT,
} = {}) {
  const headers = {};
  if (!viaWarp && defaultUserAgent) {
    headers['User-Agent'] = defaultUserAgent;
  }
  const cleanRange = String(rangeHeader || '').replace(/[\r\n]+/g, '').trim();
  if (cleanRange) {
    headers.Range = cleanRange;
  }
  return headers;
}

export const DEFAULT_STREAM_CHUNK_BYTES = 4 * 1024 * 1024;

export function parseContentRangeTotal(contentRange = '') {
  const m = /\/(\d+)\s*$/.exec(String(contentRange || '').trim());
  return m ? Number.parseInt(m[1], 10) || 0 : 0;
}

/**
 * Plans bounded HTTP Range fetches against GoogleVideo so open-ended requests (`bytes=0-`,
 * `bytes=start-`, or missing Range) NEVER get throttled down to ~2.7 KB/s on long tracks.
 */
export function buildBridgeChunkRangePlan({
  rangeHeader = '',
  totalSize = 0,
  chunkBytes = DEFAULT_STREAM_CHUNK_BYTES,
} = {}) {
  const safeChunk = Math.max(256 * 1024, Math.floor(Number(chunkBytes) || DEFAULT_STREAM_CHUNK_BYTES));
  const total = Math.max(0, Math.floor(Number(totalSize) || 0));
  const clean = String(rangeHeader || '').trim();

  if (!clean) {
    const end = total > 0 ? Math.min(safeChunk - 1, total - 1) : safeChunk - 1;
    return { ok: true, mode: 'full-chunked', start: 0, end, chunkBytes: safeChunk };
  }

  const match = /^bytes=(\d*)-(\d*)$/i.exec(clean);
  if (!match || (!match[1] && !match[2])) {
    return { ok: false, status: 416, reason: 'malformed-range' };
  }

  let start = 0;
  let requestedEnd = -1;
  if (!match[1] && match[2]) {
    if (total <= 0) return { ok: false, status: 416, reason: 'suffix-unknown-total' };
    const suffix = Number.parseInt(match[2], 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { ok: false, status: 416, reason: 'invalid-suffix' };
    start = Math.max(0, total - suffix);
    requestedEnd = total - 1;
  } else {
    start = Number.parseInt(match[1], 10);
    if (!Number.isFinite(start) || start < 0) return { ok: false, status: 416, reason: 'invalid-start' };
    if (match[2]) {
      requestedEnd = Number.parseInt(match[2], 10);
      if (!Number.isFinite(requestedEnd) || requestedEnd < start) {
        return { ok: false, status: 416, reason: 'invalid-end' };
      }
    }
  }

  if (total > 0 && start >= total) {
    return { ok: false, status: 416, reason: 'range-not-satisfiable' };
  }

  const maxChunkEnd = start + safeChunk - 1;
  let end = requestedEnd >= 0 ? Math.min(requestedEnd, maxChunkEnd) : maxChunkEnd;
  if (total > 0) end = Math.min(end, total - 1);

  return {
    ok: true,
    mode: 'partial',
    start,
    end,
    chunkBytes: safeChunk,
    wasOpenEnded: requestedEnd < 0,
  };
}

export function shouldRetryUpstream403({ status = 0, viaWarp = false } = {}) {
  if (viaWarp) return false;
  return status === 403 || status === 410;
}

export function extractYtDlpFailureText(err) {
  const stderr = String(err?.stderr || '').trim();
  const stdout = String(err?.stdout || '').trim();
  const lines = `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const isTimeoutError =
    Boolean(err?.killed) ||
    err?.code === 'ETIMEDOUT' ||
    err?.signal === 'SIGTERM' ||
    err?.signal === 'SIGKILL' ||
    /\btimed? ?out\b|\betimedout\b/i.test(String(err?.message || ''));

  const priorityLine =
    lines.find((l) => /cookies are no longer valid|likely been rotated|sign in to confirm|not a bot|http error 429/i.test(l)) ||
    lines.find((l) => /^ERROR:/i.test(l)) ||
    lines.find((l) => /^WARNING:/i.test(l)) ||
    lines[lines.length - 1] ||
    (isTimeoutError
      ? `yt-dlp timed out (${String(err?.signal || err?.code || 'killed')})`
      : err?.code !== undefined && err?.code !== null && String(err.code).trim()
        ? `yt-dlp exited with code ${String(err.code).trim()}`
        : String(err?.message || 'yt-dlp extraction failed').replace(/^Command failed:[^\n]*\n?/i, '').trim()) ||
    'yt-dlp extraction failed';

  return sanitizeLogMessage(priorityLine);
}

export function computeExtractCooldownMs(code = '') {
  switch (String(code || '').trim()) {
    case 'unavailable':
      return 120_000;
    case 'rate_limited':
      return 60_000;
    case 'timeout':
      return 45_000;
    case 'cookies_rotated':
    case 'bot_check':
    case 'cookies_missing':
      return 30_000;
    default:
      return 35_000;
  }
}

/**
 * Runs yt-dlp in its own POSIX process group so timeouts cleanly terminate
 * child Python/Node JS-challenge solvers instead of leaving orphan CPU hogs.
 */
export function runYtDlpCommand(
  bin,
  args = [],
  { timeoutMs = DEFAULT_YTDLP_TIMEOUT_MS, maxBuffer = 1024 * 1024, env = process.env, killGraceMs = 1200 } = {}
) {
  return new Promise((resolve, reject) => {
    const useDetached = process.platform !== 'win32';
    let child;
    try {
      child = spawn(bin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        detached: useDetached,
      });
    } catch (spawnErr) {
      reject(spawnErr);
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    let killEscalateTimer = null;

    const killProcessGroup = (sig) => {
      if (!child?.pid) return;
      if (useDetached) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fallback to direct child kill below
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Ignore already-exited process
      }
    };

    const appendChunk = (arr, curBytes, chunk) => {
      if (curBytes >= maxBuffer) return curBytes;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const room = maxBuffer - curBytes;
      if (buf.length <= room) {
        arr.push(buf);
        return curBytes + buf.length;
      }
      arr.push(buf.subarray(0, room));
      return maxBuffer;
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessGroup('SIGTERM');
      killEscalateTimer = setTimeout(() => {
        killProcessGroup('SIGKILL');
      }, killGraceMs);
      if (killEscalateTimer && typeof killEscalateTimer.unref === 'function') {
        killEscalateTimer.unref();
      }
    }, Math.max(1000, Number(timeoutMs) || DEFAULT_YTDLP_TIMEOUT_MS));
    if (timeoutTimer && typeof timeoutTimer.unref === 'function') {
      timeoutTimer.unref();
    }

    const finish = (err, exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killEscalateTimer) clearTimeout(killEscalateTimer);

      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');

      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      if (timedOut) {
        const timeoutErr = new Error(`yt-dlp timed out after ${timeoutMs}ms`);
        timeoutErr.code = 'ETIMEDOUT';
        timeoutErr.killed = true;
        timeoutErr.signal = signal || 'SIGTERM';
        timeoutErr.stdout = stdout;
        timeoutErr.stderr = stderr;
        reject(timeoutErr);
        return;
      }
      if (exitCode !== 0) {
        const exitErr = new Error(`yt-dlp exited with code ${exitCode ?? 'unknown'}`);
        exitErr.code = exitCode;
        exitErr.signal = signal || null;
        exitErr.stdout = stdout;
        exitErr.stderr = stderr;
        reject(exitErr);
        return;
      }
      resolve({ stdout, stderr });
    };

    child.stdout?.on('data', (chunk) => {
      stdoutBytes = appendChunk(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderrBytes = appendChunk(stderrChunks, stderrBytes, chunk);
    });
    child.once('error', (err) => finish(err));
    child.once('close', (code, signal) => finish(null, code, signal));
  });
}

/**
 * Extracts a usable GoogleVideo audio URL from a yt-dlp error object's stdout
 * when yt-dlp already printed the URL before exiting non-zero or timing out.
 */
export function extractRescuedAudioUrlFromError(err) {
  const stdout = String(err?.stdout || '');
  if (!stdout) return '';
  return (
    stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => /^https:\/\/[^/\s]*googlevideo\.com\/videoplayback\b/i.test(s)) || ''
  );
}

export function classifyYtDlpError(rawError = '') {
  const detail = sanitizeLogMessage(rawError || 'Extraction failed');
  const lower = detail.toLowerCase();

  if (/cookies are no longer valid|likely been rotated|cookies.*expired|cookie.*invalid/.test(lower)) {
    return {
      code: 'cookies_rotated',
      title: 'Cookies Ditolak / Terotasi YouTube',
      detail,
      hint: 'YouTube menolak atau merotasi cookies akun ini. Ekspor ulang cookies segar dari tab Incognito (youtube.com/robots.txt) lalu unggah di tab Cookies & Akun.',
      isAuthIssue: true,
    };
  }
  if (/sign in to confirm|not a bot|confirm you.?re not a bot/.test(lower)) {
    return {
      code: 'bot_check',
      title: 'Terkena Verifikasi Bot YouTube',
      detail,
      hint: 'YouTube meminta verifikasi login/bot untuk IP VPS ini. Perbarui cookies segar dari tab Incognito (youtube.com/robots.txt) atau gunakan akun sekunder.',
      isAuthIssue: true,
    };
  }
  if (/http error 429|too many requests|rate.?limit/.test(lower)) {
    return {
      code: 'rate_limited',
      title: 'Batas Permintaan YouTube (HTTP 429)',
      detail,
      hint: 'Terlalu banyak permintaan dalam waktu singkat. Tunggu beberapa menit sebelum mencoba ekstrak ulang.',
      isAuthIssue: false,
    };
  }
  if (/cookies.*(missing|not found)|no such file.*cookie/.test(lower)) {
    return {
      code: 'cookies_missing',
      title: 'File Cookies Tidak Ditemukan',
      detail,
      hint: 'Unggah file cookies Netscape .txt melalui form di tab Cookies & Akun.',
      isAuthIssue: true,
    };
  }
  if (/timed? ?out|etimedout|killed|sigterm/.test(lower)) {
    return {
      code: 'timeout',
      title: 'Timeout Ekstraksi yt-dlp',
      detail,
      hint: 'Proses yt-dlp melewati batas waktu. Coba lagi dalam beberapa detik atau cek beban CPU VPS.',
      isAuthIssue: false,
    };
  }
  if (/video unavailable|private video|removed|not available in your country|age-restricted/.test(lower)) {
    return {
      code: 'unavailable',
      title: 'Video Tidak Tersedia',
      detail,
      hint: 'Video ini privat, dihapus, atau dibatasi wilayah/umur. Coba tes dengan Video ID publik lain.',
      isAuthIssue: false,
    };
  }
  return {
    code: 'extract_failed',
    title: 'Ekstraksi Gagal',
    detail,
    hint: 'Periksa detail error yt-dlp di atas dan tab Log Terbatas untuk informasi lengkap.',
    isAuthIssue: false,
  };
}

export function sanitizeLogMessage(text = '') {
  return String(text || '')
    .replace(/(sig|token|BRIDGE_SECRET|cookie|SAPISID|LOGIN_INFO)=[^\s&;]+/gi, '$1=[REDACTED]')
    .replace(/eyJ[A-Za-z0-9+/=_-]{20,}/g, '[JWT_REDACTED]')
    .slice(0, 320);
}

export function parseCgroupMemoryLimitBytes(rawText = '', hostTotalBytes = Number.POSITIVE_INFINITY) {
  const s = String(rawText || '').trim().toLowerCase();
  if (!s || s === 'max') return 0;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // Ignore cgroup v1 "unlimited" sentinel values (e.g. 9223372036854771712)
  if (n >= 1024 * 1024 * 1024 * 1024 * 1024) return 0;
  if (Number.isFinite(hostTotalBytes) && hostTotalBytes > 0 && n > hostTotalBytes) return 0;
  return Math.floor(n);
}

export function parseCgroupStatField(rawText = '', fieldName = '') {
  const re = new RegExp(`^${fieldName}\\s+(\\d+)\\s*$`, 'm');
  const m = String(rawText || '').match(re);
  return m ? Number(m[1]) : 0;
}

export function parseCgroupCpuQuotaCores(rawText = '') {
  const parts = String(rawText || '').trim().split(/\s+/);
  if (parts.length < 2 || parts[0] === 'max') return 0;
  const quota = Number(parts[0]);
  const period = Number(parts[1]);
  if (!Number.isFinite(quota) || !Number.isFinite(period) || quota <= 0 || period <= 0) return 0;
  return Math.round((quota / period) * 100) / 100;
}

export function readCgroupCpuInfo() {
  // cgroup v2
  try {
    if (fs.existsSync('/sys/fs/cgroup/cpu.stat')) {
      const statRaw = fs.readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8');
      const usageUsec = parseCgroupStatField(statRaw, 'usage_usec');
      let quotaCores = 0;
      if (fs.existsSync('/sys/fs/cgroup/cpu.max')) {
        quotaCores = parseCgroupCpuQuotaCores(fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8'));
      }
      if (usageUsec > 0) {
        return { usageUsec, quotaCores, source: 'cgroup-v2' };
      }
    }
  } catch {
    // Try cgroup v1
  }
  // cgroup v1
  try {
    const usagePath = '/sys/fs/cgroup/cpuacct/cpuacct.usage';
    if (fs.existsSync(usagePath)) {
      const usageNs = Number(fs.readFileSync(usagePath, 'utf8').trim());
      let quotaCores = 0;
      const quotaPath = '/sys/fs/cgroup/cpu/cpu.cfs_quota_us';
      const periodPath = '/sys/fs/cgroup/cpu/cpu.cfs_period_us';
      if (fs.existsSync(quotaPath) && fs.existsSync(periodPath)) {
        const q = fs.readFileSync(quotaPath, 'utf8').trim();
        const p = fs.readFileSync(periodPath, 'utf8').trim();
        quotaCores = parseCgroupCpuQuotaCores(`${q} ${p}`);
      }
      if (Number.isFinite(usageNs) && usageNs > 0) {
        return { usageUsec: usageNs / 1000, quotaCores, source: 'cgroup-v1' };
      }
    }
  } catch {
    // Fallback to host os.cpus()
  }
  return null;
}

export function readContainerUptimeSec() {
  const hostUptime = Math.floor(os.uptime());
  try {
    if (fs.existsSync('/proc/1')) {
      const st = fs.statSync('/proc/1');
      const startMs = st.ctimeMs || st.mtimeMs || 0;
      if (startMs > 0) {
        const containerSec = Math.floor((Date.now() - startMs) / 1000);
        if (containerSec >= 0 && containerSec < hostUptime) {
          return Math.max(containerSec, Math.floor(process.uptime()));
        }
      }
    }
  } catch {
    // Fallback to host uptime
  }
  return hostUptime;
}

export function readCgroupMemInfo(hostTotalBytes = Number.POSITIVE_INFINITY) {
  // cgroup v2 (matches Docker / Pterodactyl / Altare memory display)
  try {
    const maxPath = '/sys/fs/cgroup/memory.max';
    const curPath = '/sys/fs/cgroup/memory.current';
    if (fs.existsSync(maxPath) && fs.existsSync(curPath)) {
      const total = parseCgroupMemoryLimitBytes(fs.readFileSync(maxPath, 'utf8'), hostTotalBytes);
      const current = Number(fs.readFileSync(curPath, 'utf8').trim());
      if (total > 0 && Number.isFinite(current) && current >= 0) {
        let inactiveFile = 0;
        const statPath = '/sys/fs/cgroup/memory.stat';
        if (fs.existsSync(statPath)) {
          inactiveFile = parseCgroupStatField(fs.readFileSync(statPath, 'utf8'), 'inactive_file');
        }
        const used = Math.max(0, Math.min(total, current - inactiveFile));
        const avail = Math.max(0, total - used);
        return {
          totalBytes: total,
          availableBytes: avail,
          usedBytes: used,
          usedPct: Math.round((used / total) * 1000) / 10,
          source: 'cgroup-v2',
        };
      }
    }
  } catch {
    // Try cgroup v1
  }
  // cgroup v1
  try {
    const maxPath = '/sys/fs/cgroup/memory/memory.limit_in_bytes';
    const curPath = '/sys/fs/cgroup/memory/memory.usage_in_bytes';
    if (fs.existsSync(maxPath) && fs.existsSync(curPath)) {
      const total = parseCgroupMemoryLimitBytes(fs.readFileSync(maxPath, 'utf8'), hostTotalBytes);
      const current = Number(fs.readFileSync(curPath, 'utf8').trim());
      if (total > 0 && Number.isFinite(current) && current >= 0) {
        let inactiveFile = 0;
        const statPath = '/sys/fs/cgroup/memory/memory.stat';
        if (fs.existsSync(statPath)) {
          inactiveFile = parseCgroupStatField(fs.readFileSync(statPath, 'utf8'), 'total_inactive_file');
        }
        const used = Math.max(0, Math.min(total, current - inactiveFile));
        const avail = Math.max(0, total - used);
        return {
          totalBytes: total,
          availableBytes: avail,
          usedBytes: used,
          usedPct: Math.round((used / total) * 1000) / 10,
          source: 'cgroup-v1',
        };
      }
    }
  } catch {
    // Fallback to /proc/meminfo
  }
  return null;
}

export function readLinuxMemInfo() {
  const hostTotal = os.totalmem();
  const cgroupMem = readCgroupMemInfo(hostTotal);
  if (cgroupMem) {
    return cgroupMem;
  }
  try {
    if (fs.existsSync('/proc/meminfo')) {
      const raw = fs.readFileSync('/proc/meminfo', 'utf8');
      const map = {};
      for (const line of raw.split('\n')) {
        const m = line.match(/^([A-Za-z0-9_()]+):\s+(\d+)\s*kB/i);
        if (m) map[m[1]] = Number(m[2]) * 1024;
      }
      if (map.MemTotal > 0) {
        const avail = map.MemAvailable ?? (map.MemFree || 0) + (map.Buffers || 0) + (map.Cached || 0);
        const total = map.MemTotal;
        const used = Math.max(0, total - avail);
        return {
          totalBytes: total,
          availableBytes: avail,
          usedBytes: used,
          usedPct: Math.round((used / total) * 1000) / 10,
        };
      }
    }
  } catch {
    // Fallback to os module
  }
  const total = hostTotal;
  const avail = os.freemem();
  const used = Math.max(0, total - avail);
  return {
    totalBytes: total,
    availableBytes: avail,
    usedBytes: used,
    usedPct: total > 0 ? Math.round((used / total) * 1000) / 10 : 0,
  };
}

export function readDiskInfo(targetPath = '/') {
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(targetPath);
      const totalBytes = Number(st.blocks || 0) * Number(st.bsize || 0);
      const freeBytes = Number(st.bavail || st.bfree || 0) * Number(st.bsize || 0);
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      return {
        totalBytes,
        freeBytes,
        usedBytes,
        usedPct: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0,
      };
    }
  } catch {
    // Ignore unsupported platform
  }
  return { totalBytes: 0, freeBytes: 0, usedBytes: 0, usedPct: 0 };
}

export function detectCloudflaredRunning() {
  try {
    if (fs.existsSync('/proc')) {
      for (const entry of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const comm = fs.readFileSync(`/proc/${entry}/comm`, 'utf8').trim();
          if (comm === 'cloudflared') {
            return { running: true, pid: Number(entry) };
          }
        } catch {
          // Process exited or unreadable
        }
      }
      return { running: false, pid: null };
    }
  } catch {
    // Non-Linux environment
  }
  return { running: null, pid: null };
}

function tailBoundedLogFile(filePath, maxLines = 30) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const stat = fs.statSync(filePath);
    if (stat.size > MAX_LOG_FILE_BYTES) {
      // Auto-clean oversized log file cleanly keeping tail 64 KB
      const keepBytes = 64 * 1024;
      const fd = fs.openSync(filePath, 'r');
      const buf = Buffer.alloc(keepBytes);
      fs.readSync(fd, buf, 0, keepBytes, Math.max(0, stat.size - keepBytes));
      fs.closeSync(fd);
      const clipped = buf.toString('utf8').split('\n').slice(1).join('\n');
      fs.writeFileSync(filePath, clipped, 'utf8');
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-maxLines)
      .map((line) => sanitizeLogMessage(line));
  } catch {
    return [];
  }
}

async function readJsonBody(req, maxBytes = 512 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Payload too large');
    chunks.push(chunk);
  }
  const rawText = Buffer.concat(chunks).toString('utf8');
  return { rawText, parsed: rawText ? JSON.parse(rawText) : {} };
}

export function createAltareYtBridgeServer(customConfig = {}) {
  const env = { ...loadBridgeEnv(), ...(customConfig.env || {}) };
  const secret = String(customConfig.secret ?? env.BRIDGE_SECRET ?? '').trim();
  const port = Number(customConfig.port ?? env.BRIDGE_PORT ?? env.PORT ?? 8787) || 8787;
  const host = String(customConfig.host ?? env.BRIDGE_HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const configuredCookiesPath = String(customConfig.cookiesPath ?? env.COOKIES_PATH ?? '').trim();
  const ytBin = resolveYtDlpBinary(String(customConfig.ytBin ?? env.YT_DLP_BIN ?? '').trim());
  const allowedOrigins = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const originAllowlist = allowedOrigins.length > 0 ? allowedOrigins : DEFAULT_ALLOWED_ORIGINS;

  const urlCache = new Map();
  const inflightExtracts = new Map();
  const queuedExtractEntries = new Map();
  const highPriorityExtractQueue = [];
  const lowPriorityExtractQueue = [];
  let activeYtDlpExtracts = 0;
  let lastHighPriorityStreamAtMs = 0;
  const maxConcurrentExtracts = Math.max(1, Number(customConfig.maxConcurrentExtracts) || 1);
  const prefetchQuietAfterStreamMs = Math.max(
    0,
    Number(customConfig.prefetchQuietAfterStreamMs ?? 5_000)
  );
  const failedExtractCooldowns = new Map();
  const lastStreamErrorLogByKey = new Map();
  const seenAdminNonces = new Map();
  const logs = [];
  const historySamples = [];
  let totalLogAutoCleaned = 0;
  let lastCpuSnapshot = null;
  let lastBytesSnapshot = { atMs: Date.now(), bytes: 0 };
  let lastAuthAlert = null;
  let cookiesPathCache = { value: '', checkedAtMs: 0 };
  const COOKIES_PATH_CACHE_TTL_MS = 15_000;

  function getCachedCookiesPath({ force = false } = {}) {
    const now = Date.now();
    if (!force && cookiesPathCache.checkedAtMs > 0 && now - cookiesPathCache.checkedAtMs < COOKIES_PATH_CACHE_TTL_MS) {
      return cookiesPathCache.value;
    }
    const resolved = resolveCookiesPath(configuredCookiesPath);
    cookiesPathCache = { value: resolved, checkedAtMs: now };
    return resolved;
  }

  const stats = {
    startedAtIso: new Date().toISOString(),
    totalRequests: 0,
    healthChecks: 0,
    streamHits: 0,
    cacheHits: 0,
    cacheMisses: 0,
    ytDlpExtracts: 0,
    ytDlpFailures: 0,
    upstream403Retries: 0,
    bytesServedTotal: 0,
    activeStreams: 0,
    lastExtractLatencyMs: 0,
    avgExtractLatencyMs: 0,
    lastSuccessAt: null,
    lastErrorAt: null,
  };

  function appendLog(level, category, message, meta = {}) {
    const now = Date.now();
    // Auto-prune logs older than 6 hours first
    while (logs.length > 0 && now - logs[0].tsMs > LOG_TTL_MS) {
      logs.shift();
      totalLogAutoCleaned += 1;
    }
    while (logs.length >= MAX_LOGS) {
      logs.shift();
      totalLogAutoCleaned += 1;
    }
    logs.push({
      id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
      tsMs: now,
      tsIso: new Date(now).toISOString(),
      level: String(level || 'info'),
      category: String(category || 'system'),
      message: sanitizeLogMessage(message),
      videoId: meta.videoId && isValidYouTubeVideoId(meta.videoId) ? meta.videoId : undefined,
      latencyMs: Number.isFinite(meta.latencyMs) ? Math.round(meta.latencyMs) : undefined,
    });
  }

  let lastCgroupCpuSnapshot = null;

  function computeCpuUsagePct() {
    const cg = readCgroupCpuInfo();
    if (cg && cg.usageUsec > 0) {
      const nowUsec = Number(process.hrtime.bigint() / 1000n);
      const effectiveCores = cg.quotaCores > 0 ? cg.quotaCores : Math.max(1, os.cpus().length);
      if (!lastCgroupCpuSnapshot) {
        lastCgroupCpuSnapshot = { usageUsec: cg.usageUsec, wallUsec: nowUsec, quotaCores: effectiveCores };
        return 0;
      }
      const dUsage = cg.usageUsec - lastCgroupCpuSnapshot.usageUsec;
      const dWall = nowUsec - lastCgroupCpuSnapshot.wallUsec;
      lastCgroupCpuSnapshot = { usageUsec: cg.usageUsec, wallUsec: nowUsec, quotaCores: effectiveCores };
      if (dWall <= 0 || dUsage < 0) return 0;
      return Math.max(0, Math.min(100, Math.round(((dUsage / dWall) / effectiveCores) * 1000) / 10));
    }
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const c of cpus) {
      idle += c.times.idle;
      total += c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle;
    }
    if (!lastCpuSnapshot) {
      lastCpuSnapshot = { idle, total };
      const load1 = os.loadavg()[0] || 0;
      return cpus.length > 0 ? Math.min(100, Math.round((load1 / cpus.length) * 1000) / 10) : 0;
    }
    const diffIdle = idle - lastCpuSnapshot.idle;
    const diffTotal = total - lastCpuSnapshot.total;
    lastCpuSnapshot = { idle, total };
    if (diffTotal <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round(((diffTotal - diffIdle) / diffTotal) * 1000) / 10));
  }

  function recordTelemetrySample() {
    const now = Date.now();
    const mem = readLinuxMemInfo();
    const cpuPct = computeCpuUsagePct();
    const dtSec = Math.max(0.5, (now - lastBytesSnapshot.atMs) / 1000);
    const deltaBytes = Math.max(0, stats.bytesServedTotal - lastBytesSnapshot.bytes);
    const kbpsOut = Math.round(((deltaBytes / 1024) / dtSec) * 10) / 10;
    lastBytesSnapshot = { atMs: now, bytes: stats.bytesServedTotal };

    historySamples.push({
      tsMs: now,
      tsIso: new Date(now).toISOString(),
      cpuPct,
      ramPct: mem.usedPct,
      ramUsedMb: Math.round(mem.usedBytes / (1024 * 1024)),
      kbpsOut,
      activeStreams: stats.activeStreams,
      extractMs: stats.lastExtractLatencyMs,
    });
    if (historySamples.length > MAX_HISTORY_SAMPLES) {
      historySamples.shift();
    }
  }

  recordTelemetrySample();
  const sampleTimer = customConfig.disableSampleTimer
    ? null
    : setInterval(recordTelemetrySample, SAMPLE_INTERVAL_MS);
  if (sampleTimer && typeof sampleTimer.unref === 'function') sampleTimer.unref();

  const potPingUrl = String(customConfig.potPingUrl ?? env.POT_PING_URL ?? 'http://127.0.0.1:4416/ping').trim();
  let potHealthCache = { active: false, checkedAtMs: 0 };
  const POT_CACHE_TTL_MS = 30_000;

  async function checkPotServerActive({ force = false } = {}) {
    if (!potPingUrl) return false;
    const now = Date.now();
    if (!force && potHealthCache.checkedAtMs > 0 && now - potHealthCache.checkedAtMs < POT_CACHE_TTL_MS) {
      return potHealthCache.active;
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 500);
    let active = false;
    try {
      const r = await fetch(potPingUrl, { signal: ac.signal });
      active = r.ok;
    } catch {
      active = false;
    } finally {
      clearTimeout(timer);
    }
    potHealthCache = { active, checkedAtMs: Date.now() };
    return active;
  }

  const warpProxyUrl = String(
    customConfig.warpProxyUrl ?? env.WARP_PROXY_URL ?? 'socks5://127.0.0.1:40000'
  ).trim();
  let warpHealthCache = { active: false, checkedAtMs: 0 };
  const WARP_CACHE_TTL_MS = 30_000;
  const fallbackAlertByVideoId = new Map();
  const viaWarpByVideoId = new Map();
  const extractStrategyByVideoId = new Map();
  let cookiesPotTimeoutStreak = 0;
  let preferNoPotUntilMs = 0;
  let preferWarpUntilMs = 0;

  function pruneExpiredCooldowns(nowMs = Date.now()) {
    for (const [k, entry] of failedExtractCooldowns.entries()) {
      if (!entry || entry.untilMs <= nowMs) {
        failedExtractCooldowns.delete(k);
      }
    }
    while (failedExtractCooldowns.size > 400) {
      const oldestKey = failedExtractCooldowns.keys().next().value;
      if (!oldestKey) break;
      failedExtractCooldowns.delete(oldestKey);
    }
  }

  function getActiveExtractCooldown(videoId, nowMs = Date.now()) {
    const entry = failedExtractCooldowns.get(videoId);
    if (!entry) return null;
    if (entry.untilMs <= nowMs) {
      failedExtractCooldowns.delete(videoId);
      return null;
    }
    return entry;
  }

  function shouldLogStreamError(videoId, code, nowMs = Date.now()) {
    const key = `${videoId}:${code || 'err'}`;
    const last = lastStreamErrorLogByKey.get(key) || 0;
    if (nowMs - last < 15_000) return false;
    lastStreamErrorLogByKey.set(key, nowMs);
    if (lastStreamErrorLogByKey.size > 200) {
      const oldestKey = lastStreamErrorLogByKey.keys().next().value;
      if (oldestKey) lastStreamErrorLogByKey.delete(oldestKey);
    }
    return true;
  }

  function parseProxyHostPort(rawProxyUrl) {
    try {
      const parsed = new URL(rawProxyUrl);
      const port = Number(parsed.port || 0);
      if (!parsed.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
      return { host: parsed.hostname, port };
    } catch {
      return null;
    }
  }

  function checkWarpProxyActive({ force = false } = {}) {
    const target = parseProxyHostPort(warpProxyUrl);
    if (!target) return Promise.resolve(false);
    const now = Date.now();
    if (!force && warpHealthCache.checkedAtMs > 0 && now - warpHealthCache.checkedAtMs < WARP_CACHE_TTL_MS) {
      return Promise.resolve(warpHealthCache.active);
    }
    return new Promise((resolve) => {
      let settled = false;
      const socket = new net.Socket();
      const finish = (active) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        warpHealthCache = { active, checkedAtMs: Date.now() };
        resolve(active);
      };
      socket.setTimeout(400);
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
      try {
        socket.connect(target.port, target.host);
      } catch {
        finish(false);
      }
    });
  }

  function curlUpstreamFetch(targetUrl, { method = 'GET', headers = {}, proxyUrl = '', signal } = {}) {
    return new Promise((resolve, reject) => {
      const args = [
        '-sS',
        '-L',
        '--max-redirs',
        '6',
        '--connect-timeout',
        '8',
        '--max-time',
        '300',
        '-D',
        '-',
      ];
      if (proxyUrl) {
        const target = parseProxyHostPort(proxyUrl);
        if (target) {
          args.push('--socks5', `${target.host}:${target.port}`);
        }
      } else {
        args.push('-4');
      }
      if (method === 'HEAD') {
        args.push('-I');
      }
      for (const [k, v] of Object.entries(headers || {})) {
        const cleanVal = String(v ?? '').replace(/[\r\n]+/g, '').trim();
        if (!cleanVal) continue;
        args.push('-H', `${k}: ${cleanVal}`);
      }
      args.push(targetUrl);

      const child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const bodyPass = new PassThrough();
      let bodyClosed = false;
      let headerBuf = Buffer.alloc(0);
      let headerDone = false;
      let settled = false;
      let stderrText = '';

      const safeKillChild = () => {
        try {
          if (child.exitCode === null && !child.killed) {
            child.kill('SIGTERM');
          }
        } catch {
          // Ignore
        }
      };

      let webController = null;
      let webStreamClosed = false;
      const closeWebStream = () => {
        if (webStreamClosed || !webController) return;
        webStreamClosed = true;
        try {
          webController.close();
        } catch {
          // Ignore ERR_INVALID_STATE when consumer already cancelled
        }
      };
      const errorWebStream = (err) => {
        if (webStreamClosed || !webController) return;
        webStreamClosed = true;
        try {
          webController.error(err);
        } catch {
          // Ignore ERR_INVALID_STATE when consumer already cancelled
        }
      };

      const safeWriteBody = (data) => {
        if (bodyClosed || webStreamClosed || bodyPass.destroyed || bodyPass.writableEnded || bodyPass.writableFinished) {
          return false;
        }
        try {
          if (webController) {
            webController.enqueue(data instanceof Uint8Array ? data : new Uint8Array(data));
            if (typeof webController.desiredSize === 'number' && webController.desiredSize <= 0) {
              child.stdout?.pause?.();
            }
          } else {
            bodyPass.write(data);
          }
          return true;
        } catch {
          bodyClosed = true;
          webStreamClosed = true;
          return false;
        }
      };

      const safeEndBody = () => {
        if (webController) {
          closeWebStream();
        }
        if (bodyClosed || bodyPass.destroyed || bodyPass.writableEnded || bodyPass.writableFinished) {
          return;
        }
        try {
          bodyPass.end();
        } catch {
          bodyClosed = true;
        }
      };

      const safeDestroyBody = (err) => {
        if (webController) {
          if (err) errorWebStream(err);
          else closeWebStream();
        }
        if (bodyClosed || bodyPass.destroyed) return;
        bodyClosed = true;
        try {
          bodyPass.destroy(err);
        } catch {
          // Ignore
        }
      };

      bodyPass.on('error', () => {
        bodyClosed = true;
      });
      bodyPass.on('close', () => {
        bodyClosed = true;
        safeKillChild();
      });

      const onAbort = () => {
        safeKillChild();
        safeDestroyBody();
        if (!settled) {
          settled = true;
          const abortErr = new Error('The operation was aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        }
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const cleanupSignal = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      const findHeaderEnd = (buf) => {
        const crlf = buf.indexOf('\r\n\r\n');
        if (crlf !== -1) return { idx: crlf, sepLen: 4 };
        const lf = buf.indexOf('\n\n');
        if (lf !== -1) return { idx: lf, sepLen: 2 };
        return null;
      };

      child.stderr.on('data', (chunk) => {
        if (stderrText.length < 1024) stderrText += chunk.toString('utf8');
      });

      child.stdout.on('data', (chunk) => {
        if (headerDone) {
          if (!safeWriteBody(chunk)) {
            safeKillChild();
          }
          return;
        }
        headerBuf = Buffer.concat([headerBuf, chunk]);
        while (!headerDone) {
          const endInfo = findHeaderEnd(headerBuf);
          if (!endInfo) {
            if (headerBuf.length > 64 * 1024) {
              headerDone = true;
              settled = true;
              cleanupSignal();
              safeKillChild();
              reject(new Error('curl header block exceeded 64KB'));
            }
            return;
          }
          const rawBlock = headerBuf.subarray(0, endInfo.idx).toString('latin1');
          headerBuf = headerBuf.subarray(endInfo.idx + endInfo.sepLen);
          const parsed = parseCurlHeaderBlock(rawBlock);
          if (!parsed.status) continue;
          const isIntermediate =
            (parsed.status >= 100 && parsed.status < 200) ||
            (parsed.status >= 300 && parsed.status < 400 && parsed.headers.has('location'));
          if (isIntermediate) continue;

          headerDone = true;
          settled = true;
          const webBody =
            method === 'HEAD'
              ? null
              : new ReadableStream(
                  {
                    start(controller) {
                      webController = controller;
                    },
                    pull() {
                      if (!webStreamClosed && !bodyClosed) {
                        child.stdout?.resume?.();
                      }
                    },
                    cancel() {
                      webStreamClosed = true;
                      bodyClosed = true;
                      safeKillChild();
                      safeDestroyBody();
                    },
                  },
                  { highWaterMark: 4 }
                );
          if (method !== 'HEAD' && headerBuf.length > 0) {
            if (!safeWriteBody(headerBuf)) {
              safeKillChild();
            }
          }
          headerBuf = Buffer.alloc(0);
          resolve({
            status: parsed.status,
            ok: parsed.ok,
            headers: parsed.headers,
            body: webBody,
          });
          if (method === 'HEAD') {
            safeEndBody();
          }
        }
      });

      child.on('error', (err) => {
        cleanupSignal();
        safeDestroyBody(err);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      child.on('close', (code) => {
        cleanupSignal();
        if (!settled) {
          settled = true;
          const detail = stderrText.trim() || `curl exited with code ${code}`;
          reject(new Error(detail));
          safeDestroyBody();
          return;
        }
        safeEndBody();
      });
    });
  }

  const extractFn =
    typeof customConfig.extractAudioUrl === 'function'
      ? customConfig.extractAudioUrl
      : async (videoId) => {
          const masterCookiesPath = getCachedCookiesPath();
          const [potAvailable, useWarpProxy] = await Promise.all([
            checkPotServerActive(),
            checkWarpProxyActive(),
          ]);
          const parseUrl = (stdout) =>
            String(stdout || '')
              .split(/\r?\n/)
              .map((s) => s.trim())
              .find((s) => /^https:\/\//i.test(s));

          const ytdlpTimeoutMs = Math.max(
            15_000,
            Number(customConfig.ytdlpTimeoutMs) || DEFAULT_YTDLP_TIMEOUT_MS
          );
          // Hard total deadline across primary + fallbacks so a single song never stalls for 70+ seconds.
          const totalBudgetMs = Math.max(20_000, Math.min(ytdlpTimeoutMs + 4_000, 34_000));
          const deadlineMs = Date.now() + totalBudgetMs;
          const capAttemptTimeout = (desiredMs) => {
            const remainingMs = deadlineMs - Date.now();
            if (remainingMs < 6_000) return 0;
            return Math.min(desiredMs, remainingMs);
          };
          const fallbackTimeoutMs = Math.min(ytdlpTimeoutMs, 15_000);
          const nowMs = Date.now();
          const skipPotFirst = potAvailable && nowMs < preferNoPotUntilMs;
          const tryWarpFirst = useWarpProxy && nowMs < preferWarpUntilMs;
          const primaryUsePot = potAvailable && !skipPotFirst;
          // Fail fast if bgutil-pot hangs so direct cookies fallback still has ~16s inside the 34s budget.
          const primaryTimeoutMs = primaryUsePot
            ? Math.min(ytdlpTimeoutMs, 18_000)
            : Math.min(ytdlpTimeoutMs, 22_000);

          const runWithOptionalCookies = async ({
            cookies = '',
            usePotAlways = false,
            proxyUrl = '',
            playerClient = '',
            timeoutMs = ytdlpTimeoutMs,
          }) => {
            const args = buildYtDlpExtractArgs(videoId, cookies, {
              usePotAlways,
              proxyUrl,
              playerClient,
            });
            const execEnv = proxyUrl
              ? { ...process.env, NO_PROXY: '127.0.0.1,localhost' }
              : process.env;
            if (cookies) {
              return withReadOnlyCookiesCopy(cookies, async (scratchCookies) => {
                const ckArgs = buildYtDlpExtractArgs(videoId, scratchCookies, {
                  usePotAlways,
                  proxyUrl,
                  playerClient,
                });
                return runYtDlpCommand(ytBin, ckArgs, {
                  timeoutMs,
                  maxBuffer: 1024 * 1024,
                  env: execEnv,
                });
              });
            }
            return runYtDlpCommand(ytBin, args, {
              timeoutMs,
              maxBuffer: 1024 * 1024,
              env: execEnv,
            });
          };

          const finishSuccess = (url, { viaWarp = false, strategy = 'cookies', alert = null } = {}) => {
            if (alert) {
              fallbackAlertByVideoId.set(videoId, alert);
            } else {
              fallbackAlertByVideoId.delete(videoId);
            }
            viaWarpByVideoId.set(videoId, viaWarp);
            extractStrategyByVideoId.set(videoId, strategy);
            return url;
          };

          // Fast path: if WARP/tv_simply recently proved reliable while cookies timed out/stalled, try it first!
          if (tryWarpFirst) {
            const warpFastTimeoutMs = capAttemptTimeout(fallbackTimeoutMs);
            if (warpFastTimeoutMs > 0) {
              try {
                const warpFastRes = await runWithOptionalCookies({
                  usePotAlways: false,
                  proxyUrl: warpProxyUrl,
                  playerClient: 'tv_simply',
                  timeoutMs: warpFastTimeoutMs,
                });
                const fastLine = parseUrl(warpFastRes?.stdout);
                if (fastLine) {
                  return finishSuccess(fastLine, { viaWarp: true, strategy: 'WARP·fast' });
                }
              } catch (fastErr) {
                const rescuedFast = extractRescuedAudioUrlFromError(fastErr);
                if (rescuedFast) {
                  return finishSuccess(rescuedFast, { viaWarp: true, strategy: 'WARP·rescued' });
                }
                preferWarpUntilMs = 0;
              }
            }
          }

          let primaryErrText = '';
          if (masterCookiesPath) {
            const effPrimaryTimeoutMs = capAttemptTimeout(primaryTimeoutMs) || Math.min(primaryTimeoutMs, 15_000);
            try {
              const execRes = await runWithOptionalCookies({
                cookies: masterCookiesPath,
                usePotAlways: primaryUsePot,
                timeoutMs: effPrimaryTimeoutMs,
              });
              const line = parseUrl(execRes?.stdout);
              if (line) {
                if (primaryUsePot) cookiesPotTimeoutStreak = 0;
                return finishSuccess(line, {
                  viaWarp: false,
                  strategy: primaryUsePot ? 'cookies+pot' : 'cookies',
                });
              }
              primaryErrText = 'yt-dlp returned empty audio URL';
            } catch (err) {
              const rescuedUrl = extractRescuedAudioUrlFromError(err);
              if (rescuedUrl) {
                appendLog('info', 'extract', 'URL audio berhasil diselamatkan dari output yt-dlp', { videoId });
                return finishSuccess(rescuedUrl, { viaWarp: false, strategy: 'cookies·rescued' });
              }
              primaryErrText = extractYtDlpFailureText(err);
            }
          } else {
            primaryErrText = 'Cookies file missing';
          }

          const primaryClassified = classifyYtDlpError(primaryErrText);
          const isTimeout = primaryClassified.code === 'timeout';

          // If cookies + bgutil-pot timed out, retry once without fetch_pot=always in case bgutil-pot stalled.
          if (masterCookiesPath && isTimeout && primaryUsePot) {
            cookiesPotTimeoutStreak += 1;
            const noPotTimeoutMs = capAttemptTimeout(fallbackTimeoutMs);
            if (noPotTimeoutMs > 0) {
              try {
                const noPotRes = await runWithOptionalCookies({
                  cookies: masterCookiesPath,
                  usePotAlways: false,
                  timeoutMs: noPotTimeoutMs,
                });
                const noPotLine = parseUrl(noPotRes?.stdout);
                if (noPotLine) {
                  preferNoPotUntilMs = Date.now() + 10 * 60_000;
                  appendLog('warn', 'extract', 'Primary PoT timeout, berhasil fallback cookies tanpa PoT (10 menit)', {
                    videoId,
                  });
                  return finishSuccess(noPotLine, { viaWarp: false, strategy: 'cookies·no-pot' });
                }
              } catch (noPotErr) {
                const rescuedNoPot = extractRescuedAudioUrlFromError(noPotErr);
                if (rescuedNoPot) {
                  preferNoPotUntilMs = Date.now() + 10 * 60_000;
                  return finishSuccess(rescuedNoPot, { viaWarp: false, strategy: 'no-pot·rescued' });
                }
              }
            }
          }

          // When cookies are missing/rejected OR timed out, try anonymous extraction via WARP IPv4 + tv_simply
          // (skipping redundant try if we already tried WARP first) or direct anonymous fallback.
          if (!masterCookiesPath || primaryClassified.isAuthIssue || isTimeout) {
            if (useWarpProxy && !tryWarpFirst) {
              const warpTimeoutMs = capAttemptTimeout(fallbackTimeoutMs);
              if (warpTimeoutMs > 0) {
                try {
                  const warpRes = await runWithOptionalCookies({
                    usePotAlways: isTimeout ? false : potAvailable,
                    proxyUrl: warpProxyUrl,
                    playerClient: 'tv_simply',
                    timeoutMs: warpTimeoutMs,
                  });
                  const warpLine = parseUrl(warpRes?.stdout);
                  if (warpLine) {
                    if (isTimeout) {
                      preferWarpUntilMs = Date.now() + 5 * 60_000;
                    }
                    appendLog(
                      'warn',
                      'extract',
                      isTimeout
                        ? 'Ekstraksi cookies timeout, berhasil fallback via WARP/tv_simply'
                        : `Cookies ditolak (${primaryClassified.code}), berhasil fallback tanpa cookies via WARP/tv_simply`,
                      { videoId }
                    );
                    return finishSuccess(warpLine, {
                      viaWarp: true,
                      strategy: isTimeout ? 'WARP·timeout-fb' : 'WARP',
                      alert: primaryClassified.isAuthIssue ? primaryClassified : null,
                    });
                  }
                } catch (warpErr) {
                  const rescuedWarpUrl = extractRescuedAudioUrlFromError(warpErr);
                  if (rescuedWarpUrl) {
                    if (isTimeout) {
                      preferWarpUntilMs = Date.now() + 5 * 60_000;
                    }
                    appendLog(
                      'warn',
                      'extract',
                      `Fallback URL audio WARP berhasil diselamatkan (${primaryClassified.code})`,
                      { videoId }
                    );
                    return finishSuccess(rescuedWarpUrl, {
                      viaWarp: true,
                      strategy: 'WARP·rescued',
                      alert: primaryClassified.isAuthIssue ? primaryClassified : null,
                    });
                  }
                }
              }
            }

            if (masterCookiesPath && primaryClassified.isAuthIssue) {
              const anonTimeoutMs = capAttemptTimeout(fallbackTimeoutMs);
              if (anonTimeoutMs > 0) {
                try {
                  const anonRes = await runWithOptionalCookies({
                    usePotAlways: potAvailable,
                    timeoutMs: anonTimeoutMs,
                  });
                  const anonLine = parseUrl(anonRes?.stdout);
                  if (anonLine) {
                    appendLog('warn', 'extract', `Cookies ditolak (${primaryClassified.code}), berhasil fallback tanpa cookies`, {
                      videoId,
                    });
                    return finishSuccess(anonLine, {
                      viaWarp: false,
                      strategy: 'anon',
                      alert: primaryClassified,
                    });
                  }
                } catch (anonErr) {
                  const rescuedAnonUrl = extractRescuedAudioUrlFromError(anonErr);
                  if (rescuedAnonUrl) {
                    appendLog('warn', 'extract', `Cookies ditolak (${primaryClassified.code}), URL fallback berhasil diselamatkan`, {
                      videoId,
                    });
                    return finishSuccess(rescuedAnonUrl, {
                      viaWarp: false,
                      strategy: 'anon·rescued',
                      alert: primaryClassified,
                    });
                  }
                }
              }
            }
          }

          if (cookiesPotTimeoutStreak >= 2) {
            preferNoPotUntilMs = Date.now() + 10 * 60_000;
          }
          fallbackAlertByVideoId.delete(videoId);
          viaWarpByVideoId.delete(videoId);
          extractStrategyByVideoId.delete(videoId);
          throw new Error(primaryErrText);
        };

  const hasCustomFetchUpstream = typeof customConfig.fetchUpstream === 'function';
  const fetchUpstream = hasCustomFetchUpstream ? customConfig.fetchUpstream : fetch;

  async function fetchUpstreamSmart(targetUrl, opts = {}, { viaWarp = false } = {}) {
    if (hasCustomFetchUpstream) {
      return fetchUpstream(targetUrl, opts);
    }
    if (viaWarp && warpProxyUrl) {
      return curlUpstreamFetch(targetUrl, { ...opts, proxyUrl: warpProxyUrl });
    }
    try {
      return await fetch(targetUrl, opts);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      // Altare container Node.js fetch() can hit dual-stack/IPv6 ETIMEDOUT on GoogleVideo redirects.
      return curlUpstreamFetch(targetUrl, { ...opts, proxyUrl: '' });
    }
  }

  function drainExtractQueue() {
    while (activeYtDlpExtracts < maxConcurrentExtracts) {
      const next = highPriorityExtractQueue.shift() || lowPriorityExtractQueue.shift();
      if (!next) break;
      queuedExtractEntries.delete(next.videoId);
      activeYtDlpExtracts += 1;
      next.start();
    }
  }

  function promoteQueuedExtract(videoId) {
    const entry = queuedExtractEntries.get(videoId);
    if (!entry || entry.priority === 'high') return;
    const idx = lowPriorityExtractQueue.indexOf(entry);
    if (idx !== -1) {
      lowPriorityExtractQueue.splice(idx, 1);
      entry.priority = 'high';
      highPriorityExtractQueue.push(entry);
    }
  }

  function acquireExtractSlot(videoId, priority = 'high') {
    const normalizedPriority = priority === 'low' ? 'low' : 'high';
    if (activeYtDlpExtracts < maxConcurrentExtracts && highPriorityExtractQueue.length === 0) {
      activeYtDlpExtracts += 1;
      return Promise.resolve({ waitMs: 0 });
    }
    const queuedAtMs = Date.now();
    return new Promise((resolve) => {
      const entry = {
        videoId,
        priority: normalizedPriority,
        start: () => resolve({ waitMs: Date.now() - queuedAtMs }),
      };
      queuedExtractEntries.set(videoId, entry);
      if (normalizedPriority === 'high') {
        highPriorityExtractQueue.push(entry);
      } else {
        lowPriorityExtractQueue.push(entry);
      }
      drainExtractQueue();
    });
  }

  function releaseExtractSlot() {
    activeYtDlpExtracts = Math.max(0, activeYtDlpExtracts - 1);
    drainExtractQueue();
  }

  async function getCachedOrExtractAudioUrl(
    videoId,
    { forceRefresh = false, priority = 'high', markStreamActivity = false } = {}
  ) {
    if (markStreamActivity) {
      lastHighPriorityStreamAtMs = Date.now();
    }
    if (!forceRefresh && urlCache.has(videoId)) {
      const cached = urlCache.get(videoId);
      const now = Date.now();
      if (cached && cached.url && cached.expiresAtMs - now > 180_000) {
        stats.cacheHits += 1;
        return cached.url;
      }
      urlCache.delete(videoId);
    }

    if (!forceRefresh) {
      const cooldown = getActiveExtractCooldown(videoId);
      if (cooldown) {
        const retryAfterSec = Math.max(1, Math.ceil((cooldown.untilMs - Date.now()) / 1000));
        const cdErr = new Error(cooldown.detail || 'yt-dlp cooldown active');
        cdErr.isBridgeExtractError = true;
        cdErr.fromCooldown = true;
        cdErr.alreadyLogged = true;
        cdErr.bridgeErrorCode = cooldown.code || 'extract_failed';
        cdErr.retryAfterSec = retryAfterSec;
        throw cdErr;
      }
    }

    stats.cacheMisses += 1;
    if (inflightExtracts.has(videoId)) {
      if (priority === 'high') {
        promoteQueuedExtract(videoId);
      }
      return inflightExtracts.get(videoId);
    }

    const job = (async () => {
      const { waitMs } = await acquireExtractSlot(videoId, priority);
      const startedMs = Date.now();
      try {
        stats.ytDlpExtracts += 1;
        const directUrl = await extractFn(videoId);
        const latencyMs = Date.now() - startedMs;
        stats.lastExtractLatencyMs = latencyMs;
        stats.avgExtractLatencyMs =
          stats.avgExtractLatencyMs > 0
            ? Math.round(stats.avgExtractLatencyMs * 0.7 + latencyMs * 0.3)
            : latencyMs;
        stats.lastSuccessAt = new Date().toISOString();

        const now = Date.now();
        const urlExp = extractGoogleVideoExpiryMs(directUrl);
        const maxCacheMs = 3 * 60 * 60 * 1000;
        const expiresAtMs = urlExp > now ? Math.min(urlExp, now + maxCacheMs) : now + maxCacheMs;
        const viaWarp = Boolean(viaWarpByVideoId.get(videoId));
        const strategy = extractStrategyByVideoId.get(videoId) || (viaWarp ? 'WARP' : '');
        viaWarpByVideoId.delete(videoId);
        extractStrategyByVideoId.delete(videoId);
        failedExtractCooldowns.delete(videoId);
        urlCache.set(videoId, { url: directUrl, savedAtMs: now, expiresAtMs, viaWarp });
        if (urlCache.size > 400) {
          const oldestKey = urlCache.keys().next().value;
          if (oldestKey) urlCache.delete(oldestKey);
        }
        const fallbackAlert = fallbackAlertByVideoId.get(videoId);
        fallbackAlertByVideoId.delete(videoId);
        if (fallbackAlert) {
          lastAuthAlert = {
            code: fallbackAlert.code,
            title: fallbackAlert.title,
            detail: fallbackAlert.detail,
            hint: fallbackAlert.hint,
            videoId,
            atIso: stats.lastSuccessAt,
          };
        } else {
          lastAuthAlert = null;
        }
        const metaParts = [`${latencyMs} ms`];
        if (waitMs >= 100) metaParts.push(`antre ${waitMs} ms`);
        if (strategy) metaParts.push(strategy);
        appendLog('info', 'extract', `Ekstrak audio berhasil (${metaParts.join(' · ')})`, {
          videoId,
          latencyMs,
        });
        return directUrl;
      } catch (err) {
        stats.ytDlpFailures += 1;
        stats.lastErrorAt = new Date().toISOString();
        const classified = classifyYtDlpError(err?.message || 'error');
        const cooldownMs = Number(customConfig.extractFailureCooldownMs ?? computeExtractCooldownMs(classified.code));
        if (cooldownMs > 0) {
          const nowFail = Date.now();
          failedExtractCooldowns.set(videoId, {
            code: classified.code,
            detail: classified.detail,
            untilMs: nowFail + cooldownMs,
          });
          pruneExpiredCooldowns(nowFail);
        }
        if (classified.isAuthIssue || classified.code === 'rate_limited') {
          lastAuthAlert = {
            code: classified.code,
            title: classified.title,
            detail: classified.detail,
            hint: classified.hint,
            videoId,
            atIso: stats.lastErrorAt,
          };
        }
        appendLog('error', 'extract', `Gagal ekstrak audio (${classified.code}): ${classified.detail}`, {
          videoId,
          latencyMs: Date.now() - startedMs,
        });
        const wrappedErr = err instanceof Error ? err : new Error(String(err || 'yt-dlp extraction failed'));
        wrappedErr.isBridgeExtractError = true;
        wrappedErr.alreadyLogged = true;
        wrappedErr.bridgeErrorCode = classified.code;
        wrappedErr.retryAfterSec = Math.max(1, Math.ceil(Math.max(0, cooldownMs) / 1000));
        throw wrappedErr;
      } finally {
        inflightExtracts.delete(videoId);
        releaseExtractSlot();
      }
    })();

    inflightExtracts.set(videoId, job);
    return job;
  }

  function buildCookiesSnapshot() {
    const activePath = getCachedCookiesPath({ force: true });
    if (!activePath) {
      return {
        ready: false,
        path: '',
        sizeBytes: 0,
        updatedAtIso: null,
        parsed: parseAndValidateNetscapeCookies(''),
        authAlert: lastAuthAlert,
      };
    }
    try {
      const stat = fs.statSync(activePath);
      const raw = fs.readFileSync(activePath, 'utf8');
      const parsed = parseAndValidateNetscapeCookies(raw);
      return {
        ready: parsed.valid && parsed.status !== 'expired',
        path: activePath,
        sizeBytes: stat.size,
        updatedAtIso: stat.mtime.toISOString(),
        parsed,
        authAlert: lastAuthAlert,
      };
    } catch {
      return {
        ready: false,
        path: activePath,
        sizeBytes: 0,
        updatedAtIso: null,
        parsed: parseAndValidateNetscapeCookies(''),
        authAlert: lastAuthAlert,
      };
    }
  }

  function writeCookiesAtomically(rawCookiesText) {
    const parsed = parseAndValidateNetscapeCookies(rawCookiesText);
    if (!parsed.valid) {
      return {
        ok: false,
        error:
          'Format cookies bukan Netscape HTTP Cookie yang valid atau tidak memiliki domain YouTube/Google.',
        parsed,
      };
    }

    const existing = resolveCookiesPath(configuredCookiesPath);
    const writeTargets = Array.from(
      new Set([configuredCookiesPath, existing, '/tmp/c', '/root/c.txt'].filter(Boolean))
    );
    const savedPaths = [];
    for (const target of writeTargets) {
      try {
        const dir = path.dirname(target);
        if (!fs.existsSync(dir)) continue;
        if (fs.existsSync(target)) {
          try {
            fs.copyFileSync(target, `${target}.bak`);
          } catch {
            // Ignore backup write errors
          }
        }
        fs.writeFileSync(target, String(rawCookiesText).replace(/\r\n/g, '\n'), {
          encoding: 'utf8',
          mode: 0o600,
        });
        try {
          fs.chmodSync(target, 0o600);
        } catch {
          // Ignore chmod error
        }
        savedPaths.push(target);
      } catch {
        // Ignore read-only path
      }
    }
    if (savedPaths.length === 0) {
      return { ok: false, error: 'Tidak ada path cookies yang bisa ditulisi di VPS.' };
    }
    urlCache.clear();
    failedExtractCooldowns.clear();
    cookiesPotTimeoutStreak = 0;
    preferNoPotUntilMs = 0;
    preferWarpUntilMs = 0;
    lastAuthAlert = null;
    cookiesPathCache = { value: savedPaths[0], checkedAtMs: Date.now() };
    appendLog('info', 'cookies', `Cookies diperbarui (${parsed.totalCookies} entri, ${savedPaths[0]})`);
    return { ok: true, savedPaths, cookies: buildCookiesSnapshot() };
  }

  function buildTelemetrySnapshot() {
    const now = Date.now();
    while (logs.length > 0 && now - logs[0].tsMs > LOG_TTL_MS) {
      logs.shift();
      totalLogAutoCleaned += 1;
    }
    const mem = readLinuxMemInfo();
    const disk = readDiskInfo('/');
    const cookies = buildCookiesSnapshot();
    const cloudflared = detectCloudflaredRunning();
    const cacheItems = [];
    for (const [vid, item] of urlCache.entries()) {
      cacheItems.push({
        videoId: vid,
        savedAtIso: new Date(item.savedAtMs).toISOString(),
        ttlSec: Math.max(0, Math.round((item.expiresAtMs - now) / 1000)),
      });
    }

    return {
      ok: true,
      capturedAtIso: new Date().toISOString(),
      system: {
        hostname: os.hostname(),
        platform: `${os.platform()}/${os.arch()}`,
        nodeVersion: process.version,
        ytBin,
        cpuCores: readCgroupCpuInfo()?.quotaCores || os.cpus().length,
        loadAvg: os.loadavg().map((n) => Math.round(n * 100) / 100),
        cpuPct: historySamples[historySamples.length - 1]?.cpuPct ?? 0,
        mem,
        disk,
        osUptimeSec: readContainerUptimeSec(),
        processUptimeSec: Math.floor(process.uptime()),
        processRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        cloudflared,
      },
      bridge: {
        ...stats,
        cacheSize: urlCache.size,
        cooldownCount: failedExtractCooldowns.size,
        ytDlpActive: activeYtDlpExtracts,
        ytDlpQueueDepth: highPriorityExtractQueue.length + lowPriorityExtractQueue.length,
        maxConcurrentExtracts,
        cacheItems: cacheItems.slice(-25).reverse(),
        secretConfigured: Boolean(secret),
        potServerActive: potHealthCache.active,
        warpProxyActive: warpHealthCache.active,
      },
      cookies,
      history: historySamples.slice(),
      logsPolicy: {
        maxEntries: MAX_LOGS,
        maxAgeHours: Math.round(LOG_TTL_MS / 3600000),
        autoCleanedCount: totalLogAutoCleaned,
        currentCount: logs.length,
      },
      logs: logs.slice().reverse(),
      systemLogTail: {
        bridge: tailBoundedLogFile('/tmp/b.log', 20),
        cloudflared: tailBoundedLogFile('/tmp/cf.log', 20),
      },
    };
  }

  function sendJson(res, status, data, corsOrigin) {
    const headers = buildBridgeCorsHeaders(corsOrigin, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.writeHead(status, headers);
    res.end(JSON.stringify(data));
  }

  const server = http.createServer(async (req, res) => {
    stats.totalRequests += 1;
    const corsOrigin = resolveCorsOrigin(req.headers.origin || '', originAllowlist);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, buildBridgeCorsHeaders(corsOrigin));
      res.end();
      return;
    }

    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { ok: false, error: 'Bad URL' }, corsOrigin);
      return;
    }

    // Authenticated Admin Endpoints (Edge -> VPS via HMAC-SHA256)
    if (reqUrl.pathname.startsWith('/admin/')) {
      if (!secret) {
        sendJson(res, 503, { ok: false, error: 'Bridge secret not configured' }, corsOrigin);
        return;
      }

      let rawBody = '';
      let parsedBody = {};
      if (req.method === 'POST') {
        try {
          const bodyData = await readJsonBody(req);
          rawBody = bodyData.rawText;
          parsedBody = bodyData.parsed;
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err?.message || 'Invalid JSON body' }, corsOrigin);
          return;
        }
      } else if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' }, corsOrigin);
        return;
      }

      const authCheck = verifyAdminBridgeRequest({
        method: req.method,
        pathname: reqUrl.pathname,
        tsMs: req.headers['x-admin-ts'],
        nonce: req.headers['x-admin-nonce'],
        sig: req.headers['x-admin-sig'],
        bodyText: rawBody,
        secret,
        seenNonces: seenAdminNonces,
      });
      if (!authCheck.ok) {
        appendLog('warn', 'auth', `Admin request ditolak (${authCheck.reason})`);
        sendJson(res, 403, { ok: false, error: `Forbidden (${authCheck.reason})` }, corsOrigin);
        return;
      }

      if (reqUrl.pathname === '/admin/telemetry' && req.method === 'GET') {
        recordTelemetrySample();
        sendJson(res, 200, buildTelemetrySnapshot(), corsOrigin);
        return;
      }

      if (reqUrl.pathname === '/admin/cookies' && req.method === 'POST') {
        const result = writeCookiesAtomically(parsedBody?.cookiesText || '');
        sendJson(res, result.ok ? 200 : 400, result, corsOrigin);
        return;
      }

      if (reqUrl.pathname === '/admin/test-extract' && req.method === 'POST') {
        const targetId = extractYouTubeVideoIdInput(parsedBody?.videoId || 'rsaOSb73mO0') || 'rsaOSb73mO0';
        const t0 = Date.now();
        try {
          const mediaUrl = await getCachedOrExtractAudioUrl(targetId, { forceRefresh: true });
          const extractMs = Date.now() - t0;
          let mime = '';
          try {
            mime = new URL(mediaUrl).searchParams.get('mime') || '';
          } catch {
            // Ignore
          }
          const viaWarp = Boolean(urlCache.get(targetId)?.viaWarp);
          const tUp = Date.now();
          const upRes = await fetchUpstreamSmart(
            mediaUrl,
            {
              method: 'GET',
              headers: buildUpstreamRequestHeaders({
                rangeHeader: 'bytes=0-1023',
                viaWarp,
              }),
            },
            { viaWarp }
          );
          try {
            upRes.body?.cancel?.();
          } catch {
            // Ignore
          }
          const upstreamMs = Date.now() - tUp;
          const upOk = upRes.ok || upRes.status === 206;
          sendJson(
            res,
            upOk ? 200 : 422,
            {
              ok: upOk,
              videoId: targetId,
              viaWarp,
              extractMs,
              upstreamMs,
              upstreamStatus: upRes.status,
              mime: mime || upRes.headers.get('content-type') || 'audio/mp4',
              ...(upOk
                ? { authAlert: lastAuthAlert }
                : {
                    error: `Upstream GoogleVideo menolak HTTP ${upRes.status}`,
                    errorCode: 'upstream_rejected',
                    errorTitle: `Upstream HTTP ${upRes.status}`,
                    hint: 'URL audio berhasil diekstrak tetapi ditolak server GoogleVideo. Coba ulangi atau perbarui cookies.',
                    authAlert: lastAuthAlert,
                  }),
            },
            corsOrigin
          );
        } catch (err) {
          const classified = classifyYtDlpError(extractFetchErrorMessage(err));
          // Use HTTP 422 (not 502) so Cloudflare Proxy preserves the JSON error body verbatim.
          sendJson(
            res,
            422,
            {
              ok: false,
              videoId: targetId,
              extractMs: Date.now() - t0,
              error: classified.detail,
              errorCode: classified.code,
              errorTitle: classified.title,
              hint: classified.hint,
              authAlert: lastAuthAlert,
            },
            corsOrigin
          );
        }
        return;
      }

      if (reqUrl.pathname === '/admin/cache/clear' && req.method === 'POST') {
        const cleared = urlCache.size;
        urlCache.clear();
        failedExtractCooldowns.clear();
        cookiesPotTimeoutStreak = 0;
        preferNoPotUntilMs = 0;
        preferWarpUntilMs = 0;
        appendLog('info', 'system', `Cache audio dibersihkan (${cleared} entri)`);
        sendJson(res, 200, { ok: true, cleared }, corsOrigin);
        return;
      }

      if (reqUrl.pathname === '/admin/logs/clear' && req.method === 'POST') {
        const cleared = logs.length;
        logs.length = 0;
        appendLog('info', 'system', `Log manual dibersihkan (${cleared} entri lama dihapus)`);
        sendJson(res, 200, { ok: true, cleared }, corsOrigin);
        return;
      }

      if (reqUrl.pathname === '/admin/restart' && req.method === 'POST') {
        const mode = String(parsedBody?.mode || 'bridge').trim();
        appendLog('warn', 'system', `Perintah restart diterima (mode=${mode})`);
        sendJson(
          res,
          200,
          {
            ok: true,
            mode,
            message:
              mode === 'bridge'
                ? 'Bridge Node sedang restart (otomatis hidup kembali dalam 2 detik bila berjalan lewat Startup watchdog).'
                : 'Restart kontainer perlu lewat Altare Panel / API key karena container sandbox tidak menjalankan systemd.',
          },
          corsOrigin
        );
        if (mode === 'bridge' && typeof customConfig.onRestartBridge === 'function') {
          setTimeout(() => customConfig.onRestartBridge(), 120);
        } else if (mode === 'bridge' && isDirectCli) {
          setTimeout(() => process.exit(42), 180);
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Admin endpoint not found' }, corsOrigin);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'Method not allowed' }, corsOrigin);
      return;
    }

    if (reqUrl.pathname === '/health' || reqUrl.pathname === '/') {
      stats.healthChecks += 1;
      const activeCookies = getCachedCookiesPath();
      const ready = Boolean(secret) && Boolean(activeCookies);
      sendJson(
        res,
        ready ? 200 : 503,
        {
          ok: ready,
          secretConfigured: Boolean(secret),
          cookiesReady: Boolean(activeCookies),
          potReady: potHealthCache.active,
          warpReady: warpHealthCache.active,
          cacheSize: urlCache.size,
          uptimeSec: Math.floor(process.uptime()),
          authAlertCode: lastAuthAlert?.code || null,
        },
        corsOrigin
      );
      return;
    }

    if (reqUrl.pathname === '/prefetch') {
      if (!secret) {
        sendJson(res, 503, { ok: false, error: 'Bridge secret not configured' }, corsOrigin);
        return;
      }
      const videoId = String(reqUrl.searchParams.get('v') || reqUrl.searchParams.get('videoId') || '').trim();
      if (!isValidYouTubeVideoId(videoId)) {
        sendJson(res, 400, { ok: false, error: 'Invalid videoId' }, corsOrigin);
        return;
      }
      const auth = verifyBridgeToken({
        videoId,
        exp: reqUrl.searchParams.get('exp'),
        sig: reqUrl.searchParams.get('sig'),
        secret,
      });
      if (!auth.ok) {
        sendJson(res, 403, { ok: false, error: `Forbidden (${auth.reason})` }, corsOrigin);
        return;
      }
      const cached = urlCache.get(videoId);
      if (cached && cached.url && cached.expiresAtMs - Date.now() > 180_000) {
        sendJson(res, 200, { ok: true, status: 'cached', videoId }, corsOrigin);
        return;
      }
      const cooldown = getActiveExtractCooldown(videoId);
      if (cooldown) {
        const retryAfterSec = Math.max(1, Math.ceil((cooldown.untilMs - Date.now()) / 1000));
        sendJson(res, 200, { ok: false, status: 'cooldown', videoId, code: cooldown.code, retryAfterSec }, corsOrigin);
        return;
      }
      if (inflightExtracts.has(videoId)) {
        sendJson(res, 202, { ok: true, status: 'inflight', videoId }, corsOrigin);
        return;
      }
      const hasBusyExtract =
        activeYtDlpExtracts > 0 ||
        highPriorityExtractQueue.length > 0 ||
        lowPriorityExtractQueue.length > 0 ||
        inflightExtracts.size >= 1;
      const inStreamQuietWindow =
        prefetchQuietAfterStreamMs > 0 &&
        lastHighPriorityStreamAtMs > 0 &&
        Date.now() - lastHighPriorityStreamAtMs < prefetchQuietAfterStreamMs;
      if (hasBusyExtract || inStreamQuietWindow) {
        sendJson(res, 202, { ok: true, status: 'busy', videoId }, corsOrigin);
        return;
      }
      getCachedOrExtractAudioUrl(videoId, { priority: 'low' }).catch(() => {});
      sendJson(res, 202, { ok: true, status: 'warming', videoId }, corsOrigin);
      return;
    }

    if (reqUrl.pathname !== '/stream') {
      sendJson(res, 404, { ok: false, error: 'Not found' }, corsOrigin);
      return;
    }

    if (!secret) {
      sendJson(res, 503, { ok: false, error: 'Bridge secret not configured' }, corsOrigin);
      return;
    }

    const videoId = String(reqUrl.searchParams.get('v') || reqUrl.searchParams.get('videoId') || '').trim();
    if (!isValidYouTubeVideoId(videoId)) {
      sendJson(res, 400, { ok: false, error: 'Invalid videoId' }, corsOrigin);
      return;
    }

    const auth = verifyBridgeToken({
      videoId,
      exp: reqUrl.searchParams.get('exp'),
      sig: reqUrl.searchParams.get('sig'),
      secret,
    });
    if (!auth.ok) {
      appendLog('warn', 'auth', `Stream ditolak (${auth.reason})`, { videoId });
      sendJson(res, 403, { ok: false, error: `Forbidden (${auth.reason})` }, corsOrigin);
      return;
    }

    stats.streamHits += 1;
    const rangeHeader = String(req.headers.range || '').trim();
    const isHead = req.method === 'HEAD';
    const streamChunkBytes = Math.max(
      256 * 1024,
      Number(customConfig.streamChunkBytes) || DEFAULT_STREAM_CHUNK_BYTES
    );

    const rangePlan = buildBridgeChunkRangePlan({
      rangeHeader,
      chunkBytes: streamChunkBytes,
    });
    if (!rangePlan.ok) {
      sendJson(res, rangePlan.status || 416, { ok: false, error: 'Range Not Satisfiable' }, corsOrigin);
      return;
    }

    const fetchRangeWithRetry = async (targetRangeHeader, { method = 'GET' } = {}) => {
      let mediaUrl = await getCachedOrExtractAudioUrl(videoId, {
        priority: 'high',
        markStreamActivity: true,
      });
      const doFetch = async (targetUrl, viaWarp = false) => {
        const ac = new AbortController();
        const abortUpstream = () => ac.abort();
        res.on('close', abortUpstream);
        try {
          const headers = buildUpstreamRequestHeaders({ rangeHeader: targetRangeHeader, viaWarp });
          const upstream = await fetchUpstreamSmart(
            targetUrl,
            {
              method,
              headers,
              signal: ac.signal,
            },
            { viaWarp }
          );
          return { upstream, ac, abortUpstream, viaWarp };
        } catch (err) {
          res.off('close', abortUpstream);
          throw err;
        }
      };

      let attempt = await doFetch(mediaUrl, Boolean(urlCache.get(videoId)?.viaWarp));
      if (shouldRetryUpstream403({ status: attempt.upstream.status, viaWarp: attempt.viaWarp })) {
        stats.upstream403Retries += 1;
        appendLog('warn', 'stream', `Upstream ${attempt.upstream.status}, me-refresh link`, { videoId });
        try {
          attempt.upstream.body?.cancel?.();
        } catch {
          // Ignore cancel error
        }
        res.off('close', attempt.abortUpstream);
        urlCache.delete(videoId);
        mediaUrl = await getCachedOrExtractAudioUrl(videoId, {
          forceRefresh: true,
          priority: 'high',
          markStreamActivity: true,
        });
        attempt = await doFetch(mediaUrl, Boolean(urlCache.get(videoId)?.viaWarp));
      } else if (attempt.viaWarp && (attempt.upstream.status === 403 || attempt.upstream.status === 410)) {
        urlCache.delete(videoId);
        appendLog('warn', 'stream', `Upstream ${attempt.upstream.status} via WARP, lewati retry agar cepat fallback`, {
          videoId,
        });
      }
      return attempt;
    };

    try {
      // ALWAYS request bounded chunks (default 4 MB) from GoogleVideo so open-ended requests
      // (`bytes=0-`, `bytes=start-`, or no Range) get unthrottled ~1.6-2.4 MB/s instead of ~2.7 KB/s.
      const firstUpstreamRange = isHead
        ? rangeHeader || 'bytes=0-0'
        : `bytes=${rangePlan.start}-${rangePlan.end}`;
      const firstAttempt = await fetchRangeWithRetry(firstUpstreamRange, {
        method: isHead ? 'HEAD' : 'GET',
      });
      const { upstream, abortUpstream } = firstAttempt;
      if (!upstream.ok && upstream.status !== 206) {
        try {
          upstream.body?.cancel?.();
        } catch {
          // Ignore
        }
        res.off('close', abortUpstream);
        appendLog('error', 'stream', `Upstream HTTP ${upstream.status}`, { videoId });
        sendJson(
          res,
          upstream.status === 416 ? 416 : 502,
          { ok: false, error: `Upstream HTTP ${upstream.status}` },
          corsOrigin
        );
        return;
      }

      const contentType = upstream.headers.get('content-type') || 'audio/mp4';
      const contentRange = upstream.headers.get('content-range') || '';
      const totalSize = parseContentRangeTotal(contentRange);
      const isFullChunkedPump = !isHead && rangePlan.mode === 'full-chunked' && upstream.status === 206 && totalSize > 0;

      const outHeaders = buildBridgeCorsHeaders(corsOrigin, {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=1800',
      });
      const isFullHead = isHead && !rangeHeader && upstream.status === 206 && totalSize > 0;
      if (isFullChunkedPump || isFullHead) {
        outHeaders['Content-Length'] = String(totalSize);
        res.writeHead(200, outHeaders);
      } else {
        const contentLength = upstream.headers.get('content-length');
        if (contentLength) outHeaders['Content-Length'] = contentLength;
        if (contentRange) outHeaders['Content-Range'] = contentRange;
        res.writeHead(upstream.status, outHeaders);
      }

      if (isHead || !upstream.body) {
        try {
          upstream.body?.cancel?.();
        } catch {
          // Ignore
        }
        res.off('close', abortUpstream);
        res.end();
        return;
      }

      stats.activeStreams += 1;
      let streamClosed = false;
      let clientAborted = false;
      const finishActiveStream = () => {
        if (streamClosed) return;
        streamClosed = true;
        stats.activeStreams = Math.max(0, stats.activeStreams - 1);
      };
      const onClientClose = () => {
        clientAborted = true;
        finishActiveStream();
      };
      res.on('close', onClientClose);

      const pipeChunkStream = (bodyStream, cleanupAbort) =>
        new Promise((resolve, reject) => {
          let done = false;
          let bytesRead = 0;
          const nodeStream = Readable.fromWeb(bodyStream);
          const onResClose = () => {
            try {
              nodeStream.destroy();
            } catch {
              // Ignore
            }
            settle();
          };
          const settle = (err) => {
            if (done) return;
            done = true;
            res.off('close', cleanupAbort);
            res.off('close', onResClose);
            if (err) reject(err);
            else resolve(bytesRead);
          };
          nodeStream.on('data', (chunk) => {
            const len = chunk.length || 0;
            bytesRead += len;
            stats.bytesServedTotal += len;
          });
          nodeStream.once('error', (err) => settle(err));
          nodeStream.once('end', () => settle());
          nodeStream.once('close', () => settle());
          res.once('close', onResClose);
          nodeStream.pipe(res, { end: false });
        });

      const firstChunkBytes = await pipeChunkStream(upstream.body, abortUpstream);
      if (isFullChunkedPump && !clientAborted && !res.writableEnded) {
        let cursor = rangePlan.start + firstChunkBytes;
        while (cursor < totalSize && !clientAborted && !res.writableEnded) {
          const nextEnd = Math.min(cursor + streamChunkBytes - 1, totalSize - 1);
          const nextAttempt = await fetchRangeWithRetry(`bytes=${cursor}-${nextEnd}`, { method: 'GET' });
          if (!nextAttempt.upstream.ok && nextAttempt.upstream.status !== 206) {
            try {
              nextAttempt.upstream.body?.cancel?.();
            } catch {
              // Ignore
            }
            res.off('close', nextAttempt.abortUpstream);
            break;
          }
          if (!nextAttempt.upstream.body) {
            res.off('close', nextAttempt.abortUpstream);
            break;
          }
          const written = await pipeChunkStream(nextAttempt.upstream.body, nextAttempt.abortUpstream);
          if (written <= 0) break;
          cursor += written;
        }
      }
      finishActiveStream();
      res.off('close', onClientClose);
      if (!res.writableEnded) res.end();
    } catch (err) {
      if (err?.name === 'AbortError' || res.writableEnded || res.destroyed) return;
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // Ignore
        }
        return;
      }
      const errCode = String(err?.bridgeErrorCode || '');
      const fromCooldown = Boolean(err?.fromCooldown);
      const retryAfterSec = Number(err?.retryAfterSec) || 0;
      const shouldLog =
        !err?.alreadyLogged && shouldLogStreamError(videoId, errCode || 'stream_error');
      if (shouldLog) {
        appendLog('error', 'stream', `Gagal stream: ${err?.message || 'error'}`, { videoId });
      }
      const status = fromCooldown ? 503 : 502;
      const extraHeaders = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      };
      if (errCode) extraHeaders['X-Bridge-Error-Code'] = errCode;
      if (fromCooldown && retryAfterSec > 0) extraHeaders['Retry-After'] = String(retryAfterSec);
      res.writeHead(status, buildBridgeCorsHeaders(corsOrigin, extraHeaders));
      res.end(
        JSON.stringify({
          ok: false,
          error: fromCooldown ? 'Bridge audio extraction cooldown' : 'Bridge audio extraction/stream error',
          ...(errCode ? { code: errCode } : {}),
          ...(err?.isBridgeExtractError ? { retryable: false } : {}),
          ...(retryAfterSec > 0 ? { retryAfterSec } : {}),
        })
      );
    }
  });

  return {
    server,
    host,
    port,
    urlCache,
    start() {
      return new Promise((resolve) => {
        server.listen(port, host, () => resolve({ host, port }));
      });
    },
    stop() {
      if (sampleTimer) clearInterval(sampleTimer);
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

const isDirectCli =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectCli) {
  const instance = createAltareYtBridgeServer();
  instance.start().then(({ host, port }) => {
    const env = loadBridgeEnv();
    const cookiesOk = Boolean(resolveCookiesPath(env.COOKIES_PATH || ''));
    const secretOk = Boolean(String(env.BRIDGE_SECRET || '').trim());
    console.log(
      `[altare-yt-bridge] Listening on http://${host}:${port} (cookies=${cookiesOk ? 'ok' : 'MISSING'}, secret=${secretOk ? 'ok' : 'MISSING'})`
    );
  });
}
