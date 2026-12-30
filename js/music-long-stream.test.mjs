import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBridgeChunkRangePlan,
  computeNextStallRecoveryAction,
  findSidxSegmentIndexForTime,
  parseIsoBmffInitAndSidx,
  pickNextSidxBatch,
  shouldUseChunkedMseStream,
} from './music-logic.js';
import {
  DEFAULT_YTDLP_TIMEOUT_MS,
  extractRescuedAudioUrlFromError,
  parseCgroupCpuQuotaCores,
  parseCgroupMemoryLimitBytes,
  parseCgroupStatField,
} from '../scripts/altare-yt-bridge.mjs';

function makeSyntheticFmp4Header({
  timescale = 44100,
  refs = [
    { size: 162000, dur: 441000 },
    { size: 161500, dur: 441000 },
    { size: 161800, dur: 441000 },
    { size: 160900, dur: 441000 },
  ],
  version = 0,
  codec = 'mp4a',
  includeEsds = true,
  audioObjectType = 2,
} = {}) {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('dash', 8, 'ascii');

  const esdsPayload = Buffer.from([
    0x00, 0x00, 0x00, 0x00, // version/flags
    0x03, 0x19, 0x00, 0x01, 0x00, // ES_Descriptor
    0x04, 0x11, 0x40, 0x15, // DecoderConfigDescriptor (objectTypeIndication 0x40 = MPEG-4 Audio)
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x05, 0x02, (audioObjectType << 3) | 0x02, 0x10, // AudioSpecificConfig
    0x06, 0x01, 0x02,
  ]);
  const codecTag = Buffer.from(codec, 'ascii');
  const moovBody = includeEsds
    ? Buffer.concat([codecTag, Buffer.from([0, 0, 0, 8 + esdsPayload.length]), Buffer.from('esds', 'ascii'), esdsPayload])
    : Buffer.concat([codecTag, Buffer.alloc(16)]);
  const moov = Buffer.alloc(8 + moovBody.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write('moov', 4, 'ascii');
  moovBody.copy(moov, 8);

  const sidxHeaderLen = version === 0 ? 20 + 8 + 4 : 20 + 16 + 4;
  const sidxLen = sidxHeaderLen + refs.length * 12;
  const sidx = Buffer.alloc(sidxLen);
  sidx.writeUInt32BE(sidxLen, 0);
  sidx.write('sidx', 4, 'ascii');
  sidx.writeUInt8(version, 8);
  sidx.writeUInt32BE(1, 12); // reference_ID
  sidx.writeUInt32BE(timescale, 16);
  let pos = 20;
  if (version === 0) {
    sidx.writeUInt32BE(0, pos);
    sidx.writeUInt32BE(0, pos + 4);
    pos += 8;
  } else {
    sidx.writeBigUInt64BE(0n, pos);
    sidx.writeBigUInt64BE(0n, pos + 8);
    pos += 16;
  }
  sidx.writeUInt16BE(0, pos);
  sidx.writeUInt16BE(refs.length, pos + 2);
  pos += 4;
  for (const r of refs) {
    sidx.writeUInt32BE(r.size & 0x7fffffff, pos);
    sidx.writeUInt32BE(r.dur, pos + 4);
    sidx.writeUInt32BE(0, pos + 8);
    pos += 12;
  }
  return new Uint8Array(Buffer.concat([ftyp, moov, sidx]));
}

test('shouldUseChunkedMseStream enables MSE for youtube-bridge URLs regardless of unknown duration', () => {
  const bridgeUrl = 'https://audio.manifestudio.my.id/stream?v=L9k7ahuMUpY&exp=1999999999&sig=abc123';
  assert.equal(shouldUseChunkedMseStream({ streamUrl: bridgeUrl, canPlayMseMp4: true }), true);
  assert.equal(shouldUseChunkedMseStream({ streamUrl: bridgeUrl, canPlayMseMp4: false }), false);
  assert.equal(shouldUseChunkedMseStream({ streamUrl: bridgeUrl, canPlayMseMp4: true, isIosSafari: true }), false);
  assert.equal(shouldUseChunkedMseStream({ streamUrl: bridgeUrl, canPlayMseMp4: true, bypassed: true }), false);
  assert.equal(
    shouldUseChunkedMseStream({
      streamUrl: 'https://api.audius.co/v1/tracks/abc/stream?app_name=Manifestudio',
      canPlayMseMp4: true,
    }),
    false
  );
  assert.equal(
    shouldUseChunkedMseStream({
      streamUrl: '/api/yt-music?action=sc-hls&id=123',
      canPlayMseMp4: true,
    }),
    false
  );
});

test('parseIsoBmffInitAndSidx extracts AAC codec, initEndByte, duration, and exact segment boundaries', () => {
  const header = makeSyntheticFmp4Header({ timescale: 44100, audioObjectType: 2 });
  const parsed = parseIsoBmffInitAndSidx(header);
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.codec, 'mp4a.40.2');
  assert.equal(parsed.mimeCodec, 'audio/mp4; codecs="mp4a.40.2"');
  assert.equal(parsed.initEndByte, header.byteLength - 1);
  assert.equal(parsed.dataStartByte, header.byteLength);
  assert.equal(parsed.segments.length, 4);
  assert.equal(Math.round(parsed.totalDurationSec), 40);
  assert.equal(parsed.segments[0].startByte, header.byteLength);
  assert.equal(parsed.segments[0].endByte, header.byteLength + 162000 - 1);
  assert.equal(parsed.segments[1].startByte, header.byteLength + 162000);
});

test('parseIsoBmffInitAndSidx supports sidx version 1 and rejects non-MP4/non-AAC streams', () => {
  const v1 = makeSyntheticFmp4Header({ version: 1, audioObjectType: 5 });
  const parsedV1 = parseIsoBmffInitAndSidx(v1);
  assert.equal(parsedV1.status, 'ok');
  assert.equal(parsedV1.codec, 'mp4a.40.5');

  const opus = makeSyntheticFmp4Header({ codec: 'Opus', includeEsds: false });
  assert.equal(parseIsoBmffInitAndSidx(opus).status, 'unsupported');

  const notMp4 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(parseIsoBmffInitAndSidx(notMp4).status, 'unsupported');

  const truncated = v1.subarray(0, 40);
  assert.equal(parseIsoBmffInitAndSidx(truncated).status, 'need-more');
});

test('findSidxSegmentIndexForTime locates exact segments across a 1-hour track', () => {
  const refs = Array.from({ length: 360 }, () => ({ size: 160000, dur: 441000 }));
  const parsed = parseIsoBmffInitAndSidx(makeSyntheticFmp4Header({ refs }));
  assert.equal(parsed.status, 'ok');
  assert.equal(findSidxSegmentIndexForTime(parsed.segments, 0), 0);
  assert.equal(findSidxSegmentIndexForTime(parsed.segments, 5), 0);
  assert.equal(findSidxSegmentIndexForTime(parsed.segments, 2520), 252); // 42:00
  assert.equal(findSidxSegmentIndexForTime(parsed.segments, 99999), 359);
});

test('pickNextSidxBatch aligns 2 MB and 4 MB chunks strictly to moof/mdat boundaries', () => {
  const refs = Array.from({ length: 100 }, () => ({ size: 160000, dur: 441000 }));
  const parsed = parseIsoBmffInitAndSidx(makeSyntheticFmp4Header({ refs }));
  const first = pickNextSidxBatch(parsed.segments, { startIndex: 0, targetBytes: 2 * 1024 * 1024 });
  assert.ok(first);
  assert.equal(first.startIndex, 0);
  assert.ok(first.byteLength >= 2 * 1024 * 1024);
  assert.equal(first.endByte, parsed.segments[first.endIndex].endByte);
  assert.equal(first.isLast, false);

  const second = pickNextSidxBatch(parsed.segments, {
    startIndex: first.endIndex + 1,
    targetBytes: 4 * 1024 * 1024,
  });
  assert.ok(second);
  assert.equal(second.startByte, first.endByte + 1);
  assert.ok(second.byteLength >= 4 * 1024 * 1024);
});

test('computeNextStallRecoveryAction prevents buffer-destroying restart loops', () => {
  // Actively buffering or playing forward -> wait, NEVER refresh
  assert.equal(
    computeNextStallRecoveryAction({
      readyState: 2,
      currentTime: 10,
      bufferedAheadSec: 1,
      prevCheckTime: 10,
      prevBufferedEnd: 9,
      elapsedSinceProgressMs: 15000,
      attempts: 0,
    }).action,
    'wait'
  );

  // Buffered ahead & paused -> nudge-play, NEVER refresh
  assert.equal(
    computeNextStallRecoveryAction({
      readyState: 3,
      paused: true,
      currentTime: 25,
      bufferedAheadSec: 12,
      prevCheckTime: 25,
      prevBufferedEnd: 37,
      elapsedSinceProgressMs: 20000,
      attempts: 0,
    }).action,
    'nudge-play'
  );

  // Frozen dry buffer before 8s backoff -> wait
  assert.equal(
    computeNextStallRecoveryAction({
      readyState: 1,
      currentTime: 25,
      bufferedAheadSec: 0,
      prevCheckTime: 25,
      prevBufferedEnd: 25,
      elapsedSinceProgressMs: 5000,
      attempts: 0,
    }).action,
    'wait'
  );

  // Frozen dry buffer after 8s backoff -> refresh once
  assert.equal(
    computeNextStallRecoveryAction({
      readyState: 1,
      currentTime: 25,
      bufferedAheadSec: 0,
      prevCheckTime: 25,
      prevBufferedEnd: 25,
      elapsedSinceProgressMs: 8500,
      attempts: 0,
    }).action,
    'refresh'
  );

  // Exhausted after maxAttempts -> stop looping forever
  assert.equal(
    computeNextStallRecoveryAction({
      readyState: 1,
      currentTime: 25,
      bufferedAheadSec: 0,
      prevCheckTime: 25,
      prevBufferedEnd: 25,
      elapsedSinceProgressMs: 60000,
      attempts: 3,
      maxAttempts: 3,
    }).action,
    'exhausted'
  );
});

test('buildBridgeChunkRangePlan caps open-ended requests to 4 MB chunks and rejects 416 ranges', () => {
  const CHUNK = 4 * 1024 * 1024;
  const total = 67187351;

  const openStart = buildBridgeChunkRangePlan({ rangeHeader: 'bytes=0-', totalSize: total, chunkBytes: CHUNK });
  assert.deepEqual(openStart, {
    ok: true,
    mode: 'partial',
    start: 0,
    end: CHUNK - 1,
    chunkBytes: CHUNK,
    wasOpenEnded: true,
  });

  const openMid = buildBridgeChunkRangePlan({ rangeHeader: 'bytes=4194304-', totalSize: total, chunkBytes: CHUNK });
  assert.equal(openMid.ok, true);
  assert.equal(openMid.start, 4194304);
  assert.equal(openMid.end, 8388607);

  const boundedSmall = buildBridgeChunkRangePlan({ rangeHeader: 'bytes=0-65535', totalSize: total, chunkBytes: CHUNK });
  assert.equal(boundedSmall.ok, true);
  assert.equal(boundedSmall.end, 65535);

  const fullNoRange = buildBridgeChunkRangePlan({ rangeHeader: '', totalSize: total, chunkBytes: CHUNK });
  assert.equal(fullNoRange.ok, true);
  assert.equal(fullNoRange.mode, 'full-chunked');
  assert.equal(fullNoRange.end, CHUNK - 1);

  const pastEnd = buildBridgeChunkRangePlan({ rangeHeader: `bytes=${total}-`, totalSize: total, chunkBytes: CHUNK });
  assert.equal(pastEnd.ok, false);
  assert.equal(pastEnd.status, 416);
});

test('extractRescuedAudioUrlFromError rescues valid googlevideo videoplayback URLs and uses 30s default timeout', () => {
  assert.equal(DEFAULT_YTDLP_TIMEOUT_MS, 30_000);

  const validUrl =
    'https://rr4---sn-u1npoc-51.googlevideo.com/videoplayback?expire=1798700000&itag=140&source=youtube';
  assert.equal(
    extractRescuedAudioUrlFromError({ stdout: `WARNING: some notice\n${validUrl}\n` }),
    validUrl
  );
  assert.equal(extractRescuedAudioUrlFromError({ stdout: 'https://www.youtube.com/watch?v=abc12345678\n' }), '');
  assert.equal(extractRescuedAudioUrlFromError({ stdout: '' }), '');
  assert.equal(extractRescuedAudioUrlFromError(null), '');
});

test('cgroup v2/v1 parsers handle container RAM limits, inactive_file, and CPU quota accurately', () => {
  const hostTotal = 173 * 1024 * 1024 * 1024;
  const fourGiB = 4 * 1024 * 1024 * 1024;
  assert.equal(parseCgroupMemoryLimitBytes(String(fourGiB), hostTotal), fourGiB);
  assert.equal(parseCgroupMemoryLimitBytes('max', hostTotal), 0);
  assert.equal(parseCgroupMemoryLimitBytes('9223372036854771712', hostTotal), 0);
  assert.equal(parseCgroupMemoryLimitBytes(String(hostTotal + 1024), hostTotal), 0);

  assert.equal(parseCgroupStatField('anon 12345\ninactive_file 67890\n', 'inactive_file'), 67890);
  assert.equal(parseCgroupStatField('usage_usec 4829104\nuser_usec 3000000\n', 'usage_usec'), 4829104);
  assert.equal(parseCgroupStatField('anon 12345\n', 'inactive_file'), 0);

  assert.equal(parseCgroupCpuQuotaCores('180000 100000'), 1.8);
  assert.equal(parseCgroupCpuQuotaCores('max 100000'), 0);
  assert.equal(parseCgroupCpuQuotaCores(''), 0);
});


