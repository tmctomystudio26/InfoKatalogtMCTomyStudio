import test from 'node:test';
import assert from 'node:assert/strict';

import { onRequest as speedtestHandler } from '../functions/api/speedtest.js';
import {
  buildSpeedtestUrl,
  formatSpeedtestError,
  runInternetSpeedtest,
} from './speedtest.js';

function createMockXhrClass({ failCloudflare = false, onOpen } = {}) {
  return class MockXHR {
    constructor() {
      this.status = 0;
      this.timeout = 0;
      this.url = '';
      this.upload = { onprogress: null };
      this.onload = null;
      this.onerror = null;
      this.ontimeout = null;
    }
    open(method, url) {
      this.method = method;
      this.url = url;
      onOpen?.(method, url);
    }
    abort() {}
    send(payload) {
      queueMicrotask(() => {
        if (failCloudflare && this.url.includes('speed.cloudflare.com')) {
          this.onerror?.();
          return;
        }
        const total = payload?.byteLength || 0;
        this.upload.onprogress?.({ lengthComputable: true, loaded: total, total });
        this.status = 200;
        this.onload?.();
      });
    }
  };
}

test('/api/speedtest edge handler supports ping, trace, exact download bytes, and bounded same-origin upload', async () => {
  // Ping
  const pingRes = await speedtestHandler({
    request: new Request('https://manifestudio.my.id/api/speedtest?mode=ping&t=1'),
  });
  assert.equal(pingRes.status, 200);
  assert.match(pingRes.headers.get('cache-control') || '', /no-store/);
  assert.equal(await pingRes.text(), 'ok');

  // Trace with Cloudflare cf metadata
  const traceReq = new Request('https://manifestudio.my.id/api/speedtest?mode=trace', {
    headers: { 'cf-connecting-ip': '182.10.170.42' },
  });
  traceReq.cf = {
    colo: 'SIN',
    city: 'Bandung',
    region: 'West Java',
    country: 'ID',
    asn: 23693,
    asOrganization: 'PT. Telekomunikasi Selular',
    httpProtocol: 'HTTP/2',
    tlsVersion: 'TLSv1.3',
  };
  const traceRes = await speedtestHandler({ request: traceReq });
  assert.equal(traceRes.status, 200);
  const traceJson = await traceRes.json();
  assert.equal(traceJson.ok, true);
  assert.equal(traceJson.ip, '182.10.170.42');
  assert.equal(traceJson.colo, 'SIN');
  assert.equal(traceJson.asn, 'AS23693');
  assert.equal(traceJson.isp, 'PT. Telekomunikasi Selular');

  // Exact download byte count
  const dlRes = await speedtestHandler({
    request: new Request('https://manifestudio.my.id/api/speedtest?mode=download&bytes=70000'),
  });
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get('content-type'), 'application/octet-stream');
  assert.equal(dlRes.headers.get('content-length'), '70000');
  assert.match(dlRes.headers.get('cache-control') || '', /no-transform/);
  const buf = await dlRes.arrayBuffer();
  assert.equal(buf.byteLength, 70000);

  // Oversized download capped safely at 10 MB (HEAD avoids allocating full stream)
  const capRes = await speedtestHandler({
    request: new Request('https://manifestudio.my.id/api/speedtest?mode=download&bytes=999999999', {
      method: 'HEAD',
    }),
  });
  assert.equal(capRes.status, 200);
  assert.equal(capRes.headers.get('content-length'), '10000000');

  // Same-origin upload accepted
  const payload = new Uint8Array(4096).fill(7);
  const upRes = await speedtestHandler({
    request: new Request('https://manifestudio.my.id/api/speedtest?mode=upload', {
      method: 'POST',
      headers: { origin: 'https://manifestudio.my.id', 'content-length': String(payload.byteLength) },
      body: payload,
    }),
  });
  assert.equal(upRes.status, 200);
  const upJson = await upRes.json();
  assert.equal(upJson.ok, true);
  assert.equal(upJson.receivedBytes, 4096);

  // Cross-origin upload rejected
  const crossRes = await speedtestHandler({
    request: new Request('https://manifestudio.my.id/api/speedtest?mode=upload', {
      method: 'POST',
      headers: { origin: 'https://evil.example.com' },
      body: new Uint8Array(10),
    }),
  });
  assert.equal(crossRes.status, 403);

  // Oversized upload rejected
  const bigRes = await speedtestHandler({
    request: new Request('https://manifestudio.my.id/api/speedtest?mode=upload', {
      method: 'POST',
      headers: { origin: 'https://manifestudio.my.id', 'content-length': '20000000' },
      body: new Uint8Array(10),
    }),
  });
  assert.equal(bigRes.status, 413);
});

test('buildSpeedtestUrl and formatSpeedtestError produce valid URLs and Indonesian messages', () => {
  assert.match(buildSpeedtestUrl('download', 'cloudflare', { bytes: 250000, nonce: 'abc' }), /^https:\/\/speed\.cloudflare\.com\/__down\?bytes=250000/);
  assert.equal(buildSpeedtestUrl('download', 'origin', { bytes: 250000, nonce: 'abc' }), '/api/speedtest?mode=download&bytes=250000&t=abc');
  assert.equal(buildSpeedtestUrl('upload', 'origin', { nonce: 'u1' }), '/api/speedtest?mode=upload&t=u1');
  assert.equal(buildSpeedtestUrl('ping', 'origin', { nonce: 'p1' }), '/api/speedtest?mode=ping&t=p1');

  const msg = formatSpeedtestError(new TypeError('Failed to fetch'), 'download');
  assert.match(msg, /mengunduh paket uji/);
  assert.doesNotMatch(msg, /Failed to fetch/);
});

test('runInternetSpeedtest automatically switches to /api/speedtest when speed.cloudflare.com drops mid-download', async () => {
  const prevFetch = globalThis.fetch;
  const prevXhr = globalThis.XMLHttpRequest;
  const calledUrls = [];

  globalThis.fetch = async (url) => {
    const u = String(url);
    calledUrls.push(u);
    if (u.includes('ipwho.is') || u.includes('ipapi.co')) {
      throw new TypeError('Failed to fetch');
    }
    if (u.includes('speed.cloudflare.com/cdn-cgi/trace')) {
      return new Response('ip=182.10.170.42\ncolo=SIN\nhttp=http/1.1\ntls=TLSv1.3\n', { status: 200 });
    }
    if (u.includes('speed.cloudflare.com/__down?bytes=0')) {
      return new Response('', { status: 200 });
    }
    if (u.includes('speed.cloudflare.com/__down?bytes=250000')) {
      return new Response(new Uint8Array(250_000), { status: 200 });
    }
    if (u.includes('speed.cloudflare.com/__down?bytes=1500000')) {
      // Simulate Telkomsel / proxy reset on stage 1 (exact screenshot failure mode)
      throw new TypeError('Failed to fetch');
    }
    if (u.startsWith('/api/speedtest?mode=trace')) {
      return new Response(JSON.stringify({ ok: true, ip: '182.10.170.42', colo: 'SIN', asn: 'AS23693', isp: 'Telkomsel' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.startsWith('/api/speedtest?mode=ping')) {
      return new Response('ok', { status: 200 });
    }
    if (u.startsWith('/api/speedtest?mode=download')) {
      const m = u.match(/bytes=(\d+)/);
      const len = m ? Number(m[1]) : 250_000;
      return new Response(new Uint8Array(len), { status: 200 });
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };

  globalThis.XMLHttpRequest = createMockXhrClass({
    failCloudflare: true,
    onOpen: (_method, url) => calledUrls.push(url),
  });

  try {
    const result = await runInternetSpeedtest({ onUpdate: () => {} });
    assert.equal(result.phase, 'done');
    assert.equal(result.usedFallback, true);
    assert.equal(result.endpointMode, 'origin');
    assert.ok(result.downloadMbps > 0);
    assert.ok(result.uploadMbps > 0);
    assert.ok(result.pingMs >= 0);
    assert.equal(result.env.isp, 'Telkomsel');
    assert.ok(calledUrls.some((u) => u.startsWith('/api/speedtest?mode=download&bytes=1500000')));
    assert.ok(calledUrls.some((u) => u.startsWith('/api/speedtest?mode=upload')));
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.XMLHttpRequest = prevXhr;
  }
});

test('runInternetSpeedtest gracefully finishes with stage 0 measurement if later stages fail everywhere', async () => {
  const prevFetch = globalThis.fetch;
  const prevXhr = globalThis.XMLHttpRequest;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('speed.cloudflare.com/__down?bytes=0') || u.startsWith('/api/speedtest?mode=ping')) {
      return new Response('ok', { status: 200 });
    }
    if (u.includes('speed.cloudflare.com/__down?bytes=250000')) {
      return new Response(new Uint8Array(250_000), { status: 200 });
    }
    if (u.includes('mode=download') || u.includes('__down?bytes=')) {
      throw new TypeError('Failed to fetch');
    }
    return new Response(JSON.stringify({ ok: true, ip: '1.1.1.1', colo: 'SIN', isp: 'TestNet' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  globalThis.XMLHttpRequest = createMockXhrClass({ failCloudflare: false });

  try {
    const result = await runInternetSpeedtest({ onUpdate: () => {} });
    assert.equal(result.phase, 'done');
    assert.ok(result.downloadMbps > 0);
    assert.ok(result.uploadMbps > 0);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.XMLHttpRequest = prevXhr;
  }
});
