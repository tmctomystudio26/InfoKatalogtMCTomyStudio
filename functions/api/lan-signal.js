/**
 * Cloudflare Pages Edge Function: /api/lan-signal
 *
 * Ephemeral, strictly isolated WebRTC signaling relay for Manifest Drop (P2P).
 * - Never touches STORE_ACCESS_KV, TEMPMAIL_DB, or admin sessions.
 * - Never receives, relays, or stores any files or screen video/audio frames.
 * - Rooms auto-expire after 300 seconds (5 min) and are wiped immediately on `leave`.
 * - Storage hierarchy for reliability:
 *     1. `env.LAN_SIGNAL_KV` (global multi-region KV if bound)
 *     2. Cloudflare `caches.default` (shared across all isolates in the same PoP,
 *        using race-free per-message immutable keys)
 *     3. In-memory Map fallback (local dev / Node unit tests)
 * - Enforces same-origin CSRF header, per-IP rate limiting, 16 KB payload cap,
 *   per-peer secret tokens, and a hard max of 2 participants (host + guest).
 */

const ROOM_TTL_SEC = 300;
const MAX_PAYLOAD_BYTES = 16_384;
const MAX_QUEUE_MESSAGES = 64;
const MAX_POLL_BATCH = 32;
const MAX_ROOMS_IN_MEMORY = 600;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 240;
const CSRF_HEADER = 'x-requested-with';
const CSRF_VALUE = 'Manifestudio-Drop';
const ROOM_CODE_RE = /^[A-HJ-NP-Z2-9]{6,8}$/;
const TOKEN_RE = /^[a-f0-9]{24,64}$/;
const ALLOWED_SIGNAL_TYPES = new Set(['offer', 'answer', 'ice', 'reject', 'bye']);
const CACHE_ORIGIN = 'https://lan-signal.manifestudio.internal';

const memRooms = new Map();
const memRateLimits = new Map();

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'Pragma': 'no-cache',
  'Expires': '0',
  'X-Content-Type-Options': 'nosniff',
};

function getEdgeCache() {
  try {
    if (typeof caches !== 'undefined' && caches && caches.default) {
      return caches.default;
    }
  } catch {
    // Not available in Node tests
  }
  return null;
}

function jsonRes(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...NO_STORE_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function randomHex(byteLen = 16) {
  const arr = new Uint8Array(byteLen);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function getClientIp(request) {
  return (
    request.headers.get('cf-connecting-ip') ||
    (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    'unknown'
  );
}

function checkSameOrigin(request) {
  const xrw = (request.headers.get(CSRF_HEADER) || '').trim();
  if (xrw !== CSRF_VALUE) return false;
  const origin = (request.headers.get('origin') || '').trim();
  if (origin) {
    try {
      if (origin !== new URL(request.url).origin) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function checkRateLimit(ip) {
  const now = Date.now();
  let bucket = memRateLimits.get(ip);
  if (!bucket || now - bucket.windowStart >= RATE_WINDOW_MS) {
    bucket = { windowStart: now, count: 1 };
    memRateLimits.set(ip, bucket);
    if (memRateLimits.size > 2000) {
      for (const [k, v] of memRateLimits) {
        if (now - v.windowStart >= RATE_WINDOW_MS) memRateLimits.delete(k);
      }
    }
    return true;
  }
  if (bucket.count >= RATE_MAX_REQUESTS) return false;
  bucket.count += 1;
  return true;
}

function purgeExpiredMemory(ts = nowSec()) {
  for (const [code, room] of memRooms) {
    if (!room || room.expiresAt <= ts) {
      memRooms.delete(code);
    }
  }
  if (memRooms.size > MAX_ROOMS_IN_MEMORY) {
    const oldest = Array.from(memRooms.entries()).sort((a, b) => a[1].createdAt - b[1].createdAt);
    const excess = memRooms.size - MAX_ROOMS_IN_MEMORY;
    for (let i = 0; i < excess; i += 1) {
      memRooms.delete(oldest[i][0]);
    }
  }
}

function sanitizeLabel(raw, fallback = 'Perangkat') {
  const cleaned = String(raw || '')
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .trim()
    .slice(0, 64);
  return cleaned || fallback;
}

function validateSignalPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '').trim().toLowerCase();
  if (!ALLOWED_SIGNAL_TYPES.has(type)) return null;

  if (type === 'offer' || type === 'answer') {
    const sdp = typeof raw.sdp === 'string' ? raw.sdp : '';
    if (!sdp || sdp.length > 14_000) return null;
    return { type, sdp };
  }

  if (type === 'ice') {
    const c = raw.candidate;
    if (!c || typeof c !== 'object') return null;
    const candidate = typeof c.candidate === 'string' ? c.candidate.slice(0, 1024) : '';
    if (!candidate) return null;
    const sdpMid = c.sdpMid != null ? String(c.sdpMid).slice(0, 64) : null;
    const sdpMLineIndex =
      typeof c.sdpMLineIndex === 'number' && Number.isFinite(c.sdpMLineIndex)
        ? Math.max(0, Math.min(64, Math.floor(c.sdpMLineIndex)))
        : null;
    return { type, candidate: { candidate, sdpMid, sdpMLineIndex } };
  }

  return { type };
}

// --- Edge Cache Helpers (race-free immutable keys per room event) ---
function cacheReq(path) {
  return new Request(`${CACHE_ORIGIN}${path}`, { method: 'GET' });
}

async function cachePutJson(edgeCache, path, data, ttlSec = ROOM_TTL_SEC) {
  if (!edgeCache) return;
  const res = new Response(JSON.stringify(data), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${Math.max(30, ttlSec)}`,
    },
  });
  await edgeCache.put(cacheReq(path), res);
}

async function cacheGetJson(edgeCache, path) {
  if (!edgeCache) return null;
  const hit = await edgeCache.match(cacheReq(path));
  if (!hit) return null;
  try {
    return await hit.json();
  } catch {
    return null;
  }
}

async function cacheDel(edgeCache, path) {
  if (!edgeCache) return;
  try {
    await edgeCache.delete(cacheReq(path));
  } catch {
    // Ignore delete miss
  }
}

function kvKey(code) {
  return `room:${code}`;
}

async function readRoom(env, code) {
  const ts = nowSec();
  if (env?.LAN_SIGNAL_KV) {
    const raw = await env.LAN_SIGNAL_KV.get(kvKey(code), 'json');
    if (!raw || raw.expiresAt <= ts) return null;
    return raw;
  }

  const edgeCache = getEdgeCache();
  if (edgeCache) {
    const closed = await cacheGetJson(edgeCache, `/v2/${code}/closed`);
    if (closed) {
      memRooms.delete(code);
      return null;
    }
    const meta = await cacheGetJson(edgeCache, `/v2/${code}/meta`);
    if (meta && meta.expiresAt > ts) {
      const join = await cacheGetJson(edgeCache, `/v2/${code}/join`);
      return {
        ...meta,
        guestToken: join?.guestToken || null,
        guestLabel: join?.guestLabel || null,
        expiresAt: Math.max(meta.expiresAt, join?.expiresAt || 0),
        _viaEdgeCache: true,
      };
    }
  }

  purgeExpiredMemory(ts);
  const room = memRooms.get(code);
  if (!room || room.expiresAt <= ts) {
    memRooms.delete(code);
    return null;
  }
  return room;
}

async function writeRoomMeta(env, code, room) {
  if (env?.LAN_SIGNAL_KV) {
    await env.LAN_SIGNAL_KV.put(kvKey(code), JSON.stringify(room), {
      expirationTtl: Math.max(60, room.expiresAt - nowSec()),
    });
    return;
  }
  const edgeCache = getEdgeCache();
  if (edgeCache) {
    await cacheDel(edgeCache, `/v2/${code}/closed`);
    await cachePutJson(edgeCache, `/v2/${code}/meta`, {
      code: room.code,
      createdAt: room.createdAt,
      expiresAt: room.expiresAt,
      hostToken: room.hostToken,
      hostLabel: room.hostLabel,
    }, ROOM_TTL_SEC);
  }
  memRooms.set(code, room);
}

async function writeRoomJoin(env, code, room, guestToken, guestLabel, expiresAt) {
  if (env?.LAN_SIGNAL_KV) {
    room.guestToken = guestToken;
    room.guestLabel = guestLabel;
    room.expiresAt = expiresAt;
    await env.LAN_SIGNAL_KV.put(kvKey(code), JSON.stringify(room), {
      expirationTtl: Math.max(60, expiresAt - nowSec()),
    });
    return;
  }
  const edgeCache = getEdgeCache();
  if (edgeCache) {
    await cachePutJson(edgeCache, `/v2/${code}/join`, {
      guestToken,
      guestLabel,
      expiresAt,
    }, ROOM_TTL_SEC);
  }
  const mem = memRooms.get(code);
  if (mem) {
    mem.guestToken = guestToken;
    mem.guestLabel = guestLabel;
    mem.expiresAt = expiresAt;
  } else {
    memRooms.set(code, { ...room, guestToken, guestLabel, expiresAt });
  }
}

async function appendSignalMessage(env, code, room, fromRole, signal, clientSeq, ts) {
  const toRole = fromRole === 'host' ? 'guest' : 'host';
  if (env?.LAN_SIGNAL_KV) {
    const targetInbox = toRole === 'guest' ? room.guestInbox : room.hostInbox;
    room.seq = (room.seq || 0) + 1;
    targetInbox.push({ id: room.seq, from: fromRole, signal, at: ts });
    if (targetInbox.length > MAX_QUEUE_MESSAGES) {
      targetInbox.splice(0, targetInbox.length - MAX_QUEUE_MESSAGES);
    }
    room.expiresAt = ts + ROOM_TTL_SEC;
    await env.LAN_SIGNAL_KV.put(kvKey(code), JSON.stringify(room), {
      expirationTtl: Math.max(60, room.expiresAt - nowSec()),
    });
    return room.seq;
  }

  const edgeCache = getEdgeCache();
  if (edgeCache && Number.isFinite(clientSeq) && clientSeq >= 1 && clientSeq <= MAX_QUEUE_MESSAGES * 4) {
    const msgId = Math.floor(clientSeq);
    const entry = { id: msgId, from: fromRole, signal, at: ts };
    await cachePutJson(edgeCache, `/v2/${code}/msg/${fromRole}/${msgId}`, entry, ROOM_TTL_SEC);
    return msgId;
  }

  // Fallback for Node unit tests / non-sequential callers
  const targetInbox = toRole === 'guest' ? room.guestInbox : room.hostInbox;
  if (Array.isArray(targetInbox)) {
    room.seq = (room.seq || 0) + 1;
    targetInbox.push({ id: room.seq, from: fromRole, signal, at: ts });
    if (targetInbox.length > MAX_QUEUE_MESSAGES) {
      targetInbox.splice(0, targetInbox.length - MAX_QUEUE_MESSAGES);
    }
    room.expiresAt = ts + ROOM_TTL_SEC;
    memRooms.set(code, room);
    return room.seq;
  }
  return 0;
}

async function readPendingMessages(env, code, room, forRole, sinceSeq = 0) {
  const fromRole = forRole === 'host' ? 'guest' : 'host';
  if (env?.LAN_SIGNAL_KV) {
    const inbox = forRole === 'host' ? room.hostInbox : room.guestInbox;
    const drained = inbox.splice(0, inbox.length);
    if (drained.length > 0) {
      await env.LAN_SIGNAL_KV.put(kvKey(code), JSON.stringify(room), {
        expirationTtl: Math.max(60, room.expiresAt - nowSec()),
      });
    }
    return { messages: drained, lastSeq: drained.length ? drained[drained.length - 1].id : sinceSeq };
  }

  const edgeCache = getEdgeCache();
  if (edgeCache) {
    const start = Math.max(1, Math.floor(Number(sinceSeq) || 0) + 1);
    const out = [];
    for (let i = 0; i < MAX_POLL_BATCH; i += 1) {
      const seq = start + i;
      const msg = await cacheGetJson(edgeCache, `/v2/${code}/msg/${fromRole}/${seq}`);
      if (!msg) break;
      out.push(msg);
    }
    const lastSeq = out.length > 0 ? out[out.length - 1].id : Math.max(0, Math.floor(Number(sinceSeq) || 0));
    return { messages: out, lastSeq };
  }

  const inbox = forRole === 'host' ? room.hostInbox : room.guestInbox;
  if (!Array.isArray(inbox)) return { messages: [], lastSeq: sinceSeq };
  const drained = inbox.splice(0, inbox.length);
  return { messages: drained, lastSeq: drained.length ? drained[drained.length - 1].id : sinceSeq };
}

async function deleteRoom(env, code) {
  if (env?.LAN_SIGNAL_KV) {
    await env.LAN_SIGNAL_KV.delete(kvKey(code));
    return;
  }
  const edgeCache = getEdgeCache();
  if (edgeCache) {
    await cachePutJson(edgeCache, `/v2/${code}/closed`, { closed: true, at: nowSec() }, 120);
    await cacheDel(edgeCache, `/v2/${code}/meta`);
    await cacheDel(edgeCache, `/v2/${code}/join`);
  }
  memRooms.delete(code);
}

function resolveRole(room, token) {
  if (!TOKEN_RE.test(token)) return null;
  if (room.hostToken === token) return 'host';
  if (room.guestToken && room.guestToken === token) return 'guest';
  return null;
}

export async function handleLanSignalRequest(request, env = {}) {
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    if (!checkSameOrigin(request)) {
      return jsonRes({ ok: false, error: 'Cross-origin ditolak.' }, 403);
    }
    return new Response(null, { status: 204, headers: NO_STORE_HEADERS });
  }

  if (method === 'GET') {
    const storage = env?.LAN_SIGNAL_KV ? 'kv' : getEdgeCache() ? 'edge-cache' : 'memory';
    return jsonRes({
      ok: true,
      service: 'manifest-drop-signal',
      storage,
      ttlSec: ROOM_TTL_SEC,
      maxPayloadBytes: MAX_PAYLOAD_BYTES,
    });
  }

  if (method !== 'POST') {
    return jsonRes({ ok: false, error: 'Method tidak didukung.' }, 405);
  }

  if (!checkSameOrigin(request)) {
    return jsonRes({ ok: false, error: 'Permintaan lintas domain ditolak.' }, 403);
  }

  const ip = getClientIp(request);
  if (!checkRateLimit(ip)) {
    return jsonRes({ ok: false, error: 'Terlalu banyak permintaan. Tunggu sebentar lalu coba lagi.' }, 429);
  }

  const contentLength = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_PAYLOAD_BYTES) {
    return jsonRes({ ok: false, error: 'Ukuran sinyal terlalu besar.' }, 413);
  }

  let rawText = '';
  try {
    rawText = await request.text();
  } catch {
    return jsonRes({ ok: false, error: 'Gagal membaca permintaan.' }, 400);
  }

  if (rawText.length > MAX_PAYLOAD_BYTES) {
    return jsonRes({ ok: false, error: 'Ukuran sinyal melebihi batas 16 KB.' }, 413);
  }

  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    return jsonRes({ ok: false, error: 'Format JSON tidak valid.' }, 400);
  }

  const action = String(body?.action || '').trim().toLowerCase();
  const roomCode = String(body?.roomCode || '').trim().toUpperCase();

  if (!ROOM_CODE_RE.test(roomCode)) {
    return jsonRes({ ok: false, error: 'Kode room tidak valid (6–8 huruf/angka).' }, 400);
  }

  const ts = nowSec();

  if (action === 'create') {
    const existing = await readRoom(env, roomCode);
    if (existing) {
      return jsonRes({ ok: false, error: 'Kode room sedang dipakai. Buat kode baru.' }, 409);
    }
    const hostToken = randomHex(16);
    const room = {
      code: roomCode,
      createdAt: ts,
      expiresAt: ts + ROOM_TTL_SEC,
      hostToken,
      hostLabel: sanitizeLabel(body?.label, 'Host'),
      guestToken: null,
      guestLabel: null,
      hostInbox: [],
      guestInbox: [],
      seq: 0,
    };
    await writeRoomMeta(env, roomCode, room);
    return jsonRes({
      ok: true,
      roomCode,
      role: 'host',
      token: hostToken,
      expiresAt: room.expiresAt,
      ttlSec: ROOM_TTL_SEC,
    });
  }

  if (action === 'join') {
    const room = await readRoom(env, roomCode);
    if (!room) {
      return jsonRes({ ok: false, error: 'Room tidak ditemukan atau sudah kedaluwarsa.' }, 404);
    }
    if (room.guestToken) {
      return jsonRes({ ok: false, error: 'Room sudah penuh (maksimal 2 perangkat).' }, 409);
    }
    const guestToken = randomHex(16);
    const guestLabel = sanitizeLabel(body?.label, 'Tamu');
    const expiresAt = ts + ROOM_TTL_SEC;
    await writeRoomJoin(env, roomCode, room, guestToken, guestLabel, expiresAt);
    return jsonRes({
      ok: true,
      roomCode,
      role: 'guest',
      token: guestToken,
      peerLabel: room.hostLabel,
      expiresAt,
    });
  }

  const token = String(body?.token || '').trim();
  const room = await readRoom(env, roomCode);
  if (!room) {
    return jsonRes({ ok: false, error: 'Room tidak ditemukan atau sudah berakhir.' }, 404);
  }

  const role = resolveRole(room, token);
  if (!role) {
    return jsonRes({ ok: false, error: 'Akses room tidak sah.' }, 403);
  }

  if (action === 'send') {
    const signal = validateSignalPayload(body?.signal);
    if (!signal) {
      return jsonRes({ ok: false, error: 'Payload sinyal WebRTC tidak valid.' }, 400);
    }
    const clientSeq = Number(body?.seq);
    const id = await appendSignalMessage(env, roomCode, room, role, signal, clientSeq, ts);
    return jsonRes({ ok: true, id });
  }

  if (action === 'poll') {
    const sinceSeq = Number(body?.sinceSeq) || 0;
    const { messages, lastSeq } = await readPendingMessages(env, roomCode, room, role, sinceSeq);
    return jsonRes({
      ok: true,
      role,
      peerJoined: Boolean(role === 'host' ? room.guestToken : room.hostToken),
      peerLabel: role === 'host' ? room.guestLabel : room.hostLabel,
      messages,
      lastSeq,
      expiresAt: room.expiresAt,
    });
  }

  if (action === 'leave') {
    await deleteRoom(env, roomCode);
    return jsonRes({ ok: true, closed: true });
  }

  return jsonRes({ ok: false, error: 'Aksi tidak dikenal.' }, 400);
}

export function __resetLanSignalMemoryForTests() {
  memRooms.clear();
  memRateLimits.clear();
}

export async function onRequest(context) {
  return handleLanSignalRequest(context.request, context.env || {});
}
