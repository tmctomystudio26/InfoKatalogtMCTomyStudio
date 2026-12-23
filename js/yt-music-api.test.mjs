import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEdgeAudioLookupQueries,
  buildSignedBridgeStreamUrl,
  checkYtBridgeAvailability,
  extractEffectiveArtistForMatch,
  extractPrimarySongTitle,
  handleYtMusicRequest,
  isAllowedAudioProxyUrl,
  mergeYtAndYtmSearchItems,
  normalizeBridgeBaseUrl,
  normalizeMediaProxyRangeHeader,
  parseFlexibleDurationSeconds,
  parseSyncedLrcLines,
  parseYoutubeHtmlSearchItems,
  parseYoutubeWebSearchItems,
  parseYtmHtmlSearchItems,
  parseYtmInnerTubeItems,
  resetBridgeHealthCache,
  rewriteHlsManifest,
  scoreAudioCandidateMatch,
  selectOrderedStreamCandidates,
} from '../functions/api/yt-music.js';
import {
  EQ_BANDS,
  EQ_PRESETS,
  buildDailyFreshTrackPool,
  buildSyncedVideoPreviewUrl,
  buildYtIframeCommand,
  clampEqGainDb,
  computeLyricsScrollTop,
  computeVideoPreviewSyncActions,
  extractStreamExpiryMs,
  findActiveLyricIndex,
  getAudioSourceBadgeMeta,
  getLocalDateKey,
  isBlockedAudioWrapperUrl,
  isCorsSafeForWebAudioEq,
  isHlsAudioStreamUrl,
  isStrictSongMetadataMatch,
  isYoutubeBridgeStreamUrl,
  isYoutubeEdgeProxyStreamUrl,
  normalizeEqState,
  parseDurationSeconds,
  parseSyncedLrc,
  parseYtIframePostMessage,
  resolveEffectiveAutoClickPlay,
  resolveSiteMusicAutoPlayPolicy,
  resolveVideoSyncIndicatorState,
  selectAdaptiveVideoQuality,
  serializeAutoClickPlayPreference,
  shouldAllowAudioHandoff,
  shouldAllowSameTrackAudioRetry,
  shouldAutoPlayOnFabOpen,
  shouldProbeViaFetch,
  shouldSuppressTransientLifecycleBurst,
} from './music-logic.js';
import {
  buildYtDlpExtractArgs,
  createAltareYtBridgeServer,
  parseBridgeEnvText,
  resolveCorsOrigin,
  signBridgeToken,
  verifyBridgeToken,
} from '../scripts/altare-yt-bridge.mjs';

test('parseFlexibleDurationSeconds and parseDurationSeconds handle colon, Indonesian dot, and numeric values', () => {
  assert.equal(parseFlexibleDurationSeconds('3:45'), 225);
  assert.equal(parseFlexibleDurationSeconds('6.45'), 405);
  assert.equal(parseFlexibleDurationSeconds('1.02.15'), 3735);
  assert.equal(parseFlexibleDurationSeconds('05:39'), 339);
  assert.equal(parseFlexibleDurationSeconds(240), 240);
  assert.equal(parseFlexibleDurationSeconds('invalid'), 0);

  assert.equal(parseDurationSeconds('6.45'), 405);
  assert.equal(parseDurationSeconds('4.55'), 295);
  assert.equal(parseDurationSeconds('1.05.30'), 3930);
  assert.equal(parseDurationSeconds('03:30'), 210);
});

test('isAllowedAudioProxyUrl strictly allowlists official media CDNs and blocks SSRF targets', () => {
  assert.equal(
    isAllowedAudioProxyUrl('https://cf-hls-media.sndcdn.com/playlist/abc/128/playlist.m3u8?Policy=xyz'),
    true
  );
  assert.equal(
    isAllowedAudioProxyUrl('https://media.soundcloud.cloud/media/0/100/stream.mp3'),
    true
  );
  assert.equal(
    isAllowedAudioProxyUrl('https://rr3---sn-ab5l6nzy.googlevideo.com/videoplayback?id=1'),
    true
  );
  assert.equal(
    isAllowedAudioProxyUrl('https://api.audius.co/v1/tracks/abc/stream'),
    true
  );

  // Security: must reject HTTP, localhost, private IPs, and arbitrary hosts
  assert.equal(isAllowedAudioProxyUrl('http://cf-hls-media.sndcdn.com/playlist.m3u8'), false);
  assert.equal(isAllowedAudioProxyUrl('https://localhost:3000/secret'), false);
  assert.equal(isAllowedAudioProxyUrl('https://127.0.0.1/admin'), false);
  assert.equal(isAllowedAudioProxyUrl('https://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isAllowedAudioProxyUrl('https://evil.example.com/sndcdn.com/fake.mp3'), false);
  assert.equal(isAllowedAudioProxyUrl('javascript:alert(1)'), false);
});

test('parseYtmInnerTubeItems and parseYoutubeWebSearchItems parse real InnerTube payloads and merge cleanly', () => {
  const ytmPayload = {
    contents: {
      tabbedSearchResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicShelfRenderer: {
                        contents: [
                          {
                            musicResponsiveListItemRenderer: {
                              playlistItemData: { videoId: 'qSMlytDqXHY' },
                              thumbnail: {
                                musicThumbnailRenderer: {
                                  thumbnail: {
                                    thumbnails: [{ url: 'https://i.ytimg.com/vi/qSMlytDqXHY/hqdefault.jpg' }],
                                  },
                                },
                              },
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'DJ BOSAN DENGAN GOYANGANMU VIRAL' }] },
                                  },
                                },
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: {
                                      runs: [
                                        { text: 'Lagu' },
                                        { text: ' • ' },
                                        { text: 'DJ Remix Indo' },
                                        { text: ' • ' },
                                        { text: '4.55' },
                                      ],
                                    },
                                  },
                                },
                              ],
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };

  const ytWebPayload = {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: [
                    {
                      videoRenderer: {
                        videoId: 'qSMlytDqXHY',
                        title: { runs: [{ text: 'DJ BOSAN DENGAN GOYANGANMU VIRAL' }] },
                        ownerText: { runs: [{ text: 'DJ Remix Indo' }] },
                        lengthText: { simpleText: '4:55' },
                      },
                    },
                    {
                      videoRenderer: {
                        videoId: 'BRydStSMgH0',
                        title: { runs: [{ text: 'Onty - Full Song Official' }] },
                        ownerText: { runs: [{ text: 'Onty Music' }] },
                        lengthText: { simpleText: '3:42' },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };

  const ytmItems = parseYtmInnerTubeItems(ytmPayload);
  assert.equal(ytmItems.length, 1);
  assert.equal(ytmItems[0].videoId, 'qSMlytDqXHY');
  assert.equal(ytmItems[0].duration, 295);
  assert.equal(ytmItems[0].artist, 'DJ Remix Indo');

  const webItems = parseYoutubeWebSearchItems(ytWebPayload);
  assert.equal(webItems.length, 2);
  assert.equal(webItems[1].videoId, 'BRydStSMgH0');
  assert.equal(webItems[1].duration, 222);

  const merged = mergeYtAndYtmSearchItems(ytmItems, webItems, 10);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].videoId, 'qSMlytDqXHY');
  assert.equal(merged[1].videoId, 'BRydStSMgH0');
});

test('scoreAudioCandidateMatch accepts full-length matches and rejects 30s previews or unwanted covers', () => {
  const target = { title: 'Duka', artist: 'Last Child', duration: 339 };

  const goodOriginal = scoreAudioCandidateMatch(target, {
    title: 'Last Child - Duka',
    artist: 'Last Child Official',
    duration: 338,
  });
  const badShortSnip = scoreAudioCandidateMatch(target, {
    title: 'Last Child - Duka',
    artist: 'Last Child',
    duration: 30,
  });
  const badKaraoke = scoreAudioCandidateMatch(target, {
    title: 'Duka (Karaoke Instrumental Cover)',
    artist: 'Random Karaoke',
    duration: 335,
  });
  const badUnrelated = scoreAudioCandidateMatch(target, {
    title: 'Komang',
    artist: 'Raim Laode',
    duration: 222,
  });

  assert.ok(goodOriginal >= 40, `Expected high score for original, got ${goodOriginal}`);
  assert.equal(badShortSnip, 0);
  assert.ok(badKaraoke < goodOriginal);
  assert.ok(badUnrelated < 30);
});

test('extractPrimarySongTitle and scoreAudioCandidateMatch resolve long Indonesian DJ/mashup YouTube titles', () => {
  const rawMashup =
    'DJ BOSAN DENGAN GOYANGAN MU || DJ BANG JONO MASHUP X AKU KIRA AKIMILAKU VIRAL TREND TIKTOK PRESET';
  assert.equal(extractPrimarySongTitle(rawMashup), 'DJ BOSAN DENGAN GOYANGAN MU');

  assert.equal(
    extractPrimarySongTitle('MUSIK VIRAL ALA DRACIN! | Bosan Dengan Bayanganmu (Official Music Video) 2026'),
    'Bosan Dengan Bayanganmu'
  );

  const target = {
    title: rawMashup,
    artist: 'DJ SONIC FVNKY',
    duration: 314,
  };

  const scMatchSpaced = scoreAudioCandidateMatch(target, {
    title: 'DJ BOSAN DENGAN GOYANGAN MU KANE VIRAL TIKTOK 2026',
    artist: 'Iko',
    duration: 249,
  });
  const scMatchCompact = scoreAudioCandidateMatch(target, {
    title: 'BOSAN DENGAN GOYANGANMU',
    artist: 'DJ BONSAI',
    duration: 214,
  });
  const scShortPreview = scoreAudioCandidateMatch(target, {
    title: 'DJ BOSAN DENGAN GOYANGAN MU',
    artist: 'DJ SONIC FVNKY',
    duration: 30,
  });
  const scUnrelatedDj = scoreAudioCandidateMatch(target, {
    title: 'DJ TERENA METE VIRAL TIKTOK FULL BASS',
    artist: 'DJ SONIC FVNKY',
    duration: 260,
  });

  assert.ok(scMatchSpaced >= 35, `Expected strong match for spaced DJ candidate, got ${scMatchSpaced}`);
  assert.ok(scMatchCompact >= 35, `Expected strong match for compact DJ candidate, got ${scMatchCompact}`);
  assert.equal(scShortPreview, 0, '30s preview must always be rejected');
  assert.equal(scUnrelatedDj, 0, 'Unrelated DJ track by same uploader must be rejected');
});

test('extractPrimarySongTitle, buildEdgeAudioLookupQueries, and scoreAudioCandidateMatch handle looped Onty DJ mixes, emojis, and unseparated mashups', () => {
  const ontyTitle =
    'DJ DI CARI ONTY ONTY DI CARI ONTY ONTY DI BAYAR 8 JUTA REMIX BREAKBEAT VIRAL TIKTOK TERBARU 2026';
  assert.equal(extractPrimarySongTitle(ontyTitle), 'DJ DI CARI ONTY ONTY DI BAYAR 8 JUTA');

  const emojiTitle = 'DJ TIKTOK TERBARU 2026🎵DJ DI CARI ONTY ONTY 🎵DJ AMNESIA';
  assert.equal(extractPrimarySongTitle(emojiTitle), 'DJ DI CARI ONTY ONTY');

  const queries = buildEdgeAudioLookupQueries({
    title: ontyTitle,
    artist: 'BORLEN RMX TEAM',
    duration: 739,
  });
  assert.ok(queries.length >= 2 && queries.length <= 3);
  assert.ok(queries.some((q) => /DJ DI CARI ONTY ONTY/i.test(q)));

  const ontyScore = scoreAudioCandidateMatch(
    { title: ontyTitle, artist: 'BORLEN RMX TEAM', duration: 739 },
    {
      title: 'DJ DI CARI ONTY ONTY DI CARI ONTY ONTY DI BAYAR 8 JUTA VIRAL TIKTOK TERBARU 2026',
      artist: 'annà',
      duration: 368,
    }
  );
  assert.ok(ontyScore >= 60, `Expected high score for looped 739s Onty mix matching 368s SC full track, got ${ontyScore}`);

  const mashupScore = scoreAudioCandidateMatch(
    {
      title: 'DJ BANG JONO MASHUP BOSAN DENGAN GOYANGANMU REMIX VIRAL',
      artist: 'INDO MUSIC',
      duration: 784,
    },
    {
      title: 'BOSAN DENGAN GOYANGANMU',
      artist: 'DJ BONSAI',
      duration: 214,
    }
  );
  assert.ok(mashupScore >= 35, `Expected mashup reverse-containment match, got ${mashupScore}`);
});

test('music-logic URL helpers allow same-origin /api/yt-music streams and skip CORS-poisoning fetch probes', () => {
  const scHlsUrl = '/api/yt-music?action=sc-hls&u=https%3A%2F%2Fcf-hls-media.sndcdn.com%2Fplaylist.m3u8';
  const scMediaUrl = '/api/yt-music?action=sc-media&u=https%3A%2F%2Fcf-media.sndcdn.com%2Ftrack.mp3';
  const audiusUrl = 'https://api.audius.co/v1/tracks/abc123/stream';

  assert.equal(isBlockedAudioWrapperUrl(scHlsUrl), false);
  assert.equal(isBlockedAudioWrapperUrl(scMediaUrl), false);
  assert.equal(isBlockedAudioWrapperUrl('https://savetube.vip/dl?url=abc'), true);
  assert.equal(isBlockedAudioWrapperUrl('https://audio-ssl.itunes.apple.com/preview.m4a'), true);

  assert.equal(isHlsAudioStreamUrl(scHlsUrl), true);
  assert.equal(isHlsAudioStreamUrl(scMediaUrl), false);
  assert.equal(isHlsAudioStreamUrl(audiusUrl), false);

  assert.equal(shouldProbeViaFetch(audiusUrl), false);
  assert.equal(shouldProbeViaFetch(scHlsUrl), false);
  assert.equal(shouldProbeViaFetch(scMediaUrl), false);
  assert.equal(shouldProbeViaFetch('https://cdn.example.com/song.mp3'), true);
});

test('buildDailyFreshTrackPool puts live daily charts first and rotates ordering across days', () => {
  const liveTracks = Array.from({ length: 12 }, (_, i) => ({
    id: `yt-live-${i}`,
    videoId: `liveVid00${String(i).padStart(2, '0')}`,
    title: `Chart Song ${i}`,
    artist: `Artist ${i}`,
    duration: 210 + i,
    isDailyChart: true,
  }));
  const seedTracks = Array.from({ length: 10 }, (_, i) => ({
    id: `yt-seed-${i}`,
    videoId: `seedVid00${String(i).padStart(2, '0')}`,
    title: `Seed Song ${i}`,
    artist: `Seed Artist ${i}`,
    duration: 220 + i,
  }));

  const day1 = buildDailyFreshTrackPool({
    liveTracks,
    seedTracks,
    dateKey: '2026-11-30',
    maxTracks: 20,
  });
  const day2 = buildDailyFreshTrackPool({
    liveTracks,
    seedTracks,
    dateKey: '2026-12-01',
    maxTracks: 20,
  });

  // Top 12 should come from live daily charts, NOT hardcoded seeds!
  assert.equal(day1.length, 20);
  assert.ok(day1.slice(0, 12).every((t) => t.id.startsWith('yt-live-')));
  // Offline fallback when liveTracks is empty still returns rotated seeds cleanly
  const offlineDay1 = buildDailyFreshTrackPool({
    liveTracks: [],
    seedTracks,
    dateKey: '2026-11-30',
    maxTracks: 10,
  });
  const offlineDay2 = buildDailyFreshTrackPool({
    liveTracks: [],
    seedTracks,
    dateKey: '2026-12-01',
    maxTracks: 10,
  });
  assert.equal(offlineDay1.length, 10);
  assert.notDeepEqual(
    offlineDay1.map((t) => t.id),
    offlineDay2.map((t) => t.id),
    'Seed fallback order must rotate across different calendar dates'
  );
  // Same date is deterministic, different dates rotate chart top-slice cleanly
  assert.notDeepEqual(
    day1.map((t) => t.id),
    day2.map((t) => t.id)
  );
  assert.match(getLocalDateKey(new Date('2026-11-30T12:00:00Z')), /^\d{4}-\d{2}-\d{2}$/);
});

test('Admin music autoPlayOnInteraction policy overrides stale visitor defaults and guards FAB-open auto-play', () => {
  assert.equal(resolveSiteMusicAutoPlayPolicy(undefined), true);
  assert.equal(resolveSiteMusicAutoPlayPolicy({ autoPlayOnInteraction: true }), true);
  assert.equal(resolveSiteMusicAutoPlayPolicy({ autoPlayOnInteraction: false }), false);

  // Fresh visitors inherit Admin policy directly
  assert.equal(
    resolveEffectiveAutoClickPlay({ siteAutoPlayOnInteraction: true, storedPreferenceRaw: null }),
    true
  );
  assert.equal(
    resolveEffectiveAutoClickPlay({ siteAutoPlayOnInteraction: false, storedPreferenceRaw: null }),
    false
  );

  // Legacy plain 'true' localStorage must never bypass Admin Manual mode
  assert.equal(
    resolveEffectiveAutoClickPlay({ siteAutoPlayOnInteraction: false, storedPreferenceRaw: 'true' }),
    false
  );

  // When Admin flips policy from true -> false, visitor's previous auto=true preference resets to false
  const prevAutoPref = serializeAutoClickPlayPreference(true, true);
  assert.equal(
    resolveEffectiveAutoClickPlay({ siteAutoPlayOnInteraction: false, storedPreferenceRaw: prevAutoPref }),
    false
  );

  // When Admin flips back false -> true, visitor's previous manual=false preference resets to true
  const prevManualPref = serializeAutoClickPlayPreference(false, false);
  assert.equal(
    resolveEffectiveAutoClickPlay({ siteAutoPlayOnInteraction: true, storedPreferenceRaw: prevManualPref }),
    true
  );

  // Within the same policy, explicit visitor preference persists
  const visitorMutedInAuto = serializeAutoClickPlayPreference(false, true);
  assert.equal(
    resolveEffectiveAutoClickPlay({ siteAutoPlayOnInteraction: true, storedPreferenceRaw: visitorMutedInAuto }),
    false
  );

  // Opening floating Music FAB auto-plays ONLY when site policy & autoClickPlay are both enabled
  assert.equal(
    shouldAutoPlayOnFabOpen({
      siteAutoPlayOnInteraction: true,
      autoClickPlayEnabled: true,
      isOpen: true,
      isPlaying: false,
      isLoading: false,
      explicitPaused: false,
      hasCurrentTrack: false,
    }),
    true
  );
  assert.equal(
    shouldAutoPlayOnFabOpen({
      siteAutoPlayOnInteraction: false,
      autoClickPlayEnabled: true,
      isOpen: true,
      isPlaying: false,
      isLoading: false,
      explicitPaused: false,
      hasCurrentTrack: false,
    }),
    false
  );
  assert.equal(
    shouldAutoPlayOnFabOpen({
      siteAutoPlayOnInteraction: true,
      autoClickPlayEnabled: false,
      isOpen: true,
      isPlaying: false,
      isLoading: false,
      explicitPaused: false,
      hasCurrentTrack: false,
    }),
    false
  );
});

test('scoreAudioCandidateMatch strictly rejects third-party pipe-credited covers and mismatched durations', () => {
  const coverScore = scoreAudioCandidateMatch(
    { title: 'Evaluasi', artist: 'Hindia', duration: 231 },
    { title: 'Evaluasi - Hindia | Arif Project', artist: 'Arif Project', duration: 196 }
  );
  assert.equal(coverScore, 0, `Expected 0 for pipe-credited cover, got ${coverScore}`);

  const karaokeScore = scoreAudioCandidateMatch(
    { title: 'Evaluasi', artist: 'Hindia', duration: 231 },
    { title: 'Evaluasi Karaoke Instrumental', artist: 'Karaoke Channel', duration: 231 }
  );
  assert.equal(karaokeScore, 0, `Expected 0 for karaoke candidate, got ${karaokeScore}`);

  const exactScore = scoreAudioCandidateMatch(
    { title: 'Evaluasi', artist: 'Hindia', duration: 231 },
    { title: 'Evaluasi', artist: 'Hindia', duration: 231 }
  );
  assert.ok(exactScore >= 70, `Expected high score for exact official track, got ${exactScore}`);
});

test('synced LRC parsers and findActiveLyricIndex work consistently on server and client', () => {
  const sample = `[00:12.50] Baris pertama\n[00:20.00] Baris kedua\n[01:05.25] Baris ketiga`;
  const serverLines = parseSyncedLrcLines(sample);
  const clientLines = parseSyncedLrc(sample);
  assert.deepEqual(serverLines, clientLines);
  assert.equal(serverLines.length, 3);
  assert.equal(serverLines[0].timeSec, 12.5);
  assert.equal(serverLines[2].timeSec, 65.25);

  assert.equal(findActiveLyricIndex(clientLines, 5), -1);
  assert.equal(findActiveLyricIndex(clientLines, 12.5), 0);
  assert.equal(findActiveLyricIndex(clientLines, 24), 1);
  assert.equal(findActiveLyricIndex(clientLines, 90), 2);
});

test('5-band Equalizer helpers, CORS safety check, and audio source badge metadata behave correctly', () => {
  assert.equal(EQ_BANDS.length, 5);
  assert.ok(EQ_PRESETS.some((p) => p.id === 'bass'));
  assert.equal(clampEqGainDb(25), 12);
  assert.equal(clampEqGainDb(-25), -12);
  assert.equal(clampEqGainDb(3.3), 3.5);
  assert.equal(clampEqGainDb('bad'), 0);

  const customState = normalizeEqState({ enabled: true, presetId: 'custom', gains: [5, 2, 0, -1, 4] });
  assert.equal(customState.enabled, true);
  assert.equal(customState.presetId, 'custom');
  assert.deepEqual(customState.gains, [5, 2, 0, -1, 4]);

  assert.equal(isCorsSafeForWebAudioEq('/api/yt-music?action=sc-media&u=abc', 'https://manifestudio.my.id'), true);
  assert.equal(isCorsSafeForWebAudioEq('https://api.audius.co/v1/tracks/6xM2m/stream', 'https://manifestudio.my.id'), true);
  assert.equal(isCorsSafeForWebAudioEq('https://rr1---sn.googlevideo.com/videoplayback', 'https://manifestudio.my.id'), false);

  assert.equal(getAudioSourceBadgeMeta('yt-iframe', '', true).tone, 'native');
  assert.equal(getAudioSourceBadgeMeta('audio', 'youtube-edge', true).tone, 'native');
  assert.equal(getAudioSourceBadgeMeta('audio', 'soundcloud-mp3', true).tone, 'bg');
  assert.equal(getAudioSourceBadgeMeta('audio', 'audius', false).tone, 'warn');
});

test('adaptive video quality picks optimal YT resolution by connection & device', () => {
  assert.equal(selectAdaptiveVideoQuality({ saveData: true, effectiveType: '4g', viewportWidth: 1440 }).vq, 'small');
  assert.equal(selectAdaptiveVideoQuality({ effectiveType: '2g', viewportWidth: 390 }).vq, 'small');
  assert.equal(selectAdaptiveVideoQuality({ effectiveType: '3g', viewportWidth: 390 }).vq, 'medium');
  assert.equal(selectAdaptiveVideoQuality({ effectiveType: '4g', downlinkMbps: 1.5, deviceMemoryGb: 2, viewportWidth: 390 }).vq, 'medium');
  assert.equal(selectAdaptiveVideoQuality({ effectiveType: '4g', downlinkMbps: 8, viewportWidth: 390 }).vq, 'large');
  assert.equal(selectAdaptiveVideoQuality({ effectiveType: '4g', downlinkMbps: 12, deviceMemoryGb: 8, viewportWidth: 1440 }).vq, 'hd720');
});

test('synchronized YouTube video preview URL, postMessage parser, drift sync, and status badge work accurately', () => {
  const url = buildSyncedVideoPreviewUrl('dQw4w9WgXcQ', {
    startSeconds: 25.8,
    autoplay: true,
    origin: 'https://manifestudio.my.id',
    quality: 'medium',
  });
  assert.ok(url.includes('enablejsapi=1'));
  assert.ok(url.includes('controls=0'));
  assert.ok(url.includes('mute=1'));
  assert.ok(url.includes('autoplay=1'));
  assert.ok(url.includes('start=26'));
  assert.ok(url.includes('vq=medium'));
  assert.ok(url.includes('origin=https%3A%2F%2Fmanifestudio.my.id'));
  assert.equal(buildSyncedVideoPreviewUrl('bad'), '');

  const cmd = JSON.parse(buildYtIframeCommand('seekTo', [25.5, true]));
  assert.deepEqual(cmd, { event: 'command', func: 'seekTo', args: [25.5, true] });

  assert.deepEqual(
    parseYtIframePostMessage(JSON.stringify({ event: 'infoDelivery', info: { currentTime: 10.2, playerState: 1 } })),
    { currentTime: 10.2, playerState: 1 }
  );
  assert.deepEqual(parseYtIframePostMessage({ event: 'onStateChange', info: 2 }), { playerState: 2 });
  assert.deepEqual(parseYtIframePostMessage({ event: 'onError', info: 150 }), { errorCode: 150 });
  assert.equal(parseYtIframePostMessage('not-json'), null);

  // Video at 0:10 while audio at 0:25 -> hard seek with +0.5s latency lead compensation
  const drifted = computeVideoPreviewSyncActions({
    audioTime: 25,
    audioPlaying: true,
    previewTime: 10,
    previewPlayerState: 1,
    lastSeekSyncAtMs: 0,
    nowMs: 5000,
  });
  assert.deepEqual(drifted, [{ func: 'seekTo', args: [25.5, true] }]);

  // Video lagging +0.5s (within 0.72s hard threshold) -> YT-native 1.25x fast catch-up
  const lagCatchup = computeVideoPreviewSyncActions({
    audioTime: 25.5,
    audioPlaying: true,
    previewTime: 25,
    previewPlayerState: 1,
    currentPlaybackRate: 1,
    lastSeekSyncAtMs: 4500,
    nowMs: 5000,
  });
  assert.deepEqual(lagCatchup, [{ func: 'setPlaybackRate', args: [1.25] }]);

  // Video ahead (-0.35s) -> YT-native 0.75x slow-down
  const gentleAhead = computeVideoPreviewSyncActions({
    audioTime: 25,
    audioPlaying: true,
    previewTime: 25.35,
    previewPlayerState: 1,
    currentPlaybackRate: 1,
    lastSeekSyncAtMs: 0,
    nowMs: 5000,
  });
  assert.deepEqual(gentleAhead, [{ func: 'setPlaybackRate', args: [0.75] }]);

  // Hysteresis: still catching up at +0.16s while already at 1.25x (stays 1.25x until <= 0.10s)
  const stayCatchup = computeVideoPreviewSyncActions({
    audioTime: 25.16,
    audioPlaying: true,
    previewTime: 25,
    previewPlayerState: 1,
    currentPlaybackRate: 1.25,
    lastSeekSyncAtMs: 0,
    nowMs: 5000,
  });
  assert.deepEqual(stayCatchup, []);

  // Locked within <= 0.10s -> restore normal 1x playbackRate
  const restoreRate = computeVideoPreviewSyncActions({
    audioTime: 25.08,
    audioPlaying: true,
    previewTime: 25,
    previewPlayerState: 1,
    currentPlaybackRate: 1.25,
    lastSeekSyncAtMs: 0,
    nowMs: 5000,
  });
  assert.deepEqual(restoreRate, [{ func: 'setPlaybackRate', args: [1] }]);

  // Already locked within 0.22s at 1x -> no actions emitted
  const locked = computeVideoPreviewSyncActions({
    audioTime: 25.15,
    audioPlaying: true,
    previewTime: 25,
    previewPlayerState: 1,
    currentPlaybackRate: 1,
    lastSeekSyncAtMs: 0,
    nowMs: 5000,
  });
  assert.deepEqual(locked, []);

  // Audio paused while video still playing at 1.25x -> pauseVideo & reset rate to 1x
  const pausedSync = computeVideoPreviewSyncActions({
    audioTime: 25,
    audioPlaying: false,
    previewTime: 25,
    previewPlayerState: 1,
    currentPlaybackRate: 1.25,
    lastSeekSyncAtMs: 0,
    nowMs: 5000,
  });
  assert.deepEqual(pausedSync, [
    { func: 'pauseVideo', args: [] },
    { func: 'setPlaybackRate', args: [1] },
  ]);

  // Calm status indicator: never alternates labels while running; shows red on failure
  assert.deepEqual(
    resolveVideoSyncIndicatorState({ audioPlaying: true, ready: true, hasError: false, syncStartedAtMs: 1000, nowMs: 5000 }),
    { mode: 'running', text: 'Sinkronisasi berjalan', animate: true }
  );
  assert.deepEqual(
    resolveVideoSyncIndicatorState({ audioPlaying: false, ready: true, hasError: false }),
    { mode: 'running', text: 'Sinkronisasi berjalan', animate: false }
  );
  assert.deepEqual(
    resolveVideoSyncIndicatorState({ audioPlaying: true, ready: false, hasError: true }),
    { mode: 'failed', text: 'Gagal menyinkronkan', animate: false }
  );
  assert.deepEqual(
    resolveVideoSyncIndicatorState({ audioPlaying: true, ready: false, hasError: false, syncStartedAtMs: 1000, nowMs: 16000 }),
    { mode: 'failed', text: 'Gagal menyinkronkan', animate: false }
  );
});

test('strict artist matching rejects wrong singers/covers like Arif Project or Denny Caknan for Negoro Angin by Niken Salindry', () => {
  const target = { title: 'Negoro Angin', artist: 'Niken Salindry', duration: 318 };

  assert.equal(
    scoreAudioCandidateMatch(target, {
      title: 'NEGORO ANGIN',
      artist: 'Arif Project',
      duration: 312,
    }),
    0
  );
  assert.equal(
    scoreAudioCandidateMatch(target, {
      title: 'NEGORO ANGIN - DENNY CAKNAN',
      artist: 'DENNY CAKNAN',
      duration: 318,
    }),
    0
  );
  assert.equal(
    scoreAudioCandidateMatch(target, {
      title: 'DJ NEGORO ANGIN SLOW MENGKANE',
      artist: 'Niken Salindry',
      duration: 318,
    }),
    0
  );
  assert.ok(
    scoreAudioCandidateMatch(target, {
      title: 'Negoro Angin',
      artist: 'Niken Salindry Official',
      duration: 318,
    }) >= 80
  );

  // Client-side metadata matcher must also reject different artists for multi-word titles
  assert.equal(
    isStrictSongMetadataMatch(target, {
      title: 'Negoro Angin',
      artist: 'Denny Caknan',
      duration: 318,
    }),
    false
  );
  assert.equal(
    isStrictSongMetadataMatch(
      { title: 'Hati-Hati di Jalan', artist: 'Tulus', duration: 242 },
      { title: 'Hati-Hati di Jalan', artist: 'Random Cover Singer', duration: 242 }
    ),
    false
  );
  assert.equal(
    isStrictSongMetadataMatch(target, {
      title: 'Negoro Angin',
      artist: 'Niken Salindry',
      duration: 318,
    }),
    true
  );
});

test('computeLyricsScrollTop centers active lyric relative to scroll container and clamps safely', () => {
  // First lyric line at top of container (box sits at y=400 in document; offsetTop bug would have scrolled way down!)
  assert.equal(
    computeLyricsScrollTop({
      lineTop: 412,
      lineHeight: 30,
      boxTop: 400,
      boxScrollTop: 0,
      boxClientHeight: 280,
      boxScrollHeight: 1200,
    }),
    0
  );

  // Mid lyric line smoothly centered
  assert.equal(
    computeLyricsScrollTop({
      lineTop: 550,
      lineHeight: 30,
      boxTop: 400,
      boxScrollTop: 300,
      boxClientHeight: 280,
      boxScrollHeight: 1200,
    }),
    325
  );

  // Last lyric line clamped to maxScroll (1200 - 280 = 920)
  assert.equal(
    computeLyricsScrollTop({
      lineTop: 690,
      lineHeight: 30,
      boxTop: 400,
      boxScrollTop: 900,
      boxClientHeight: 280,
      boxScrollHeight: 1200,
    }),
    920
  );
});

test('anti-ping-pong guards detect youtube-edge proxy URLs and lock failing tracks on yt-iframe', () => {
  assert.equal(
    isYoutubeEdgeProxyStreamUrl('/api/yt-music?action=sc-media&u=https%3A%2F%2Frr3---sn-abc.googlevideo.com%2Fvideoplayback%3Fexpire%3D123'),
    true
  );
  assert.equal(
    isYoutubeEdgeProxyStreamUrl('https://discoveryprovider.audius.co/v1/tracks/123/stream'),
    false
  );

  // First clean attempt on yt-iframe is allowed
  assert.equal(
    shouldAllowAudioHandoff({
      trackId: 'yt-abc12345678',
      handoffFailures: 0,
      lastHandoffAttemptAtMs: 0,
      lastAudioFailAtMs: 0,
      activeEngine: 'yt-iframe',
      reason: 'fg-watchdog-upgrade',
      nowMs: 20000,
    }),
    true
  );

  // Cooldown right after an attempt blocks rapid watchdog/blur bursts
  assert.equal(
    shouldAllowAudioHandoff({
      trackId: 'yt-abc12345678',
      handoffFailures: 0,
      lastHandoffAttemptAtMs: 18500,
      lastAudioFailAtMs: 0,
      activeEngine: 'yt-iframe',
      reason: 'window-blur',
      nowMs: 20000,
    }),
    false
  );

  // Cooldown right after an <audio> failure blocks bounce-back ping-pong
  assert.equal(
    shouldAllowAudioHandoff({
      trackId: 'yt-abc12345678',
      handoffFailures: 1,
      lastHandoffAttemptAtMs: 1000,
      lastAudioFailAtMs: 12000,
      isHidden: true,
      activeEngine: 'yt-iframe',
      reason: 'visibility-hidden',
      nowMs: 20000,
    }),
    false
  );

  // After 1 failure, foreground/proactive upgrades remain permanently locked on yt-iframe
  assert.equal(
    shouldAllowAudioHandoff({
      trackId: 'yt-abc12345678',
      handoffFailures: 1,
      lastHandoffAttemptAtMs: 1000,
      lastAudioFailAtMs: 2000,
      isHidden: false,
      activeEngine: 'yt-iframe',
      reason: 'fg-watchdog-upgrade',
      nowMs: 40000,
    }),
    false
  );

  // After 2 failures, even background exits stay locked on yt-iframe
  assert.equal(
    shouldAllowAudioHandoff({
      trackId: 'yt-abc12345678',
      handoffFailures: 2,
      lastHandoffAttemptAtMs: 1000,
      lastAudioFailAtMs: 2000,
      isHidden: true,
      activeEngine: 'yt-iframe',
      reason: 'visibility-hidden',
      nowMs: 60000,
    }),
    false
  );
});

test('shouldAllowSameTrackAudioRetry blocks rotated youtube-edge URLs after failure and enforces maxRetries', () => {
  assert.equal(
    shouldAllowSameTrackAudioRetry({
      streamSource: 'youtube-edge',
      streamUrl: '/api/yt-music?action=sc-media&u=https%3A%2F%2Frr5.googlevideo.com%2Fnew-token',
      edgeYoutubeFailed: true,
      retryCount: 0,
      maxRetries: 1,
    }),
    false
  );
  assert.equal(
    shouldAllowSameTrackAudioRetry({
      streamSource: 'audius',
      streamUrl: 'https://discoveryprovider.audius.co/v1/tracks/99/stream',
      edgeYoutubeFailed: true,
      retryCount: 0,
      maxRetries: 1,
    }),
    true
  );
  assert.equal(
    shouldAllowSameTrackAudioRetry({
      streamSource: 'audius',
      streamUrl: 'https://discoveryprovider.audius.co/v1/tracks/99/stream',
      edgeYoutubeFailed: false,
      retryCount: 1,
      maxRetries: 1,
    }),
    false
  );
});

test('shouldSuppressTransientLifecycleBurst debounces Android tab-switcher event bursts', () => {
  assert.equal(shouldSuppressTransientLifecycleBurst({ lastEventAtMs: 10000, nowMs: 10250, minGapMs: 600 }), true);
  assert.equal(shouldSuppressTransientLifecycleBurst({ lastEventAtMs: 10000, nowMs: 10800, minGapMs: 600 }), false);
  assert.equal(shouldSuppressTransientLifecycleBurst({ lastEventAtMs: 0, nowMs: 10250, minGapMs: 600 }), false);
});

test('normalizeMediaProxyRangeHeader bounds googlevideo Range/HEAD requests safely under 1 MiB', () => {
  const gvUrl = 'https://rr2---sn-ojun5.googlevideo.com/videoplayback?itag=140&clen=3500051';

  const head = normalizeMediaProxyRangeHeader(gvUrl, '', 'HEAD');
  assert.equal(head.method, 'GET');
  assert.equal(head.rangeHeader, 'bytes=0-0');
  assert.equal(head.syntheticHead, true);
  assert.equal(head.totalLength, 3500051);

  const missingRange = normalizeMediaProxyRangeHeader(gvUrl, '', 'GET');
  assert.equal(missingRange.method, 'GET');
  assert.equal(missingRange.rangeHeader, `bytes=0-${900 * 1024 - 1}`);

  const openEnded = normalizeMediaProxyRangeHeader(gvUrl, 'bytes=0-', 'GET');
  assert.equal(openEnded.rangeHeader, `bytes=0-${900 * 1024 - 1}`);

  const midChunk = normalizeMediaProxyRangeHeader(gvUrl, 'bytes=3000000-9999999', 'GET');
  assert.equal(midChunk.rangeHeader, 'bytes=3000000-3500050');

  const scUrl = 'https://cf-hls-media.sndcdn.com/media/123/456/audio.mp3';
  const scPass = normalizeMediaProxyRangeHeader(scUrl, 'bytes=0-', 'GET');
  assert.equal(scPass.method, 'GET');
  assert.equal(scPass.rangeHeader, 'bytes=0-');
  assert.equal(scPass.syntheticHead, false);
});

test('rewriteHlsManifest proxies fMP4 #EXT-X-MAP init segments, keys, and media chunks on allowlisted CDNs', () => {
  const manifest = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="https://cf-hls-media.sndcdn.com/media/init.mp4?Policy=abc"',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    'seg0.m4s?Policy=abc',
    'https://evil.example.com/steal.m4s',
  ].join('\n');

  const out = rewriteHlsManifest(manifest, 'https://cf-hls-media.sndcdn.com/playlist/playlist.m3u8');
  assert.ok(out.includes('#EXT-X-MAP:URI="/api/yt-music?action=sc-media&u=https%3A%2F%2Fcf-hls-media.sndcdn.com%2Fmedia%2Finit.mp4%3FPolicy%3Dabc"'));
  assert.ok(out.includes('#EXT-X-KEY:METHOD=AES-128,URI="/api/yt-music?action=sc-media&u=https%3A%2F%2Fcf-hls-media.sndcdn.com%2Fplaylist%2Fkey.bin"'));
  assert.ok(out.includes('/api/yt-music?action=sc-media&u=https%3A%2F%2Fcf-hls-media.sndcdn.com%2Fplaylist%2Fseg0.m4s%3FPolicy%3Dabc'));
  assert.ok(out.includes('https://evil.example.com/steal.m4s'));
});

test('extractEffectiveArtistForMatch resolves label uploaders without weakening real-artist checks', () => {
  const chrisye = extractEffectiveArtistForMatch(
    'Chrisye - Kisah Kasih Di Sekolah (Official Music Video)',
    'Musica Studios'
  );
  assert.equal(chrisye.artist, 'Chrisye');
  assert.equal(chrisye.isLabelUploader, true);

  const labelScore = scoreAudioCandidateMatch(
    {
      title: 'Chrisye - Kisah Kasih Di Sekolah (Official Music Video)',
      artist: 'Musica Studios',
      duration: 291,
    },
    {
      title: 'Chrisye - Kisah Kasih Di Sekolah',
      artist: 'Chrisye Official',
      duration: 289,
    }
  );
  assert.ok(labelScore >= 58, `Expected label-uploaded Chrisye track to match, got ${labelScore}`);

  // Real singer verification MUST remain strict (Niken Salindry !== Denny Caknan)
  const wrongSingerScore = scoreAudioCandidateMatch(
    {
      title: 'Negoro Angin',
      artist: 'Niken Salindry',
      duration: 290,
    },
    {
      title: 'Negoro Angin',
      artist: 'Denny Caknan',
      duration: 290,
    }
  );
  assert.equal(wrongSingerScore, 0);

  // Unwanted acapella / vocals-only stems MUST be rejected when not requested
  const acapellaScore = scoreAudioCandidateMatch(
    {
      title: 'Chrisye - Kisah Kasih Di Sekolah (Official Music Video)',
      artist: 'Musica Studios',
      duration: 291,
    },
    {
      title: 'Chrisye - Kisah Kasih Di Sekolah (Acapella_Vocals Only)',
      artist: 'Setyo Muhammad',
      duration: 286,
    }
  );
  assert.equal(acapellaScore, 0);
});

test('selectOrderedStreamCandidates preserves SoundCloud/Audius fallbacks and honors skipYtEdge', () => {
  const ytEdge = { source: 'youtube-edge', streamUrl: '/api/yt-music?action=sc-media&u=https%3A%2F%2Frr1.googlevideo.com%2Fx', score: 120 };
  const scHit = { source: 'soundcloud-hls', streamUrl: '/api/yt-music?action=sc-hls&u=https%3A%2F%2Fcf-hls-media.sndcdn.com%2Fp.m3u8', score: 92 };
  const audiusHit = { source: 'audius', streamUrl: 'https://api.audius.co/v1/tracks/1/stream', score: 80 };

  const withYt = selectOrderedStreamCandidates({ ytEdge, audiusHit, scHit, skipYtEdge: false });
  assert.deepEqual(
    withYt.map((x) => x.source),
    ['youtube-edge', 'soundcloud-hls', 'audius']
  );

  const withoutYt = selectOrderedStreamCandidates({ ytEdge, audiusHit, scHit, skipYtEdge: true });
  assert.deepEqual(
    withoutYt.map((x) => x.source),
    ['soundcloud-hls', 'audius']
  );
});

test('extractEffectiveArtistForMatch and buildEdgeAudioLookupQueries handle third-party lyric uploaders universally', () => {
  const lyricUpload = extractEffectiveArtistForMatch(
    'Obbie Messakh - Kisah Kasih Di Sekolah (Lyric Video)',
    'Rendra Ahmaturrahm'
  );
  assert.equal(lyricUpload.artist, 'Obbie Messakh');
  assert.equal(lyricUpload.isLabelUploader, true);
  assert.equal(lyricUpload.fromTitle, true);

  const queries = buildEdgeAudioLookupQueries({
    title: 'Obbie Messakh - Kisah Kasih Di Sekolah (Lyric Video)',
    artist: 'Rendra Ahmaturrahm',
    duration: 288,
  });
  assert.ok(
    queries.some((q) => /obbie messakh/i.test(q) && /kisah kasih di sekolah/i.test(q)),
    `Expected lookup queries to include extracted artist Obbie Messakh, got: ${JSON.stringify(queries)}`
  );

  // Real singer uploader with no dash title MUST stay strictly bound to the uploader
  const directSinger = extractEffectiveArtistForMatch('Negoro Angin', 'Niken Salindry');
  assert.equal(directSinger.artist, 'Niken Salindry');
  assert.equal(directSinger.isLabelUploader, false);

  const wrongSingerScore = scoreAudioCandidateMatch(
    { title: 'Negoro Angin', artist: 'Niken Salindry', duration: 290 },
    { title: 'Negoro Angin', artist: 'Denny Caknan', duration: 290 }
  );
  assert.equal(wrongSingerScore, 0);
});

test('scoreAudioCandidateMatch accepts exact-duration official live releases while penalizing drifted live recordings', () => {
  const exactLiveScore = scoreAudioCandidateMatch(
    {
      title: 'Denny Caknan - Dahlia (Official Music Video)',
      artist: 'Denny Caknan',
      duration: 291,
    },
    {
      title: 'Denny Caknan - Dahlia (OFFICIAL LIVE)',
      artist: 'Rendra Music',
      duration: 290,
    }
  );
  assert.ok(exactLiveScore >= 58, `Expected exact-duration official live match >= 58, got ${exactLiveScore}`);

  const driftedLiveScore = scoreAudioCandidateMatch(
    {
      title: 'Denny Caknan - Dahlia (Official Music Video)',
      artist: 'Denny Caknan',
      duration: 291,
    },
    {
      title: 'Denny Caknan - Dahlia (LIVE CONCERT)',
      artist: 'Rendra Music',
      duration: 325,
    }
  );
  assert.equal(driftedLiveScore, 0);
});

test('parseYtmInnerTubeItems parses IOS_MUSIC/ANDROID_MUSIC musicTwoColumnItemRenderer and upgrades thumbnails', () => {
  const iosPayload = {
    contents: {
      tabbedSearchResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicShelfRenderer: {
                        contents: [
                          {
                            musicTwoColumnItemRenderer: {
                              title: { runs: [{ text: 'Negoro Angin' }] },
                              subtitle: {
                                runs: [
                                  { text: 'Niken Salindry' },
                                  { text: ' • ' },
                                  { text: '7.28' },
                                  { text: ' • ' },
                                  { text: '34 jt pemutaran' },
                                ],
                              },
                              navigationEndpoint: { watchEndpoint: { videoId: 'KcRfqyvCg3Y' } },
                              thumbnail: {
                                musicThumbnailRenderer: {
                                  thumbnail: {
                                    thumbnails: [
                                      { url: 'https://yt3.googleusercontent.com/abc=w120-h120-l90-rj' },
                                    ],
                                  },
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };

  const items = parseYtmInnerTubeItems(iosPayload, { genre: 'Pencarian YT Music', sourceLabel: 'YT Music Live' });
  assert.equal(items.length, 1);
  assert.equal(items[0].videoId, 'KcRfqyvCg3Y');
  assert.equal(items[0].title, 'Negoro Angin');
  assert.equal(items[0].artist, 'Niken Salindry');
  assert.equal(items[0].duration, 448);
  assert.equal(items[0].thumbnail, 'https://yt3.googleusercontent.com/abc=w544-h544-l90-rj');
});

test('parseYoutubeHtmlSearchItems extracts ytInitialData items and mergeYtAndYtmSearchItems preserves exact YTM order', () => {
  const fakeData = {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: [
                    {
                      videoRenderer: {
                        videoId: 'abc12345678',
                        title: { runs: [{ text: 'Kisah Kasih Di Sekolah' }] },
                        ownerText: { runs: [{ text: 'Felix Irwan' }] },
                        lengthText: { simpleText: '3:54' },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };
  const html = `<html><script>var ytInitialData = ${JSON.stringify(fakeData)};</script></html>`;
  const parsed = parseYoutubeHtmlSearchItems(html, { sourceLabel: 'YouTube Live' });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].videoId, 'abc12345678');
  assert.equal(parsed[0].duration, 234);

  const ytmList = [
    { videoId: '11111111111', title: 'Song One', artist: 'Artis YT Music', duration: 0 },
    { videoId: '22222222222', title: 'Song Two', artist: 'Singer B', duration: 210 },
  ];
  const webList = [
    { videoId: '99999999999', title: 'Unrelated Web', artist: 'Other', duration: 199 },
    { videoId: '11111111111', title: 'Song One', artist: 'Real Singer A', duration: 245 },
  ];
  const merged = mergeYtAndYtmSearchItems(ytmList, webList, 10);
  assert.deepEqual(
    merged.map((x) => x.videoId),
    ['11111111111', '22222222222', '99999999999']
  );
  assert.equal(merged[0].artist, 'Real Singer A');
  assert.equal(merged[0].duration, 245);
});

test('parseYtmHtmlSearchItems decodes initialData.push and inherits artist from musicCardShelfRenderer', () => {
  const payload = {
    contents: {
      tabbedSearchResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicCardShelfRenderer: {
                        title: { runs: [{ text: 'Denny Caknan' }] },
                        subtitle: { runs: [{ text: 'Artis • 34,1 jt audiens bulanan' }] },
                        contents: [
                          {
                            musicResponsiveListItemRenderer: {
                              playlistItemData: { videoId: 'dQw4w9WgXcQ' },
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'Pundhutna Rembulan' }] },
                                  },
                                },
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'Lagu • 5.05' }] },
                                  },
                                },
                              ],
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };
  const encoded = JSON.stringify(payload)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\x22');
  const html = `<script>initialData.push({path: '\\/search', params: JSON.parse('{}'), data: '${encoded}'});</script>`;
  const items = parseYtmHtmlSearchItems(html, { genre: 'Pencarian YT Music', sourceLabel: 'YT Music Live' });
  assert.equal(items.length, 1);
  assert.equal(items[0].videoId, 'dQw4w9WgXcQ');
  assert.equal(items[0].title, 'Pundhutna Rembulan');
  assert.equal(items[0].artist, 'Denny Caknan');
  assert.equal(items[0].duration, 305);
});

test('Altare YT bridge HMAC token signing, env parsing, and CORS allowlist match Edge signer', async () => {
  const parsedEnv = parseBridgeEnvText('# comment\nBRIDGE_SECRET="top-secret-123"\nBRIDGE_PORT=8787\n');
  assert.equal(parsedEnv.BRIDGE_SECRET, 'top-secret-123');
  assert.equal(parsedEnv.BRIDGE_PORT, '8787');

  assert.equal(normalizeBridgeBaseUrl('https://audio.manifestudio.my.id/'), 'https://audio.manifestudio.my.id');
  assert.equal(normalizeBridgeBaseUrl('http://evil.example.com/'), '');
  assert.equal(normalizeBridgeBaseUrl('https://user:pass@audio.manifestudio.my.id/'), '');
  assert.equal(normalizeBridgeBaseUrl('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787');

  const secret = 'test-bridge-hmac-secret-999';
  const nowMs = 1_750_000_000_000;
  const signedUrl = await buildSignedBridgeStreamUrl({
    bridgeUrl: 'https://audio.manifestudio.my.id/',
    videoId: 'rsaOSb73mO0',
    secret,
    nowMs,
    ttlSeconds: 3600,
  });
  const parsed = new URL(signedUrl);
  assert.equal(parsed.origin, 'https://audio.manifestudio.my.id');
  assert.equal(parsed.pathname, '/stream');
  assert.equal(parsed.searchParams.get('v'), 'rsaOSb73mO0');

  const verified = verifyBridgeToken({
    videoId: parsed.searchParams.get('v'),
    exp: parsed.searchParams.get('exp'),
    sig: parsed.searchParams.get('sig'),
    secret,
    nowMs: nowMs + 1000,
  });
  assert.equal(verified.ok, true);

  // Tampered videoId or expired timestamp must be rejected
  assert.equal(
    verifyBridgeToken({
      videoId: 'dQw4w9WgXcQ',
      exp: parsed.searchParams.get('exp'),
      sig: parsed.searchParams.get('sig'),
      secret,
      nowMs: nowMs + 1000,
    }).ok,
    false
  );
  assert.equal(
    verifyBridgeToken({
      videoId: 'rsaOSb73mO0',
      exp: parsed.searchParams.get('exp'),
      sig: parsed.searchParams.get('sig'),
      secret,
      nowMs: nowMs + 4000 * 1000,
    }).reason,
    'expired'
  );

  // Safe yt-dlp args & CORS checks
  const ytArgs = buildYtDlpExtractArgs('rsaOSb73mO0', '/tmp/c');
  assert.ok(ytArgs.includes('--cookies') && ytArgs.includes('/tmp/c'));
  assert.ok(ytArgs.includes('--js-runtimes') && ytArgs.includes('node'));
  assert.ok(ytArgs.includes('ba[ext=m4a]/ba[acodec!=none]/ba'));

  assert.equal(resolveCorsOrigin('https://manifestudio.my.id'), 'https://manifestudio.my.id');
  assert.equal(resolveCorsOrigin('https://evil.example.com'), '');

  // Compatible Node HMAC vs Web Crypto HMAC
  const nodeSig = signBridgeToken({
    videoId: 'rsaOSb73mO0',
    expSec: Number(parsed.searchParams.get('exp')),
    secret,
  });
  assert.equal(nodeSig, parsed.searchParams.get('sig'));
});

test('Altare YT bridge HTTP server handles /health, 403 auth, 206 Partial Content, HEAD, and 403 upstream refresh', async () => {
  const payloadBytes = Buffer.from('0123456789ABCDEF_AUDIO_STREAM_DATA');
  let extractCount = 0;

  const bridge = createAltareYtBridgeServer({
    port: 0,
    secret: 'unit-test-secret-xyz',
    cookiesPath: new URL(import.meta.url).pathname,
    extractAudioUrl: async (videoId) => {
      extractCount += 1;
      return `https://fake-gv.googlevideo.com/videoplayback?id=${videoId}&attempt=${extractCount}&expire=2000000000`;
    },
    fetchUpstream: async (targetUrl, init = {}) => {
      // Simulate stale URL returning 403 on first attempt, then fresh URL succeeding on retry
      if (String(targetUrl).includes('attempt=1') && extractCount === 1) {
        return new Response('Forbidden', { status: 403 });
      }
      const rangeHeader = String(init.headers?.Range || '');
      const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader);
      if (match) {
        const start = Number(match[1]);
        const end = match[2] ? Math.min(Number(match[2]), payloadBytes.length - 1) : payloadBytes.length - 1;
        const slice = payloadBytes.subarray(start, end + 1);
        return new Response(init.method === 'HEAD' ? null : slice, {
          status: 206,
          headers: {
            'Content-Type': 'audio/mp4',
            'Content-Range': `bytes ${start}-${end}/${payloadBytes.length}`,
            'Content-Length': String(slice.length),
            'Accept-Ranges': 'bytes',
          },
        });
      }
      return new Response(init.method === 'HEAD' ? null : payloadBytes, {
        status: 200,
        headers: {
          'Content-Type': 'audio/mp4',
          'Content-Length': String(payloadBytes.length),
          'Accept-Ranges': 'bytes',
        },
      });
    },
  });

  const { port } = await bridge.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.secretConfigured, true);

    // Unauthorized request must fail with 403
    const unauthRes = await fetch(`${baseUrl}/stream?v=rsaOSb73mO0&exp=9999999999&sig=${'a'.repeat(43)}`);
    assert.equal(unauthRes.status, 403);

    // Invalid videoId must fail with 400
    const badIdRes = await fetch(`${baseUrl}/stream?v=invalid`);
    assert.equal(badIdRes.status, 400);

    // Valid Edge-signed stream URL + HTTP Range 206 (triggers auto-retry after attempt=1 403)
    const signed = await buildSignedBridgeStreamUrl({
      bridgeUrl: baseUrl,
      videoId: 'rsaOSb73mO0',
      secret: 'unit-test-secret-xyz',
    });
    const rangeRes = await fetch(signed, {
      headers: {
        Origin: 'https://manifestudio.my.id',
        Range: 'bytes=10-15',
      },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('access-control-allow-origin'), 'https://manifestudio.my.id');
    assert.equal(rangeRes.headers.get('content-range'), `bytes 10-15/${payloadBytes.length}`);
    assert.equal(await rangeRes.text(), 'ABCDEF');
    assert.equal(extractCount, 2, 'Expired/403 upstream URL should auto-refresh once');

    // HEAD request uses cached URL without extra yt-dlp call
    const headRes = await fetch(signed, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-length'), String(payloadBytes.length));
    assert.equal(extractCount, 2, 'Subsequent HEAD request should reuse cached URL');

    // Edge API integration: checkYtBridgeAvailability + handleYtMusicRequest stream route
    resetBridgeHealthCache();
    const avail = await checkYtBridgeAvailability({
      YT_BRIDGE_URL: baseUrl,
      YT_BRIDGE_SECRET: 'unit-test-secret-xyz',
    });
    assert.equal(avail.available, true);

    const apiRes = await handleYtMusicRequest(
      new Request('https://manifestudio.my.id/api/yt-music?action=stream&videoId=rsaOSb73mO0&title=Ndoro+Ayu'),
      { YT_BRIDGE_URL: baseUrl, YT_BRIDGE_SECRET: 'unit-test-secret-xyz' }
    );
    assert.equal(apiRes.status, 200);
    const apiJson = await apiRes.json();
    assert.equal(apiJson.ok, true);
    assert.equal(apiJson.source, 'youtube-bridge');
    assert.ok(isYoutubeBridgeStreamUrl(apiJson.streamUrl));

    // When bridge fails health check / unreachable, checkYtBridgeAvailability returns false cleanly
    resetBridgeHealthCache();
    await bridge.stop();
    const downStatus = await checkYtBridgeAvailability({
      YT_BRIDGE_URL: baseUrl,
      YT_BRIDGE_SECRET: 'unit-test-secret-xyz',
    });
    assert.equal(downStatus.available, false);
  } finally {
    await bridge.stop().catch(() => {});
    resetBridgeHealthCache();
  }
});

test('selectOrderedStreamCandidates prioritizes youtube-bridge and music-logic handles bridge URLs cleanly', () => {
  const ytBridge = {
    source: 'youtube-bridge',
    streamUrl: 'https://audio.manifestudio.my.id/stream?v=rsaOSb73mO0&exp=1900000000&sig=abc123',
    score: 150,
  };
  const ytEdge = {
    source: 'youtube-edge',
    streamUrl: '/api/yt-music?action=sc-media&u=https%3A%2F%2Frr1.googlevideo.com%2Fx',
    score: 120,
  };
  const scHit = {
    source: 'soundcloud-mp3',
    streamUrl: '/api/yt-music?action=sc-media&u=https%3A%2F%2Fcf-media.sndcdn.com%2Fx.mp3',
    score: 90,
  };

  assert.deepEqual(
    selectOrderedStreamCandidates({ ytBridge, ytEdge, scHit }).map((x) => x.source),
    ['youtube-bridge', 'youtube-edge', 'soundcloud-mp3']
  );
  assert.deepEqual(
    selectOrderedStreamCandidates({ ytBridge, ytEdge, scHit, skipYtBridge: true }).map((x) => x.source),
    ['youtube-edge', 'soundcloud-mp3']
  );

  assert.equal(isYoutubeBridgeStreamUrl(ytBridge.streamUrl), true);
  assert.equal(isYoutubeBridgeStreamUrl('https://api.audius.co/v1/tracks/1/stream'), false);
  assert.equal(isBlockedAudioWrapperUrl(ytBridge.streamUrl), false);
  assert.equal(shouldProbeViaFetch(ytBridge.streamUrl), false);
  assert.equal(isCorsSafeForWebAudioEq(ytBridge.streamUrl, 'https://manifestudio.my.id'), true);
  assert.equal(extractStreamExpiryMs(ytBridge.streamUrl), 1900000000 * 1000);

  const bridgeBadge = getAudioSourceBadgeMeta('audio-el', 'youtube-bridge', true);
  assert.equal(bridgeBadge.label, 'Audio Asli YT');
  assert.equal(bridgeBadge.tone, 'native');

  assert.equal(
    shouldAllowSameTrackAudioRetry({
      streamSource: 'youtube-bridge',
      streamUrl: ytBridge.streamUrl,
      bridgeYoutubeFailed: true,
      retryCount: 0,
      maxRetries: 2,
    }),
    false
  );
  assert.equal(
    shouldAllowSameTrackAudioRetry({
      streamSource: 'soundcloud-mp3',
      streamUrl: scHit.streamUrl,
      bridgeYoutubeFailed: true,
      retryCount: 0,
      maxRetries: 2,
    }),
    true
  );
});




