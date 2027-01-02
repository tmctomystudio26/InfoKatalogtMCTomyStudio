import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, beforeEach } from 'node:test';

import {
  buildTelemetrySparklinePaths,
  deriveHealthSummary,
  filterAdminLogs,
  formatBytes,
  formatDurationUptime,
  mergeLiveHistorySample,
  normalizeCookiesInputToNetscape,
  parseVideoIdOrUrl,
  validateCookiesUploadClient,
} from './music-admin-logic.js';
import {
  buildUpstreamRequestHeaders,
  buildYtDlpExtractArgs,
  classifyYtDlpError,
  computeExtractCooldownMs,
  createAltareYtBridgeServer,
  extractFetchErrorMessage,
  extractYtDlpFailureText,
  parseAndValidateNetscapeCookies,
  parseCurlHeaderBlock,
  runYtDlpCommand,
  sanitizeLogMessage,
  shouldRetryUpstream403,
  signAdminBridgeRequest,
  verifyAdminBridgeRequest,
  withReadOnlyCookiesCopy,
} from '../scripts/altare-yt-bridge.mjs';
import {
  handleMusicAdminRequest,
  resetMusicAdminMemoryState,
  signAdminBridgeHeaders,
} from '../functions/_lib/music-admin-core.js';
import {
  handleMusicAdminMiddleware,
  isMusicAdminHostname,
} from '../functions/_middleware.js';
import {
  buildSignedBridgeStreamUrl,
  checkYtBridgeAvailability,
  resetBridgeHealthCache,
} from '../functions/api/yt-music.js';

function makeKvMock() {
  const map = new Map();
  return {
    async get(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async put(key, val) {
      map.set(key, String(val));
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

function buildSampleCookies({ expOffsetSec = 60 * 86400 } = {}) {
  const exp = Math.floor(Date.now() / 1000) + expOffsetSec;
  return [
    '# Netscape HTTP Cookie File',
    `.youtube.com\tTRUE\t/\tTRUE\t${exp}\tSAPISID\tdummy_sapisid_value`,
    `.youtube.com\tTRUE\t/\tTRUE\t${exp}\t__Secure-1PAPISID\tdummy_1papisid`,
    `.youtube.com\tTRUE\t/\tTRUE\t${exp}\t__Secure-3PAPISID\tdummy_3papisid`,
    `.youtube.com\tTRUE\t/\tTRUE\t${exp}\tSID\tdummy_sid`,
    `.google.com\tTRUE\t/\tTRUE\t${exp}\tHSID\tdummy_hsid`,
  ].join('\n');
}

describe('music-admin-logic pure helpers', () => {
  it('formats bytes and uptime cleanly in Indonesian units', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(512 * 1024 * 1024), '512 MB');
    assert.equal(formatDurationUptime(45), '45d');
    assert.equal(formatDurationUptime(3665), '1j 1m');
    assert.equal(formatDurationUptime(90061), '1h 1j 1m');
  });

  it('extracts valid 11-char video IDs from various YouTube URL formats', () => {
    assert.equal(parseVideoIdOrUrl('rsaOSb73mO0'), 'rsaOSb73mO0');
    assert.equal(parseVideoIdOrUrl('https://youtu.be/rsaOSb73mO0?si=abc'), 'rsaOSb73mO0');
    assert.equal(parseVideoIdOrUrl('https://music.youtube.com/watch?v=rsaOSb73mO0&list=RD'), 'rsaOSb73mO0');
    assert.equal(parseVideoIdOrUrl('https://www.youtube.com/shorts/rsaOSb73mO0'), 'rsaOSb73mO0');
    assert.equal(parseVideoIdOrUrl('https://example.com/bad'), '');
  });

  it('validates Netscape cookies upload client-side', () => {
    assert.equal(validateCookiesUploadClient('invalid').valid, false);
    const validTxt = buildSampleCookies();
    const res = validateCookiesUploadClient(validTxt);
    assert.equal(res.valid, true);
    assert.equal(res.totalCookies, 5);
    assert.equal(res.ytCount, 5);
  });

  it('filters bounded logs by level & search query and builds SVG sparkline paths', () => {
    const logs = [
      { level: 'info', category: 'extract', videoId: 'rsaOSb73mO0', message: 'Sukses ekstrak' },
      { level: 'error', category: 'stream', videoId: 'dQw4w9WgXcQ', message: 'Timeout 502' },
    ];
    assert.equal(filterAdminLogs(logs, { level: 'error' }).length, 1);
    assert.equal(filterAdminLogs(logs, { query: 'rsaosb' }).length, 1);

    const merged = mergeLiveHistorySample(
      [{ tsMs: 1000, ramPct: 30 }],
      [{ tsMs: 2000, ramPct: 45 }, { tsMs: 1000, ramPct: 32 }],
      2
    );
    assert.equal(merged.length, 2);
    assert.equal(merged[0].ramPct, 32);

    const geom = buildTelemetrySparklinePaths(
      [{ ramPct: 20 }, { ramPct: 50 }, { ramPct: 40 }],
      { key: 'ramPct', width: 680, height: 190, maxOverride: 100 }
    );
    assert.match(geom.linePath, /^M[\d.]+,[\d.]+ L/);
    assert.match(geom.areaPath, /Z$/);
    assert.equal(geom.peakVal, 50);
    assert.equal(geom.latestVal, 40);
  });

  it('derives clear health summary tones', () => {
    assert.equal(deriveHealthSummary({ bridgeConfigured: false }).tone, 'warn');
    assert.equal(
      deriveHealthSummary({ bridgeConfigured: true, routing: { mode: 'fallback_only' } }).tone,
      'warn'
    );
    assert.equal(
      deriveHealthSummary({ bridgeConfigured: true, bridgeReachable: false }).tone,
      'danger'
    );
    assert.equal(
      deriveHealthSummary({
        bridgeConfigured: true,
        bridgeReachable: true,
        telemetry: { cookies: { parsed: { status: 'healthy' } } },
      }).tone,
      'ok'
    );
  });
});

describe('altare-yt-bridge HMAC admin & bounded telemetry', () => {
  it('signs and verifies admin bridge requests & blocks replays/tampering', () => {
    const secret = 'test-bridge-secret-123456';
    const seen = new Map();
    const nowMs = Date.now();
    const sig = signAdminBridgeRequest({
      method: 'POST',
      pathname: '/admin/cookies',
      tsMs: nowMs,
      nonce: 'nonce_1234567890ab',
      bodyText: '{"cookiesText":"abc"}',
      secret,
    });

    const ok = verifyAdminBridgeRequest({
      method: 'POST',
      pathname: '/admin/cookies',
      tsMs: nowMs,
      nonce: 'nonce_1234567890ab',
      sig,
      bodyText: '{"cookiesText":"abc"}',
      secret,
      nowMs,
      seenNonces: seen,
    });
    assert.equal(ok.ok, true);

    const replay = verifyAdminBridgeRequest({
      method: 'POST',
      pathname: '/admin/cookies',
      tsMs: nowMs,
      nonce: 'nonce_1234567890ab',
      sig,
      bodyText: '{"cookiesText":"abc"}',
      secret,
      nowMs,
      seenNonces: seen,
    });
    assert.equal(replay.ok, false);
    assert.equal(replay.reason, 'replay-detected');

    const tampered = verifyAdminBridgeRequest({
      method: 'POST',
      pathname: '/admin/cookies',
      tsMs: nowMs,
      nonce: 'nonce_another_123456',
      sig,
      bodyText: '{"cookiesText":"hacked"}',
      secret,
      nowMs,
      seenNonces: seen,
    });
    assert.equal(tampered.ok, false);
  });

  it('classifies Netscape cookie lifecycle accurately without returning values', () => {
    const healthy = parseAndValidateNetscapeCookies(buildSampleCookies({ expOffsetSec: 90 * 86400 }));
    assert.equal(healthy.status, 'healthy');
    assert.equal(healthy.valid, true);
    assert.ok(healthy.criticalCookiesPresent.includes('SAPISID'));

    const expiring = parseAndValidateNetscapeCookies(buildSampleCookies({ expOffsetSec: 5 * 86400 }));
    assert.equal(expiring.status, 'expiring_soon');

    const expired = parseAndValidateNetscapeCookies(buildSampleCookies({ expOffsetSec: -100 }));
    assert.equal(expired.status, 'expired');

    const msg = sanitizeLogMessage('sig=secret123 BRIDGE_SECRET=abc token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaa.bbb');
    assert.ok(!msg.includes('secret123'));
    assert.ok(!msg.includes('=abc'));
    assert.ok(!msg.includes('eyJhbGci'));
  });

  it('protects master cookies from yt-dlp in-place mutation using disposable scratch copy', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-cookie-guard-'));
    const masterFile = path.join(tmpDir, 'c.txt');
    const originalContent = buildSampleCookies();
    fs.writeFileSync(masterFile, originalContent, 'utf8');

    let usedScratchPath = '';
    const result = await withReadOnlyCookiesCopy(
      masterFile,
      async (scratchPath) => {
        usedScratchPath = scratchPath;
        assert.notEqual(scratchPath, masterFile);
        assert.equal(fs.readFileSync(scratchPath, 'utf8'), originalContent);
        // Simulate yt-dlp overwriting/stripping cookies in place
        fs.writeFileSync(scratchPath, '# stripped by yt-dlp\n', 'utf8');
        return 'ok';
      },
      { tempDir: tmpDir }
    );

    assert.equal(result, 'ok');
    assert.equal(fs.readFileSync(masterFile, 'utf8'), originalContent);
    assert.equal(fs.existsSync(usedScratchPath), false);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves signed /admin/telemetry, /admin/test-extract, /admin/cookies & caps logs <= 150', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-bridge-admin-test-'));
    const cookiesFile = path.join(tmpDir, 'c.txt');
    fs.writeFileSync(cookiesFile, buildSampleCookies(), 'utf8');
    const secret = 'super-secret-bridge-key-999';
    let restarted = false;

    const srv = createAltareYtBridgeServer({
      secret,
      port: 0,
      host: '127.0.0.1',
      cookiesPath: cookiesFile,
      disableSampleTimer: true,
      onRestartBridge: () => {
        restarted = true;
      },
      extractAudioUrl: async (videoId) => `https://rr1---sn.googlevideo.com/videoplayback?id=${videoId}&expire=${Math.floor(Date.now() / 1000) + 3600}`,
      fetchUpstream: async () =>
        new Response('AUDIOBYTES', {
          status: 206,
          headers: { 'content-type': 'audio/mp4', 'accept-ranges': 'bytes' },
        }),
    });

    await srv.start();
    const addr = srv.server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Unauthorized admin access fails 403
      const unauth = await fetch(`${baseUrl}/admin/telemetry`);
      assert.equal(unauth.status, 403);

      // Signed test-extract + clear cache/logs
      const testBody = JSON.stringify({ videoId: 'rsaOSb73mO0' });
      const hTest = await signAdminBridgeHeaders({
        method: 'POST',
        pathname: '/admin/test-extract',
        bodyText: testBody,
        secret,
      });
      const testRes = await fetch(`${baseUrl}/admin/test-extract`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...hTest },
        body: testBody,
      });
      assert.equal(testRes.status, 200);
      const testJson = await testRes.json();
      assert.equal(testJson.ok, true);
      assert.equal(testJson.upstreamStatus, 206);

      // Update cookies via /admin/cookies
      const cookieBody = JSON.stringify({ cookiesText: buildSampleCookies({ expOffsetSec: 120 * 86400 }) });
      const hCookies = await signAdminBridgeHeaders({
        method: 'POST',
        pathname: '/admin/cookies',
        bodyText: cookieBody,
        secret,
      });
      const ckRes = await fetch(`${baseUrl}/admin/cookies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...hCookies },
        body: cookieBody,
      });
      assert.equal(ckRes.status, 200);
      assert.equal(srv.urlCache.size, 0);

      // Signed telemetry read
      const hTel = await signAdminBridgeHeaders({ method: 'GET', pathname: '/admin/telemetry', secret });
      const telRes = await fetch(`${baseUrl}/admin/telemetry`, { headers: hTel });
      assert.equal(telRes.status, 200);
      const tel = await telRes.json();
      assert.equal(tel.ok, true);
      assert.ok(tel.system.mem.totalBytes > 0);
      assert.equal(tel.cookies.parsed.status, 'healthy');
      assert.equal(tel.logsPolicy.maxEntries, 150);
      assert.ok(tel.logs.length <= 150);
      assert.ok(tel.history.length >= 1);

      // Restart signal triggers callback
      const rstBody = JSON.stringify({ mode: 'bridge' });
      const hRst = await signAdminBridgeHeaders({
        method: 'POST',
        pathname: '/admin/restart',
        bodyText: rstBody,
        secret,
      });
      const rstRes = await fetch(`${baseUrl}/admin/restart`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...hRst },
        body: rstBody,
      });
      assert.equal(rstRes.status, 200);
      await new Promise((r) => setTimeout(r, 180));
      assert.equal(restarted, true);
    } finally {
      await srv.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('music-admin-core edge API & subdomain middleware', () => {
  beforeEach(() => {
    resetMusicAdminMemoryState();
    resetBridgeHealthCache();
  });

  it('matches dedicated music-admin hostnames cleanly without affecting main domains', async () => {
    assert.equal(isMusicAdminHostname('music-admin.manifestudio.my.id'), true);
    assert.equal(isMusicAdminHostname('audio-admin.manifestore.my.id'), true);
    assert.equal(isMusicAdminHostname('custom.panel.id', { MUSIC_ADMIN_HOST: 'custom.panel.id' }), true);
    assert.equal(isMusicAdminHostname('manifestudio.my.id'), false);
    assert.equal(isMusicAdminHostname('manifestore.my.id'), false);

    let nextCalled = false;
    const resMain = await handleMusicAdminMiddleware({
      request: new Request('https://manifestudio.my.id/'),
      env: {},
      next: async () => {
        nextCalled = true;
        return new Response('main');
      },
    });
    assert.equal(nextCalled, true);
    assert.equal(await resMain.text(), 'main');

    const resAdmin = await handleMusicAdminMiddleware({
      request: new Request('https://music-admin.manifestudio.my.id/'),
      env: {
        ASSETS: {
          async fetch(req) {
            if (req.url.endsWith('/music-admin')) {
              return new Response(null, { status: 308, headers: { Location: '/music-admin.html' } });
            }
            assert.ok(req.url.endsWith('/music-admin.html'));
            return new Response('<h1>Admin</h1>', { headers: { 'Content-Type': 'text/html' } });
          },
        },
      },
      next: async () => new Response('fallback'),
    });
    assert.equal(resAdmin.status, 200);
    assert.equal(resAdmin.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(await resAdmin.text(), '<h1>Admin</h1>');

    const resPretty = await handleMusicAdminMiddleware({
      request: new Request('https://music-admin.manifestudio.my.id/music-admin'),
      env: {},
      next: async () => new Response('<h1>DirectAdmin</h1>', { status: 200 }),
    });
    assert.equal(resPretty.status, 200);
    assert.equal(resPretty.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(await resPretty.text(), '<h1>DirectAdmin</h1>');
  });

  it('supports bootstrap claim once when unconfigured & enforces IP rate limit', async () => {
    const kv = makeKvMock();
    const env = { STORE_ACCESS_KV: kv };

    const st0 = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=auth-status'),
      env
    );
    const st0Json = await st0.json();
    assert.equal(st0Json.needsBootstrapClaim, true);

    const claimRes = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=claim', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'Manifestudio-Music-Admin',
          Origin: 'https://music-admin.manifestudio.my.id',
        },
        body: JSON.stringify({ password: 'AdminPassword!123' }),
      }),
      env
    );
    assert.equal(claimRes.status, 200);
    const claimJson = await claimRes.json();
    assert.ok(claimJson.token);

    // Second claim must fail with 403
    const claimAgain = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=claim', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'Manifestudio-Music-Admin',
        },
        body: JSON.stringify({ password: 'AnotherPassword!123' }),
      }),
      env
    );
    assert.equal(claimAgain.status, 403);

    // Brute force 5 failures triggers 429
    for (let i = 0; i < 5; i++) {
      const failRes = await handleMusicAdminRequest(
        new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=login', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'Manifestudio-Music-Admin',
            'CF-Connecting-IP': '203.0.113.55',
          },
          body: JSON.stringify({ password: 'wrong-password' }),
        }),
        env
      );
      if (i === 4) assert.equal(failRes.status, 429);
    }
  });

  it('proxies telemetry via HMAC and toggles yt-music routing bypass cleanly', async () => {
    const kv = makeKvMock();
    const env = {
      STORE_ACCESS_KV: kv,
      YT_BRIDGE_URL: 'https://audio.manifestudio.my.id',
      YT_BRIDGE_SECRET: 'bridge-secret-xyz-123',
    };

    const loginRes = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'Manifestudio-Music-Admin',
        },
        body: JSON.stringify({ password: 'bridge-secret-xyz-123' }),
      }),
      env
    );
    const { token } = await loginRes.json();
    assert.ok(token);

    let sawHmacHeaders = false;
    const telRes = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=telemetry', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env,
      {
        fetchImpl: async (_url, opts) => {
          sawHmacHeaders = Boolean(opts?.headers?.['X-Admin-Sig'] && opts?.headers?.['X-Admin-Nonce']);
          return new Response(JSON.stringify({ ok: true, system: { osUptimeSec: 120 }, cookies: { parsed: { status: 'healthy' } } }), {
            status: 200,
          });
        },
      }
    );
    const telJson = await telRes.json();
    assert.equal(telJson.bridgeReachable, true);
    assert.equal(sawHmacHeaders, true);

    // Enable bypass fallback_only mode
    const routeRes = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=routing', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'X-Requested-With': 'Manifestudio-Music-Admin',
        },
        body: JSON.stringify({ mode: 'fallback_only' }),
      }),
      env
    );
    assert.equal(routeRes.status, 200);

    // Verify yt-music edge function respects paused-by-admin in KV
    const bridgeStatus = await checkYtBridgeAvailability(env, { forceProbe: true });
    assert.equal(bridgeStatus.available, false);
    assert.equal(bridgeStatus.reason, 'paused-by-admin');
  });

  it('supports in-console password change, session revocation, server secret recovery, and reset', async () => {
    const kv = makeKvMock();
    const env = {
      STORE_ACCESS_KV: kv,
      MUSIC_ADMIN_SECRET: 'server-secret-master-123',
      YT_BRIDGE_SECRET: 'bridge-secret-xyz-123',
    };

    const loginServer = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'Manifestudio-Music-Admin',
        },
        body: JSON.stringify({ password: 'server-secret-master-123' }),
      }),
      env,
      { nowSec: 1700000000 }
    );
    assert.equal(loginServer.status, 200);
    const { token: oldToken } = await loginServer.json();
    assert.ok(oldToken);

    // Reject wrong current password
    const badCurrent = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=password-change', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${oldToken}`,
          'Content-Type': 'application/json',
          'X-Requested-With': 'Manifestudio-Music-Admin',
        },
        body: JSON.stringify({
          currentPassword: 'wrong-password',
          newPassword: 'PasswordMudah123!',
          confirmPassword: 'PasswordMudah123!',
        }),
      }),
      env,
      { nowSec: 1700000001 }
    );
    assert.equal(badCurrent.status, 403);

    // Reject mismatched confirm password
    const mismatch = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=password-change', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${oldToken}`,
          'Content-Type': 'application/json',
          'X-Requested-With': 'Manifestudio-Music-Admin',
        },
        body: JSON.stringify({
          currentPassword: 'server-secret-master-123',
          newPassword: 'PasswordMudah123!',
          confirmPassword: 'PasswordBeda123!',
        }),
      }),
      env,
      { nowSec: 1700000002 }
    );
    assert.equal(mismatch.status, 400);

    // Valid password change
    const changed = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=password-change', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${oldToken}`,
          'Content-Type': 'application/json',
          'X-Requested-With': 'Manifestudio-Music-Admin',
        },
        body: JSON.stringify({
          currentPassword: 'server-secret-master-123',
          newPassword: 'PasswordMudah123!',
          confirmPassword: 'PasswordMudah123!',
        }),
      }),
      env,
      { nowSec: 1700000010 }
    );
    assert.equal(changed.status, 200);
    const changedJson = await changed.json();
    assert.ok(changedJson.token);
    assert.equal(changedJson.security.hasCustomPassword, true);
    assert.equal(changedJson.security.hasEnvRecoverySecret, true);

    // Old token must be revoked (401)
    const oldSessionRes = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=telemetry', {
        headers: { Authorization: `Bearer ${oldToken}` },
      }),
      env,
      { nowSec: 1700000011 }
    );
    assert.equal(oldSessionRes.status, 401);

    // New token stays valid (200)
    const newSessionRes = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=telemetry', {
        headers: { Authorization: `Bearer ${changedJson.token}` },
      }),
      env,
      { nowSec: 1700000011 }
    );
    assert.equal(newSessionRes.status, 200);

    // Plaintext password must never be stored in KV
    const storedRaw = await kv.get('music_admin:custom_password:v1');
    assert.ok(storedRaw);
    assert.equal(storedRaw.includes('PasswordMudah123!'), false);

    // Can log in with the new memorable password
    const loginNew = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'Manifestudio-Music-Admin',
        },
        body: JSON.stringify({ password: 'PasswordMudah123!' }),
      }),
      env,
      { nowSec: 1700000020 }
    );
    assert.equal(loginNew.status, 200);
    const loginNewJson = await loginNew.json();
    assert.equal(loginNewJson.actor, 'custom-password');

    // Emergency recovery via server secret still works
    const loginRecovery = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'Manifestudio-Music-Admin',
        },
        body: JSON.stringify({ password: 'bridge-secret-xyz-123' }),
      }),
      env,
      { nowSec: 1700000021 }
    );
    assert.equal(loginRecovery.status, 200);

    // Reset clears custom password cleanly
    const resetRes = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=password-reset', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${changedJson.token}`,
          'Content-Type': 'application/json',
          'X-Requested-With': 'Manifestudio-Music-Admin',
        },
        body: JSON.stringify({ currentPassword: 'PasswordMudah123!' }),
      }),
      env,
      { nowSec: 1700000030 }
    );
    assert.equal(resetRes.status, 200);
    const resetJson = await resetRes.json();
    assert.equal(resetJson.security.hasCustomPassword, false);
    assert.equal(await kv.get('music_admin:custom_password:v1'), null);
  });

  it('classifies yt-dlp failures accurately, preserves fast flags, and exposes VPS offline/authAlert summaries', () => {
    const args = buildYtDlpExtractArgs('rsaOSb73mO0', '/tmp/ck.txt');
    assert.ok(args.includes('-4'));
    assert.ok(args.includes('--ignore-config'));
    assert.ok(args.includes('--cache-dir'));
    assert.ok(args.includes('/tmp/yt-dlp-cache'));
    assert.equal(args.includes('--no-cache-dir'), false);
    assert.ok(args.includes('--socket-timeout'));
    assert.ok(args.includes('--retries'));
    assert.equal(args.includes('--no-warnings'), false);
    assert.equal(args.includes('--extractor-args'), false);
    const potArgs = buildYtDlpExtractArgs('rsaOSb73mO0', '/tmp/ck.txt', { usePotAlways: true });
    assert.ok(potArgs.includes('--extractor-args'));
    assert.ok(potArgs.includes('youtube:fetch_pot=always'));
    const warpArgs = buildYtDlpExtractArgs('rsaOSb73mO0', '', {
      usePotAlways: true,
      proxyUrl: 'socks5://127.0.0.1:40000',
      playerClient: 'tv_simply',
    });
    assert.ok(warpArgs.includes('--proxy'));
    assert.ok(warpArgs.includes('socks5://127.0.0.1:40000'));
    assert.ok(warpArgs.includes('youtube:player_client=tv_simply;fetch_pot=always'));
    assert.equal(warpArgs.includes('--cookies'), false);

    const stderrText = extractYtDlpFailureText({
      message: 'Command failed: /bin/yt --cookies /tmp/secret.txt',
      stderr:
        'WARNING: [youtube:tab] The provided YouTube account cookies are no longer valid. They have likely been rotated in the browser as a security measure.\nERROR: Sign in to confirm you’re not a bot',
    });
    assert.match(stderrText, /cookies are no longer valid/i);
    assert.equal(stderrText.includes('/tmp/secret.txt'), false);

    const rotated = classifyYtDlpError(stderrText);
    assert.equal(rotated.code, 'cookies_rotated');
    assert.equal(rotated.isAuthIssue, true);
    assert.ok(rotated.hint.includes('Incognito'));

    const bot = classifyYtDlpError('ERROR: Sign in to confirm you are not a bot');
    assert.equal(bot.code, 'bot_check');
    assert.equal(bot.isAuthIssue, true);

    const limited = classifyYtDlpError('ERROR: HTTP Error 429: Too Many Requests');
    assert.equal(limited.code, 'rate_limited');
    assert.equal(limited.isAuthIssue, false);

    const offline = deriveHealthSummary({
      bridgeConfigured: true,
      bridgeReachable: false,
      bridgeError: 'HTTP 530',
    });
    assert.equal(offline.tone, 'danger');
    assert.equal(offline.label, 'VPS / Tunnel Offline');

    const rejected = deriveHealthSummary({
      bridgeConfigured: true,
      bridgeReachable: true,
      telemetry: {
        cookies: {
          parsed: { status: 'healthy' },
          authAlert: { code: 'cookies_rotated', hint: 'Ekspor ulang dari Incognito.' },
        },
      },
    });
    assert.equal(rejected.tone, 'danger');
    assert.equal(rejected.label, 'Cookies Ditolak YouTube');

    const throttled = deriveHealthSummary({
      bridgeConfigured: true,
      bridgeReachable: true,
      telemetry: {
        cookies: {
          parsed: { status: 'healthy' },
          authAlert: { code: 'rate_limited', hint: 'Tunggu sebentar.' },
        },
      },
    });
    assert.equal(throttled.tone, 'warn');
    assert.equal(throttled.label, 'YouTube Membatasi (HTTP 429)');
  });

  it('returns HTTP 422 with real error details, tracks/clears authAlert, and supports signed /prefetch', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-v142-'));
    const cookiesFile = path.join(tmpDir, 'c.txt');
    fs.writeFileSync(cookiesFile, buildSampleCookies(), 'utf8');

    let shouldFail = true;
    const bridge = createAltareYtBridgeServer({
      secret: 'test-v142-secret-key',
      port: 0,
      host: '127.0.0.1',
      cookiesPath: cookiesFile,
      disableSampleTimer: true,
      extractAudioUrl: async (videoId) => {
        if (shouldFail) {
          throw new Error(
            'WARNING: The provided YouTube account cookies are no longer valid. They have likely been rotated.'
          );
        }
        return `https://rr1---sn.googlevideo.com/videoplayback?id=${videoId}&mime=audio/mp4`;
      },
      fetchUpstream: async () => new Response('audio', { status: 206, headers: { 'content-type': 'audio/mp4' } }),
    });

    const { host, port } = await bridge.start();
    const baseUrl = `http://${host}:${port}`;
    try {
      // 1. Failing /admin/test-extract returns HTTP 422 (NOT 502) and sets cookies.authAlert
      const body1 = JSON.stringify({ videoId: 'rsaOSb73mO0' });
      const h1 = await signAdminBridgeHeaders({
        method: 'POST',
        pathname: '/admin/test-extract',
        bodyText: body1,
        secret: 'test-v142-secret-key',
      });
      const probeFail = await fetch(`${baseUrl}/admin/test-extract`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...h1 },
        body: body1,
      });
      assert.equal(probeFail.status, 422);
      const probeFailJson = await probeFail.json();
      assert.equal(probeFailJson.ok, false);
      assert.equal(probeFailJson.errorCode, 'cookies_rotated');
      assert.match(probeFailJson.error, /cookies are no longer valid/i);
      assert.ok(probeFailJson.hint);
      assert.equal(probeFailJson.authAlert.code, 'cookies_rotated');

      // 2. Telemetry exposes authAlert
      const ht = await signAdminBridgeHeaders({
        method: 'GET',
        pathname: '/admin/telemetry',
        secret: 'test-v142-secret-key',
      });
      const telRes = await fetch(`${baseUrl}/admin/telemetry`, { headers: ht });
      const telJson = await telRes.json();
      assert.equal(telJson.cookies.authAlert.code, 'cookies_rotated');

      // 3. Successful extract clears authAlert
      shouldFail = false;
      const h2 = await signAdminBridgeHeaders({
        method: 'POST',
        pathname: '/admin/test-extract',
        bodyText: body1,
        secret: 'test-v142-secret-key',
      });
      const probeOk = await fetch(`${baseUrl}/admin/test-extract`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...h2 },
        body: body1,
      });
      assert.equal(probeOk.status, 200);
      const probeOkJson = await probeOk.json();
      assert.equal(probeOkJson.ok, true);
      assert.equal(probeOkJson.authAlert, null);

      // 4. Signed /prefetch returns 200 cached for already-extracted videoId, 202 warming for new ID, and 403 for invalid sig
      const badPrefetch = await fetch(`${baseUrl}/prefetch?v=rsaOSb73mO0&exp=9999999999&sig=bad`);
      assert.equal(badPrefetch.status, 403);

      const cachedStreamUrl = await buildSignedBridgeStreamUrl({
        bridgeUrl: baseUrl,
        videoId: 'rsaOSb73mO0',
        secret: 'test-v142-secret-key',
      });
      const cachedPrefetch = await fetch(cachedStreamUrl.replace('/stream?', '/prefetch?'));
      assert.equal(cachedPrefetch.status, 200);
      assert.equal((await cachedPrefetch.json()).status, 'cached');

      const newStreamUrl = await buildSignedBridgeStreamUrl({
        bridgeUrl: baseUrl,
        videoId: 'dQw4w9WgXcQ',
        secret: 'test-v142-secret-key',
      });
      const warmPrefetch = await fetch(newStreamUrl.replace('/stream?', '/prefetch?'));
      assert.equal(warmPrefetch.status, 202);
      assert.equal((await warmPrefetch.json()).status, 'warming');

      // 5. Edge proxy maps reachable 502 with JSON body to 422 so Cloudflare never strips the message
      const kv = makeKvMock();
      const env = {
        STORE_ACCESS_KV: kv,
        YT_BRIDGE_URL: 'https://audio.manifestudio.my.id',
        YT_BRIDGE_SECRET: 'bridge-secret-xyz-123',
      };
      const loginRes = await handleMusicAdminRequest(
        new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=login', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'Manifestudio-Music-Admin',
          },
          body: JSON.stringify({ password: 'bridge-secret-xyz-123' }),
        }),
        env
      );
      const { token } = await loginRes.json();
      const edgeProbe = await handleMusicAdminRequest(
        new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=test-extract', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'X-Requested-With': 'Manifestudio-Music-Admin',
          },
          body: JSON.stringify({ videoId: 'rsaOSb73mO0' }),
        }),
        env,
        {
          fetchImpl: async () =>
            new Response(JSON.stringify({ ok: false, error: 'Cookies rotated real error' }), { status: 502 }),
        }
      );
      assert.equal(edgeProbe.status, 422);
      const edgeProbeJson = await edgeProbe.json();
      assert.equal(edgeProbeJson.error, 'Cookies rotated real error');
    } finally {
      await bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-skips VPS bridge when /health reports blocking authAlertCode (v145 A)', async () => {
    resetBridgeHealthCache();
    const origFetch = globalThis.fetch;
    try {
      const env = {
        YT_BRIDGE_URL: 'https://audio-v145.example.test',
        YT_BRIDGE_SECRET: 'secret-v145',
      };

      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            ok: true,
            secretConfigured: true,
            cookiesReady: true,
            authAlertCode: 'cookies_rotated',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      const rotated = await checkYtBridgeAvailability(env, { forceProbe: true });
      assert.equal(rotated.available, false);
      assert.equal(rotated.reason, 'auth-alert-cookies_rotated');

      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            ok: true,
            secretConfigured: true,
            cookiesReady: true,
            authAlertCode: 'bot_check',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      const bot = await checkYtBridgeAvailability(env, { forceProbe: true });
      assert.equal(bot.available, false);
      assert.equal(bot.reason, 'auth-alert-bot_check');

      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            ok: true,
            secretConfigured: true,
            cookiesReady: true,
            authAlertCode: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      const ok = await checkYtBridgeAvailability(env, { forceProbe: true });
      assert.equal(ok.available, true);
      assert.equal(ok.reason, 'ok');
    } finally {
      globalThis.fetch = origFetch;
      resetBridgeHealthCache();
    }
  });

  it('converts Cookie-Editor JSON and HTTP Cookie header to valid Netscape format (v145 B)', () => {
    const jsonInput = JSON.stringify([
      { domain: '.youtube.com', path: '/', secure: true, httpOnly: true, expirationDate: 1900000000.5, name: 'SID', value: 'v1' },
      { domain: '.youtube.com', path: '/', secure: true, httpOnly: false, expirationDate: 1900000000, name: 'HSID', value: 'v2' },
      { domain: '.google.com', path: '/', secure: true, httpOnly: true, name: 'SSID', value: 'v3' },
      { domain: '.youtube.com', path: '/', secure: false, hostOnly: true, name: 'PREF', value: 'f1=50000000' },
    ]);
    const fromJson = normalizeCookiesInputToNetscape(jsonInput);
    assert.equal(fromJson.ok, true);
    assert.equal(fromJson.format, 'json');
    assert.equal(fromJson.totalCookies, 4);
    assert.equal(fromJson.ytCount, 4);
    assert.match(fromJson.netscapeText, /^# Netscape HTTP Cookie File\n/);
    assert.match(fromJson.netscapeText, /#HttpOnly_\.youtube\.com\tTRUE\t\/\tTRUE\t1900000000\tSID\tv1/);
    assert.equal(parseAndValidateNetscapeCookies(fromJson.netscapeText).status, 'healthy');

    const headerInput = 'Cookie: SID=abc; HSID=def; SAPISID=ghi; PREF=f4=4000000';
    const fromHeader = normalizeCookiesInputToNetscape(headerInput);
    assert.equal(fromHeader.ok, true);
    assert.equal(fromHeader.format, 'header');
    assert.equal(fromHeader.totalCookies, 4);
    assert.ok(fromHeader.warning.includes('.google.com'));
    assert.equal(parseAndValidateNetscapeCookies(fromHeader.netscapeText).status, 'healthy');

    const fromNetscape = normalizeCookiesInputToNetscape(buildSampleCookies());
    assert.equal(fromNetscape.ok, true);
    assert.equal(fromNetscape.format, 'netscape');

    const bad = normalizeCookiesInputToNetscape('not-cookies-at-all');
    assert.equal(bad.ok, false);
    assert.equal(bad.error.includes('not-cookies-at-all'), false);
  });

  it('parses curl response header blocks and surfaces fetch cause details (v146)', () => {
    const parsed = parseCurlHeaderBlock(
      'HTTP/1.1 206 Partial Content\r\nContent-Type: audio/mp4\r\nContent-Length: 1024\r\nContent-Range: bytes 0-1023/4764623'
    );
    assert.equal(parsed.status, 206);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.headers.get('content-type'), 'audio/mp4');
    assert.equal(parsed.headers.get('content-length'), '1024');
    assert.equal(parsed.headers.get('content-range'), 'bytes 0-1023/4764623');

    const redirect = parseCurlHeaderBlock(
      'HTTP/1.1 302 Found\r\nLocation: https://rr1---sn-test.googlevideo.com/videoplayback'
    );
    assert.equal(redirect.status, 302);
    assert.equal(redirect.ok, false);
    assert.ok(redirect.headers.has('location'));

    const err = new Error('fetch failed');
    err.cause = { code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' };
    const formatted = extractFetchErrorMessage(err);
    assert.match(formatted, /fetch failed/);
    assert.match(formatted, /ETIMEDOUT/);
  });

  it('omits Chrome UA on WARP streams and skips wasted 403 retries on WARP (v147)', () => {
    const warpHeaders = buildUpstreamRequestHeaders({ rangeHeader: 'bytes=0-1023', viaWarp: true });
    assert.equal(warpHeaders['User-Agent'], undefined);
    assert.equal(warpHeaders.Range, 'bytes=0-1023');

    const directHeaders = buildUpstreamRequestHeaders({ rangeHeader: 'bytes=0-1023', viaWarp: false });
    assert.ok(directHeaders['User-Agent'].includes('Mozilla/5.0'));
    assert.equal(directHeaders.Range, 'bytes=0-1023');

    assert.equal(shouldRetryUpstream403({ status: 403, viaWarp: true }), false);
    assert.equal(shouldRetryUpstream403({ status: 410, viaWarp: true }), false);
    assert.equal(shouldRetryUpstream403({ status: 403, viaWarp: false }), true);
    assert.equal(shouldRetryUpstream403({ status: 410, viaWarp: false }), true);
    assert.equal(shouldRetryUpstream403({ status: 206, viaWarp: false }), false);
  });

  it('persists music-admin login via 30-day HttpOnly cookie and revokes jti on logout', async () => {
    const kv = makeKvMock();
    const env = {
      STORE_ACCESS_KV: kv,
      MUSIC_ADMIN_SECRET: 'MusicAdminSecretTest123!',
    };
    const loginRes = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'Manifestudio-Music-Admin',
        },
        body: JSON.stringify({ password: 'MusicAdminSecretTest123!' }),
      }),
      env
    );
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /music_admin_session=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Max-Age=2592000/);
    assert.match(setCookie, /Secure/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.doesNotMatch(setCookie, /SameSite=None/i);
    const cookiePair = setCookie.split(';')[0];

    // Refresh check using cookie only
    const st1 = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=auth-status', {
        headers: { Cookie: cookiePair },
      }),
      env
    );
    assert.equal((await st1.json()).authenticated, true);

    // Logout revokes token jti server-side and clears cookie
    const logoutRes = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=logout', {
        method: 'POST',
        headers: {
          Cookie: cookiePair,
          'X-Requested-With': 'Manifestudio-Music-Admin',
        },
      }),
      env
    );
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.get('set-cookie') || '', /Max-Age=0/i);

    const st2 = await handleMusicAdminRequest(
      new Request('https://music-admin.manifestudio.my.id/api/music-admin?action=auth-status', {
        headers: { Cookie: cookiePair },
      }),
      env
    );
    assert.equal((await st2.json()).authenticated, false);
  });

  it('encrypts GitHub PAT server-side in admin-session, proxies repo contents, blocks traversal, and revokes on logout', async () => {
    const { handleAdminSessionRequest, resetAdminSessionMemoryState } = await import(
      '../functions/_lib/admin-session-core.js'
    );
    resetAdminSessionMemoryState();
    const kv = makeKvMock();
    const env = {
      STORE_ACCESS_KV: kv,
      ADMIN_SESSION_SECRET: 'test-admin-session-secret-xyz',
    };
    const mockFetch = async (targetUrl, opts = {}) => {
      if (targetUrl === 'https://api.github.com/repos/demo/shop') {
        assert.equal(opts.headers.Authorization, 'Bearer ghp_fake_token_for_unit_test_123456');
        return new Response(JSON.stringify({ permissions: { push: true } }), { status: 200 });
      }
      if (targetUrl.includes('/contents/data/catalog.json')) {
        assert.equal(opts.headers.Authorization, 'Bearer ghp_fake_token_for_unit_test_123456');
        return new Response(JSON.stringify({ sha: 'abc123', content: '' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const saveRes = await handleAdminSessionRequest(
      new Request('https://manifestudio.my.id/api/admin-session?action=save', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'Manifestudio-Admin-Session',
        },
        body: JSON.stringify({
          owner: 'demo',
          repo: 'shop',
          branch: 'main',
          token: 'ghp_fake_token_for_unit_test_123456',
        }),
      }),
      env,
      { fetchImpl: mockFetch }
    );
    assert.equal(saveRes.status, 200);
    const saveJson = await saveRes.json();
    assert.equal(saveJson.authenticated, true);
    assert.equal('token' in saveJson, false); // PAT must NEVER be echoed back
    const cookiePair = (saveRes.headers.get('set-cookie') || '').split(';')[0];
    assert.match(cookiePair, /^ms_admin_session=[a-f0-9]{64}$/);

    // Status restores owner/repo/branch without leaking PAT
    const statusRes = await handleAdminSessionRequest(
      new Request('https://manifestudio.my.id/api/admin-session?action=status', {
        headers: { Cookie: cookiePair },
      }),
      env
    );
    const statusJson = await statusRes.json();
    assert.equal(statusJson.authenticated, true);
    assert.equal(statusJson.owner, 'demo');
    assert.equal('token' in statusJson, false);

    // Path traversal blocked
    const badPath = await handleAdminSessionRequest(
      new Request('https://manifestudio.my.id/api/admin-session?action=gh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookiePair,
          'X-Requested-With': 'Manifestudio-Admin-Session',
        },
        body: JSON.stringify({ method: 'GET', path: '../secret.env' }),
      }),
      env,
      { fetchImpl: mockFetch }
    );
    assert.equal(badPath.status, 400);

    // Valid proxy read succeeds using server-stored encrypted PAT
    const okProxy = await handleAdminSessionRequest(
      new Request('https://manifestudio.my.id/api/admin-session?action=gh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookiePair,
          'X-Requested-With': 'Manifestudio-Admin-Session',
        },
        body: JSON.stringify({ method: 'GET', path: 'data/catalog.json' }),
      }),
      env,
      { fetchImpl: mockFetch }
    );
    assert.equal(okProxy.status, 200);
    assert.equal((await okProxy.json()).sha, 'abc123');

    // Logout deletes KV record and invalidates cookie
    const outRes = await handleAdminSessionRequest(
      new Request('https://manifestudio.my.id/api/admin-session?action=logout', {
        method: 'POST',
        headers: {
          Cookie: cookiePair,
          'X-Requested-With': 'Manifestudio-Admin-Session',
        },
      }),
      env
    );
    assert.equal(outRes.status, 200);
    const afterOut = await handleAdminSessionRequest(
      new Request('https://manifestudio.my.id/api/admin-session?action=status', {
        headers: { Cookie: cookiePair },
      }),
      env
    );
    assert.equal((await afterOut.json()).authenticated, false);
  });

  it('preserves real yt-dlp timeout errors, kills hung subprocesses, and stops retry storms with cooldown + log dedup', async () => {
    // 1. Timeout masking regression check (empty stderr + killed/SIGTERM must classify as 'timeout', never generic extract_failed)
    const timeoutText = extractYtDlpFailureText({
      killed: true,
      signal: 'SIGTERM',
      code: 'ETIMEDOUT',
      stderr: '',
      stdout: '',
      message: 'Command failed: /bin/yt --cookies /root/c.txt https://www.youtube.com/watch?v=6cHTZc12345',
    });
    assert.match(timeoutText, /timed out/i);
    assert.equal(timeoutText.includes('/root/c.txt'), false);
    assert.equal(classifyYtDlpError(timeoutText).code, 'timeout');

    const exitText = extractYtDlpFailureText({
      code: 1,
      stderr: '',
      stdout: '',
      message: 'Command failed: /bin/yt --cookies /tmp/secret.txt',
    });
    assert.equal(exitText, 'yt-dlp exited with code 1');
    assert.equal(exitText.includes('/tmp/secret.txt'), false);

    assert.equal(computeExtractCooldownMs('unavailable'), 120_000);
    assert.equal(computeExtractCooldownMs('rate_limited'), 60_000);
    assert.equal(computeExtractCooldownMs('timeout'), 45_000);
    assert.equal(computeExtractCooldownMs('extract_failed'), 35_000);

    // 2. runYtDlpCommand kills hung child cleanly and preserves stdout/timeout flags
    let caughtTimeout = null;
    try {
      await runYtDlpCommand(process.execPath, ['-e', 'console.log("partial-out"); setTimeout(() => {}, 10000);'], {
        timeoutMs: 1000,
        killGraceMs: 250,
      });
    } catch (err) {
      caughtTimeout = err;
    }
    assert.ok(caughtTimeout);
    assert.equal(caughtTimeout.killed, true);
    assert.equal(caughtTimeout.code, 'ETIMEDOUT');
    assert.match(caughtTimeout.stdout, /partial-out/);

    // 3. Bridge cooldown cache + log deduplication + X-Bridge-Error-Code / Retry-After headers
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-cooldown-test-'));
    const cookiesFile = path.join(tmpDir, 'c.txt');
    fs.writeFileSync(cookiesFile, buildSampleCookies(), 'utf8');
    let extractCalls = 0;

    const bridge = createAltareYtBridgeServer({
      secret: 'cooldown-test-secret-123',
      port: 0,
      host: '127.0.0.1',
      cookiesPath: cookiesFile,
      disableSampleTimer: true,
      extractFailureCooldownMs: 30_000,
      extractAudioUrl: async () => {
        extractCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        throw new Error('yt-dlp timed out (SIGTERM)');
      },
    });

    const { host, port } = await bridge.start();
    const baseUrl = `http://${host}:${port}`;
    try {
      const signedUrl = await buildSignedBridgeStreamUrl({
        bridgeUrl: baseUrl,
        videoId: '6cHTZc12345',
        secret: 'cooldown-test-secret-123',
      });

      // Concurrent requests share one extraction job
      const [r1, r2] = await Promise.all([fetch(signedUrl), fetch(signedUrl)]);
      assert.equal(r1.status, 502);
      assert.equal(r2.status, 502);
      assert.equal(extractCalls, 1);
      assert.equal(r1.headers.get('x-bridge-error-code'), 'timeout');
      const j1 = await r1.json();
      assert.equal(j1.retryable, false);
      assert.equal(j1.code, 'timeout');

      // Subsequent /stream hits cooldown immediately (HTTP 503, Retry-After, 0 extra extracts)
      const r3 = await fetch(signedUrl);
      assert.equal(r3.status, 503);
      assert.equal(r3.headers.get('x-bridge-error-code'), 'timeout');
      assert.ok(Number(r3.headers.get('retry-after')) >= 1);
      const j3 = await r3.json();
      assert.equal(j3.retryable, false);
      assert.equal(extractCalls, 1);

      // /prefetch respects cooldown too
      const pf = await fetch(signedUrl.replace('/stream?', '/prefetch?'));
      assert.equal(pf.status, 200);
      assert.equal((await pf.json()).status, 'cooldown');
      assert.equal(extractCalls, 1);

      // Telemetry shows only 1 extraction failure log (no spammy duplicate 'Gagal stream' entries)
      const hTel = await signAdminBridgeHeaders({
        method: 'GET',
        pathname: '/admin/telemetry',
        secret: 'cooldown-test-secret-123',
      });
      const tel = await (await fetch(`${baseUrl}/admin/telemetry`, { headers: hTel })).json();
      assert.equal(tel.bridge.cooldownCount, 1);
      const streamFailLogs = tel.logs.filter((l) => l.category === 'stream');
      const extractFailLogs = tel.logs.filter((l) => l.category === 'extract');
      assert.equal(extractFailLogs.length, 1);
      assert.equal(streamFailLogs.length, 0);

      // Clearing cache resets cooldowns cleanly
      const hClr = await signAdminBridgeHeaders({
        method: 'POST',
        pathname: '/admin/cache/clear',
        bodyText: '{}',
        secret: 'cooldown-test-secret-123',
      });
      await fetch(`${baseUrl}/admin/cache/clear`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...hClr },
        body: '{}',
      });
      const r4 = await fetch(signedUrl);
      assert.equal(r4.status, 502);
      assert.equal(extractCalls, 2);
    } finally {
      await bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('serializes yt-dlp extractions to 1 active slot and blocks /prefetch during active or recent /stream requests', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-serial-queue-'));
    const cookiesFile = path.join(tmpDir, 'c.txt');
    fs.writeFileSync(cookiesFile, buildSampleCookies(), 'utf8');

    let currentActive = 0;
    let maxActive = 0;
    const extractOrder = [];

    const bridge = createAltareYtBridgeServer({
      secret: 'queue-test-secret-123',
      port: 0,
      host: '127.0.0.1',
      cookiesPath: cookiesFile,
      disableSampleTimer: true,
      prefetchQuietAfterStreamMs: 400,
      extractAudioUrl: async (videoId) => {
        currentActive += 1;
        maxActive = Math.max(maxActive, currentActive);
        extractOrder.push(videoId);
        try {
          await new Promise((r) => setTimeout(r, 90));
          return `https://rr1---sn.googlevideo.com/videoplayback?id=${videoId}&mime=audio/mp4`;
        } finally {
          currentActive -= 1;
        }
      },
      fetchUpstream: async () => new Response('audio', { status: 206, headers: { 'content-type': 'audio/mp4' } }),
    });

    const { host, port } = await bridge.start();
    const baseUrl = `http://${host}:${port}`;
    try {
      const signFor = (videoId) =>
        buildSignedBridgeStreamUrl({
          bridgeUrl: baseUrl,
          videoId,
          secret: 'queue-test-secret-123',
        });

      const [u1, u2, u3, uPf] = await Promise.all([
        signFor('vidOne00001'),
        signFor('vidTwo00002'),
        signFor('vidThr00003'),
        signFor('vidPrf00004'),
      ]);

      // Start 3 distinct /stream requests simultaneously and fire /prefetch 15ms later
      const p1 = fetch(u1);
      const p2 = fetch(u2);
      const p3 = fetch(u3);
      await new Promise((r) => setTimeout(r, 15));
      const pfDuringStream = await fetch(uPf.replace('/stream?', '/prefetch?'));
      assert.equal(pfDuringStream.status, 202);
      assert.equal((await pfDuringStream.json()).status, 'busy');

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      assert.equal(r1.status, 206);
      assert.equal(r2.status, 206);
      assert.equal(r3.status, 206);
      await Promise.all([r1.arrayBuffer(), r2.arrayBuffer(), r3.arrayBuffer()]);

      assert.equal(maxActive, 1);
      assert.deepEqual(extractOrder.sort(), ['vidOne00001', 'vidThr00003', 'vidTwo00002']);

      // Immediately after /stream finished, quiet window keeps /prefetch busy
      const pfDuringQuiet = await fetch(uPf.replace('/stream?', '/prefetch?'));
      assert.equal(pfDuringQuiet.status, 202);
      assert.equal((await pfDuringQuiet.json()).status, 'busy');
      assert.equal(extractOrder.includes('vidPrf00004'), false);

      // Telemetry exposes queue state
      const hTel = await signAdminBridgeHeaders({
        method: 'GET',
        pathname: '/admin/telemetry',
        secret: 'queue-test-secret-123',
      });
      const tel = await (await fetch(`${baseUrl}/admin/telemetry`, { headers: hTel })).json();
      assert.equal(tel.bridge.maxConcurrentExtracts, 1);
      assert.equal(tel.bridge.ytDlpActive, 0);
      assert.equal(tel.bridge.ytDlpQueueDepth, 0);

      // Once quiet window passes, /prefetch is allowed to warm the upcoming track
      await new Promise((r) => setTimeout(r, 450));
      const pfAfterQuiet = await fetch(uPf.replace('/stream?', '/prefetch?'));
      assert.equal(pfAfterQuiet.status, 202);
      assert.equal((await pfAfterQuiet.json()).status, 'warming');
      await new Promise((r) => setTimeout(r, 140));
      assert.equal(extractOrder.includes('vidPrf00004'), true);
      assert.equal(maxActive, 1);
    } finally {
      await bridge.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

