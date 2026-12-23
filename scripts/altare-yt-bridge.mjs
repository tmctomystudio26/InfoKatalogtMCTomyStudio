#!/usr/bin/env node
/**
 * Manifestudio Altare YT Audio Bridge (Zero-Dependency Node 22+ Server)
 *
 * Runs locally on the Altare VPS (bound to 127.0.0.1:8787 behind Cloudflare Tunnel).
 * Uses yt-dlp + spare Netscape cookies to extract & proxy full-length YouTube audio
 * with full HTTP Range (206 Partial Content), HMAC-SHA256 signed URL auth, and CORS.
 *
 * Zero secrets live in this file — configure BRIDGE_SECRET & COOKIES_PATH via env
 * or /root/bridge.env on the VPS.
 */

import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
const DEFAULT_ALLOWED_ORIGINS = [
  'https://manifestudio.my.id',
  'https://www.manifestudio.my.id',
  'https://manifestore.my.id',
  'https://www.manifestore.my.id',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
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

export function resolveCookiesPath(explicitPath = '') {
  const candidates = [
    explicitPath,
    '/tmp/c',
    '/root/c.txt',
    '/c.txt',
    './c.txt',
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      const stat = fs.statSync(p);
      if (stat.isFile() && stat.size > 32) {
        return p;
      }
    } catch {
      // Try next candidate
    }
  }
  return '';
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
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type, Accept-Ranges',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    Vary: 'Origin',
    ...extra,
  };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

export function buildYtDlpExtractArgs(videoId, cookiesPath = '') {
  const args = [];
  if (cookiesPath) {
    args.push('--cookies', cookiesPath);
  }
  args.push(
    '--js-runtimes',
    'node',
    '--no-playlist',
    '--no-warnings',
    '-f',
    'ba[ext=m4a]/ba[acodec!=none]/ba',
    '-g',
    `https://www.youtube.com/watch?v=${videoId}`
  );
  return args;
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

  const extractFn =
    typeof customConfig.extractAudioUrl === 'function'
      ? customConfig.extractAudioUrl
      : async (videoId) => {
          const cookiesPath = resolveCookiesPath(configuredCookiesPath);
          const args = buildYtDlpExtractArgs(videoId, cookiesPath);
          const { stdout } = await execFileAsync(ytBin, args, {
            timeout: 15000,
            maxBuffer: 1024 * 1024,
          });
          const line = String(stdout || '')
            .split(/\r?\n/)
            .map((s) => s.trim())
            .find((s) => /^https:\/\//i.test(s));
          if (!line) {
            throw new Error('yt-dlp returned empty audio URL');
          }
          return line;
        };

  const fetchUpstream = typeof customConfig.fetchUpstream === 'function' ? customConfig.fetchUpstream : fetch;

  async function getCachedOrExtractAudioUrl(videoId, { forceRefresh = false } = {}) {
    if (!forceRefresh && urlCache.has(videoId)) {
      const cached = urlCache.get(videoId);
      const now = Date.now();
      if (cached && cached.url && cached.expiresAtMs - now > 180_000) {
        return cached.url;
      }
      urlCache.delete(videoId);
    }

    if (inflightExtracts.has(videoId)) {
      return inflightExtracts.get(videoId);
    }

    const job = (async () => {
      try {
        const directUrl = await extractFn(videoId);
        const now = Date.now();
        const urlExp = extractGoogleVideoExpiryMs(directUrl);
        const maxCacheMs = 3 * 60 * 60 * 1000;
        const expiresAtMs = urlExp > now ? Math.min(urlExp, now + maxCacheMs) : now + maxCacheMs;
        urlCache.set(videoId, { url: directUrl, savedAtMs: now, expiresAtMs });
        if (urlCache.size > 400) {
          const oldestKey = urlCache.keys().next().value;
          if (oldestKey) urlCache.delete(oldestKey);
        }
        return directUrl;
      } finally {
        inflightExtracts.delete(videoId);
      }
    })();

    inflightExtracts.set(videoId, job);
    return job;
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
    const corsOrigin = resolveCorsOrigin(req.headers.origin || '', originAllowlist);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, buildBridgeCorsHeaders(corsOrigin));
      res.end();
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'Method not allowed' }, corsOrigin);
      return;
    }

    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { ok: false, error: 'Bad URL' }, corsOrigin);
      return;
    }

    if (reqUrl.pathname === '/health' || reqUrl.pathname === '/') {
      const activeCookies = resolveCookiesPath(configuredCookiesPath);
      const ready = Boolean(secret) && Boolean(activeCookies);
      sendJson(
        res,
        ready ? 200 : 503,
        {
          ok: ready,
          secretConfigured: Boolean(secret),
          cookiesReady: Boolean(activeCookies),
          cacheSize: urlCache.size,
          uptimeSec: Math.floor(process.uptime()),
        },
        corsOrigin
      );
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
      sendJson(res, 403, { ok: false, error: `Forbidden (${auth.reason})` }, corsOrigin);
      return;
    }

    const rangeHeader = String(req.headers.range || '').trim();
    const isHead = req.method === 'HEAD';

    const fetchAudioWithRetry = async () => {
      let mediaUrl = await getCachedOrExtractAudioUrl(videoId);
      const doFetch = async (targetUrl) => {
        const ac = new AbortController();
        const abortUpstream = () => ac.abort();
        res.on('close', abortUpstream);
        try {
          const headers = { 'User-Agent': DEFAULT_USER_AGENT };
          if (rangeHeader) headers.Range = rangeHeader;
          const upstream = await fetchUpstream(targetUrl, {
            method: isHead ? 'HEAD' : 'GET',
            headers,
            signal: ac.signal,
          });
          return { upstream, ac, abortUpstream };
        } catch (err) {
          res.off('close', abortUpstream);
          throw err;
        }
      };

      let attempt = await doFetch(mediaUrl);
      if (attempt.upstream.status === 403 || attempt.upstream.status === 410) {
        try {
          attempt.upstream.body?.cancel?.();
        } catch {
          // Ignore cancel error
        }
        res.off('close', attempt.abortUpstream);
        urlCache.delete(videoId);
        mediaUrl = await getCachedOrExtractAudioUrl(videoId, { forceRefresh: true });
        attempt = await doFetch(mediaUrl);
      }
      return attempt;
    };

    try {
      const { upstream, abortUpstream } = await fetchAudioWithRetry();
      if (!upstream.ok && upstream.status !== 206) {
        try {
          upstream.body?.cancel?.();
        } catch {
          // Ignore
        }
        res.off('close', abortUpstream);
        sendJson(
          res,
          upstream.status === 416 ? 416 : 502,
          { ok: false, error: `Upstream HTTP ${upstream.status}` },
          corsOrigin
        );
        return;
      }

      const outHeaders = buildBridgeCorsHeaders(corsOrigin, {
        'Content-Type': upstream.headers.get('content-type') || 'audio/mp4',
        'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes',
        'Cache-Control': 'private, max-age=1800',
      });
      const contentLength = upstream.headers.get('content-length');
      const contentRange = upstream.headers.get('content-range');
      if (contentLength) outHeaders['Content-Length'] = contentLength;
      if (contentRange) outHeaders['Content-Range'] = contentRange;

      res.writeHead(upstream.status, outHeaders);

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

      const nodeStream = Readable.fromWeb(upstream.body);
      nodeStream.on('error', () => {
        res.off('close', abortUpstream);
        if (!res.writableEnded) res.end();
      });
      nodeStream.on('end', () => {
        res.off('close', abortUpstream);
      });
      nodeStream.pipe(res);
    } catch (err) {
      if (err?.name === 'AbortError' || res.writableEnded) return;
      sendJson(res, 502, { ok: false, error: 'Bridge audio extraction/stream error' }, corsOrigin);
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
