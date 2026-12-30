/**
 * Cloudflare Pages Edge Function: /api/speedtest
 *
 * Same-origin fallback & resilient speedtest endpoint hosted directly on the
 * site's Cloudflare Edge. Prevents cross-origin `Failed to fetch` errors caused
 * by ISP/proxy resets, adblockers, or HTTP/1.1 drops against speed.cloudflare.com.
 */

const MAX_DOWNLOAD_BYTES = 10_000_000;
const MAX_UPLOAD_BYTES = 10_000_000;
const CHUNK_BYTES = 65_536;

// Reusable pseudo-random 64 KiB buffer prevents transparent proxy compression
// while keeping per-request CPU and memory near zero.
const RANDOM_CHUNK = (() => {
  const buf = new Uint8Array(CHUNK_BYTES);
  let seed = 0x9e3779b9;
  for (let i = 0; i < buf.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    buf[i] = seed & 0xff;
    buf[i + 1] = (seed >>> 8) & 0xff;
    buf[i + 2] = (seed >>> 16) & 0xff;
    buf[i + 3] = (seed >>> 24) & 0xff;
  }
  return buf;
})();

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, no-transform',
  'Pragma': 'no-cache',
  'Expires': '0',
  'X-Content-Type-Options': 'nosniff',
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...NO_STORE_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

function isCrossOriginRequest(request) {
  const origin = (request.headers.get('origin') || '').trim();
  if (!origin) return false;
  try {
    return origin !== new URL(request.url).origin;
  } catch {
    return true;
  }
}

function parseClampedByteLength(rawValue, fallback = 250_000) {
  if (rawValue === null || rawValue === undefined || rawValue === '') return fallback;
  const n = Number(rawValue);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(MAX_DOWNLOAD_BYTES, Math.floor(n));
}

function createDownloadStream(totalBytes) {
  let remaining = totalBytes;
  return new ReadableStream({
    pull(controller) {
      if (remaining <= 0) {
        controller.close();
        return;
      }
      if (remaining >= CHUNK_BYTES) {
        controller.enqueue(RANDOM_CHUNK);
        remaining -= CHUNK_BYTES;
      } else {
        controller.enqueue(RANDOM_CHUNK.subarray(0, remaining));
        remaining = 0;
        controller.close();
      }
    },
  });
}

export async function onRequest(context) {
  const request = context.request;
  const method = request.method.toUpperCase();
  const url = new URL(request.url);
  const mode = (url.searchParams.get('mode') || '').trim().toLowerCase();

  if (method === 'OPTIONS') {
    if (isCrossOriginRequest(request)) {
      return jsonResponse({ ok: false, error: 'Cross-origin ditolak.' }, 403);
    }
    return new Response(null, { status: 204, headers: NO_STORE_HEADERS });
  }

  if (method === 'GET' || method === 'HEAD') {
    if (mode === 'trace') {
      const cf = request.cf || {};
      const ip =
        request.headers.get('cf-connecting-ip') ||
        (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
        '';
      return jsonResponse({
        ok: true,
        ip,
        colo: cf.colo || '',
        city: cf.city || '',
        region: cf.region || '',
        country: cf.country || '',
        asn: cf.asn ? `AS${cf.asn}` : '',
        isp: cf.asOrganization || '',
        http: cf.httpProtocol || '',
        tls: cf.tlsVersion || '',
      });
    }

    const rawBytes = url.searchParams.get('bytes');
    if (mode === 'ping' || (mode === '' && rawBytes === '0')) {
      return new Response(method === 'HEAD' ? null : 'ok', {
        status: 200,
        headers: {
          ...NO_STORE_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': '2',
        },
      });
    }

    if (mode === 'download' || rawBytes !== null) {
      const bytes = parseClampedByteLength(rawBytes, 250_000);
      if (bytes <= 0) {
        return new Response(null, {
          status: 200,
          headers: {
            ...NO_STORE_HEADERS,
            'Content-Type': 'application/octet-stream',
            'Content-Length': '0',
          },
        });
      }
      return new Response(method === 'HEAD' ? null : createDownloadStream(bytes), {
        status: 200,
        headers: {
          ...NO_STORE_HEADERS,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(bytes),
        },
      });
    }

    return jsonResponse({
      ok: true,
      service: 'manifestudio-speedtest',
      maxDownloadBytes: MAX_DOWNLOAD_BYTES,
      maxUploadBytes: MAX_UPLOAD_BYTES,
    });
  }

  if (method === 'POST') {
    if (isCrossOriginRequest(request)) {
      return jsonResponse({ ok: false, error: 'Cross-origin upload ditolak.' }, 403);
    }

    const declaredLen = Number(request.headers.get('content-length') || 0);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_UPLOAD_BYTES) {
      return jsonResponse({ ok: false, error: 'Payload upload melebihi batas.' }, 413);
    }

    let receivedBytes = 0;
    if (request.body?.getReader) {
      const reader = request.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          receivedBytes += value?.byteLength || 0;
          if (receivedBytes > MAX_UPLOAD_BYTES) {
            try {
              await reader.cancel();
            } catch {
              // Ignore cancel error
            }
            return jsonResponse({ ok: false, error: 'Payload upload melebihi batas.' }, 413);
          }
        }
      } catch {
        return jsonResponse({ ok: false, error: 'Stream upload terputus.' }, 400);
      }
    } else {
      const buf = await request.arrayBuffer();
      receivedBytes = buf.byteLength;
      if (receivedBytes > MAX_UPLOAD_BYTES) {
        return jsonResponse({ ok: false, error: 'Payload upload melebihi batas.' }, 413);
      }
    }

    return jsonResponse({ ok: true, receivedBytes });
  }

  return jsonResponse({ ok: false, error: 'Method tidak didukung.' }, 405);
}
