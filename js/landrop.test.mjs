import test from 'node:test';
import assert from 'node:assert/strict';

import {
  __resetLanSignalMemoryForTests,
  handleLanSignalRequest,
} from '../functions/api/lan-signal.js';
import {
  LANDROP_CONSTANTS,
  assessFileSafety,
  buildFileOfferFrame,
  buildLandropShareUrl,
  classifyFileKind,
  computeSasCode,
  decodeCompactSignal,
  detectDeviceSummary,
  encodeCompactSignal,
  extractRoomCodeFromLocation,
  formatEta,
  formatFileSize,
  formatTransferSpeed,
  generateFriendlyAlias,
  generateRoomCode,
  isValidRoomCode,
  normalizeRoomCode,
  parseControlFrame,
  preferOpusStereoSdp,
  sanitizeDisplayFileName,
} from './landrop-logic.js';

function makeSignalReq(body, { origin = 'https://manifestudio.my.id', csrf = 'Manifestudio-Drop', ip = '103.10.10.1' } = {}) {
  const headers = {
    'content-type': 'application/json',
    'cf-connecting-ip': ip,
  };
  if (origin) headers.origin = origin;
  if (csrf) headers['x-requested-with'] = csrf;
  return new Request('https://manifestudio.my.id/api/lan-signal', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

test('landrop-logic room codes, file safety, sanitization, formatting, and SAS code work accurately', () => {
  const code = generateRoomCode(6);
  assert.equal(code.length, 6);
  assert.equal(isValidRoomCode(code), true);
  assert.equal(isValidRoomCode('O01I23'), false); // confusing chars excluded
  assert.equal(normalizeRoomCode('ab-c 234!'), 'ABC234');

  assert.equal(sanitizeDisplayFileName('../../evil/<script>.exe'), '<script>.exe'.replace(/[<>]/g, ''));
  assert.equal(sanitizeDisplayFileName(''), 'file-transfer');

  assert.equal(assessFileSafety('foto-liburan.jpg').level, 'safe');
  assert.equal(assessFileSafety('installer.exe').level, 'risk');
  assert.equal(assessFileSafety('app-debug.apk').level, 'risk');
  assert.equal(assessFileSafety('payload.html').level, 'risk');

  const offer = buildFileOfferFrame({ id: 'f1', name: '../demo.apk', size: 2048.7, mimeType: 'application/vnd.android.package-archive' });
  assert.equal(offer.name, 'demo.apk');
  assert.equal(offer.size, 2048);
  assert.equal(offer.riskLevel, 'risk');

  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(5120), '5.0 KB');
  assert.equal(formatFileSize(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatTransferSpeed(2.5 * 1024 * 1024), '2.5 MB/s');
  assert.equal(formatEta(75), '1 mnt 15 dtk');

  const sdpA = 'v=0\r\na=fingerprint:sha-256 AA:BB:CC:DD:11:22:33:44\r\n';
  const sdpB = 'v=0\r\na=fingerprint:sha-256 99:88:77:66:55:44:33:22\r\n';
  const sas1 = computeSasCode(sdpA, sdpB);
  const sas2 = computeSasCode(sdpB, sdpA);
  assert.match(sas1, /^\d{4}$/);
  assert.equal(sas1, sas2, 'SAS verification code must match symmetrically on both devices');

  const compact = encodeCompactSignal({ type: 'offer', sdp: sdpA, label: 'Windows PC' });
  assert.ok(compact.startsWith('MD1.'));
  const decoded = decodeCompactSignal(compact);
  assert.equal(decoded.type, 'offer');
  assert.equal(decoded.sdp, sdpA);
  assert.equal(decoded.label, 'Windows PC');
  assert.throws(() => decodeCompactSignal('INVALID'));

  assert.equal(parseControlFrame('{"type":"rtc-offer","sdp":"v=0"}')?.type, 'rtc-offer');
  assert.equal(parseControlFrame('{"type":"audio-state","muted":false}')?.type, 'audio-state');
  assert.equal(parseControlFrame('{"type":"evil-cmd"}'), null);
  assert.equal(detectDeviceSummary({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1' }), 'iPhone · Safari');

  assert.equal(LANDROP_CONSTANTS.roomTtlSec, 300);
  const alias = generateFriendlyAlias();
  assert.ok(alias.name.includes(' '));
  assert.match(alias.tag, /^#\d{2}$/);
  assert.equal(classifyFileKind('video.mp4', 'video/mp4'), 'video');
  assert.equal(classifyFileKind('foto.png', 'image/png'), 'image');
  assert.equal(classifyFileKind('lagu.mp3', 'audio/mpeg'), 'audio');
  assert.equal(classifyFileKind('dokumen.pdf', 'application/pdf'), 'pdf');
  assert.equal(classifyFileKind('app.apk', ''), 'app');

  const rawOpusSdp = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1\r\n';
  const tunedSdp = preferOpusStereoSdp(rawOpusSdp);
  assert.match(tunedSdp, /stereo=1/);
  assert.match(tunedSdp, /sprop-stereo=1/);
  assert.match(tunedSdp, /maxaveragebitrate=128000/);
  assert.equal(preferOpusStereoSdp('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n'), 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n');

  const shareUrl = buildLandropShareUrl('ABC234');
  assert.equal(shareUrl, 'https://manifestudio.my.id/tools.html?tab=landrop&room=ABC234');
  assert.equal(extractRoomCodeFromLocation('?tab=landrop&room=abc234'), 'ABC234');
});

test('/api/lan-signal enforces CSRF, max 2 peers, token auth, offer/answer relay, and clean wipe on leave', async () => {
  __resetLanSignalMemoryForTests();

  // Health check
  const health = await handleLanSignalRequest(new Request('https://manifestudio.my.id/api/lan-signal'));
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.service, 'manifest-drop-signal');
  assert.equal(healthJson.ttlSec, 300);
  assert.ok(['kv', 'edge-cache', 'memory'].includes(healthJson.storage));

  // Cross-origin & missing CSRF rejected
  const badOrigin = await handleLanSignalRequest(makeSignalReq({ action: 'create', roomCode: 'ABC234' }, { origin: 'https://evil.example.com' }));
  assert.equal(badOrigin.status, 403);
  const badCsrf = await handleLanSignalRequest(makeSignalReq({ action: 'create', roomCode: 'ABC234' }, { csrf: '' }));
  assert.equal(badCsrf.status, 403);

  // Host creates room
  const createRes = await handleLanSignalRequest(makeSignalReq({ action: 'create', roomCode: 'ABC234', label: 'Laptop Tomy' }));
  assert.equal(createRes.status, 200);
  const created = await createRes.json();
  assert.equal(created.role, 'host');
  assert.ok(created.token);

  // Duplicate room rejected
  const dupRes = await handleLanSignalRequest(makeSignalReq({ action: 'create', roomCode: 'ABC234' }));
  assert.equal(dupRes.status, 409);

  // Guest joins room
  const joinRes = await handleLanSignalRequest(makeSignalReq({ action: 'join', roomCode: 'ABC234', label: 'HP Android' }));
  assert.equal(joinRes.status, 200);
  const joined = await joinRes.json();
  assert.equal(joined.role, 'guest');
  assert.equal(joined.peerLabel, 'Laptop Tomy');

  // Third peer blocked (max 2 participants)
  const thirdRes = await handleLanSignalRequest(makeSignalReq({ action: 'join', roomCode: 'ABC234', label: 'Penyusup' }));
  assert.equal(thirdRes.status, 409);

  // Unauthorized poll blocked
  const badTokenRes = await handleLanSignalRequest(makeSignalReq({ action: 'poll', roomCode: 'ABC234', token: '0'.repeat(32) }));
  assert.equal(badTokenRes.status, 403);

  // Host sends offer -> Guest polls and receives it
  const offerRes = await handleLanSignalRequest(
    makeSignalReq({
      action: 'send',
      roomCode: 'ABC234',
      token: created.token,
      signal: { type: 'offer', sdp: 'v=0\r\nfake-offer\r\n' },
    })
  );
  assert.equal(offerRes.status, 200);

  const guestPoll = await handleLanSignalRequest(makeSignalReq({ action: 'poll', roomCode: 'ABC234', token: joined.token, sinceSeq: 0 }));
  const guestPollJson = await guestPoll.json();
  assert.equal(guestPollJson.ok, true);
  assert.equal(guestPollJson.messages.length, 1);
  assert.equal(guestPollJson.messages[0].signal.type, 'offer');
  assert.ok(guestPollJson.lastSeq >= 1);

  // Leave immediately wipes room
  const leaveRes = await handleLanSignalRequest(makeSignalReq({ action: 'leave', roomCode: 'ABC234', token: created.token }));
  assert.equal(leaveRes.status, 200);
  const afterLeave = await handleLanSignalRequest(makeSignalReq({ action: 'poll', roomCode: 'ABC234', token: joined.token }));
  assert.equal(afterLeave.status, 404);
});
