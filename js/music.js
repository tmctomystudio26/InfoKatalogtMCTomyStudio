/**
 * Manifestudio Global YT Music Controller & Modern Minimal Floating Dock
 * - Powered by Open-Source Community YT Music APIs (Piped music_songs & Siputzx YT Search)
 *   paired with YouTube IFrame Player API for seamless, ad-free catalog playback.
 * - Pure Fisher-Yates shuffled selection prioritizing Viral Indonesian songs
 *   (zero dependency on user search history or play-frequency weights).
 * - Automatically starts shuffled Viral Indonesian playback when ANY button on the web
 *   is clicked (unless explicitly paused during the active page session or an external media
 *   preview is actively playing).
 * - Exposes a single shared controller (`getMusicController`) synced with Menu Utilitas (`tools.html?tab=music`).
 */

import { shouldAllowAutoMusicTrigger } from './perf-guard.js?v=125';
import {
  EQ_BANDS,
  EQ_PRESETS,
  MIN_FULL_TRACK_SECONDS,
  MUSIC_LIBRARY_STORAGE_KEY,
  addTrackToPlaylist,
  buildAudiusLookupQueries,
  buildCleanAudioLookupQuery,
  buildDailyFreshTrackPool,
  clampEqGainDb,
  clampMusicFabPosition,
  computeNextStallRecoveryAction,
  computeSafeResumeSeconds,
  createUserPlaylist,
  dedupeMatchingAltTracks,
  deleteUserPlaylist,
  extractYouTubeVideoId,
  filterFullLengthTracks,
  filterPresetCategoryTracks,
  findSidxSegmentIndexForTime,
  formatAudioTime,
  getEqPresetGains,
  getLoadingProgressMeta,
  getLocalDateKey,
  getPopoverAnchorClasses,
  getSilentHoldPcmSample,
  getValidCachedStreamUrl,
  hasPendingSeekSettled,
  isBlockedAudioWrapperUrl,
  isCorsSafeForWebAudioEq,
  isHlsAudioStreamUrl,
  isInstantAudioPreviewUrl,
  isMobileTouchPlatform,
  isStrictAudioMatch,
  isStrictSongMetadataMatch,
  isTrackInWatchLater,
  isYoutubeBridgeStreamUrl,
  isYoutubeEdgeProxyStreamUrl,
  mergeRealtimeTrendCategories,
  needsCorsAnonymousAudio,
  normalizeEqState,
  normalizeItunesTrack,
  normalizeMusicLibraryState,
  normalizeRepeatMode,
  normalizeYtMusicTrack,
  parseIsoBmffInitAndSidx,
  parseSavedVolume,
  pickBackgroundSafeNextTrack,
  pickNextSidxBatch,
  pickPrewarmQueueCandidates,
  pickShuffledViralTrack,
  pruneAndSerializeStreamCache,
  rankSearchResults,
  removeTrackFromPlaylist,
  renameUserPlaylist,
  resolveEffectiveAutoClickPlay,
  resolvePipHeadsetStateTransition,
  resolveSiteMusicAutoPlayPolicy,
  scoreSearchRelevance,
  selectTiooAudioStreamCandidates,
  selectUmmyAudioStreamCandidates,
  serializeAutoClickPlayPreference,
  serializeMusicTrack,
  shouldAllowAudioHandoff,
  shouldAllowSameTrackAudioRetry,
  shouldAutoPlayOnFabOpen,
  shouldAutoSkipOnPlaybackError,
  shouldIgnoreTimeUpdateDuringPendingSeek,
  shouldKeepSilentHoldBridgeActive,
  shouldPoisonExactYoutubeIdOnError,
  shouldProbeViaFetch,
  shouldStopSilentHoldAndPauseNotification,
  shouldSuppressTransientLifecycleBurst,
  shouldUseChunkedMseStream,
  shuffleTracksFisherYates,
  toggleTrackInWatchLater,
} from './music-logic.js?v=159';

const MUSIC_POS_KEY = 'manifestudio_music_pos_v2';
const MUSIC_VOL_KEY = 'manifestudio_music_vol_v2';
const MUSIC_SHUFFLE_KEY = 'manifestudio_music_shuffle_v2';
const MUSIC_REPEAT_KEY = 'manifestudio_music_repeat_v2';
const MUSIC_SESSION_KEY = 'manifestudio_music_session_v1';
const MUSIC_CLICK_PLAY_KEY = 'manifestudio_music_clickplay_v1';
const LEGACY_MUSIC_STREAM_CACHE_KEY = 'manifestudio_music_stream_cache_v1';
const LEGACY_MUSIC_STREAM_CACHE_KEY_V4 = 'manifestudio_music_stream_cache_v4';
const MUSIC_STREAM_CACHE_KEY = 'manifestudio_music_stream_cache_v5';
const MUSIC_DAILY_CHART_CACHE_KEY = 'manifestudio_music_daily_chart_v1';
const MUSIC_HEADSET_MODE_KEY = 'manifestudio_music_headset_v1';
const MUSIC_FAB_HIDDEN_KEY = 'manifestudio_music_fab_hidden_v1';
const MUSIC_EQ_STORAGE_KEY = 'manifestudio_music_eq_v1';
const MUSIC_LYRICS_ENABLED_KEY = 'manifestudio_music_lyrics_enabled_v1';
const MUSIC_VIDEO_PREVIEW_KEY = 'manifestudio_music_video_preview_v1';

// Same-origin Cloudflare Pages Edge API for YouTube Music Search, Daily Charts, and Background-Safe Audio Streams
const YT_MUSIC_API_BASE = '/api/yt-music';
const AUDIUS_API_BASE = 'https://api.audius.co/v1';
const DAILY_CHART_CACHE_TTL_MS = 2 * 60 * 60 * 1000;
let hlsJsLoadPromise = null;
const ytExactStreamCache = new Map();
const ytExactInFlight = new Map();
const trackStreamInFlight = new Map();
const failedExactVideoIds = new Set();
const failedStreamUrls = new Set();
const failedEdgeYoutubeIds = new Set();
const failedBridgeYoutubeIds = new Set();
const failedYtIframeVideoIds = new Set();
const warmedBridgeIds = new Map();
const BRIDGE_WARMED_TTL_MS = 2 * 60 * 60 * 1000;
let activeUserResolveCount = 0;

function markBridgeWarmed(key) {
  const cleanKey = String(key || '').trim();
  if (!cleanKey) return;
  warmedBridgeIds.set(cleanKey, Date.now());
  if (warmedBridgeIds.size > 80) {
    const oldest = warmedBridgeIds.keys().next().value;
    if (oldest) warmedBridgeIds.delete(oldest);
  }
}

function isBridgeWarmed(key) {
  const cleanKey = String(key || '').trim();
  if (!cleanKey) return false;
  const savedAt = warmedBridgeIds.get(cleanKey) || 0;
  if (!savedAt) return false;
  if (Date.now() - savedAt > BRIDGE_WARMED_TTL_MS) {
    warmedBridgeIds.delete(cleanKey);
    return false;
  }
  return true;
}

function forgetWarmedBridgeId(...keys) {
  for (const k of keys) {
    const cleanKey = String(k || '').trim();
    if (cleanKey) warmedBridgeIds.delete(cleanKey);
  }
}

function findVerifiedInstantBackgroundFallback(track) {
  if (!track || !Array.isArray(track._fallbackStreams)) return null;
  for (const fb of track._fallbackStreams) {
    const url = String(fb?.streamUrl || '').trim();
    const src = String(fb?.source || '').toLowerCase();
    if (!url || failedStreamUrls.has(url) || isBlockedAudioWrapperUrl(url)) continue;
    if (src === 'youtube-bridge' || src === 'youtube-edge') continue;
    if (isYoutubeBridgeStreamUrl(url) || isYoutubeEdgeProxyStreamUrl(url)) continue;
    if (fb?.verifiedMatch !== true) continue;
    return fb;
  }
  return null;
}

function readPersistedStreamCacheMap() {
  try {
    localStorage.removeItem(LEGACY_MUSIC_STREAM_CACHE_KEY);
    localStorage.removeItem(LEGACY_MUSIC_STREAM_CACHE_KEY_V4);
    const raw = localStorage.getItem(MUSIC_STREAM_CACHE_KEY);
    if (!raw) return {};
    return pruneAndSerializeStreamCache(JSON.parse(raw));
  } catch {
    return {};
  }
}

function writePersistedStreamCacheMap(mapObj) {
  try {
    const pruned = pruneAndSerializeStreamCache(mapObj);
    localStorage.setItem(MUSIC_STREAM_CACHE_KEY, JSON.stringify(pruned));
    return pruned;
  } catch {
    return mapObj || {};
  }
}

function getCachedStreamUrl(videoId) {
  const cleanId = extractYouTubeVideoId(videoId);
  if (!cleanId) return '';
  if (ytExactStreamCache.has(cleanId)) {
    const memUrl = ytExactStreamCache.get(cleanId) || '';
    const validMem = getValidCachedStreamUrl({ [cleanId]: { url: memUrl, savedAt: Date.now() } }, cleanId);
    if (validMem && !failedStreamUrls.has(validMem)) return validMem;
    ytExactStreamCache.delete(cleanId);
  }
  const persisted = readPersistedStreamCacheMap();
  const validPersisted = getValidCachedStreamUrl(persisted, cleanId);
  if (validPersisted && !failedStreamUrls.has(validPersisted)) {
    ytExactStreamCache.set(cleanId, validPersisted);
    return validPersisted;
  }
  return '';
}

function persistResolvedStreamUrl(videoId, streamUrl) {
  const cleanId = extractYouTubeVideoId(videoId);
  const url = String(streamUrl || '').trim();
  if (!cleanId || !url || failedStreamUrls.has(url) || isBlockedAudioWrapperUrl(url)) return;
  ytExactStreamCache.set(cleanId, url);
  const persisted = readPersistedStreamCacheMap();
  persisted[cleanId] = { url, savedAt: Date.now() };
  writePersistedStreamCacheMap(persisted);
}

function invalidateCachedStreamUrl(videoId, streamUrl = '') {
  const cleanId = extractYouTubeVideoId(videoId);
  if (streamUrl) failedStreamUrls.add(streamUrl);
  if (cleanId && (!streamUrl || ytExactStreamCache.get(cleanId) === streamUrl)) {
    ytExactStreamCache.delete(cleanId);
    const persisted = readPersistedStreamCacheMap();
    if (persisted[cleanId]) {
      delete persisted[cleanId];
      writePersistedStreamCacheMap(persisted);
    }
  }
}

function hydrateTrackStreamFromCache(track) {
  if (!track || typeof track !== 'object') return track;
  if (track.streamUrl && (isBlockedAudioWrapperUrl(track.streamUrl) || isInstantAudioPreviewUrl(track.streamUrl))) {
    track.streamUrl = '';
  }
  if (track.streamUrl && !failedStreamUrls.has(track.streamUrl)) {
    return track;
  }
  if (track.videoId) {
    const cached = getCachedStreamUrl(track.videoId);
    if (cached) {
      track.streamUrl = cached;
    }
  }
  return track;
}

const MUSIC_NODE_COOLDOWN_MS = 180000;
const musicNodeCircuit = new Map();

function isMusicNodeOpen(url) {
  try {
    const origin = new URL(url).origin;
    // Never circuit-break core multi-track APIs on per-video 404/503 responses
    if (
      origin.includes('siputzx.my.id') ||
      origin.includes('itunes.apple.com') ||
      origin.includes('audius.co')
    ) {
      return false;
    }
    const entry = musicNodeCircuit.get(origin);
    if (!entry) return false;
    const threshold = origin.includes('vidsnap.app') ? 1 : 2;
    if (entry.failures >= threshold && Date.now() - entry.lastFailedAt < MUSIC_NODE_COOLDOWN_MS) {
      return true;
    }
    if (Date.now() - entry.lastFailedAt >= MUSIC_NODE_COOLDOWN_MS) {
      musicNodeCircuit.delete(origin);
    }
  } catch {
    // Ignore
  }
  return false;
}

function recordMusicNodeResult(url, ok) {
  try {
    const origin = new URL(url).origin;
    if (
      origin.includes('siputzx.my.id') ||
      origin.includes('itunes.apple.com') ||
      origin.includes('audius.co')
    ) {
      return;
    }
    if (ok) {
      musicNodeCircuit.delete(origin);
      return;
    }
    const prev = musicNodeCircuit.get(origin) || { failures: 0, lastFailedAt: 0 };
    musicNodeCircuit.set(origin, {
      failures: prev.failures + 1,
      lastFailedAt: Date.now(),
    });
  } catch {
    // Ignore
  }
}

// Curated YT Music categories (auto-enriched in real time from YT Music & Audius live trends)
export const MUSIC_PRESET_CATEGORIES = [
  {
    id: 'trending-live',
    label: 'Sedang Tren',
    iconKey: 'flame',
    badge: 'Live',
    keywords: ['trending', 'viral', 'terbaru', 'hits', 'chart', '2026'],
    queries: [
      'Lagu Trending YouTube Music Indonesia Hari Ini',
      'Top Charts Music Indonesia 2026',
    ],
  },
  {
    id: 'viral-indo',
    label: 'Viral Indonesia',
    iconKey: 'sparkles',
    badge: 'Top',
    keywords: ['viral', 'tiktok', 'indonesia', 'fvp'],
    queries: [
      'Lagu Viral Indonesia 2026',
      'Top Hits Indonesia Terpopuler',
      'Lagu Viral TikTok Indonesia 2026',
    ],
  },
  {
    id: 'pop-galau',
    label: 'Pop & Galau Indo',
    iconKey: 'heart',
    keywords: ['galau', 'pop', 'bernadya', 'hindia', 'tulus', 'mahalini', 'lyodra'],
    queries: [
      'Pop Indonesia Bernadya Hindia Tulus',
      'Lagu Galau Indonesia Populer Full',
    ],
  },
  {
    id: 'dj-remix',
    label: 'DJ Remix & JJ',
    iconKey: 'disc',
    keywords: ['dj', 'remix', 'jedag', 'jedug', 'bass', 'electronic', 'edm'],
    queries: [
      'DJ Remix Viral TikTok Indonesia Full Bass',
      'Whisnu Santika Feel Koplo Remix',
    ],
  },
  {
    id: 'koplo-dangdut',
    label: 'Koplo & Dangdut',
    iconKey: 'music',
    keywords: ['koplo', 'dangdut', 'jawa', 'denny', 'caknan', 'ndx', 'campursari'],
    queries: [
      'NDX AKA Denny Caknan Guyon Waton',
      'Dangdut Koplo Viral Indonesia Terbaru',
    ],
  },
  {
    id: 'indie-akustik',
    label: 'Indie & Akustik',
    iconKey: 'guitar',
    keywords: ['indie', 'akustik', 'acoustic', 'folk', 'senja', 'fourtwnty', 'hindia'],
    queries: [
      'Musik Indie Indonesia Hindia Raim Laode Batas Senja',
      'Lagu Akustik Indonesia Viral',
    ],
  },
  {
    id: 'western-global',
    label: 'Hits Global',
    iconKey: 'globe',
    keywords: ['english', 'western', 'billboard', 'global', 'bruno', 'taylor', 'billie'],
    queries: [
      'Top Global English Hits 2026 Full Audio',
      'Bruno Mars Lady Gaga Billie Eilish Pop Hits',
    ],
  },
  {
    id: 'kpop-asian',
    label: 'K-Pop & Asian',
    iconKey: 'star',
    keywords: ['kpop', 'k-pop', 'korea', 'jpop', 'anime', 'bts', 'blackpink', 'aespa'],
    queries: [
      'K-Pop Viral Hits 2026 Full Audio',
      'J-Pop Yoasobi Fujii Kaze Popular Songs',
    ],
  },
  {
    id: 'hiphop-rnb',
    label: 'Hip-Hop & R&B',
    iconKey: 'mic',
    keywords: ['hip-hop', 'hiphop', 'rap', 'r&b', 'rnb', 'trap'],
    queries: [
      'Hip Hop R&B Indonesia Viral Full',
      'Chill R&B Rap Global Hits',
    ],
  },
  {
    id: 'rock-alt',
    label: 'Rock & Alternatif',
    iconKey: 'bolt',
    keywords: ['rock', 'band', 'alternatif', 'alternative', 'metal', 'punk'],
    queries: [
      'Band Rock Pop Alternatif Indonesia Sheila On 7 Dewa 19',
      'Last Child For Revenge Lagu Band Populer',
    ],
  },
  {
    id: 'religi-sholawat',
    label: 'Religi & Sholawat',
    iconKey: 'moon',
    keywords: ['sholawat', 'religi', 'islami', 'nissa', 'maher', 'hadroh'],
    queries: [
      'Sholawat Penyejuk Hati Merdu Terbaru',
      'Lagu Religi Islami Populer Indonesia',
    ],
  },
  {
    id: 'lofi-focus',
    label: 'Lo-Fi & Fokus',
    iconKey: 'headphones',
    keywords: ['lofi', 'lo-fi', 'chill', 'belajar', 'kerja', 'instrumental', 'santai'],
    queries: [
      'Lofi Chill Beats Study Focus Full Mix',
      'Instrumental Santai Kerja Kopi Musik',
    ],
  },
  {
    id: 'nostalgia-indo',
    label: 'Nostalgia 90s–00s',
    iconKey: 'clock',
    keywords: ['nostalgia', '90an', '2000an', 'lawas', 'peterpan', 'ungu', 'kangen'],
    queries: [
      'Lagu Indonesia 2000an Terbaik Peterpan Ungu Armada',
      'Tembang Nostalgia Pop Indonesia Terbaik',
    ],
  },
  {
    id: 'daerah-timur',
    label: 'Lagu Timur & Daerah',
    iconKey: 'compass',
    keywords: ['timur', 'amq', 'ambon', 'papua', 'batak', 'sunda', 'minang'],
    queries: [
      'Lagu Timur Viral Indonesia Ambon Papua Full',
      'Lagu Minang Batak Sunda Viral Terbaru',
    ],
  },
];

// Pre-seeded real Viral Indonesia catalog: 30 verified 100% full-length (156s–354s) tracks
// with verified real YouTube videoIds + direct full-length audio streams (zero 30-second previews!)
export const SEED_VIRAL_INDO_TRACKS = [
  normalizeYtMusicTrack({
    videoId: 'k0ubS6BhHu4',
    title: 'Garam & Madu (Sakit Dadaku)',
    artist: 'Tenxi, Naykilla & Jemsii',
    duration: 251,
    genre: 'Viral Indonesia',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/Nlzyaxp/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'JENpTmMQBQY',
    title: 'Mangu',
    artist: 'Fourtwnty',
    duration: 262,
    genre: 'Indie Viral Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/7O8YZgj/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'yjnSX_iUFVo',
    title: 'Satu Bulan',
    artist: 'Bernadya',
    duration: 200,
    genre: 'Pop & Galau Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
  }),
  normalizeYtMusicTrack({
    videoId: 's6H6ffS6zJI',
    title: 'Nanti Kita Seperti Ini',
    artist: 'Batas Senja',
    duration: 210,
    genre: 'Indie Viral Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
  }),
  normalizeYtMusicTrack({
    videoId: 'JPVhHpE1gog',
    title: 'Betty (feat. White Chorus)',
    artist: 'Hindia',
    duration: 265,
    genre: 'Indie Viral Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/MoPA5xm/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'Wh66ThpxvI4',
    title: 'Sisa Rasa',
    artist: 'Mahalini',
    duration: 328,
    genre: 'Pop Viral Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/6xM2m/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'Svz5F8J1Ap0',
    title: 'Melawan Restu',
    artist: 'Mahalini',
    duration: 260,
    genre: 'Pop & Galau Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/mWgk2/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'aHPUWgYgees',
    title: 'Tukar Jiwa',
    artist: 'Tulus',
    duration: 230,
    genre: 'Pop Viral Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/bl5QX/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: '_N6vSc_mT6I',
    title: 'Hati-Hati di Jalan',
    artist: 'Tulus',
    duration: 242,
    genre: 'Pop Viral Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/Oxg4V/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'QqJ-Vp8mvbk',
    title: 'Monokrom',
    artist: 'Tulus',
    duration: 208,
    genre: 'Pop Viral Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/82Yvv/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'kcc9Kfip2uw',
    title: 'Secukupnya',
    artist: 'Hindia',
    duration: 263,
    genre: 'Indie Viral Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/KxAdo/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: '-9qV_tSpS9c',
    title: 'Evakuasi',
    artist: 'Hindia',
    duration: 218,
    genre: 'Indie Viral Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/Byxgj/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'bGsMkd8qHWI',
    title: 'Serana',
    artist: 'For Revenge',
    duration: 243,
    genre: 'Pop & Galau Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/52rE1/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: '5k6IkftDRwE',
    title: 'Rumah Singgah',
    artist: 'Fabio Asher',
    duration: 245,
    genre: 'Pop & Galau Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/aZ5g38A/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'oIYWenB637c',
    title: 'To The Bone',
    artist: 'Pamungkas',
    duration: 318,
    genre: 'Pop Viral Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/82Nw9/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'zgSfpOOuI6Q',
    title: 'Widodari (feat. Guyon Waton)',
    artist: 'Denny Caknan',
    duration: 296,
    genre: 'Koplo & Dangdut',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/8YdyW/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'yIesFy7fVPQ',
    title: 'Wegah Pisah (Hiphop Dangdut)',
    artist: 'NDX A.K.A.',
    duration: 346,
    genre: 'Koplo & Dangdut',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/dWGyv/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'p3_RV_c6O9M',
    title: 'Jump (Whisnu Santika & Adnan Veron Edit)',
    artist: 'Whisnu Santika & Adnan Veron',
    duration: 156,
    genre: 'DJ Remix TikTok',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/7YM4OJ7/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'ywg5Vg5xiXk',
    title: 'Feel Koplo Edit — Awas Dangdut Viral',
    artist: 'Feel Koplo',
    duration: 206,
    genre: 'DJ Remix TikTok',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/aPgMr/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'pz9bGfyVlXQ',
    title: 'Dulu — Lagu Viral Indonesia',
    artist: 'Danar Widianto',
    duration: 215,
    genre: 'Viral Indonesia',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/ZRrjQ/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: '4tAg2H7tqD0',
    title: 'Sephia',
    artist: 'Sheila On 7',
    duration: 294,
    genre: 'Pop Viral Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/NbP3YZ/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: '1-U3I5jRf6A',
    title: 'Waktu Yang Salah',
    artist: 'Fiersa Besari',
    duration: 324,
    genre: 'Indie Viral Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/REWzj/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 's9NoBV_7yVI',
    title: 'Bukti',
    artist: 'Virgoun',
    duration: 305,
    genre: 'Pop & Galau Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/1dBdW/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: '0pu9khqEpi4',
    title: 'Percayalah',
    artist: 'Last Child',
    duration: 224,
    genre: 'Pop & Galau Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/p9WJG/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: '8zwz2fVgfVM',
    title: 'Duka',
    artist: 'Last Child',
    duration: 339,
    genre: 'Pop & Galau Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/ZRpd4/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'Ske9Nwk-TmA',
    title: 'Seluruh Nafas Ini (feat. Giselle)',
    artist: 'Last Child',
    duration: 294,
    genre: 'Pop & Galau Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/dW1ry/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'PlK_crOqt64',
    title: 'Lagu Galau',
    artist: 'Al Ghazali',
    duration: 248,
    genre: 'Pop & Galau Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
  }),
  normalizeYtMusicTrack({
    videoId: 'QrupIQIGIqI',
    title: 'Dua Cincin',
    artist: 'Hello',
    duration: 276,
    genre: 'Pop & Galau Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
  }),
  normalizeYtMusicTrack({
    videoId: 'b5ZQob-mDGM',
    title: 'Hingga Tua Bersama',
    artist: 'Rizky Febian',
    duration: 266,
    genre: 'Pop Viral Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/aa3kQ/stream?app_name=Manifestudio',
  }),
  normalizeYtMusicTrack({
    videoId: 'SWcMwUySDvI',
    title: 'Mungkin Nanti',
    artist: 'Peterpan',
    duration: 269,
    genre: 'Pop Viral Indo',
    isIndonesianViral: true,
    sourceLabel: 'YT Music · Full Audio',
    streamUrl: 'https://api.audius.co/v1/tracks/BygGA/stream?app_name=Manifestudio',
  }),
].filter(Boolean);

let controllerSingleton = null;
let ytApiLoadPromise = null;

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function readSavedPos() {
  try {
    const raw = localStorage.getItem(MUSIC_POS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Number.isFinite(parsed?.x) && Number.isFinite(parsed?.y)) {
      return { x: parsed.x, y: parsed.y };
    }
  } catch {
    // Ignore storage error
  }
  return null;
}

function savePos(pos) {
  try {
    if (!pos) localStorage.removeItem(MUSIC_POS_KEY);
    else localStorage.setItem(MUSIC_POS_KEY, JSON.stringify(pos));
  } catch {
    // Ignore
  }
}

function readSavedVolume() {
  try {
    return parseSavedVolume(localStorage.getItem(MUSIC_VOL_KEY), 0.72);
  } catch {
    return 0.72;
  }
}

function saveVolume(vol) {
  try {
    localStorage.setItem(MUSIC_VOL_KEY, String(vol));
  } catch {
    // Ignore
  }
}

function readSavedShuffle() {
  try {
    const raw = localStorage.getItem(MUSIC_SHUFFLE_KEY);
    return raw === null ? true : raw === 'true';
  } catch {
    return true;
  }
}

function readSavedRepeat() {
  try {
    return normalizeRepeatMode(localStorage.getItem(MUSIC_REPEAT_KEY) || 'all');
  } catch {
    return 'all';
  }
}

function readSavedAutoClickPlay(siteAutoPlayOnInteraction = true) {
  try {
    const raw = localStorage.getItem(MUSIC_CLICK_PLAY_KEY);
    return resolveEffectiveAutoClickPlay({
      siteAutoPlayOnInteraction,
      storedPreferenceRaw: raw,
    });
  } catch {
    return resolveSiteMusicAutoPlayPolicy({ autoPlayOnInteraction: siteAutoPlayOnInteraction });
  }
}

function saveAutoClickPlay(enabled, siteAutoPlayOnInteraction = true) {
  try {
    localStorage.setItem(
      MUSIC_CLICK_PLAY_KEY,
      serializeAutoClickPlayPreference(enabled, siteAutoPlayOnInteraction)
    );
  } catch {
    // Ignore
  }
}

function readSavedMusicLibrary() {
  try {
    const raw = localStorage.getItem(MUSIC_LIBRARY_STORAGE_KEY);
    if (!raw) return normalizeMusicLibraryState();
    return normalizeMusicLibraryState(JSON.parse(raw));
  } catch {
    return normalizeMusicLibraryState();
  }
}

function saveMusicLibrary(library) {
  const clean = normalizeMusicLibraryState(library);
  try {
    localStorage.setItem(MUSIC_LIBRARY_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // Ignore storage quota error
  }
  return clean;
}

function readMusicSession() {
  const sources = [];
  try {
    sources.push(sessionStorage.getItem(MUSIC_SESSION_KEY));
  } catch {
    // Ignore
  }
  try {
    sources.push(localStorage.getItem(MUSIC_SESSION_KEY));
  } catch {
    // Ignore
  }
  for (const raw of sources) {
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const restoredTrack = parsed.lastTrack ? normalizeYtMusicTrack(parsed.lastTrack) : null;
        return {
          explicitPaused: Boolean(parsed.explicitPaused),
          wasPlaying: Boolean(parsed.wasPlaying),
          lastTrackId: String(parsed.lastTrackId || restoredTrack?.id || ''),
          lastTrack: restoredTrack,
          currentTime: Math.max(0, Number(parsed.currentTime) || 0),
          trackSelectionSource: parsed.trackSelectionSource === 'user' ? 'user' : 'auto',
          updatedAt: Number(parsed.updatedAt) || 0,
        };
      }
    } catch {
      // Ignore malformed JSON
    }
  }
  return {
    explicitPaused: false,
    wasPlaying: false,
    lastTrackId: '',
    lastTrack: null,
    currentTime: 0,
    trackSelectionSource: 'auto',
    updatedAt: 0,
  };
}

function saveMusicSession(partial = {}) {
  const prev = readMusicSession();
  const next = {
    ...prev,
    ...partial,
    updatedAt: Date.now(),
  };
  if (partial.lastTrack) {
    next.lastTrack = serializeMusicTrack(partial.lastTrack) || prev.lastTrack || null;
  }
  const payload = JSON.stringify(next);
  try {
    sessionStorage.setItem(MUSIC_SESSION_KEY, payload);
  } catch {
    // Ignore
  }
  try {
    localStorage.setItem(MUSIC_SESSION_KEY, payload);
  } catch {
    // Ignore
  }
}

async function fetchJsonTimeout(url, timeoutMs = 5500) {
  if (isMusicNodeOpen(url)) {
    throw new Error('Music API node in cooldown');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!res.ok) {
      if (res.status >= 500 || res.status === 429 || res.status === 403) {
        recordMusicNodeResult(url, false);
      }
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    recordMusicNodeResult(url, true);
    return data;
  } catch (err) {
    if (err?.name === 'AbortError' || /failed to fetch|network/i.test(String(err?.message || ''))) {
      recordMusicNodeResult(url, false);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAudiusDirectTracks(query, { genre = 'Viral Indonesia', isIndonesianViral = true, limit = 12 } = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  try {
    const json = await fetchJsonTimeout(
      `${AUDIUS_API_BASE}/tracks/search?query=${encodeURIComponent(q)}&app_name=Manifestudio`,
      4500
    );
    const items = Array.isArray(json?.data) ? json.data : [];
    const normalized = items
      .map((item) => {
        if (!item?.id || !item?.title) return null;
        if (item.is_streamable === false || item.access?.stream === false) return null;
        const dur = Number(item.duration || 0);
        if (dur < MIN_FULL_TRACK_SECONDS || dur > 660) return null;
        return normalizeYtMusicTrack(
          {
            id: `aud-${item.id}`,
            title: item.title,
            artist: item.user?.name || item.user?.handle || 'Artis Indonesia',
            duration: dur,
            artwork: item.artwork?.['480x480'] || item.artwork?.['150x150'] || '',
            streamUrl: `${AUDIUS_API_BASE}/tracks/${encodeURIComponent(item.id)}/stream?app_name=Manifestudio`,
            genre,
            isIndonesianViral,
            sourceLabel: 'YT Music · Background Audio',
          },
          { genre, isIndonesianViral, sourceLabel: 'YT Music · Background Audio' }
        );
      })
      .filter(Boolean);
    return filterFullLengthTracks(normalized, MIN_FULL_TRACK_SECONDS).slice(0, limit);
  } catch {
    return [];
  }
}

async function fetchAudiusTrendingTracks(limit = 8) {
  try {
    const json = await fetchJsonTimeout(
      `${AUDIUS_API_BASE}/tracks/trending?app_name=Manifestudio&limit=${limit}`,
      4200
    );
    const items = Array.isArray(json?.data) ? json.data : [];
    return items
      .map((item) => {
        if (!item?.id || !item?.title) return null;
        return {
          id: `aud-${item.id}`,
          title: item.title,
          artist: item.user?.name || item.user?.handle || '',
          genre: item.genre || '',
          duration: Number(item.duration || 0),
          streamUrl:
            item.is_streamable !== false && Number(item.duration || 0) >= MIN_FULL_TRACK_SECONDS
              ? `${AUDIUS_API_BASE}/tracks/${encodeURIComponent(item.id)}/stream?app_name=Manifestudio`
              : '',
        };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function probeAudioElementMetadata(url, timeoutMs = 4500) {
  return new Promise((resolve) => {
    if (typeof Audio === 'undefined' || (typeof document !== 'undefined' && document.hidden)) {
      resolve(false);
      return;
    }
    let settled = false;
    const probe = new Audio();
    probe.dataset.musicInternal = 'true';
    probe.preload = 'metadata';
    probe.muted = true;
    if (needsCorsAnonymousAudio(url)) {
      probe.crossOrigin = 'anonymous';
    }
    const cleanup = () => {
      probe.onloadedmetadata = null;
      probe.oncanplay = null;
      probe.onerror = null;
      try {
        probe.pause();
        probe.removeAttribute('src');
        probe.load();
      } catch {
        // Ignore cleanup errors
      }
    };
    const finish = (ok, markFailed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!ok && markFailed) {
        failedStreamUrls.add(url);
      }
      cleanup();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false, false), timeoutMs);
    probe.onloadedmetadata = () => finish(true, false);
    probe.oncanplay = () => finish(true, false);
    probe.onerror = () => finish(false, true);
    try {
      probe.src = url;
    } catch {
      finish(false, true);
    }
  });
}

async function probePlayableAudioStream(url, timeoutMs = 3800) {
  const clean = String(url || '').trim();
  if (!clean || isBlockedAudioWrapperUrl(clean) || failedStreamUrls.has(clean)) {
    return false;
  }
  // Never run fetch() CORS probes against Audius (returns ACAO: null on redirected CDN),
  // same-origin /api/yt-music streams, or HLS .m3u8 playlists — <audio> & hls.js play them directly!
  if (!shouldProbeViaFetch(clean)) {
    return true;
  }
  if (/vidsnap\.app/i.test(clean) && isMusicNodeOpen('https://api.vidsnap.app/')) {
    return false;
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(clean, {
      headers: { Range: 'bytes=0-128' },
      cache: 'no-store',
      signal: ac.signal,
    });
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if ((res.ok || res.status === 206) && !ct.includes('text/html')) {
      if (/vidsnap\.app/i.test(clean)) recordMusicNodeResult('https://api.vidsnap.app/', true);
      try {
        await res.body?.cancel?.();
      } catch {
        // Ignore stream cancel error
      }
      return true;
    }
    if (/vidsnap\.app/i.test(clean) && (res.status === 403 || res.status >= 500)) {
      recordMusicNodeResult('https://api.vidsnap.app/', false);
    }
    if (res.status === 403 || res.status === 404 || res.status === 410 || ct.includes('text/html')) {
      failedStreamUrls.add(clean);
    }
    return false;
  } catch (err) {
    if (err?.name === 'AbortError') {
      return false;
    }
    if (needsCorsAnonymousAudio(clean) && typeof document !== 'undefined' && !document.hidden) {
      return probeAudioElementMetadata(clean, Math.min(timeoutMs, 3000));
    }
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function ensureHlsJs() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(null);
  }
  if (window.Hls) return Promise.resolve(window.Hls);
  if (hlsJsLoadPromise) return hlsJsLoadPromise;
  hlsJsLoadPromise = new Promise((resolve) => {
    const existing = document.querySelector('script[data-hls-vendor="true"]');
    if (existing) {
      if (window.Hls) {
        resolve(window.Hls);
        return;
      }
      existing.addEventListener('load', () => resolve(window.Hls || null), { once: true });
      existing.addEventListener('error', () => resolve(null), { once: true });
      return;
    }
    const script = document.createElement('script');
    try {
      script.src = new URL('./vendor/hls.min.js', import.meta.url).href;
    } catch {
      script.src = './js/vendor/hls.min.js';
    }
    script.async = true;
    script.dataset.hlsVendor = 'true';
    script.onload = () => resolve(window.Hls || null);
    script.onerror = () => resolve(null);
    document.head.appendChild(script);
    setTimeout(() => resolve(window.Hls || null), 6000);
  });
  return hlsJsLoadPromise;
}

function readDailyChartCache(dateKey) {
  try {
    const raw = localStorage.getItem(MUSIC_DAILY_CHART_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.dateKey !== dateKey || !Array.isArray(parsed.tracks) || parsed.tracks.length < 6) {
      return null;
    }
    if (Date.now() - Number(parsed.fetchedAt || 0) > DAILY_CHART_CACHE_TTL_MS) {
      return null;
    }
    return parsed.tracks
      .map((item) =>
        normalizeYtMusicTrack(item, {
          genre: item.genre || 'Sedang Tren',
          isIndonesianViral: true,
          sourceLabel: 'YT Music Daily',
          fromYtSearch: true,
        })
      )
      .filter(Boolean)
      .map((t) => ({ ...t, isDailyChart: true, chartDate: dateKey }));
  } catch {
    return null;
  }
}

function writeDailyChartCache(dateKey, trackList) {
  try {
    if (!Array.isArray(trackList) || trackList.length === 0) return;
    localStorage.setItem(
      MUSIC_DAILY_CHART_CACHE_KEY,
      JSON.stringify({
        dateKey,
        fetchedAt: Date.now(),
        tracks: trackList.slice(0, 60).map((t) => ({
          ...serializeMusicTrack(t),
          genre: t.genre || 'Sedang Tren',
          isDailyChart: true,
          chartDate: dateKey,
        })),
      })
    );
  } catch {
    // Ignore storage quota errors
  }
}

function resolveFirstTruthy(promises) {
  return new Promise((resolve) => {
    if (!Array.isArray(promises) || promises.length === 0) {
      resolve('');
      return;
    }
    let settled = 0;
    let done = false;
    for (const p of promises) {
      Promise.resolve(p)
        .then((val) => {
          if (!done && val) {
            done = true;
            resolve(val);
          }
        })
        .catch(() => {})
        .finally(() => {
          settled += 1;
          if (!done && settled >= promises.length) {
            resolve('');
          }
        });
    }
  });
}

function browserSupportsOpusAudio() {
  try {
    if (typeof Audio === 'undefined') return true;
    const testEl = new Audio();
    const res = testEl.canPlayType('audio/webm; codecs="opus"') || testEl.canPlayType('audio/ogg; codecs="opus"');
    return Boolean(res && res !== 'no');
  } catch {
    return true;
  }
}

async function fetchEdgeYtMusicSearchItems(query, timeoutMs = 11000, limit = 40) {
  const q = String(query || '').trim();
  if (!q) return [];
  const safeLimit = Math.max(5, Math.min(50, Number(limit) || 40));
  const url = `${YT_MUSIC_API_BASE}?action=search&q=${encodeURIComponent(q)}&limit=${safeLimit}`;
  try {
    const json = await fetchJsonTimeout(url, timeoutMs);
    const items = Array.isArray(json?.tracks) ? json.tracks : Array.isArray(json?.data) ? json.data : [];
    return items;
  } catch {
    return [];
  }
}

async function fetchEdgeDailyTrending(dateKey = getLocalDateKey(), { forceRefresh = false } = {}) {
  const cleanDate = String(dateKey || getLocalDateKey());
  if (!forceRefresh) {
    const cached = readDailyChartCache(cleanDate);
    if (cached && cached.length >= 6) return cached;
  }
  const url = `${YT_MUSIC_API_BASE}?action=trending&date=${encodeURIComponent(cleanDate)}`;
  try {
    const json = await fetchJsonTimeout(url, 8000);
    const rawItems = Array.isArray(json?.tracks) ? json.tracks : [];
    const normalized = rawItems
      .map((item) =>
        normalizeYtMusicTrack(item, {
          genre: item.genre || 'Sedang Tren',
          isIndonesianViral: true,
          sourceLabel: 'YT Music Daily',
          fromYtSearch: true,
        })
      )
      .filter(Boolean)
      .map((t) => ({ ...t, isDailyChart: true, chartDate: json?.chartDate || cleanDate }));
    if (normalized.length > 0) {
      writeDailyChartCache(cleanDate, normalized);
    }
    return normalized;
  } catch {
    return readDailyChartCache(cleanDate) || [];
  }
}

function isTrackBridgePoisoned(track, streamUrl = '') {
  if (!track || !isYoutubeBridgeStreamUrl(streamUrl)) return false;
  return Boolean(
    failedBridgeYoutubeIds.has(track.id) || (track.videoId && failedBridgeYoutubeIds.has(track.videoId))
  );
}

function isTrackEdgePoisoned(track, streamUrl = '') {
  if (!track || !isYoutubeEdgeProxyStreamUrl(streamUrl)) return false;
  return Boolean(
    failedEdgeYoutubeIds.has(track.id) || (track.videoId && failedEdgeYoutubeIds.has(track.videoId))
  );
}

function isEligibleEdgeCandidate(track, cand, { skipYtEdge = false, skipYtBridge = false } = {}) {
  const streamUrl = String(cand?.streamUrl || '').trim();
  if (!streamUrl || failedStreamUrls.has(streamUrl) || isBlockedAudioWrapperUrl(streamUrl)) return false;
  const src = String(cand?.source || '').toLowerCase();
  const isBridge = src === 'youtube-bridge' || isYoutubeBridgeStreamUrl(streamUrl);
  if (isBridge && skipYtBridge) return false;
  const isEdgeYt = src === 'youtube-edge' || isYoutubeEdgeProxyStreamUrl(streamUrl);
  if (isEdgeYt && skipYtEdge) return false;
  const isDirectYt = isBridge || isEdgeYt || src.startsWith('youtube');
  // Never accept an unverified third-party audio match when the user picked a specific real artist.
  if (!isDirectYt && track?.artist && cand?.verifiedMatch === false) return false;
  return true;
}

function consumeNextFallbackStream(track) {
  if (!track || !Array.isArray(track._fallbackStreams) || track._fallbackStreams.length === 0) return '';
  const skipYtEdge = Boolean(
    failedEdgeYoutubeIds.has(track.id) || (track.videoId && failedEdgeYoutubeIds.has(track.videoId))
  );
  const skipYtBridge = Boolean(
    failedBridgeYoutubeIds.has(track.id) || (track.videoId && failedBridgeYoutubeIds.has(track.videoId))
  );
  while (track._fallbackStreams.length > 0) {
    const next = track._fallbackStreams.shift();
    if (!isEligibleEdgeCandidate(track, next, { skipYtEdge, skipYtBridge })) continue;
    const streamUrl = String(next.streamUrl || '').trim();
    if (
      Number(next?.duration) >= MIN_FULL_TRACK_SECONDS &&
      (!track.duration || track.duration < MIN_FULL_TRACK_SECONDS)
    ) {
      track.duration = Math.round(Number(next.duration));
    }
    track.streamUrl = streamUrl;
    track.streamSource = String(next?.source || '');
    track.matchedTitle = String(next?.matchedTitle || '');
    track.matchedArtist = String(next?.matchedArtist || '');
    track.verifiedMatch = Boolean(next?.verifiedMatch);
    return streamUrl;
  }
  return '';
}

async function resolveEdgeAudioStream(track, timeoutMs = 7500) {
  if (!track) return '';
  const skipYtEdge = Boolean(
    failedEdgeYoutubeIds.has(track.id) || (track.videoId && failedEdgeYoutubeIds.has(track.videoId))
  );
  const skipYtBridge = Boolean(
    failedBridgeYoutubeIds.has(track.id) || (track.videoId && failedBridgeYoutubeIds.has(track.videoId))
  );
  const params = new URLSearchParams({ action: 'stream' });
  if (track.videoId) params.set('videoId', track.videoId);
  if (track.title) params.set('title', String(track.title).slice(0, 140));
  if (track.artist) params.set('artist', String(track.artist).slice(0, 90));
  if (Number(track.duration) > 0) params.set('duration', String(Math.round(Number(track.duration))));
  if (skipYtEdge) params.set('skipYtEdge', '1');
  if (skipYtBridge) params.set('skipYtBridge', '1');
  const url = `${YT_MUSIC_API_BASE}?${params.toString()}`;
  try {
    const json = await fetchJsonTimeout(url, timeoutMs);
    const allCandidates = [];
    if (json?.streamUrl) {
      allCandidates.push({
        streamUrl: json.streamUrl,
        streamType: json.streamType || 'direct',
        source: json.source || '',
        duration: json.duration || 0,
        matchedTitle: json.matchedTitle || '',
        matchedArtist: json.matchedArtist || '',
        verifiedMatch: json.verifiedMatch,
      });
    }
    if (Array.isArray(json?.fallbacks)) {
      for (const fb of json.fallbacks) {
        if (fb?.streamUrl) allCandidates.push(fb);
      }
    }
    const eligible = allCandidates.filter((cand) =>
      isEligibleEdgeCandidate(track, cand, { skipYtEdge, skipYtBridge })
    );
    if (eligible.length > 0) {
      const chosen = eligible[0];
      const streamUrl = String(chosen.streamUrl || '').trim();
      track._fallbackStreams = eligible.slice(1);
      if (
        Number(chosen?.duration) >= MIN_FULL_TRACK_SECONDS &&
        (!track.duration || track.duration < MIN_FULL_TRACK_SECONDS)
      ) {
        track.duration = Math.round(Number(chosen.duration));
      }
      track.streamSource = String(chosen?.source || '');
      track.matchedTitle = String(chosen?.matchedTitle || '');
      track.matchedArtist = String(chosen?.matchedArtist || '');
      track.verifiedMatch = Boolean(chosen?.verifiedMatch);
      return streamUrl;
    }
    track._fallbackStreams = [];
  } catch {
    // Ignore transient edge stream failure
  }
  return '';
}

async function resolveBackgroundStreamForTrack(track, { allowAltYt = true, bypassCache = false, priority = false } = {}) {
  if (!track) return '';
  if (!bypassCache) {
    hydrateTrackStreamFromCache(track);
    const poisonedCachedYt =
      track.streamUrl &&
      (isTrackEdgePoisoned(track, track.streamUrl) || isTrackBridgePoisoned(track, track.streamUrl));
    if (
      track.streamUrl &&
      !poisonedCachedYt &&
      !failedStreamUrls.has(track.streamUrl) &&
      !isBlockedAudioWrapperUrl(track.streamUrl)
    ) {
      return track.streamUrl;
    }
    track.streamUrl = '';
  }

  // Try any already-fetched non-failed fallback stream (SoundCloud MP3/HLS or Audius) before hitting network
  const readyFallback = consumeNextFallbackStream(track);
  if (readyFallback) {
    if (track.videoId) persistResolvedStreamUrl(track.videoId, readyFallback);
    return readyFallback;
  }

  const inflightKey = `${track.id || track.videoId || track.title}:${allowAltYt ? 'alt' : 'exact'}`;
  if (!bypassCache && trackStreamInFlight.has(inflightKey)) {
    return trackStreamInFlight.get(inflightKey);
  }

  if (priority) activeUserResolveCount += 1;
  const job = (async () => {
    try {
      const seedMatch = SEED_VIRAL_INDO_TRACKS.find(
        (s) =>
          s.streamUrl &&
          !failedStreamUrls.has(s.streamUrl) &&
          ((track.videoId && s.videoId === track.videoId) || isStrictAudioMatch(track, s))
      );
      if (seedMatch?.streamUrl) {
        track.streamUrl = seedMatch.streamUrl;
        if (track.videoId) persistResolvedStreamUrl(track.videoId, seedMatch.streamUrl);
        return track.streamUrl;
      }

      if (
        track._audiusCandidateUrl &&
        !failedStreamUrls.has(track._audiusCandidateUrl) &&
        !isBlockedAudioWrapperUrl(track._audiusCandidateUrl)
      ) {
        track.streamUrl = track._audiusCandidateUrl;
        if (track.videoId) persistResolvedStreamUrl(track.videoId, track._audiusCandidateUrl);
        return track._audiusCandidateUrl;
      }

      // 1. Primary: Cloudflare Edge full-length stream resolver (YT Edge + Audius + SoundCloud HLS/MP3)
      const edgeStream = await resolveEdgeAudioStream(track, priority ? 7500 : 6200).catch(() => '');
      if (edgeStream && !failedStreamUrls.has(edgeStream) && !isBlockedAudioWrapperUrl(edgeStream)) {
        track.streamUrl = edgeStream;
        if (track.videoId) persistResolvedStreamUrl(track.videoId, edgeStream);
        return edgeStream;
      }

      // 2. Direct client-side Audius fallback (never CORS-probe redirected Audius streams)
      const audiusQueries = buildAudiusLookupQueries(track);
      if (audiusQueries.length > 0) {
        for (const aq of audiusQueries.slice(0, 2)) {
          const matches = await fetchAudiusDirectTracks(aq, {
            genre: track.genre || 'Viral Indonesia',
            isIndonesianViral: Boolean(track.isIndonesianViral),
            limit: 10,
          }).catch(() => []);
          const hit = matches.find(
            (a) => a.streamUrl && !failedStreamUrls.has(a.streamUrl) && isStrictAudioMatch(track, a)
          );
          if (hit?.streamUrl) {
            track.streamUrl = hit.streamUrl;
            if (track.videoId) persistResolvedStreamUrl(track.videoId, hit.streamUrl);
            return hit.streamUrl;
          }
        }
      }

      return '';
    } finally {
      if (priority) activeUserResolveCount = Math.max(0, activeUserResolveCount - 1);
      trackStreamInFlight.delete(inflightKey);
    }
  })();

  trackStreamInFlight.set(inflightKey, job);
  return job;
}

async function fetchYtMusicSearch(
  query,
  { genre = 'YT Music', isIndonesianViral = true, limit = 40, exactYoutubeMusicOnly = false } = {}
) {
  const q = String(query || '').trim();
  if (!q) return [];

  if (exactYoutubeMusicOnly) {
    // 100% pure YouTube Music database results: preserve exact order, exact metadata, and every item
    // (including duration === 0 or short songs). Never filter, re-rank, or mix Audius/seed tracks into search.
    const edgeItems = await fetchEdgeYtMusicSearchItems(q, 11000, Math.max(limit, 40));
    const ytMap = new Map();
    for (const raw of edgeItems) {
      const normalized = normalizeYtMusicTrack(raw, {
        genre,
        isIndonesianViral,
        sourceLabel: raw?.sourceLabel || 'YT Music Live',
        fromYtSearch: true,
      });
      if (!normalized) continue;
      const key = normalized.videoId ? `yt-${normalized.videoId}` : normalized.id;
      if (key && !ytMap.has(key)) {
        hydrateTrackStreamFromCache(normalized);
        ytMap.set(key, normalized);
      }
    }
    return [...ytMap.values()].slice(0, limit);
  }

  // Run same-origin Edge YouTube Music + YouTube Web InnerTube search in parallel with Audius Direct
  const [audiusItems, edgeYtItems] = await Promise.all([
    fetchAudiusDirectTracks(q, { genre, isIndonesianViral, limit: 10 }).catch(() => []),
    fetchEdgeYtMusicSearchItems(q, 11000, Math.max(limit, 28))
      .then((items) => {
        const normalized = items
          .map((item) =>
            normalizeYtMusicTrack(item, {
              genre,
              isIndonesianViral,
              sourceLabel: 'YT Music API',
              fromYtSearch: true,
            })
          )
          .filter(Boolean);
        const full = filterFullLengthTracks(normalized, MIN_FULL_TRACK_SECONDS);
        return (full.length > 0 ? full : normalized).slice(0, Math.max(limit, 24));
      })
      .catch(() => []),
  ]);

  const ytMap = new Map();
  for (const item of edgeYtItems) {
    const key = item?.videoId ? `yt-${item.videoId}` : item?.id;
    if (key && !ytMap.has(key)) {
      hydrateTrackStreamFromCache(item);
      ytMap.set(key, item);
    }
  }
  const rawYtItems = [...ytMap.values()];
  const rankedYtItems = rankSearchResults(rawYtItems, q, MIN_FULL_TRACK_SECONDS, {
    allowYoutubeSearchOrder: true,
  });
  const ytItems = (
    rankedYtItems.length > 0
      ? rankedYtItems
      : filterFullLengthTracks(rawYtItems, MIN_FULL_TRACK_SECONDS).length > 0
      ? filterFullLengthTracks(rawYtItems, MIN_FULL_TRACK_SECONDS)
      : rawYtItems
  ).slice(0, limit);

  // Attach verified full-length streamUrl from curated Seed tracks or Audius search hits immediately
  for (let i = 0; i < ytItems.length; i += 1) {
    const yt = ytItems[i];
    if (yt.streamUrl) continue;
    const seedHit = SEED_VIRAL_INDO_TRACKS.find(
      (s) => s.streamUrl && ((yt.videoId && s.videoId === yt.videoId) || isStrictAudioMatch(yt, s))
    );
    if (seedHit?.streamUrl) {
      yt.streamUrl = seedHit.streamUrl;
      persistResolvedStreamUrl(yt.videoId, seedHit.streamUrl);
      continue;
    }
    const strictAudMatch = audiusItems.find((a) => isStrictAudioMatch(yt, a));
    if (strictAudMatch?.streamUrl) {
      yt._audiusCandidateUrl = strictAudMatch.streamUrl;
    }
  }

  const combined = [...ytItems];
  const relevantDirect = rankSearchResults(audiusItems, q, MIN_FULL_TRACK_SECONDS, {
    allowYoutubeSearchOrder: false,
  });
  for (const dirItem of relevantDirect) {
    if (
      !combined.some(
        (c) =>
          c.id === dirItem.id ||
          (dirItem.streamUrl && c.streamUrl === dirItem.streamUrl) ||
          isStrictAudioMatch(c, dirItem)
      )
    ) {
      combined.push(dirItem);
    }
  }
  return combined.slice(0, limit);
}

function ensureYouTubeIframeApi() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(null);
  }
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (ytApiLoadPromise) return ytApiLoadPromise;

  ytApiLoadPromise = new Promise((resolve) => {
    const prevReady = window.onYouTubeIframeAPIReady;
    let resolved = false;
    const finish = () => {
      if (resolved) return;
      resolved = true;
      resolve(window.YT?.Player ? window.YT : null);
    };

    window.onYouTubeIframeAPIReady = () => {
      try {
        if (typeof prevReady === 'function') prevReady();
      } catch {
        // Ignore existing callback error
      }
      finish();
    };

    const existing = document.querySelector('script[data-yt-iframe-api="true"]');
    if (!existing) {
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.dataset.ytIframeApi = 'true';
      script.onerror = () => finish();
      document.head.appendChild(script);
    }

    setTimeout(() => {
      if (!resolved && window.YT?.Player) finish();
      else if (!resolved) finish();
    }, 9000);
  });

  return ytApiLoadPromise;
}

export function getMusicController() {
  return controllerSingleton || (typeof window !== 'undefined' ? window.__manifestudioMusic || null : null);
}

export function initMusicPlayer() {
  const existingGlobal = typeof window !== 'undefined' ? window.__manifestudioMusic || null : null;
  if (controllerSingleton || existingGlobal || typeof document === 'undefined') {
    return controllerSingleton || existingGlobal;
  }

  // Native HTML5 <audio> Background-Safe Engine & YouTube IFrame Engine shell
  // Do NOT set crossOrigin='anonymous' on <audio> so redirected streams never fail CORS checks
  // Do NOT set audio.hidden=true (display:none) so mobile browsers never deprioritize background playback
  const audio = new Audio();
  audio.id = 'music-audio-el';
  audio.className = 'music-bg-audio-el';
  audio.dataset.musicInternal = 'true';
  audio.controls = true;
  audio.tabIndex = -1;
  audio.preload = 'auto';
  audio.setAttribute('playsinline', '');
  audio.setAttribute('webkit-playsinline', '');
  audio.setAttribute('aria-hidden', 'true');
  document.body.appendChild(audio);

  const ytShell = document.createElement('div');
  ytShell.id = 'yt-music-engine-shell';
  ytShell.className = 'yt-music-engine-shell';
  ytShell.setAttribute('aria-hidden', 'true');
  const ytTarget = document.createElement('div');
  ytTarget.id = 'yt-music-iframe-target';
  ytShell.appendChild(ytTarget);
  document.body.appendChild(ytShell);

  const root = document.createElement('div');
  root.id = 'music-widget-root';
  root.className = 'music-widget-root';
  document.body.appendChild(root);

  const initialSession = readMusicSession();
  let musicLibrary = readSavedMusicLibrary();
  SEED_VIRAL_INDO_TRACKS.forEach(hydrateTrackStreamFromCache);
  musicLibrary.watchLater.forEach(hydrateTrackStreamFromCache);
  musicLibrary.playlists.forEach((pl) => {
    if (Array.isArray(pl.tracks)) pl.tracks.forEach(hydrateTrackStreamFromCache);
  });
  const initialDailyTracks = readDailyChartCache(getLocalDateKey()) || [];
  let tracks = buildDailyFreshTrackPool({
    liveTracks: initialDailyTracks,
    seedTracks: SEED_VIRAL_INDO_TRACKS,
    dateKey: getLocalDateKey(),
    maxTracks: 60,
  });
  let poolLoaded = false;
  let poolPromise = null;
  let activeCategory = 'trending-live';
  let activeAudioSourceUrl = '';
  let hlsInstance = null;
  let mseState = null;
  const mseBypassUrls = new Set();
  let liveCategories = MUSIC_PRESET_CATEGORIES.map((c) => ({ ...c }));
  let liveTrendChips = [];
  let trendUpdatedAt = 0;
  let isSyncingTrends = false;
  let activeQueueMode = 'catalog'; // 'catalog' | 'watch-later' | 'playlist'
  let activeQueuePlaylistId = '';
  const restoredLibraryTracks = [
    ...musicLibrary.watchLater,
    ...musicLibrary.playlists.flatMap((pl) => pl.tracks || []),
  ];
  const restoredPoolMatch =
    (initialSession.lastTrackId &&
      [...SEED_VIRAL_INDO_TRACKS, ...restoredLibraryTracks].find(
        (t) => t.id === initialSession.lastTrackId || t.videoId === initialSession.lastTrackId
      )) ||
    null;
  let currentTrack = restoredPoolMatch
    ? {
        ...restoredPoolMatch,
        streamUrl: initialSession.lastTrack?.streamUrl || restoredPoolMatch.streamUrl || '',
      }
    : initialSession.lastTrack || null;
  if (currentTrack) hydrateTrackStreamFromCache(currentTrack);
  let trackSelectionSource = currentTrack && initialSession.trackSelectionSource === 'user' ? 'user' : 'auto';
  let isPlaying = false;
  let isLoading = false;
  let isOpen = false;
  let fabDismissed = (() => {
    try {
      return localStorage.getItem(MUSIC_FAB_HIDDEN_KEY) === '1';
    } catch {
      return false;
    }
  })();
  let miniPlaylistPickerOpen = false;
  let miniPlaylistFeedback = '';
  const initialSiteCfg =
    typeof window !== 'undefined' && window.__manifestudioMusicSiteConfig
      ? window.__manifestudioMusicSiteConfig
      : null;
  let siteConfigResolved = initialSiteCfg ? Boolean(initialSiteCfg.resolved) : true;
  let siteAutoPlayOnInteraction = resolveSiteMusicAutoPlayPolicy(initialSiteCfg);
  let explicitPaused = Boolean(initialSession.explicitPaused);
  let autoClickPlayEnabled = readSavedAutoClickPlay(siteAutoPlayOnInteraction);
  let shuffleEnabled = readSavedShuffle();
  let repeatMode = readSavedRepeat();
  let volume = readSavedVolume();
  let isMuted = false;
  let customPos = readSavedPos();
  let searchQuery = '';
  let searchResults = [];
  let isSearching = false;
  let searchFeedback = '';
  let loadingPhase = 'idle';
  let loadingProgress = 0;
  let loadingLabel = '';
  let loadingTicker = null;
  let isSeeking = false;
  let isSwitchingSource = false;
  let isSilentHold = false;
  let audioElUnlocked = false;
  let isUnlockingAudio = false;
  let suppressNextFabClick = false;
  let playbackEpoch = 0;
  let ytBufferShowTimer = null;
  let lastYtAutoResumeAt = 0;
  let ytAutoResumeCount = 0;
  let lastError = '';
  let consecutiveErrors = 0;
  let currentTime = Number(initialSession.currentTime) || 0;
  let currentTimeUpdatedAtMs = Date.now();
  let duration = currentTrack?.duration || 0;
  let pendingSeekSeconds = 0;
  let pendingYtSeekSeconds = 0;
  let lastGoodTrackId = currentTrack?.id || '';
  let lastGoodPositionSec = Math.max(0, Number(initialSession.currentTime) || 0);
  let lastSessionSaveAt = 0;
  let pendingPlayTrack = null;
  let pendingPlayStartSeconds = 0;
  let activeEngine = 'audio-el';
  let requestSerial = 0;
  let backgroundHandoffInFlight = false;
  let pausedDueToBackgroundWait = false;
  let backgroundAttemptDoneForTrackId = '';
  let hiddenTransitionAt = 0;
  let lastLifecycleEventAtMs = 0;
  let switchSourceReleaseTimer = null;
  const audioFailureCountByTrackId = new Map();
  const lastAudioFailureAtByTrackId = new Map();
  const lastHandoffAttemptAtByTrackId = new Map();
  const audioRetryCountByTrackId = new Map();

  function clearSwitchingSourceSoon(delayMs = 350) {
    if (switchSourceReleaseTimer) {
      clearTimeout(switchSourceReleaseTimer);
      switchSourceReleaseTimer = null;
    }
    if (delayMs <= 0) {
      isSwitchingSource = false;
      return;
    }
    switchSourceReleaseTimer = setTimeout(() => {
      switchSourceReleaseTimer = null;
      isSwitchingSource = false;
    }, delayMs);
  }

  function recordAudioFailureForTrack(track, failedUrl = '', failedSource = '') {
    const tid = track?.id || '';
    const vid = track?.videoId || '';
    const now = Date.now();
    if (failedUrl) {
      failedStreamUrls.add(failedUrl);
    }
    if (
      String(failedSource || '').toLowerCase() === 'youtube-bridge' ||
      isYoutubeBridgeStreamUrl(failedUrl)
    ) {
      if (tid) failedBridgeYoutubeIds.add(tid);
      if (vid) failedBridgeYoutubeIds.add(vid);
      forgetWarmedBridgeId(tid, vid, failedUrl);
    }
    if (
      String(failedSource || '').toLowerCase() === 'youtube-edge' ||
      isYoutubeEdgeProxyStreamUrl(failedUrl)
    ) {
      if (tid) failedEdgeYoutubeIds.add(tid);
      if (vid) failedEdgeYoutubeIds.add(vid);
    }
    if (tid) {
      audioFailureCountByTrackId.set(tid, (audioFailureCountByTrackId.get(tid) || 0) + 1);
      lastAudioFailureAtByTrackId.set(tid, now);
      backgroundAttemptDoneForTrackId = tid;
    }
  }

  function resetTrackAudioGuards(track) {
    if (!track?.id) return;
    audioFailureCountByTrackId.delete(track.id);
    lastAudioFailureAtByTrackId.delete(track.id);
    lastHandoffAttemptAtByTrackId.delete(track.id);
    audioRetryCountByTrackId.delete(track.id);
  }

  function canHandoffCurrentTrack(reason = 'background') {
    const track = currentTrack;
    if (!track?.id) return false;
    const isHiddenNow = typeof document !== 'undefined' && Boolean(document.hidden);
    return shouldAllowAudioHandoff({
      trackId: track.id,
      handoffFailures: audioFailureCountByTrackId.get(track.id) || 0,
      lastHandoffAttemptAtMs: lastHandoffAttemptAtByTrackId.get(track.id) || 0,
      lastAudioFailAtMs: lastAudioFailureAtByTrackId.get(track.id) || 0,
      isHidden: isHiddenNow,
      isDesktopBrowser,
      activeEngine,
      backgroundHandoffInFlight,
      explicitPaused,
      reason,
      nowMs: Date.now(),
    });
  }

  let isPipOpen = false;
  let pipHeadsetMode = false;
  try {
    pipHeadsetMode = localStorage.getItem(MUSIC_HEADSET_MODE_KEY) === 'true';
  } catch {
    pipHeadsetMode = false;
  }
  let pipStatusMessage = '';
  let pipCanvas = null;
  let pipVideo = null;
  let pipArtImg = null;
  let pipArtLoadedSrc = '';
  const recentTrackIds = [];
  const playHistory = [];
  const blockedVideoIds = new Set();
  const subscribers = new Set();

  let ytPlayer = null;
  let ytReady = false;
  let timeTicker = null;
  let bgWatchdogTimer = null;
  let silentAudioCtx = null;
  let silentOscillator = null;
  let silentWavUrl = '';
  let lastAutoNextAt = 0;
  let lastFocusTransitionAt = 0;
  let autoResumeAttempts = 0;
  let stallRecoverTimer = null;
  const stallTracker = {
    trackId: '',
    prevTime: 0,
    prevBufEnd: 0,
    lastProgressAtMs: 0,
    attempts: 0,
  };
  let screenWakeLock = null;

  // Equalizer (Web Audio 5-band BiquadFilterNode chain)
  let eqState = normalizeEqState({ enabled: false, presetId: 'flat' });
  try {
    const savedEq = localStorage.getItem(MUSIC_EQ_STORAGE_KEY);
    if (savedEq) eqState = normalizeEqState(JSON.parse(savedEq));
  } catch {
    eqState = normalizeEqState({ enabled: false, presetId: 'flat' });
  }
  let eqAudioCtx = null;
  let eqSourceNode = null;
  let eqFilterNodes = [];

  // Lyrics & Video Preview user preferences (independently toggleable)
  let lyricsEnabled = false;
  let videoPreviewEnabled = false;
  try {
    lyricsEnabled = localStorage.getItem(MUSIC_LYRICS_ENABLED_KEY) === 'true';
    videoPreviewEnabled = localStorage.getItem(MUSIC_VIDEO_PREVIEW_KEY) === 'true';
  } catch {
    lyricsEnabled = false;
    videoPreviewEnabled = false;
  }
  const lyricsCache = new Map();
  let lyricsFetchSerial = 0;
  let lyricsState = {
    trackId: '',
    videoId: '',
    loading: false,
    ok: false,
    synced: false,
    source: 'none',
    sourceLabel: '',
    lines: [],
    plainText: '',
    error: '',
  };

  const isDesktopBrowser =
    typeof navigator !== 'undefined'
      ? !isMobileTouchPlatform(navigator.userAgent, navigator.platform, navigator.maxTouchPoints)
      : true;

  function getYtPlayerStateSafe() {
    if (!ytReady || !ytPlayer || typeof ytPlayer.getPlayerState !== 'function') return -1;
    try {
      const s = Number(ytPlayer.getPlayerState());
      return Number.isFinite(s) ? s : -1;
    } catch {
      return -1;
    }
  }

  audio.volume = volume;

  function beginLoadingProgress(phase, label, initialPct = 22) {
    if (loadingTicker) {
      clearInterval(loadingTicker);
      loadingTicker = null;
    }
    loadingPhase = phase;
    loadingLabel = label;
    loadingProgress = Math.max(10, Math.min(92, initialPct));
    loadingTicker = setInterval(() => {
      if (!isSearching && !isLoading && !isSyncingTrends) {
        clearInterval(loadingTicker);
        loadingTicker = null;
        return;
      }
      if (loadingProgress < 90) {
        const step = loadingProgress < 55 ? 9 : loadingProgress < 78 ? 5 : 2;
        loadingProgress = Math.min(92, loadingProgress + step);
        notifySubscribers('progress');
        renderLoadingMiniIndicator();
      }
    }, 340);
  }

  function advanceLoadingProgress(pct, label = '') {
    loadingProgress = Math.max(loadingProgress, Math.min(96, pct));
    if (label) loadingLabel = label;
    notifySubscribers('progress');
    renderLoadingMiniIndicator();
  }

  function finishLoadingProgress() {
    if (loadingTicker) {
      clearInterval(loadingTicker);
      loadingTicker = null;
    }
    loadingPhase = 'idle';
    loadingProgress = 0;
    loadingLabel = '';
  }

  function renderLoadingMiniIndicator() {
    const strip = root.querySelector('#music-mini-loader-strip');
    if (!strip) return;
    const meta = getLoadingProgressMeta({
      isSearching,
      isLoading,
      isSyncingTrends,
      phase: loadingPhase,
      label: loadingLabel,
      progress: loadingProgress,
    });
    if (!meta.active) {
      strip.hidden = true;
      return;
    }
    strip.hidden = false;
    const lbl = strip.querySelector('.ytm-mini-loader-label');
    const pctEl = strip.querySelector('.ytm-mini-loader-pct');
    const fill = strip.querySelector('.ytm-mini-loader-fill');
    if (lbl) lbl.textContent = meta.label;
    if (pctEl) pctEl.textContent = `${meta.percent}%`;
    if (fill) fill.style.width = `${meta.percent}%`;
  }

  function getSilentHoldWavUrl() {
    if (silentWavUrl) return silentWavUrl;
    try {
      // Build a 10-second 8kHz mono 8-bit PCM WAV with sub-perceptual 40Hz micro-dither (+/-1 PCM step ~ -42 dBFS)
      // Inaudible to human ears, yet satisfies Android/iOS OS audibility checks to preserve lock-screen background audio focus.
      const sampleRate = 8000;
      const numSamples = 80000;
      const buffer = new ArrayBuffer(44 + numSamples);
      const view = new DataView(buffer);
      const writeStr = (offset, s) => {
        for (let i = 0; i < s.length; i += 1) view.setUint8(offset + i, s.charCodeAt(i));
      };
      writeStr(0, 'RIFF');
      view.setUint32(4, 36 + numSamples, true);
      writeStr(8, 'WAVE');
      writeStr(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate, true);
      view.setUint16(32, 1, true);
      view.setUint16(34, 8, true);
      writeStr(36, 'data');
      view.setUint32(40, numSamples, true);
      const pcm = new Uint8Array(buffer, 44);
      for (let i = 0; i < numSamples; i += 1) {
        pcm[i] = getSilentHoldPcmSample(i, sampleRate);
      }
      silentWavUrl = URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
      return silentWavUrl;
    } catch {
      return 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
    }
  }

  function isSilentHoldAudioSource() {
    if (isSilentHold) return true;
    if (!silentWavUrl) return false;
    return audio.src === silentWavUrl || audio.currentSrc === silentWavUrl;
  }

  function saveEqState() {
    try {
      localStorage.setItem(MUSIC_EQ_STORAGE_KEY, JSON.stringify(eqState));
    } catch {
      // Ignore storage quota
    }
  }

  function applyEqGainsToNodes() {
    if (!eqFilterNodes || eqFilterNodes.length !== EQ_BANDS.length) return;
    const isActive = Boolean(eqState.enabled);
    for (let i = 0; i < EQ_BANDS.length; i += 1) {
      const targetGain = isActive ? clampEqGainDb(eqState.gains[i]) : 0;
      try {
        eqFilterNodes[i].gain.value = targetGain;
      } catch {
        // Ignore AudioParam error
      }
    }
  }

  function ensureEqGraphAttached() {
    if (typeof window === 'undefined') return false;
    if (eqSourceNode && eqAudioCtx) {
      if (eqAudioCtx.state === 'suspended') {
        eqAudioCtx.resume().catch(() => {});
      }
      applyEqGainsToNodes();
      return true;
    }
    if (!eqState.enabled) return false;
    if (activeEngine !== 'audio-el') return false;
    const currentSrc = activeAudioSourceUrl || audio.currentSrc || audio.src || '';
    if (!isCorsSafeForWebAudioEq(currentSrc, window.location?.origin || '')) {
      return false;
    }
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return false;
      eqAudioCtx = new AudioCtx();
      eqSourceNode = eqAudioCtx.createMediaElementSource(audio);
      eqFilterNodes = EQ_BANDS.map((band) => {
        const f = eqAudioCtx.createBiquadFilter();
        f.type = band.type;
        f.frequency.value = band.freq;
        f.Q.value = band.q || 1.0;
        f.gain.value = 0;
        return f;
      });
      let prev = eqSourceNode;
      for (const node of eqFilterNodes) {
        prev.connect(node);
        prev = node;
      }
      prev.connect(eqAudioCtx.destination);
      if (eqAudioCtx.state === 'suspended') {
        eqAudioCtx.resume().catch(() => {});
      }
      applyEqGainsToNodes();
      return true;
    } catch {
      return false;
    }
  }

  function getEqSupportedForCurrentSource() {
    if (activeEngine !== 'audio-el') return false;
    const src = activeAudioSourceUrl || audio.currentSrc || audio.src || '';
    if (!src) return true; // Ready once an audio stream attaches
    return isCorsSafeForWebAudioEq(src, typeof window !== 'undefined' ? window.location?.origin || '' : '');
  }

  async function acquireWakeLockIfPossible() {
    try {
      if (typeof navigator === 'undefined' || !navigator.wakeLock || typeof document === 'undefined' || document.hidden) return;
      if (screenWakeLock && !screenWakeLock.released) return;
      screenWakeLock = await navigator.wakeLock.request('screen');
      screenWakeLock.addEventListener?.('release', () => {
        screenWakeLock = null;
      });
    } catch {
      // Optional API; fail silently when unsupported or denied
    }
  }

  function releaseWakeLock() {
    try {
      if (screenWakeLock && !screenWakeLock.released) {
        screenWakeLock.release().catch(() => {});
      }
    } catch {
      // Ignore
    }
    screenWakeLock = null;
  }

  async function fetchLyricsForTrack(track, { force = false } = {}) {
    if (!track || (!track.videoId && !track.title)) return;
    const cacheKey = track.videoId || `${track.title}::${track.artist}`;
    if (!force && lyricsCache.has(cacheKey)) {
      lyricsState = { ...lyricsCache.get(cacheKey), trackId: track.id, videoId: track.videoId || '', loading: false };
      notifySubscribers('lyrics');
      return;
    }
    const mySerial = ++lyricsFetchSerial;
    lyricsState = {
      trackId: track.id,
      videoId: track.videoId || '',
      loading: true,
      ok: false,
      synced: false,
      source: 'none',
      sourceLabel: 'Mengambil lirik real-time...',
      lines: [],
      plainText: '',
      error: '',
    };
    notifySubscribers('lyrics');
    try {
      const params = new URLSearchParams({ action: 'lyrics' });
      if (track.videoId) params.set('videoId', track.videoId);
      if (track.title) params.set('title', String(track.title).slice(0, 140));
      if (track.artist) params.set('artist', String(track.artist).slice(0, 90));
      if (Number(track.duration) > 0) params.set('duration', String(Math.round(Number(track.duration))));
      const json = await fetchJsonTimeout(`${YT_MUSIC_API_BASE}?${params.toString()}`, 8500);
      if (mySerial !== lyricsFetchSerial) return;
      const result = {
        trackId: track.id,
        videoId: track.videoId || '',
        loading: false,
        ok: Boolean(json?.ok && Array.isArray(json?.lines) && json.lines.length > 0),
        synced: Boolean(json?.synced),
        source: String(json?.source || 'none'),
        sourceLabel: String(json?.sourceLabel || (json?.ok ? 'YouTube Music' : 'Lirik belum tersedia')),
        lines: Array.isArray(json?.lines) ? json.lines : [],
        plainText: String(json?.plainText || ''),
        error: json?.ok ? '' : 'Lirik resmi belum tersedia untuk lagu ini.',
      };
      lyricsCache.set(cacheKey, result);
      lyricsState = result;
      notifySubscribers('lyrics');
    } catch {
      if (mySerial !== lyricsFetchSerial) return;
      lyricsState = {
        trackId: track.id,
        videoId: track.videoId || '',
        loading: false,
        ok: false,
        synced: false,
        source: 'none',
        sourceLabel: 'Gagal memuat lirik',
        lines: [],
        plainText: '',
        error: 'Koneksi lirik sedang sibuk. Coba muat ulang.',
      };
      notifySubscribers('lyrics');
    }
  }

  function configureAudioCors(url) {
    if (
      needsCorsAnonymousAudio(url) ||
      (eqState.enabled && isCorsSafeForWebAudioEq(url, typeof window !== 'undefined' ? window.location?.origin || '' : ''))
    ) {
      audio.crossOrigin = 'anonymous';
    } else if (!eqSourceNode) {
      audio.removeAttribute('crossorigin');
    }
  }

  function isIosSafariClient() {
    if (typeof navigator === 'undefined') return false;
    const ua = String(navigator.userAgent || '');
    const platform = String(navigator.platform || '');
    const isIos = /iPad|iPhone|iPod/i.test(ua) || (platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
    return isIos;
  }

  function canUseMseMp4Audio(codec = 'audio/mp4; codecs="mp4a.40.2"') {
    try {
      return Boolean(
        typeof window !== 'undefined' &&
          window.MediaSource &&
          typeof window.MediaSource.isTypeSupported === 'function' &&
          window.MediaSource.isTypeSupported(codec)
      );
    } catch {
      return false;
    }
  }

  function getBufferedEndForTime(el, timeSec) {
    try {
      const buf = el?.buffered;
      if (!buf || !buf.length) return 0;
      const t = Math.max(0, Number(timeSec) || 0);
      for (let i = 0; i < buf.length; i += 1) {
        const start = buf.start(i);
        const end = buf.end(i);
        if (t >= start - 0.5 && t <= end + 0.5) {
          return end;
        }
      }
    } catch {
      // Ignore buffered read errors
    }
    return 0;
  }

  function getBufferedAheadSec(el) {
    const cur = Number.isFinite(el?.currentTime) ? el.currentTime : 0;
    const end = getBufferedEndForTime(el, cur);
    return end > cur ? end - cur : 0;
  }

  function isTimeBufferedInAudio(el, targetSec) {
    try {
      const buf = el?.buffered;
      if (!buf || !buf.length) return false;
      const t = Math.max(0, Number(targetSec) || 0);
      for (let i = 0; i < buf.length; i += 1) {
        if (t >= buf.start(i) && t <= buf.end(i) - 0.5) {
          return true;
        }
      }
    } catch {
      // Ignore
    }
    return false;
  }

  function destroyChunkedMse() {
    if (!mseState) return;
    const st = mseState;
    mseState = null;
    st.destroyed = true;
    if (st.startupWatchdogTimer) {
      clearTimeout(st.startupWatchdogTimer);
      st.startupWatchdogTimer = null;
    }
    if (st.pumpTimer) {
      clearInterval(st.pumpTimer);
      st.pumpTimer = null;
    }
    if (st.abortController) {
      try {
        st.abortController.abort();
      } catch {
        // Ignore abort error
      }
      st.abortController = null;
    }
    if (st.seekingHandler) {
      try {
        audio.removeEventListener('seeking', st.seekingHandler);
      } catch {
        // Ignore
      }
      st.seekingHandler = null;
    }
    if (st.sourceBuffer && st.mediaSource && st.mediaSource.readyState === 'open') {
      try {
        if (st.sourceBuffer.updating) st.sourceBuffer.abort();
      } catch {
        // Ignore
      }
    }
    if (st.objectUrl) {
      try {
        URL.revokeObjectURL(st.objectUrl);
      } catch {
        // Ignore revoke error
      }
      st.objectUrl = '';
    }
  }

  function destroyHlsInstance() {
    destroyChunkedMse();
    if (!hlsInstance) return;
    try {
      hlsInstance.destroy();
    } catch {
      // Ignore HLS destroy errors
    }
    hlsInstance = null;
  }

  function startMountedNativePlayback(cleanUrl, { startSeek = 0 } = {}) {
    if (explicitPaused || activeEngine !== 'audio-el' || activeAudioSourceUrl !== cleanUrl) return;
    if (startSeek > 1) {
      pendingSeekSeconds = startSeek;
    }
    if (!audio.paused && audio.readyState >= 2) return;
    audio
      .play()
      .then(() => {
        clearSwitchingSourceSoon(250);
        if (activeAudioSourceUrl !== cleanUrl || explicitPaused) return;
        applyPendingAudioSeek();
        const isTrulyPlaying = audio.readyState >= 3 || (audio.currentTime || 0) >= 0.25;
        isPlaying = true;
        if (isTrulyPlaying) {
          isLoading = false;
          finishLoadingProgress();
          try {
            if (ytReady && ytPlayer?.pauseVideo) ytPlayer.pauseVideo();
          } catch {
            // Ignore YT pause error
          }
        }
        lastError = '';
        consecutiveErrors = 0;
        startTimeTicker();
        syncMediaPositionState();
        renderWidget();
        notifySubscribers(isTrulyPlaying ? 'play' : 'loading');
        if (isTrulyPlaying) {
          scheduleStreamPrewarm(600);
        }
      })
      .catch((err) => {
        clearSwitchingSourceSoon(0);
        if (err?.name === 'AbortError') return;
        if (err?.name === 'NotAllowedError') {
          isPlaying = false;
          isLoading = false;
          finishLoadingProgress();
          stopSilentHoldAndSyncPaused({ pauseYt: false });
          renderWidget();
          notifySubscribers('pause');
        }
      });
  }

  /**
   * Chunked ISO BMFF (`sidx`-indexed) MSE streamer for YouTube Bridge MP4/AAC tracks.
   * Bypasses GoogleVideo's open-ended `Range: bytes=0-` throttling (~2.7 KB/s -> ~1.6-2.4 MB/s)
   * with exact moof/mdat fragment-aligned 2 MB / 4 MB Range fetches, generous 180s lookahead,
   * automatic played-buffer eviction for low RAM on 1h-3h tracks, instant seek via `sidx`,
   * and per-chunk retry with seamless fallback to native `<audio src>` if needed.
   */
  function attachChunkedMseSource(cleanUrl, { startSeconds = 0 } = {}) {
    const MSE_STARTUP_BYTES = 384 * 1024;
    const MSE_FIRST_BATCH_BYTES = 512 * 1024;
    const MSE_BATCH_BYTES = 2 * 1024 * 1024;
    const MSE_BUFFER_AHEAD_TARGET_SEC = 180;
    const MSE_EVICT_BEHIND_SEC = 90;
    const MSE_EVICT_TRIGGER_TIME_SEC = 120;
    const MSE_MAX_CHUNKS_PER_RETRY = 3;

    const mediaSource = new window.MediaSource();
    const objectUrl = URL.createObjectURL(mediaSource);
    const state = {
      url: cleanUrl,
      mediaSource,
      objectUrl,
      sourceBuffer: null,
      abortController: null,
      sidx: null,
      nextSegIndex: 0,
      pumping: false,
      destroyed: false,
      ended: false,
      fallbackTriggered: false,
      pumpTimer: null,
      startupWatchdogTimer: null,
      startupBytesExtended: false,
      seekingHandler: null,
      startRequested: false,
      pendingStartSeekSec: Math.max(0, Number(startSeconds) || 0),
      lastSeekGen: 0,
      lastSeekSegIndex: -1,
      lastSeekAtMs: 0,
      totalFileBytes: 0,
      onSeek: null,
    };
    mseState = state;

    const clearStartupWatchdog = () => {
      if (state.startupWatchdogTimer) {
        clearTimeout(state.startupWatchdogTimer);
        state.startupWatchdogTimer = null;
      }
    };

    const armStartupWatchdog = (timeoutMs) => {
      clearStartupWatchdog();
      if (state.destroyed || state.startRequested || state.fallbackTriggered || !isYoutubeBridgeStreamUrl(cleanUrl)) {
        return;
      }
      state.startupWatchdogTimer = setTimeout(() => {
        state.startupWatchdogTimer = null;
        if (state.destroyed || state.startRequested || state.fallbackTriggered || activeAudioSourceUrl !== cleanUrl || explicitPaused) {
          return;
        }
        const track = currentTrack;
        const isHiddenNow = typeof document !== 'undefined' && Boolean(document.hidden);
        const resumeAt = Math.max(state.pendingStartSeekSec || 0, getResumeSecondsForTrack(track));
        if ((isDesktopBrowser || !isHiddenNow) && track?.videoId && !failedYtIframeVideoIds.has(track.videoId)) {
          state.fallbackTriggered = true;
          destroyChunkedMse();
          if (typeof console !== 'undefined' && console.debug) {
            console.debug('[music-mse] bridge cold-start timeout, switching immediately to YouTube Asli');
          }
          startYoutubePlaybackForTrack(track, resumeAt, { quietSwap: true });
          return;
        }
        if (isHiddenNow && track) {
          state.fallbackTriggered = true;
          destroyChunkedMse();
          recoverFromAudioPlaybackError(cleanUrl);
        }
      }, timeoutMs);
    };
    const initHidden = typeof document !== 'undefined' && Boolean(document.hidden);
    armStartupWatchdog(initHidden && !isDesktopBrowser ? 42000 : 7500);

    const handleFatalBridgeFailure = (err) => {
      if (state.destroyed || state.fallbackTriggered || activeAudioSourceUrl !== cleanUrl) return;
      state.fallbackTriggered = true;
      mseBypassUrls.add(cleanUrl);
      destroyChunkedMse();
      if (typeof console !== 'undefined' && console.debug) {
        console.debug('[music-mse] fatal bridge extract failure, switching source:', err?.bridgeErrorCode || err?.message);
      }
      recoverFromAudioPlaybackError(cleanUrl);
    };

    const fallbackToNative = (reason = 'mse-fallback') => {
      if (state.destroyed || state.fallbackTriggered || activeAudioSourceUrl !== cleanUrl) return;
      state.fallbackTriggered = true;
      mseBypassUrls.add(cleanUrl);
      const resumeAt = Math.max(
        state.pendingStartSeekSec || 0,
        Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
        getResumeSecondsForTrack(currentTrack)
      );
      destroyChunkedMse();
      if (reason && typeof console !== 'undefined' && console.debug) {
        console.debug('[music-mse] fallback to native audio:', reason);
      }
      configureAudioCors(cleanUrl);
      audio.src = cleanUrl;
      audio.muted = isMuted;
      audio.volume = isMuted ? 0 : volume;
      startMountedNativePlayback(cleanUrl, { startSeek: resumeAt });
    };

    const waitUpdateEnd = (sb) =>
      new Promise((resolve, reject) => {
        if (state.destroyed) {
          resolve(false);
          return;
        }
        if (!sb.updating) {
          resolve(true);
          return;
        }
        const onEnd = () => {
          sb.removeEventListener('updateend', onEnd);
          sb.removeEventListener('error', onErr);
          resolve(!state.destroyed);
        };
        const onErr = () => {
          sb.removeEventListener('updateend', onEnd);
          sb.removeEventListener('error', onErr);
          reject(new Error('sourcebuffer-error'));
        };
        sb.addEventListener('updateend', onEnd, { once: true });
        sb.addEventListener('error', onErr, { once: true });
      });

    const appendBytes = async (sb, chunkBytes) => {
      if (state.destroyed || state.mediaSource.readyState !== 'open') return false;
      await waitUpdateEnd(sb);
      if (state.destroyed || state.mediaSource.readyState !== 'open') return false;
      try {
        sb.appendBuffer(chunkBytes);
      } catch (err) {
        if (err?.name === 'QuotaExceededError') {
          await evictOldBuffer(sb, true);
          await waitUpdateEnd(sb);
          if (state.destroyed || state.mediaSource.readyState !== 'open') return false;
          sb.appendBuffer(chunkBytes);
        } else {
          throw err;
        }
      }
      return waitUpdateEnd(sb);
    };

    const evictOldBuffer = async (sb, aggressive = false) => {
      if (state.destroyed || state.mediaSource.readyState !== 'open' || sb.updating) return;
      const cur = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      const triggerAt = aggressive ? 30 : MSE_EVICT_TRIGGER_TIME_SEC;
      const keepBehind = aggressive ? 20 : MSE_EVICT_BEHIND_SEC;
      if (cur <= triggerAt) return;
      const removeEnd = cur - keepBehind;
      try {
        const buf = sb.buffered;
        if (buf.length > 0 && buf.start(0) < removeEnd - 5) {
          sb.remove(buf.start(0), removeEnd);
          await waitUpdateEnd(sb);
        }
      } catch {
        // Ignore eviction error
      }
    };

    const fetchRangeWithRetry = async (startByte, endByte, seekGen, { onProgress = null } = {}) => {
      const delays = [0, 450, 1100, 2400];
      const expectedBytes = Math.max(0, endByte - startByte + 1);
      let lastErr = null;
      for (let attempt = 0; attempt <= MSE_MAX_CHUNKS_PER_RETRY; attempt += 1) {
        if (state.destroyed || seekGen !== state.lastSeekGen) return null;
        if (delays[attempt] > 0) {
          await new Promise((r) => setTimeout(r, delays[attempt]));
          if (state.destroyed || seekGen !== state.lastSeekGen) return null;
        }
        const ac = new AbortController();
        state.abortController = ac;
        const reqTimer = setTimeout(() => ac.abort(), 30000);
        try {
          const res = await fetch(cleanUrl, {
            method: 'GET',
            mode: 'cors',
            credentials: 'omit',
            headers: { Range: `bytes=${startByte}-${endByte}` },
            signal: ac.signal,
          });
          if (state.destroyed || seekGen !== state.lastSeekGen) return null;
          if (!res.ok && res.status !== 206) {
            const err = new Error(`http-${res.status}`);
            err.httpStatus = res.status;
            // Don't waste retries on definitive 403/404/410 auth/expiry errors
            if (res.status === 403 || res.status === 404 || res.status === 410) {
              throw err;
            }
            if (res.status === 502 || res.status === 503 || res.status === 504) {
              const errCode = String(res.headers.get('X-Bridge-Error-Code') || '').trim();
              if (errCode || !state.startRequested) {
                err.fatalBridgeExtract = true;
                err.bridgeErrorCode = errCode || `http-${res.status}`;
                throw err;
              }
              try {
                const errBody = await res.clone().json();
                if (errBody?.retryable === false || errBody?.code) {
                  err.fatalBridgeExtract = true;
                  err.bridgeErrorCode = String(errBody.code || `http-${res.status}`);
                  throw err;
                }
              } catch (parseErr) {
                if (parseErr?.fatalBridgeExtract) throw parseErr;
              }
            }
            lastErr = err;
            continue;
          }
          const ct = String(res.headers.get('content-type') || '').toLowerCase();
          if (ct && !ct.includes('mp4') && !ct.includes('aac') && !ct.includes('octet-stream')) {
            const err = new Error(`unsupported-ct:${ct}`);
            err.nonMp4 = true;
            throw err;
          }
          const cr = String(res.headers.get('content-range') || '');
          const totalMatch = /\/(\d+)$/.exec(cr);
          if (totalMatch) {
            state.totalFileBytes = Number.parseInt(totalMatch[1], 10) || state.totalFileBytes;
          }
          if (onProgress && res.body && typeof res.body.getReader === 'function') {
            const contentLen = Number.parseInt(res.headers.get('content-length') || '0', 10) || expectedBytes;
            const reader = res.body.getReader();
            const chunks = [];
            let received = 0;
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (state.destroyed || seekGen !== state.lastSeekGen) {
                try {
                  reader.cancel();
                } catch {
                  // Ignore cancel error
                }
                return null;
              }
              if (value && value.byteLength > 0) {
                chunks.push(value);
                received += value.byteLength;
                onProgress(received, contentLen);
              }
            }
            const merged = new Uint8Array(received);
            let offset = 0;
            for (const c of chunks) {
              merged.set(c, offset);
              offset += c.byteLength;
            }
            return merged;
          }
          const ab = await res.arrayBuffer();
          if (state.destroyed || seekGen !== state.lastSeekGen) return null;
          return new Uint8Array(ab);
        } catch (err) {
          if (state.destroyed || seekGen !== state.lastSeekGen) return null;
          if (
            err?.nonMp4 ||
            err?.fatalBridgeExtract ||
            err?.httpStatus === 403 ||
            err?.httpStatus === 404 ||
            err?.httpStatus === 410
          ) {
            throw err;
          }
          lastErr = err;
        } finally {
          clearTimeout(reqTimer);
          if (state.abortController === ac) state.abortController = null;
        }
      }
      throw lastErr || new Error('range-fetch-failed');
    };

    const ensureInitialPlayback = () => {
      if (state.startRequested || state.destroyed || activeAudioSourceUrl !== cleanUrl) return;
      state.startRequested = true;
      clearStartupWatchdog();
      startMountedNativePlayback(cleanUrl, { startSeek: state.pendingStartSeekSec });
      state.pendingStartSeekSec = 0;
    };

    const pumpNextBatches = async ({ isFirstAfterSeek = false } = {}) => {
      if (state.destroyed || state.pumping || state.ended || !state.sourceBuffer || !state.sidx) return;
      if (state.mediaSource.readyState !== 'open') return;
      const seekGen = state.lastSeekGen;
      state.pumping = true;
      try {
        await evictOldBuffer(state.sourceBuffer, false);
        let firstPass = isFirstAfterSeek;
        while (!state.destroyed && !state.ended && seekGen === state.lastSeekGen) {
          const segments = state.sidx.segments;
          if (state.nextSegIndex >= segments.length) {
            if (state.mediaSource.readyState === 'open') {
              await waitUpdateEnd(state.sourceBuffer);
              if (!state.destroyed && state.mediaSource.readyState === 'open' && !state.sourceBuffer.updating) {
                try {
                  state.mediaSource.endOfStream();
                } catch {
                  // Ignore endOfStream race
                }
              }
            }
            state.ended = true;
            break;
          }
          const ahead = getBufferedAheadSec(audio);
          const nextSegStart = segments[state.nextSegIndex].startTimeSec;
          const playCur = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
          const distanceFromPlayhead = Math.max(0, nextSegStart - playCur);
          // Only stop pumping once we have >= 180s buffered ahead of current playback time
          if (!firstPass && (ahead >= MSE_BUFFER_AHEAD_TARGET_SEC || distanceFromPlayhead >= MSE_BUFFER_AHEAD_TARGET_SEC)) {
            break;
          }
          const targetBytes = firstPass ? MSE_FIRST_BATCH_BYTES : MSE_BATCH_BYTES;
          const batch = pickNextSidxBatch(segments, {
            startIndex: state.nextSegIndex,
            targetBytes,
            maxBytes: MSE_BATCH_BYTES + 2 * 1024 * 1024,
          });
          if (!batch) break;
          firstPass = false;
          const data = await fetchRangeWithRetry(batch.startByte, batch.endByte, seekGen);
          if (!data || state.destroyed || seekGen !== state.lastSeekGen) break;
          if (data.byteLength < batch.byteLength) {
            // Unexpected truncated body — retry via fallback rather than corrupting SourceBuffer
            throw new Error(`truncated-batch:${data.byteLength}<${batch.byteLength}`);
          }
          const ok = await appendBytes(state.sourceBuffer, data);
          if (!ok || state.destroyed || seekGen !== state.lastSeekGen) break;
          state.nextSegIndex = batch.endIndex + 1;
          ensureInitialPlayback();
          if (batch.isLast) {
            await waitUpdateEnd(state.sourceBuffer);
            if (!state.destroyed && state.mediaSource.readyState === 'open' && !state.sourceBuffer.updating) {
              try {
                state.mediaSource.endOfStream();
              } catch {
                // Ignore
              }
            }
            state.ended = true;
            break;
          }
        }
      } catch (err) {
        if (!state.destroyed && seekGen === state.lastSeekGen) {
          if (err?.fatalBridgeExtract) {
            handleFatalBridgeFailure(err);
          } else if (!state.startRequested || err?.nonMp4 || err?.httpStatus === 403 || err?.httpStatus === 410) {
            // If nothing has played yet or fatal auth/non-MP4 error, fall back to native <audio src>
            fallbackToNative(err?.message || 'pump-error');
          } else {
            // If already buffered ahead during mid-track blip, let playback continue and retry on next pump tick
            if (getBufferedAheadSec(audio) < 4) {
              fallbackToNative(err?.message || 'pump-dry-error');
            }
          }
        }
      } finally {
        state.pumping = false;
      }
    };

    const handleSeekTarget = (targetSec) => {
      if (state.destroyed || !state.sidx || !state.sourceBuffer) return;
      const safeTarget = Math.max(0, Math.min(state.sidx.totalDurationSec - 0.5, Number(targetSec) || 0));
      if (isTimeBufferedInAudio(audio, safeTarget)) {
        // Already in RAM buffer — zero network fetch needed!
        return;
      }
      const targetSegIdx = findSidxSegmentIndexForTime(state.sidx.segments, safeTarget);
      const nowMs = Date.now();
      // Avoid aborting & re-fetching the exact same seek batch when controller.seekToSeconds fires
      // right before the browser emits the native 'seeking' event.
      if (
        state.pumping &&
        state.lastSeekSegIndex === targetSegIdx &&
        nowMs - state.lastSeekAtMs < 1500
      ) {
        return;
      }
      state.lastSeekSegIndex = targetSegIdx;
      state.lastSeekAtMs = nowMs;
      state.lastSeekGen += 1;
      state.ended = false;
      if (state.abortController) {
        try {
          state.abortController.abort();
        } catch {
          // Ignore
        }
        state.abortController = null;
      }
      state.nextSegIndex = targetSegIdx;
      state.pumping = false;
      if (state.mediaSource.readyState === 'open' && state.sourceBuffer.updating) {
        try {
          state.sourceBuffer.abort();
        } catch {
          // Ignore
        }
      }
      pumpNextBatches({ isFirstAfterSeek: true });
    };
    state.onSeek = handleSeekTarget;

    state.seekingHandler = () => {
      if (state.destroyed || activeAudioSourceUrl !== cleanUrl || !state.sidx) return;
      handleSeekTarget(audio.currentTime);
    };
    audio.addEventListener('seeking', state.seekingHandler);

    mediaSource.addEventListener(
      'sourceopen',
      async () => {
        if (state.destroyed || activeAudioSourceUrl !== cleanUrl) return;
        const seekGen = state.lastSeekGen;
        try {
          const startAt = state.pendingStartSeekSec;
          const initialEndByte = startAt > 2 ? 65535 : MSE_STARTUP_BYTES - 1;
          let lastUiProgressAt = 0;
          const onStartupBytesProgress = (received, total) => {
            if (!state.startupBytesExtended && received >= 16 * 1024) {
              state.startupBytesExtended = true;
              const isHiddenProgress = typeof document !== 'undefined' && Boolean(document.hidden);
              armStartupWatchdog(isHiddenProgress && !isDesktopBrowser ? 25000 : 12000);
            }
            if (!isLoading || state.destroyed || seekGen !== state.lastSeekGen) return;
            const now = Date.now();
            if (received < total && now - lastUiProgressAt < 220) return;
            lastUiProgressAt = now;
            const recKb = Math.round(received / 1024);
            const totKb = Math.max(recKb, Math.round((total || initialEndByte + 1) / 1024));
            const pct = 42 + Math.min(50, Math.round((received / Math.max(1, total || initialEndByte + 1)) * 50));
            advanceLoadingProgress(pct, `Memuat audio awal (${recKb}/${totKb} KB)...`);
          };
          let leadBytes = await fetchRangeWithRetry(0, initialEndByte, seekGen, {
            onProgress: onStartupBytesProgress,
          });
          if (!leadBytes || state.destroyed || seekGen !== state.lastSeekGen) return;

          let parsed = parseIsoBmffInitAndSidx(leadBytes);
          if (parsed.status === 'need-more') {
            const needEnd = Math.min(2 * 1024 * 1024 - 1, Math.max(parsed.requiredBytes - 1, 262143));
            if (needEnd > leadBytes.byteLength - 1) {
              const moreBytes = await fetchRangeWithRetry(0, needEnd, seekGen, {
                onProgress: onStartupBytesProgress,
              });
              if (!moreBytes || state.destroyed || seekGen !== state.lastSeekGen) return;
              leadBytes = moreBytes;
              parsed = parseIsoBmffInitAndSidx(leadBytes);
            }
          }
          if (parsed.status !== 'ok' || !canUseMseMp4Audio(parsed.mimeCodec)) {
            fallbackToNative(parsed.status === 'ok' ? `unsupported-codec:${parsed.mimeCodec}` : parsed.reason || parsed.status);
            return;
          }

          state.sidx = parsed;
          const sb = mediaSource.addSourceBuffer(parsed.mimeCodec);
          sb.mode = 'segments';
          state.sourceBuffer = sb;

          if (parsed.totalDurationSec > 0 && Number.isFinite(parsed.totalDurationSec)) {
            try {
              mediaSource.duration = parsed.totalDurationSec;
            } catch {
              // Ignore duration assign error
            }
            if (!duration || duration < MIN_FULL_TRACK_SECONDS) {
              duration = parsed.totalDurationSec;
            }
            if (currentTrack && (!currentTrack.duration || currentTrack.duration < MIN_FULL_TRACK_SECONDS)) {
              currentTrack.duration = Math.round(parsed.totalDurationSec);
            }
          }

          // Append exact init segment (ftyp + moov + sidx)
          const initSlice = leadBytes.subarray(0, parsed.initEndByte + 1);
          const initOk = await appendBytes(sb, initSlice);
          if (!initOk || state.destroyed || seekGen !== state.lastSeekGen) return;

          if (startAt > 2) {
            // Resuming or seeking directly into a long track: jump straight to the target sidx segment!
            state.nextSegIndex = findSidxSegmentIndexForTime(parsed.segments, startAt);
            await pumpNextBatches({ isFirstAfterSeek: true });
          } else {
            // Starting at 0: append ALL complete moof/mdat fragments already inside the initial 2 MB burst!
            let appendedUpTo = -1;
            let lastCompleteEndByte = -1;
            for (const seg of parsed.segments) {
              if (seg.endByte < leadBytes.byteLength) {
                appendedUpTo = seg.index;
                lastCompleteEndByte = seg.endByte;
              } else {
                break;
              }
            }
            if (appendedUpTo >= 0 && lastCompleteEndByte >= parsed.dataStartByte) {
              const fragSlice = leadBytes.subarray(parsed.dataStartByte, lastCompleteEndByte + 1);
              const fragOk = await appendBytes(sb, fragSlice);
              if (!fragOk || state.destroyed || seekGen !== state.lastSeekGen) return;
              state.nextSegIndex = appendedUpTo + 1;
              ensureInitialPlayback();
              pumpNextBatches({ isFirstAfterSeek: true });
            } else {
              state.nextSegIndex = 0;
              await pumpNextBatches({ isFirstAfterSeek: true });
            }
          }

          // Keep buffer topped up to 180s ahead (3 minutes!) and evict played bytes behind playhead
          if (!state.destroyed && !state.pumpTimer) {
            state.pumpTimer = setInterval(() => {
              if (state.destroyed || state.ended || state.pumping || explicitPaused) return;
              if (activeAudioSourceUrl !== cleanUrl || activeEngine !== 'audio-el' || isSilentHold) return;
              pumpNextBatches({ isFirstAfterSeek: false });
            }, 2000);
          }
        } catch (err) {
          if (!state.destroyed && seekGen === state.lastSeekGen) {
            if (err?.fatalBridgeExtract) {
              handleFatalBridgeFailure(err);
            } else {
              fallbackToNative(err?.message || 'sourceopen-error');
            }
          }
        }
      },
      { once: true }
    );

    audio.removeAttribute('crossorigin');
    audio.src = objectUrl;
    return 'mse-loading';
  }

  function attachAudioStreamSource(targetUrl, { forceReload = false, startSeconds = 0 } = {}) {
    const cleanUrl = String(targetUrl || '').trim();
    if (!cleanUrl) return 'empty';
    const sameActive = !forceReload && activeAudioSourceUrl === cleanUrl && !audio.error && audio.readyState >= 1;
    if (sameActive) return 'ready';

    destroyHlsInstance();
    activeAudioSourceUrl = cleanUrl;
    audio.loop = false;

    if (
      shouldUseChunkedMseStream({
        streamUrl: cleanUrl,
        canPlayMseMp4: canUseMseMp4Audio(),
        isIosSafari: isIosSafariClient(),
        bypassed: mseBypassUrls.has(cleanUrl),
      })
    ) {
      return attachChunkedMseSource(cleanUrl, { startSeconds });
    }

    configureAudioCors(cleanUrl);

    if (isHlsAudioStreamUrl(cleanUrl)) {
      const canNativeHls = Boolean(
        audio.canPlayType('application/vnd.apple.mpegurl') || audio.canPlayType('application/x-mpegURL')
      );
      if (canNativeHls) {
        audio.src = cleanUrl;
        return 'ready';
      }
      const startMountedHlsPlayback = () => {
        if (explicitPaused || activeEngine !== 'audio-el' || activeAudioSourceUrl !== cleanUrl) return;
        if (!audio.paused && audio.readyState >= 2) return;
        audio
          .play()
          .then(() => {
            if (activeAudioSourceUrl !== cleanUrl || explicitPaused) return;
            applyPendingAudioSeek();
            const isTrulyPlaying = audio.readyState >= 3 || (audio.currentTime || 0) >= 0.25;
            isPlaying = true;
            if (isTrulyPlaying) {
              isLoading = false;
              finishLoadingProgress();
              try {
                if (ytReady && ytPlayer?.pauseVideo) ytPlayer.pauseVideo();
              } catch {
                // Ignore YT pause error
              }
            }
            consecutiveErrors = 0;
            startTimeTicker();
            syncMediaPositionState();
            renderWidget();
            notifySubscribers(isTrulyPlaying ? 'play' : 'loading');
            if (isTrulyPlaying) {
              scheduleStreamPrewarm(600);
            }
          })
          .catch((err) => {
            if (err?.name === 'AbortError') return;
            if (err?.name === 'NotAllowedError') {
              isPlaying = false;
              isLoading = false;
              stopSilentHoldAndSyncPaused({ pauseYt: false });
              renderWidget();
              notifySubscribers('pause');
            }
          });
      };
      const mountHls = (HlsCtor) => {
        if (activeAudioSourceUrl !== cleanUrl) return;
        if (HlsCtor && typeof HlsCtor.isSupported === 'function' && HlsCtor.isSupported()) {
          destroyHlsInstance();
          let networkRetries = 0;
          let mediaRetries = 0;
          const hls = new HlsCtor({
            enableWorker: true,
            lowLatencyMode: false,
            startFragPrefetch: true,
            maxBufferLength: 180,
            maxMaxBufferLength: 360,
            backBufferLength: 30,
          });
          hlsInstance = hls;
          hls.on(HlsCtor.Events.MANIFEST_PARSED, () => {
            if (hlsInstance !== hls || activeAudioSourceUrl !== cleanUrl) return;
            startMountedHlsPlayback();
          });
          hls.on(HlsCtor.Events.ERROR, (_ev, data) => {
            if (!data?.fatal || hlsInstance !== hls) return;
            if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR && networkRetries < 3) {
              networkRetries += 1;
              try {
                hls.startLoad();
                return;
              } catch {
                // Fall through to fatal error
              }
            } else if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR && mediaRetries < 2) {
              mediaRetries += 1;
              try {
                hls.recoverMediaError();
                return;
              } catch {
                // Fall through to fatal error
              }
            }
            destroyHlsInstance();
            audio.dispatchEvent(new Event('error'));
          });
          hls.loadSource(cleanUrl);
          hls.attachMedia(audio);
          return;
        }
        // Last resort if MSE/hls.js is unavailable
        audio.src = cleanUrl;
      };

      if (typeof window !== 'undefined' && window.Hls) {
        mountHls(window.Hls);
        return 'ready';
      }
      ensureHlsJs().then((HlsCtor) => {
        if (activeAudioSourceUrl !== cleanUrl) return;
        mountHls(HlsCtor);
        // Only start directly when hls.js is unavailable (native fallback); hls.js starts cleanly on MANIFEST_PARSED
        if (!hlsInstance) {
          startMountedHlsPlayback();
        }
      });
      return 'hls-loading';
    }

    audio.src = cleanUrl;
    return 'ready';
  }

  function recordGoodPosition(track, sec, { force = false } = {}) {
    if (!track?.id) return;
    const val = Math.max(0, Number(sec) || 0);
    if (force || track.id !== lastGoodTrackId) {
      lastGoodTrackId = track.id;
      lastGoodPositionSec = val;
    } else if (val > 0.5) {
      lastGoodPositionSec = val;
    }
  }

  function getResumeSecondsForTrack(track = currentTrack) {
    if (!track?.id) return 0;
    const saved = readMusicSession();
    const sameSaved =
      saved.lastTrackId === track.id || (Boolean(track.videoId) && saved.lastTrack?.videoId === track.videoId);
    const sameGood = lastGoodTrackId === track.id;
    return computeSafeResumeSeconds({
      currentTime,
      sessionTime: sameSaved ? saved.currentTime : 0,
      lastGoodTime: sameGood ? lastGoodPositionSec : 0,
      sameTrack: true,
      duration: duration || track.duration || 0,
    });
  }

  function applyPendingAudioSeek() {
    if (isSilentHold || activeEngine !== 'audio-el' || pendingSeekSeconds <= 0.5) return;
    if (audio.readyState < 1) return;
    const dur =
      Number.isFinite(audio.duration) && audio.duration > 4
        ? audio.duration
        : duration || currentTrack?.duration || 0;
    const target = dur > 4 ? Math.min(pendingSeekSeconds, Math.max(0, dur - 1.5)) : pendingSeekSeconds;
    if (target <= 0.5) {
      pendingSeekSeconds = 0;
      return;
    }
    if (Math.abs((audio.currentTime || 0) - target) <= 2.5) {
      pendingSeekSeconds = 0;
      return;
    }
    try {
      audio.currentTime = target;
      currentTime = target;
      recordGoodPosition(currentTrack, target);
    } catch {
      // Retry when loadedmetadata/canplay/durationchange fires
    }
  }

  function ensureBackgroundAudioKeepAlive({ forceOscillator = false } = {}) {
    if (typeof window === 'undefined') return;
    try {
      if (typeof navigator !== 'undefined' && 'audioSession' in navigator && navigator.audioSession) {
        navigator.audioSession.type = 'playback';
      }
    } catch {
      // Ignore audioSession assignment error
    }
    // When native HTML5 <audio> is already actively playing a real music stream,
    // do NOT spin up a Web Audio oscillator (which can conflict with Android/iOS MediaSession focus).
    const playingRealNativeAudio =
      activeEngine === 'audio-el' && !isSilentHold && Boolean(audio.src || activeAudioSourceUrl) && !audio.paused;
    if (playingRealNativeAudio && !forceOscillator) {
      if (silentAudioCtx && silentAudioCtx.state === 'running') {
        silentAudioCtx.suspend().catch(() => {});
      }
      return;
    }
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!silentAudioCtx) {
        silentAudioCtx = new AudioCtx();
      }
      if (silentAudioCtx.state === 'suspended') {
        silentAudioCtx.resume().catch(() => {});
      }
      if (!silentOscillator && silentAudioCtx) {
        const osc = silentAudioCtx.createOscillator();
        const gain = silentAudioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.value = 30;
        gain.gain.value = 0.00008;
        osc.connect(gain);
        gain.connect(silentAudioCtx.destination);
        osc.start();
        silentOscillator = osc;
      }
    } catch {
      // Ignore AudioContext restriction
    }
  }

  function startSilentHoldForBackgroundTransition({ force = false } = {}) {
    if (explicitPaused) return;
    const holdUrl = getSilentHoldWavUrl();
    const hasActiveRealAudioStream =
      activeEngine === 'audio-el' &&
      !isSilentHold &&
      Boolean(audio.src || activeAudioSourceUrl) &&
      audio.src !== holdUrl &&
      !audio.paused &&
      !audio.error;
    if (
      !force &&
      !shouldKeepSilentHoldBridgeActive({
        activeEngine,
        isPlaying: isPlaying || true,
        isLoading: isLoading || true,
        explicitPaused,
        hasActiveRealAudioStream,
      })
    ) {
      return;
    }
    try {
      destroyHlsInstance();
      activeAudioSourceUrl = '';
      isSilentHold = true;
      audioElUnlocked = true;
      audio.removeAttribute('crossorigin');
      audio.loop = true;
      audio.muted = false;
      // Keep non-zero OS-audible volume (~0.08–0.18 with -42dBFS PCM dither -> -64dBFS effective)
      // so mobile Android/iOS MediaSession never drops background focus during fast resolve transitions
      audio.volume = isMuted ? 0 : Math.max(0.08, Math.min(0.18, volume));
      if (audio.src !== holdUrl) {
        audio.src = holdUrl;
      }
      if (audio.paused) {
        const p = audio.play();
        if (p && typeof p.catch === 'function') {
          p.catch((err) => {
            if (err?.name === 'AbortError') return;
            if (isSilentHold && (err?.name === 'NotAllowedError' || err?.name === 'NotSupportedError')) {
              isSilentHold = false;
              audioElUnlocked = false;
            }
          });
        }
      }
    } catch {
      isSilentHold = false;
      audioElUnlocked = false;
    }
  }

  function stopSilentHold({ clearSrc = false } = {}) {
    if (isSilentHold) {
      isSilentHold = false;
    }
    audio.loop = false;
    if (clearSrc && activeEngine !== 'audio-el') {
      try {
        destroyHlsInstance();
        activeAudioSourceUrl = '';
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      } catch {
        // Ignore clear errors
      }
    }
  }

  function stopSilentHoldAndSyncPaused({ pauseYt = true } = {}) {
    stopSilentHold({ clearSrc: activeEngine !== 'audio-el' || isSilentHold });
    if (activeEngine !== 'audio-el' && !audio.paused) {
      try {
        audio.pause();
      } catch {
        // Ignore audio pause error
      }
    }
    if (pauseYt && ytReady && ytPlayer?.pauseVideo) {
      try {
        ytPlayer.pauseVideo();
      } catch {
        // Ignore YT pause error
      }
    }
    stopTimeTicker();
    stopBackgroundWatchdog();
    if (silentAudioCtx && silentAudioCtx.state === 'running') {
      silentAudioCtx.suspend().catch(() => {});
    }
    syncMediaPositionState();
  }

  function pauseSilentHoldOnBackgroundFailure(reason = 'bg-unavailable') {
    const ytState = getYtPlayerStateSafe();
    if (isDesktopBrowser && activeEngine === 'yt-iframe' && (ytState === 1 || ytState === 3 || ytReady)) {
      stopSilentHold({ clearSrc: true });
      if (ytPlayer?.playVideo && ytState !== 1 && ytState !== 3 && !explicitPaused) {
        try {
          ytPlayer.playVideo();
        } catch {
          // Ignore
        }
      }
      isPlaying = true;
      isLoading = false;
      startTimeTicker();
      renderWidget();
      notifySubscribers('play');
      return;
    }
    if (currentTrack?.duration >= MIN_FULL_TRACK_SECONDS && duration < MIN_FULL_TRACK_SECONDS) {
      duration = Number(currentTrack.duration);
    }
    const rawResumeSec = getResumeSecondsForTrack(currentTrack);
    const resumeSec =
      isSilentHoldAudioSource() && rawResumeSec <= 12 && (currentTrack?.duration || 0) >= MIN_FULL_TRACK_SECONDS
        ? 0
        : rawResumeSec;
    currentTime = resumeSec;
    recordGoodPosition(currentTrack, resumeSec);
    if (currentTrack?.id) {
      backgroundAttemptDoneForTrackId = currentTrack.id;
    }
    pausedDueToBackgroundWait = true;
    isPlaying = false;
    isLoading = false;
    stopSilentHoldAndSyncPaused({ pauseYt: true });
    saveMusicSession({
      explicitPaused: false,
      wasPlaying: false,
      lastTrackId: currentTrack?.id || '',
      lastTrack: currentTrack,
      currentTime: resumeSec,
      trackSelectionSource,
    });
    lastError =
      reason === 'bg-timeout'
        ? 'Audio latar belakang lagu ini lambat merespons. Ketuk Putar untuk coba lagi atau buka di YT.'
        : 'Audio latar belakang lagu ini sedang dibatasi server. Ketuk Putar saat di layar utama.';
    renderWidget();
    notifySubscribers('pause');
  }

  function pushRecentId(id) {
    if (!id) return;
    const idx = recentTrackIds.indexOf(id);
    if (idx !== -1) recentTrackIds.splice(idx, 1);
    recentTrackIds.unshift(id);
    if (recentTrackIds.length > 10) recentTrackIds.length = 10;
  }

  function pushHistory(track) {
    if (!track || !track.id) return;
    if (playHistory[playHistory.length - 1]?.id !== track.id) {
      playHistory.push(track);
      if (playHistory.length > 30) playHistory.shift();
    }
  }

  function findTrackInAllPools(trackId) {
    if (!trackId) return null;
    const allPools = [
      ...searchResults,
      ...tracks,
      ...SEED_VIRAL_INDO_TRACKS,
      ...musicLibrary.watchLater,
      ...musicLibrary.playlists.flatMap((pl) => pl.tracks || []),
    ];
    return allPools.find((t) => t && (t.id === trackId || t.videoId === trackId)) || null;
  }

  function getActiveQueueList() {
    if (activeQueueMode === 'watch-later') {
      return musicLibrary.watchLater;
    }
    if (activeQueueMode === 'playlist' && activeQueuePlaylistId) {
      const pl = musicLibrary.playlists.find((p) => p.id === activeQueuePlaylistId);
      if (pl) return pl.tracks || [];
    }
    return searchResults.length > 0 ? searchResults : tracks;
  }

  function getSnapshot() {
    const activeList = getActiveQueueList();
    const queueIndex = currentTrack
      ? activeList.findIndex((t) => t.id === currentTrack.id)
      : -1;
    const progressMeta = getLoadingProgressMeta({
      isSearching,
      isLoading,
      isSyncingTrends,
      phase: loadingPhase,
      label: loadingLabel,
      progress: loadingProgress,
    });
    return {
      currentTrack,
      isPlaying,
      isLoading,
      explicitPaused,
      autoClickPlayEnabled,
      siteAutoPlayOnInteraction,
      shuffleEnabled,
      repeatMode,
      volume,
      isMuted,
      activeCategory,
      categories: liveCategories,
      liveTrendChips,
      trendUpdatedAt,
      isSyncingTrends,
      loadingPhase: progressMeta.phase,
      loadingProgress: progressMeta.percent,
      loadingLabel: progressMeta.label,
      activeQueueMode,
      activeQueuePlaylistId,
      tracks,
      searchQuery,
      searchResults,
      isSearching,
      searchFeedback,
      lastError,
      currentTime,
      currentTimeAtMs: currentTimeUpdatedAtMs,
      duration: duration || currentTrack?.duration || 0,
      queueIndex,
      queueTotal: activeList.length,
      activeEngine,
      isDesktopBrowser,
      isSilentHold: isSilentHoldAudioSource(),
      isWarmingBackgroundAudio: Boolean(bridgeWarmWaitTrackId && currentTrack?.id === bridgeWarmWaitTrackId),
      isPipOpen,
      pipHeadsetMode,
      pipStatusMessage,
      ytReady,
      canPrev: playHistory.length > 1 || activeList.length > 1,
      watchLater: musicLibrary.watchLater,
      playlists: musicLibrary.playlists,
      eqState: { ...eqState, gains: [...eqState.gains] },
      eqSupported: getEqSupportedForCurrentSource(),
      lyricsEnabled,
      videoPreviewEnabled,
      lyricsState,
      streamSource: currentTrack?.streamSource || '',
      matchedTitle: currentTrack?.matchedTitle || '',
      matchedArtist: currentTrack?.matchedArtist || '',
      verifiedMatch: currentTrack?.verifiedMatch !== false,
    };
  }

  function ensurePipVideoElement() {
    if (typeof document === 'undefined') return null;
    if (pipVideo && pipCanvas) return pipVideo;
    try {
      pipCanvas = document.createElement('canvas');
      pipCanvas.width = 480;
      pipCanvas.height = 270;
      pipVideo = document.createElement('video');
      pipVideo.id = 'ytm-pip-video';
      pipVideo.className = 'ytm-pip-video-hidden';
      pipVideo.dataset.musicInternal = 'true';
      pipVideo.muted = true;
      pipVideo.playsInline = true;
      pipVideo.setAttribute('playsinline', '');
      pipVideo.setAttribute('webkit-playsinline', '');
      pipVideo.setAttribute('aria-hidden', 'true');
      if ('autoPictureInPicture' in pipVideo) {
        pipVideo.autoPictureInPicture = !pipHeadsetMode;
      }
      document.body.appendChild(pipVideo);
      drawPipCanvasFrame();
      if (typeof pipCanvas.captureStream === 'function') {
        const stream = pipCanvas.captureStream(10);
        pipVideo.srcObject = stream;
      }
      pipVideo.addEventListener('leavepictureinpicture', () => {
        if (!pipHeadsetMode && isPipOpen) {
          // Keep floating web PiP card synchronized or close cleanly
          renderWidget();
          notifySubscribers('pip');
        }
      });
    } catch {
      // Ignore PiP canvas init error
    }
    return pipVideo;
  }

  function drawPipCanvasFrame() {
    if (!pipCanvas) return;
    try {
      const ctx = pipCanvas.getContext('2d');
      if (!ctx) return;
      const active = currentTrack || tracks[0] || SEED_VIRAL_INDO_TRACKS[0];
      const w = pipCanvas.width;
      const h = pipCanvas.height;
      const grad = ctx.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, '#0f172a');
      grad.addColorStop(0.55, '#1e1b4b');
      grad.addColorStop(1, '#31102f');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);

      const artUrl = active?.artwork || active?.artworkFallback || '';
      if (artUrl && pipArtLoadedSrc !== artUrl && typeof Image !== 'undefined') {
        pipArtLoadedSrc = artUrl;
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          pipArtImg = img;
        };
        img.src = artUrl;
      }
      if (pipArtImg && pipArtImg.complete && pipArtImg.naturalWidth > 0) {
        try {
          ctx.drawImage(pipArtImg, 24, 38, 150, 150);
        } catch {
          // Ignore cross-origin draw error
        }
      } else {
        ctx.fillStyle = '#ff0033';
        ctx.fillRect(24, 38, 150, 150);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 54px sans-serif';
        ctx.fillText('♪', 82, 132);
      }

      ctx.fillStyle = '#fda4af';
      ctx.font = 'bold 14px sans-serif';
      ctx.fillText('MANIFESTUDIO YT MUSIC • GAMBAR DALAM GAMBAR', 194, 58);

      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 22px sans-serif';
      const titleStr = String(active?.title || 'YT Music Viral Indonesia').slice(0, 26);
      ctx.fillText(titleStr, 194, 98);

      ctx.fillStyle = '#cbd5e1';
      ctx.font = '600 16px sans-serif';
      const artistStr = String(active?.artist || 'Artis Indonesia').slice(0, 30);
      ctx.fillText(artistStr, 194, 128);

      ctx.fillStyle = '#7dd3fc';
      ctx.font = 'bold 14px sans-serif';
      ctx.fillText('🎧 Klik Headset untuk sembunyikan PiP (musik tetap jalan)', 194, 168);

      const durSec = duration || active?.duration || 180;
      const curSec = Math.min(durSec, Math.max(0, currentTime || 0));
      const pct = durSec > 0 ? Math.min(1, curSec / durSec) : 0;
      ctx.fillStyle = 'rgba(255,255,255,0.16)';
      ctx.fillRect(24, 218, w - 48, 8);
      ctx.fillStyle = '#ff0033';
      ctx.fillRect(24, 218, Math.round((w - 48) * pct), 8);
    } catch {
      // Ignore canvas draw error
    }
  }

  function applyPipHeadsetTransition(action) {
    const nextState = resolvePipHeadsetStateTransition({
      isPipOpen,
      pipHeadsetMode,
      isPlaying: isPlaying || isLoading,
      action,
    });
    isPipOpen = nextState.isPipOpen;
    pipHeadsetMode = nextState.pipHeadsetMode;
    try {
      localStorage.setItem(MUSIC_HEADSET_MODE_KEY, String(pipHeadsetMode));
    } catch {
      // Ignore storage error
    }
    if (pipVideo && 'autoPictureInPicture' in pipVideo) {
      pipVideo.autoPictureInPicture = !pipHeadsetMode;
    }
    if (nextState.shouldExitNativePip && typeof document !== 'undefined' && document.pictureInPictureElement) {
      try {
        document.exitPictureInPicture?.().catch(() => {});
      } catch {
        // Ignore
      }
    }
    // CRITICAL mobile background stability: NEVER create/play a muted <video> element during
    // `auto-pip-background` (visibilitychange), as spawning a <video> interrupts native <audio> focus on Android/iOS!
    if (isPipOpen && !pipHeadsetMode && action === 'enter-pip') {
      const vid = ensurePipVideoElement();
      drawPipCanvasFrame();
      if (vid && typeof vid.requestPictureInPicture === 'function' && document.pictureInPictureEnabled) {
        vid
          .play()
          .then(() => vid.requestPictureInPicture?.())
          .catch(() => {});
      }
    }
    if (nextState.shouldKeepPlaying && !explicitPaused) {
      ensureBackgroundAudioKeepAlive();
      if (activeEngine === 'audio-el' && audio.paused && !audio.ended && audio.src && !isSwitchingSource) {
        audio.play().catch(() => {});
      }
    }
    pipStatusMessage = pipHeadsetMode
      ? '🎧 Mode Headset aktif: Gambar dalam Gambar disembunyikan & lagu tetap berputar.'
      : isPipOpen
      ? 'Gambar dalam Gambar (PiP) aktif.'
      : '';
    renderWidget();
    notifySubscribers('pip');
    return nextState;
  }

  function notifySubscribers(kind = 'state') {
    const snap = getSnapshot();
    for (const cb of subscribers) {
      try {
        cb(snap, kind);
      } catch {
        // Ignore subscriber error
      }
    }
    try {
      window.dispatchEvent(new CustomEvent('manifestudio:music-state', { detail: { kind, state: snap } }));
    } catch {
      // Ignore event error
    }
  }

  function syncMediaPositionState() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      if ('playbackState' in navigator.mediaSession) {
        navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
      }
      const dur = duration || currentTrack?.duration || 0;
      if (
        typeof navigator.mediaSession.setPositionState === 'function' &&
        Number.isFinite(dur) &&
        dur > 0
      ) {
        navigator.mediaSession.setPositionState({
          duration: Math.max(1, dur),
          playbackRate: 1,
          position: Math.min(Math.max(0, currentTime || 0), dur),
        });
      }
    } catch {
      // Ignore unsupported positionState values
    }
  }

  function startBackgroundWatchdog() {
    if (bgWatchdogTimer) return;
    bgWatchdogTimer = setInterval(() => {
      if (isSilentHold && (explicitPaused || (!isPlaying && !isLoading))) {
        stopSilentHoldAndSyncPaused({ pauseYt: false });
        return;
      }
      if (explicitPaused || (!isPlaying && !isLoading)) return;
      if (isSilentHold && audio.paused && !isSwitchingSource) {
        ensureBackgroundAudioKeepAlive();
        audio.play().catch(() => {});
      }
      if (activeEngine === 'yt-iframe') {
        const isHidden = typeof document !== 'undefined' && document.hidden;
        if (
          !isHidden &&
          currentTrack?.streamUrl &&
          !failedStreamUrls.has(currentTrack.streamUrl) &&
          !isTrackEdgePoisoned(currentTrack, currentTrack.streamUrl) &&
          !isTrackBridgePoisoned(currentTrack, currentTrack.streamUrl) &&
          (!isYoutubeBridgeStreamUrl(currentTrack.streamUrl) ||
            isBridgeWarmed(currentTrack.videoId || currentTrack.streamUrl)) &&
          canHandoffCurrentTrack('fg-watchdog-upgrade')
        ) {
          handoffToBackgroundSafeAudio('fg-watchdog-upgrade');
          return;
        }
        if (isHidden) {
          if (!hiddenTransitionAt) hiddenTransitionAt = Date.now();
          const ytState = getYtPlayerStateSafe();
          if (
            !isDesktopBrowser &&
            isSilentHold &&
            !bridgeWarmPollActive &&
            !backgroundHandoffInFlight &&
            ytState !== 1 &&
            ytState !== 3 &&
            Date.now() - hiddenTransitionAt > 20000
          ) {
            pauseSilentHoldOnBackgroundFailure('bg-timeout');
            return;
          }
          if (
            currentTrack &&
            !bridgeWarmPollActive &&
            backgroundAttemptDoneForTrackId !== currentTrack.id &&
            canHandoffCurrentTrack('bg-watchdog-upgrade')
          ) {
            handoffToBackgroundSafeAudio('bg-watchdog-upgrade');
          }
        }
        return;
      }
      if (activeEngine === 'audio-el' && !isSilentHoldAudioSource()) {
        const dur =
          Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration
            : duration || currentTrack?.duration || 0;
        if (audio.ended || (dur > 10 && audio.currentTime >= dur - 0.8)) {
          triggerSeamlessAutoNext('ended');
          return;
        }
        if (audio.paused && !audio.ended && audio.src && !isSwitchingSource) {
          ensureBackgroundAudioKeepAlive();
          applyPendingAudioSeek();
          audio.play().catch(() => {});
        }
        syncMediaPositionState();
      }
    }, 1200);
  }

  function stopBackgroundWatchdog() {
    if (bgWatchdogTimer) {
      clearInterval(bgWatchdogTimer);
      bgWatchdogTimer = null;
    }
  }

  function startTimeTicker() {
    startBackgroundWatchdog();
    if (timeTicker) return;
    timeTicker = setInterval(() => {
      if (!isPlaying && !isLoading) return;
      let cur = currentTime;
      let dur = duration || currentTrack?.duration || 0;
      if (activeEngine === 'audio-el') {
        if (isSilentHold || isSwitchingSource) return;
        const rawCur = Number.isFinite(audio.currentTime) ? audio.currentTime : cur;
        if (shouldIgnoreTimeUpdateDuringPendingSeek({ pendingSeekSeconds, reportedTime: rawCur })) {
          applyPendingAudioSeek();
          return;
        }
        if (hasPendingSeekSettled({ pendingSeekSeconds, reportedTime: rawCur })) {
          pendingSeekSeconds = 0;
        }
        // Protect against accidental 0 clobber while audio buffer reloads after background transition
        if (
          rawCur < 0.8 &&
          lastGoodTrackId === currentTrack?.id &&
          lastGoodPositionSec > 3 &&
          Date.now() - lastFocusTransitionAt < 5000
        ) {
          pendingSeekSeconds = lastGoodPositionSec;
          applyPendingAudioSeek();
          return;
        }
        cur = rawCur;
        if (Number.isFinite(audio.duration) && audio.duration > 0) dur = audio.duration;
      } else if (ytReady && ytPlayer) {
        try {
          const ytCur = ytPlayer.getCurrentTime?.();
          const ytDur = ytPlayer.getDuration?.();
          if (pendingYtSeekSeconds > 1.5) {
            if (Number.isFinite(ytCur) && Math.abs(ytCur - pendingYtSeekSeconds) <= 3) {
              pendingYtSeekSeconds = 0;
              cur = ytCur;
            } else {
              return;
            }
          } else if (Number.isFinite(ytCur)) {
            // Never overwrite valid saved progress with 0 if iframe paused/reset during focus transition
            if (ytCur < 0.8 && lastGoodTrackId === currentTrack?.id && lastGoodPositionSec > 2.5) {
              return;
            }
            if (ytCur >= 0) cur = ytCur;
          }
          if (Number.isFinite(ytDur) && ytDur > 0) dur = ytDur;
        } catch {
          // Ignore YT read error
        }
      }
      if (Math.abs(cur - currentTime) >= 0.15 || Math.abs(dur - duration) >= 1) {
        const nowTick = Date.now();
        currentTime = cur;
        currentTimeUpdatedAtMs = nowTick;
        duration = dur;
        recordGoodPosition(currentTrack, cur);
        if (nowTick - lastSessionSaveAt >= 2500) {
          lastSessionSaveAt = nowTick;
          saveMusicSession({
            explicitPaused,
            wasPlaying: isPlaying,
            lastTrackId: currentTrack?.id || '',
            lastTrack: currentTrack,
            currentTime,
          });
        }
        syncMediaPositionState();
        syncPopoverProgressDom();
        notifySubscribers('time');
      }
    }, 180);
  }

  function stopTimeTicker() {
    if (timeTicker) {
      clearInterval(timeTicker);
      timeTicker = null;
    }
    if (explicitPaused || (!isPlaying && !isLoading)) {
      stopBackgroundWatchdog();
    }
  }

  function syncMediaSession(track) {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !track) return;
    try {
      const artUrl = track.artwork || track.artworkFallback || '';
      const artwork = artUrl
        ? [
            { src: artUrl, sizes: '256x256', type: 'image/jpeg' },
            { src: artUrl, sizes: '480x360', type: 'image/jpeg' },
            { src: artUrl, sizes: '512x512', type: 'image/jpeg' },
          ]
        : [];
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: `${track.genre || 'Viral Indonesia'} · Manifestudio YT Music`,
        artwork,
      });
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
      navigator.mediaSession.setActionHandler('play', () => controller.play());
      navigator.mediaSession.setActionHandler('pause', () => controller.pause());
      navigator.mediaSession.setActionHandler('nexttrack', () => controller.playNext({ userInitiated: true }));
      navigator.mediaSession.setActionHandler('previoustrack', () => controller.playPrev());
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (details && Number.isFinite(details.seekTime)) {
          controller.seekToSeconds(details.seekTime);
        }
      });
      try {
        navigator.mediaSession.setActionHandler('seekbackward', (details) => {
          const offset = Number(details?.seekOffset) || 10;
          controller.seekToSeconds(Math.max(0, (currentTime || 0) - offset));
        });
        navigator.mediaSession.setActionHandler('seekforward', (details) => {
          const offset = Number(details?.seekOffset) || 10;
          const maxDur = duration || currentTrack?.duration || 300;
          controller.seekToSeconds(Math.min(maxDur, (currentTime || 0) + offset));
        });
      } catch {
        // Ignore if seekbackward/seekforward unsupported
      }
      try {
        navigator.mediaSession.setActionHandler('enterpictureinpicture', () => {
          controller.enterPiP();
        });
      } catch {
        // Ignore if enterpictureinpicture action is unsupported
      }
      syncMediaPositionState();
    } catch {
      // Ignore unsupported mediaSession handlers
    }
  }

  async function handoffToBackgroundSafeAudio(reason = 'background', explicitResumeSec = null) {
    if (!canHandoffCurrentTrack(reason)) return false;
    const myEpoch = playbackEpoch;
    const target = currentTrack;
    if (!target?.id) return false;
    backgroundHandoffInFlight = true;
    lastHandoffAttemptAtByTrackId.set(target.id, Date.now());
    try {
      const targetUrlPoisoned =
        target.streamUrl &&
        (isTrackEdgePoisoned(target, target.streamUrl) || isTrackBridgePoisoned(target, target.streamUrl));
      if (target.streamUrl && (failedStreamUrls.has(target.streamUrl) || targetUrlPoisoned)) {
        target.streamUrl = '';
      }
      if (!target.streamUrl) {
        await resolveBackgroundStreamForTrack(target, { allowAltYt: true, priority: true });
      }
      const postUrlPoisoned =
        target.streamUrl &&
        (isTrackEdgePoisoned(target, target.streamUrl) || isTrackBridgePoisoned(target, target.streamUrl));
      // Strictly abort handoff if user changed track, paused, or stream is poisoned
      if (
        myEpoch !== playbackEpoch ||
        explicitPaused ||
        currentTrack?.id !== target.id ||
        !target.streamUrl ||
        failedStreamUrls.has(target.streamUrl) ||
        postUrlPoisoned
      ) {
        backgroundAttemptDoneForTrackId = target.id;
        const isHiddenNow = typeof document !== 'undefined' && Boolean(document.hidden);
        if (
          myEpoch === playbackEpoch &&
          currentTrack?.id === target.id &&
          shouldStopSilentHoldAndPauseNotification({
            activeEngine,
            isSilentHold,
            resolvedStreamUrl: postUrlPoisoned ? '' : target.streamUrl,
            isHidden: isHiddenNow,
            explicitPaused,
            timedOutOrFailed: true,
            isDesktopBrowser,
            ytPlayerState: getYtPlayerStateSafe(),
          })
        ) {
          pauseSilentHoldOnBackgroundFailure('bg-unavailable');
        }
        return false;
      }

      let liveSec =
        explicitResumeSec !== null && Number.isFinite(Number(explicitResumeSec))
          ? Math.max(0, Number(explicitResumeSec))
          : getResumeSecondsForTrack(target);
      if (activeEngine === 'yt-iframe' && ytReady && ytPlayer?.getCurrentTime) {
        try {
          const ytSec = ytPlayer.getCurrentTime();
          if (Number.isFinite(ytSec) && ytSec > 0.8) {
            liveSec = Math.max(liveSec, ytSec);
          }
        } catch {
          // Ignore YT read error
        }
      }
      const prevEngine = activeEngine;
      const resumeSec = liveSec > 1 ? liveSec : 0;
      let candidateStreamUrl = target.streamUrl;
      let candidateStreamSource = target.streamSource || '';
      const isHiddenNowForBridge = typeof document !== 'undefined' && Boolean(document.hidden);
      if (
        isYoutubeBridgeStreamUrl(candidateStreamUrl) &&
        !isBridgeWarmed(target.videoId || candidateStreamUrl) &&
        reason !== 'bridge-warm-ready'
      ) {
        const fastVerifiedFb = findVerifiedInstantBackgroundFallback(target);
        if (fastVerifiedFb?.streamUrl) {
          candidateStreamUrl = fastVerifiedFb.streamUrl;
          candidateStreamSource = String(fastVerifiedFb.source || '');
          target.streamUrl = candidateStreamUrl;
          target.streamSource = candidateStreamSource;
        } else if (!isDesktopBrowser && isHiddenNowForBridge) {
          // User locked screen / switched apps immediately on a cold YouTube Bridge track:
          // keep silent WAV alive so Android Chrome holds MediaSession + wake lock while VPS warms!
          try {
            if (ytReady && ytPlayer?.pauseVideo) ytPlayer.pauseVideo();
          } catch {
            // Ignore YT pause error
          }
          currentTrack = target;
          currentTime = resumeSec;
          pausedDueToBackgroundWait = false;
          isPlaying = true;
          isLoading = true;
          startSilentHoldForBackgroundTransition({ force: true });
          syncMediaSession(target);
          waitForBridgeWarmWhileSilentHold(candidateStreamUrl, target, myEpoch, resumeSec);
          return true;
        }
      }
      currentTrack = target;
      currentTime = resumeSec;
      pendingSeekSeconds = resumeSec > 1 ? resumeSec : 0;
      pendingYtSeekSeconds = 0;
      pausedDueToBackgroundWait = false;
      recordGoodPosition(target, resumeSec, { force: true });
      if (isHlsAudioStreamUrl(candidateStreamUrl)) {
        await ensureHlsJs();
        if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== target.id) return false;
      }
      activeEngine = 'audio-el';
      isSwitchingSource = true;
      stopSilentHold();
      const attachStatus = attachAudioStreamSource(candidateStreamUrl, { startSeconds: resumeSec });
      audio.muted = isMuted;
      audio.volume = isMuted ? 0 : volume;
      ensureBackgroundAudioKeepAlive();
      const playProm =
        attachStatus === 'hls-loading' || attachStatus === 'mse-loading' ? Promise.resolve() : audio.play();
      try {
        await playProm;
        clearSwitchingSourceSoon(300);
      } catch (playErr) {
        clearSwitchingSourceSoon(0);
        if (
          (playErr?.name === 'AbortError' ||
            (playErr?.name === 'NotSupportedError' && isHlsAudioStreamUrl(candidateStreamUrl))) &&
          (hlsInstance || activeAudioSourceUrl === candidateStreamUrl)
        ) {
          // HLS MediaSource is still attaching/parsing manifest; MANIFEST_PARSED will start playback cleanly
        } else {
          // Mark this stream & youtube-edge source failed so the watchdog/lifecycle CANNOT loop back onto it!
          invalidateCachedStreamUrl(target.videoId, candidateStreamUrl);
          recordAudioFailureForTrack(target, candidateStreamUrl, candidateStreamSource);
          target.streamUrl = '';
          const isHiddenNow = typeof document !== 'undefined' && Boolean(document.hidden);
          if ((isDesktopBrowser || !isHiddenNow) && prevEngine === 'yt-iframe' && ytReady && ytPlayer) {
            activeEngine = 'yt-iframe';
            startSilentHoldForBackgroundTransition({ force: true });
            try {
              if (getYtPlayerStateSafe() !== 1 && ytPlayer.playVideo) ytPlayer.playVideo();
            } catch {
              // Ignore
            }
            return false;
          }
          throw playErr;
        }
      }
      if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== target.id) {
        return false;
      }
      const isAsyncAttach = attachStatus === 'hls-loading' || attachStatus === 'mse-loading';
      const isHiddenForPause = typeof document !== 'undefined' && Boolean(document.hidden);
      if (isAsyncAttach || isHiddenForPause) {
        if (isHiddenForPause) {
          try {
            if (ytReady && ytPlayer?.pauseVideo) ytPlayer.pauseVideo();
          } catch {
            // Ignore
          }
        }
      } else {
        try {
          if (ytReady && ytPlayer?.pauseVideo) ytPlayer.pauseVideo();
        } catch {
          // Ignore
        }
      }
      applyPendingAudioSeek();
      backgroundAttemptDoneForTrackId = '';
      const isTrulyPlayingNow =
        !isAsyncAttach && (audio.readyState >= 3 || (audio.currentTime || 0) >= 0.25);
      isPlaying = true;
      if (isTrulyPlayingNow) {
        isLoading = false;
        finishLoadingProgress();
      } else {
        isLoading = true;
        if (!isSearching) {
          beginLoadingProgress('buffering', 'Memuat audio latar belakang...', 40);
        }
      }
      lastError = '';
      consecutiveErrors = 0;
      startTimeTicker();
      syncMediaSession(target);
      saveMusicSession({
        explicitPaused: false,
        wasPlaying: true,
        lastTrackId: target.id,
        lastTrack: target,
        currentTime: resumeSec,
        trackSelectionSource,
      });
      renderWidget();
      notifySubscribers(isTrulyPlayingNow ? 'play' : 'loading');
      return true;
    } catch {
      clearSwitchingSourceSoon(0);
      const isHiddenNow = typeof document !== 'undefined' && Boolean(document.hidden);
      if (
        shouldStopSilentHoldAndPauseNotification({
          activeEngine,
          isSilentHold,
          resolvedStreamUrl: '',
          isHidden: isHiddenNow,
          explicitPaused,
          timedOutOrFailed: true,
          isDesktopBrowser,
          ytPlayerState: getYtPlayerStateSafe(),
        })
      ) {
        pauseSilentHoldOnBackgroundFailure('bg-unavailable');
      }
      return false;
    } finally {
      backgroundHandoffInFlight = false;
    }
  }

  let ytEngineBootstrapped = false;

  function initYouTubeEngine() {
    if (ytEngineBootstrapped) return;
    ytEngineBootstrapped = true;
    ensureYouTubeIframeApi().then((YT) => {
      if (!YT?.Player) {
        ytEngineBootstrapped = false;
        return;
      }
      try {
        ytPlayer = new YT.Player('yt-music-iframe-target', {
          width: '200',
          height: '200',
          videoId: currentTrack?.videoId || SEED_VIRAL_INDO_TRACKS[0]?.videoId || 'En-EHqRk8yg',
          playerVars: {
            autoplay: 0,
            controls: 0,
            disablekb: 1,
            fs: 0,
            iv_load_policy: 3,
            modestbranding: 1,
            playsinline: 1,
            rel: 0,
            enablejsapi: 1,
            origin: window.location.origin,
          },
          events: {
            onReady: () => {
              ytReady = true;
              try {
                ytPlayer.setVolume(isMuted ? 0 : Math.round(volume * 100));
                if (isMuted) ytPlayer.mute();
                else ytPlayer.unMute();
              } catch {
                // Ignore
              }
              if (pendingPlayTrack && !explicitPaused) {
                const target = pendingPlayTrack;
                const startSec =
                  pendingPlayStartSeconds > 0
                    ? pendingPlayStartSeconds
                    : getResumeSecondsForTrack(target);
                pendingPlayTrack = null;
                pendingPlayStartSeconds = 0;
                startYoutubePlaybackForTrack(target, startSec, { quietSwap: true });
              }
              notifySubscribers('engine-ready');
            },
            onStateChange: (event) => {
              const state = event?.data;
              const YTState = window.YT?.PlayerState || {
                ENDED: 0,
                PLAYING: 1,
                PAUSED: 2,
                BUFFERING: 3,
                CUED: 5,
              };
              if (state === YTState.PLAYING) {
                if (activeEngine !== 'yt-iframe') return;
                if (ytBufferShowTimer) {
                  clearTimeout(ytBufferShowTimer);
                  ytBufferShowTimer = null;
                }
                ytAutoResumeCount = 0;
                if (pendingYtSeekSeconds > 2) {
                  try {
                    const ytCurNow = Number(ytPlayer.getCurrentTime?.() || 0);
                    if (ytCurNow < Math.max(1.5, pendingYtSeekSeconds - 4)) {
                      ytPlayer.seekTo?.(pendingYtSeekSeconds, true);
                    }
                  } catch {
                    // Ignore YT seek error
                  }
                  pendingYtSeekSeconds = 0;
                }
                const wasChanged = !isPlaying || isLoading || Boolean(lastError);
                isPlaying = true;
                isLoading = false;
                finishLoadingProgress();
                lastError = '';
                consecutiveErrors = 0;
                try {
                  const ytDur = ytPlayer.getDuration?.();
                  if (Number.isFinite(ytDur) && ytDur > 0) duration = ytDur;
                } catch {
                  // Ignore
                }
                saveMusicSession({
                  explicitPaused: false,
                  wasPlaying: true,
                  lastTrackId: currentTrack?.id || '',
                  lastTrack: currentTrack,
                  currentTime,
                  trackSelectionSource,
                });
                startTimeTicker();
                syncMediaPositionState();
                if (wasChanged) {
                  renderWidget();
                  notifySubscribers('play');
                }
              } else if (state === YTState.BUFFERING) {
                if (activeEngine !== 'yt-iframe') return;
                // Debounce buffering spinner so brief micro-buffers never thrash the UI DOM
                if (!ytBufferShowTimer && !isLoading) {
                  ytBufferShowTimer = setTimeout(() => {
                    ytBufferShowTimer = null;
                    if (activeEngine !== 'yt-iframe' || explicitPaused) return;
                    if (getYtPlayerStateSafe() === 3 && !isLoading) {
                      isLoading = true;
                      notifySubscribers('loading');
                    }
                  }, 1200);
                }
              } else if (state === YTState.PAUSED) {
                if (activeEngine !== 'yt-iframe') return;
                if (ytBufferShowTimer) {
                  clearTimeout(ytBufferShowTimer);
                  ytBufferShowTimer = null;
                }
                // Mobile OS often fires YTState.PAUSED 50-300ms BEFORE visibilitychange/hidden flips true.
                // Never replace the user's chosen song with another song — resolve and hand off the EXACT same track!
                if (!explicitPaused) {
                  const isHiddenOrBlurred =
                    (typeof document !== 'undefined' && (document.hidden || !document.hasFocus?.())) ||
                    Date.now() - lastFocusTransitionAt < 5000;
                  if (isDesktopBrowser && ytReady && ytPlayer?.playVideo && !isHiddenOrBlurred) {
                    const nowMs = Date.now();
                    if (ytAutoResumeCount < 2 && nowMs - lastYtAutoResumeAt >= 2500) {
                      ytAutoResumeCount += 1;
                      lastYtAutoResumeAt = nowMs;
                      try {
                        ytPlayer.playVideo();
                      } catch {
                        // Ignore
                      }
                    }
                    return;
                  }
                  if (isHiddenOrBlurred) {
                    handoffToBackgroundSafeAudio('yt-hidden-pause').then((switched) => {
                      if (
                        switched ||
                        explicitPaused ||
                        pausedDueToBackgroundWait ||
                        activeEngine !== 'yt-iframe'
                      ) {
                        return;
                      }
                      const nowMs = Date.now();
                      if (ytReady && ytPlayer?.playVideo && ytAutoResumeCount < 2 && nowMs - lastYtAutoResumeAt >= 2500) {
                        ytAutoResumeCount += 1;
                        lastYtAutoResumeAt = nowMs;
                        try {
                          ytPlayer.playVideo();
                        } catch {
                          // Ignore
                        }
                      }
                    });
                    return;
                  }
                  setTimeout(() => {
                    if (
                      !explicitPaused &&
                      !pausedDueToBackgroundWait &&
                      activeEngine === 'yt-iframe' &&
                      typeof document !== 'undefined' &&
                      (document.hidden || !document.hasFocus?.())
                    ) {
                      handoffToBackgroundSafeAudio('yt-delayed-hidden-pause');
                    }
                  }, 180);
                  return;
                }
                if (!isLoading) {
                  isPlaying = false;
                  stopSilentHoldAndSyncPaused({ pauseYt: false });
                  renderWidget();
                  notifySubscribers('pause');
                }
              } else if (state === YTState.ENDED) {
                if (activeEngine !== 'yt-iframe') return;
                isPlaying = false;
                isLoading = false;
                stopSilentHoldAndSyncPaused({ pauseYt: false });
                if (repeatMode === 'one' && currentTrack) {
                  executePlaybackNow(currentTrack);
                } else if (repeatMode === 'off' && !shuffleEnabled) {
                  renderWidget();
                  notifySubscribers('ended');
                } else {
                  controller.playNext({ reason: 'ended' });
                }
              }
            },
            onError: async () => {
              if (activeEngine !== 'yt-iframe') return;
              const myEpoch = playbackEpoch;
              const failedTrack = currentTrack;
              const failedId = failedTrack?.videoId;
              if (failedId) {
                failedYtIframeVideoIds.add(failedId);
              }
              const retriesSoFar = failedTrack?.id ? (audioRetryCountByTrackId.get(failedTrack.id) || 0) : 99;
              if (failedTrack && !explicitPaused && retriesSoFar < 1) {
                const resolved = await resolveBackgroundStreamForTrack(failedTrack, {
                  allowAltYt: true,
                  priority: true,
                }).catch(() => '');
                if (
                  myEpoch === playbackEpoch &&
                  resolved &&
                  !failedStreamUrls.has(resolved) &&
                  currentTrack?.id === failedTrack.id &&
                  !explicitPaused &&
                  shouldAllowSameTrackAudioRetry({
                    streamSource: failedTrack.streamSource,
                    streamUrl: resolved,
                    edgeYoutubeFailed:
                      failedEdgeYoutubeIds.has(failedTrack.id) ||
                      (failedTrack.videoId && failedEdgeYoutubeIds.has(failedTrack.videoId)),
                    bridgeYoutubeFailed:
                      failedBridgeYoutubeIds.has(failedTrack.id) ||
                      (failedTrack.videoId && failedBridgeYoutubeIds.has(failedTrack.videoId)),
                    retryCount: retriesSoFar,
                    maxRetries: 1,
                  })
                ) {
                  audioRetryCountByTrackId.set(failedTrack.id, retriesSoFar + 1);
                  executePlaybackNow(failedTrack, {
                    startSeconds: getResumeSecondsForTrack(failedTrack),
                    isRetry: true,
                  });
                  return;
                }
              }
              if (myEpoch !== playbackEpoch) return;
              if (failedId && trackSelectionSource !== 'user') {
                blockedVideoIds.add(failedId);
                tracks = tracks.filter((t) => t.videoId !== failedId);
              }
              isPlaying = false;
              isLoading = false;
              finishLoadingProgress();
              consecutiveErrors += 1;
              if (
                !explicitPaused &&
                shouldAutoSkipOnPlaybackError({ trackSelectionSource, consecutiveErrors }) &&
                tracks.length > 0
              ) {
                lastError = 'Mengganti ke lagu YT Music lain yang tersedia...';
                controller.playNext({ reason: 'error-skip' });
              } else {
                stopSilentHoldAndSyncPaused({ pauseYt: true });
                lastError =
                  trackSelectionSource === 'user'
                    ? 'Sumber audio lagu ini sedang sibuk atau dibatasi. Ketuk Putar untuk coba lagi atau buka di YT.'
                    : 'Pemutar YT Music sedang menunggu koneksi atau memilih lagu lain.';
                renderWidget();
                notifySubscribers('error');
              }
            },
          },
        });
      } catch {
        ytReady = false;
      }
    });
  }

  function startYoutubePlaybackForTrack(track, startSec = 0, { quietSwap = false } = {}) {
    activeEngine = 'yt-iframe';
    const targetSec = Math.max(0, Number(startSec) || 0);
    pendingYtSeekSeconds = targetSec > 1.5 ? targetSec : 0;
    lastError = '';
    if (ytBufferShowTimer) {
      clearTimeout(ytBufferShowTimer);
      ytBufferShowTimer = null;
    }
    // Keep #music-audio-el actively playing the inaudible silent-hold bridge so the browser
    // never revokes background audio permission while yt-iframe is playing!
    startSilentHoldForBackgroundTransition({ force: true });
    if (!track?.videoId) return;
    if (ytReady && ytPlayer?.loadVideoById) {
      pendingPlayTrack = null;
      pendingPlayStartSeconds = 0;
      isLoading = true;
      isPlaying = true;
      if (!quietSwap && !isSearching) {
        beginLoadingProgress('buffering', 'Memutar YouTube...', 36);
      }
      renderWidget();
      notifySubscribers('loading');
      try {
        if (isMuted) ytPlayer.mute?.();
        else ytPlayer.unMute?.();
        ytPlayer.setVolume?.(Math.round(volume * 100));
        ytPlayer.loadVideoById({ videoId: track.videoId, startSeconds: targetSec });
        startTimeTicker();
      } catch {
        isLoading = false;
        finishLoadingProgress();
        renderWidget();
        notifySubscribers('error');
      }
    } else {
      pendingPlayTrack = track;
      pendingPlayStartSeconds = targetSec;
      isLoading = true;
      if (!isSearching) {
        beginLoadingProgress('buffering', 'Menyiapkan pemutar YouTube...', 36);
      }
      renderWidget();
      notifySubscribers('loading');
    }
  }

  let prewarmLoopRunning = false;
  let prewarmPendingTrigger = false;
  const prefetchedBridgeIds = new Map();
  const BRIDGE_PREFETCH_TTL_MS = 12 * 60 * 1000;

  function triggerBridgePrefetchQuietly(streamUrl, videoId = '', { bypassTtl = false } = {}) {
    if (!streamUrl || !isYoutubeBridgeStreamUrl(streamUrl)) return Promise.resolve({ status: 'skip' });
    const key = String(videoId || streamUrl).trim();
    if (failedBridgeYoutubeIds.has(key) || (videoId && failedBridgeYoutubeIds.has(String(videoId).trim()))) {
      return Promise.resolve({ status: 'failed' });
    }
    const now = Date.now();
    const prevAt = prefetchedBridgeIds.get(key) || 0;
    if (!bypassTtl && now - prevAt < BRIDGE_PREFETCH_TTL_MS) {
      return Promise.resolve({ status: isBridgeWarmed(key) ? 'cached' : 'skipped-ttl' });
    }
    prefetchedBridgeIds.set(key, now);
    if (prefetchedBridgeIds.size > 60) {
      const oldest = prefetchedBridgeIds.keys().next().value;
      if (oldest) prefetchedBridgeIds.delete(oldest);
    }
    try {
      const parsed = new URL(streamUrl);
      parsed.pathname = parsed.pathname.replace(/\/stream\/?$/, '/prefetch');
      return fetch(parsed.toString(), { method: 'GET', mode: 'cors', credentials: 'omit' })
        .then((res) => res.json().catch(() => ({})))
        .then((data) => {
          const status = String(data?.status || '').toLowerCase();
          if (status === 'cached') {
            markBridgeWarmed(key);
            if (videoId) markBridgeWarmed(videoId);
          } else if (status === 'cooldown' || status === 'error') {
            forgetWarmedBridgeId(key, videoId);
          }
          return { status: status || 'unknown', data };
        })
        .catch(() => ({ status: 'error' }));
    } catch {
      return Promise.resolve({ status: 'error' });
    }
  }

  let bridgeWarmWaitTrackId = '';
  let bridgeWarmWaitEpoch = 0;
  let bridgeWarmPollActive = false;

  function clearBridgeWarmWaitState(trackId = '', { rerender = true } = {}) {
    if (trackId && bridgeWarmWaitTrackId && bridgeWarmWaitTrackId !== trackId) return;
    const hadState = Boolean(bridgeWarmWaitTrackId);
    bridgeWarmWaitTrackId = '';
    bridgeWarmWaitEpoch = 0;
    bridgeWarmPollActive = false;
    if (hadState && rerender) {
      renderWidget();
      notifySubscribers('state');
    }
  }

  function waitForBridgeWarmWhileSilentHold(bridgeUrl, track, myEpoch, resumeSec = 0, startedAtMs = Date.now(), attempt = 0) {
    if (!bridgeUrl || !track?.id) return;
    if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id) {
      clearBridgeWarmWaitState(track.id);
      return;
    }
    if (attempt === 0 && bridgeWarmPollActive && bridgeWarmWaitTrackId === track.id && bridgeWarmWaitEpoch === myEpoch) {
      return;
    }
    bridgeWarmWaitTrackId = track.id;
    bridgeWarmWaitEpoch = myEpoch;
    bridgeWarmPollActive = true;
    const warmKey = track.videoId || bridgeUrl;
    triggerBridgePrefetchQuietly(bridgeUrl, track.videoId, { bypassTtl: true })
      .then((res) => {
        if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id) {
          clearBridgeWarmWaitState(track.id);
          return;
        }
        const status = res?.status || '';
        if (status === 'cached') {
          markBridgeWarmed(warmKey);
          if (!track.streamUrl) track.streamUrl = bridgeUrl;
          clearBridgeWarmWaitState(track.id, { rerender: false });
          handoffToBackgroundSafeAudio('bridge-warm-ready', resumeSec);
          return;
        }
        const elapsedMs = Date.now() - startedAtMs;
        if (status === 'cooldown' || elapsedMs >= 75000) {
          const fastFb = findVerifiedInstantBackgroundFallback(track);
          if (fastFb?.streamUrl) {
            track.streamUrl = fastFb.streamUrl;
            track.streamSource = String(fastFb.source || '');
            track.verifiedMatch = true;
            clearBridgeWarmWaitState(track.id, { rerender: false });
            handoffToBackgroundSafeAudio('bridge-warm-ready', resumeSec);
            return;
          }
          clearBridgeWarmWaitState(track.id);
          const isHiddenNow = typeof document !== 'undefined' && Boolean(document.hidden);
          if (isHiddenNow && !isDesktopBrowser) {
            pauseSilentHoldOnBackgroundFailure('bg-unavailable');
          }
          return;
        }
        setTimeout(
          () => waitForBridgeWarmWhileSilentHold(bridgeUrl, track, myEpoch, resumeSec, startedAtMs, attempt + 1),
          3500
        );
      })
      .catch(() => {
        if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id) {
          clearBridgeWarmWaitState(track.id);
          return;
        }
        if (Date.now() - startedAtMs >= 75000) {
          clearBridgeWarmWaitState(track.id);
          const isHiddenNow = typeof document !== 'undefined' && Boolean(document.hidden);
          if (isHiddenNow && !isDesktopBrowser) {
            pauseSilentHoldOnBackgroundFailure('bg-unavailable');
          }
          return;
        }
        setTimeout(
          () => waitForBridgeWarmWhileSilentHold(bridgeUrl, track, myEpoch, resumeSec, startedAtMs, attempt + 1),
          4000
        );
      });
  }

  function warmAndUpgradeColdBridgeTrack(bridgeUrl, track, myEpoch, startedAtMs = Date.now()) {
    if (!bridgeUrl || !track?.id) return;
    if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id) {
      clearBridgeWarmWaitState(track.id);
      return;
    }
    const firstCall = bridgeWarmWaitTrackId !== track.id || bridgeWarmWaitEpoch !== myEpoch;
    bridgeWarmWaitTrackId = track.id;
    bridgeWarmWaitEpoch = myEpoch;
    if (firstCall) {
      renderWidget();
      notifySubscribers('state');
    }
    const warmKey = track.videoId || bridgeUrl;
    triggerBridgePrefetchQuietly(bridgeUrl, track.videoId, { bypassTtl: true })
      .then((res) => {
        if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id) {
          clearBridgeWarmWaitState(track.id);
          return;
        }
        // If user locked screen while foreground warm was running, silent-hold fast polling owns it now
        if (bridgeWarmPollActive && bridgeWarmWaitTrackId === track.id) {
          return;
        }
        const status = res?.status || '';
        if (status === 'cached') {
          markBridgeWarmed(warmKey);
          clearBridgeWarmWaitState(track.id, { rerender: false });
          if (activeEngine === 'yt-iframe' && canHandoffCurrentTrack('instant-warm-upgrade')) {
            handoffToBackgroundSafeAudio('instant-warm-upgrade');
          } else if (!isLoading && isPlaying) {
            scheduleStreamPrewarm(900);
          }
          return;
        }
        const elapsedMs = Date.now() - startedAtMs;
        if (status === 'cooldown' || elapsedMs >= 75000) {
          const fastFb = findVerifiedInstantBackgroundFallback(track);
          if (fastFb?.streamUrl) {
            track.streamUrl = fastFb.streamUrl;
            track.streamSource = String(fastFb.source || '');
            track.verifiedMatch = true;
            clearBridgeWarmWaitState(track.id, { rerender: false });
            if (activeEngine === 'yt-iframe' && canHandoffCurrentTrack('instant-warm-upgrade')) {
              handoffToBackgroundSafeAudio('instant-warm-upgrade');
            }
            return;
          }
          clearBridgeWarmWaitState(track.id);
          if (status === 'cooldown' && !isLoading && isPlaying) {
            scheduleStreamPrewarm(2000);
          }
          return;
        }
        setTimeout(() => warmAndUpgradeColdBridgeTrack(bridgeUrl, track, myEpoch, startedAtMs), 4000);
      })
      .catch(() => {
        if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id) {
          clearBridgeWarmWaitState(track.id);
          return;
        }
        if (Date.now() - startedAtMs >= 75000) {
          clearBridgeWarmWaitState(track.id);
          return;
        }
        setTimeout(() => warmAndUpgradeColdBridgeTrack(bridgeUrl, track, myEpoch, startedAtMs), 4500);
      });
  }

  function propagateResolvedStreamToPools(targetTrack, resolvedUrl) {
    if (!targetTrack || !resolvedUrl || failedStreamUrls.has(resolvedUrl)) return;
    targetTrack.streamUrl = resolvedUrl;
    if (targetTrack.videoId) {
      persistResolvedStreamUrl(targetTrack.videoId, resolvedUrl);
    }
    const patchList = (list) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (
          item &&
          (item.id === targetTrack.id || (targetTrack.videoId && item.videoId === targetTrack.videoId)) &&
          !item.streamUrl
        ) {
          item.streamUrl = resolvedUrl;
        }
      }
    };
    patchList(tracks);
    patchList(searchResults);
    patchList(SEED_VIRAL_INDO_TRACKS);
  }

  function scheduleStreamPrewarm(delayMs = 200) {
    prewarmPendingTrigger = true;
    if (prewarmLoopRunning) return;
    setTimeout(async () => {
      if (prewarmLoopRunning) return;
      prewarmLoopRunning = true;
      try {
        while (prewarmPendingTrigger) {
          prewarmPendingTrigger = false;
          const candidates = pickPrewarmQueueCandidates({
            currentTrack,
            activeQueue: getActiveQueueList(),
            searchResults,
            watchLater: musicLibrary.watchLater,
            playlists: musicLibrary.playlists,
            seedTracks: tracks,
            failedIds: failedExactVideoIds,
            failedUrls: failedStreamUrls,
            limit: 6,
          });
          // Serialized spaced prewarm (1 worker) so Audius never throws 429 rate-limit spikes
          // Only trigger VPS yt-dlp /prefetch for the single next upcoming track, and only after
          // the active track has finished loading and is actively playing so CPU is never starved.
          let bridgePrefetchBudget = 1;
          const canTriggerBridgePrefetch = () =>
            bridgePrefetchBudget > 0 && !isLoading && isPlaying && activeUserResolveCount === 0;
          for (const cand of candidates) {
            if (!cand) continue;
            if (activeUserResolveCount > 0 || isLoading) {
              prewarmPendingTrigger = true;
              await new Promise((r) => setTimeout(r, 950));
              continue;
            }
            hydrateTrackStreamFromCache(cand);
            if (cand.streamUrl && !failedStreamUrls.has(cand.streamUrl)) {
              propagateResolvedStreamToPools(cand, cand.streamUrl);
              if (canTriggerBridgePrefetch() && isYoutubeBridgeStreamUrl(cand.streamUrl)) {
                const candKey = cand.videoId || cand.id;
                triggerBridgePrefetchQuietly(cand.streamUrl, candKey).then((res) => {
                  if (res?.status === 'warming') {
                    setTimeout(() => {
                      if (!isLoading && isPlaying && !isBridgeWarmed(candKey)) {
                        triggerBridgePrefetchQuietly(cand.streamUrl, candKey, { bypassTtl: true });
                      }
                    }, 25000);
                  }
                });
                bridgePrefetchBudget -= 1;
              }
              continue;
            }
            const resolved = await resolveBackgroundStreamForTrack(cand, {
              allowAltYt: true,
              priority: false,
            }).catch(() => '');
            if (resolved) {
              propagateResolvedStreamToPools(cand, resolved);
              if (canTriggerBridgePrefetch() && isYoutubeBridgeStreamUrl(resolved)) {
                const candKey = cand.videoId || cand.id;
                triggerBridgePrefetchQuietly(resolved, candKey).then((res) => {
                  if (res?.status === 'warming') {
                    setTimeout(() => {
                      if (!isLoading && isPlaying && !isBridgeWarmed(candKey)) {
                        triggerBridgePrefetchQuietly(resolved, candKey, { bypassTtl: true });
                      }
                    }, 25000);
                  }
                });
                bridgePrefetchBudget -= 1;
              }
            }
            await new Promise((r) => setTimeout(r, 380));
          }
        }
      } finally {
        prewarmLoopRunning = false;
      }
    }, delayMs);
  }

  function executePlaybackNow(track, { startSeconds = 0, isRetry = false } = {}) {
    if (!track) return;
    const myEpoch = ++playbackEpoch;
    clearBridgeWarmWaitState('', { rerender: false });
    if (ytBufferShowTimer) {
      clearTimeout(ytBufferShowTimer);
      ytBufferShowTimer = null;
    }
    ytAutoResumeCount = 0;
    initYouTubeEngine();
    hydrateTrackStreamFromCache(track);
    const isSameTrackRestart = currentTrack?.id === track.id;
    if (!isRetry && !isSameTrackRestart) {
      resetTrackAudioGuards(track);
      backgroundAttemptDoneForTrackId = '';
    }
    const targetStart = Math.max(0, Number(startSeconds) || 0);
    currentTrack = track;
    currentTime = targetStart;
    duration = Number(track.duration || 0);
    pendingSeekSeconds = targetStart > 1 ? targetStart : 0;
    pendingYtSeekSeconds = targetStart > 1.5 ? targetStart : 0;
    pausedDueToBackgroundWait = false;
    hiddenTransitionAt = typeof document !== 'undefined' && document.hidden ? Date.now() : 0;
    recordGoodPosition(track, targetStart, { force: true });
    autoResumeAttempts = 0;
    lastError = '';
    pushRecentId(track.id);
    pushHistory(track);
    syncMediaSession(track);
    ensureBackgroundAudioKeepAlive();
    acquireWakeLockIfPossible();
    if (eqState.enabled) {
      ensureEqGraphAttached();
    }
    if (lyricsEnabled) {
      fetchLyricsForTrack(track);
    }
    saveMusicSession({
      explicitPaused: false,
      wasPlaying: true,
      lastTrackId: track.id,
      lastTrack: track,
      currentTime,
      trackSelectionSource,
    });

    const trackUrlIsPoisonedYt =
      track.streamUrl &&
      (isTrackEdgePoisoned(track, track.streamUrl) || isTrackBridgePoisoned(track, track.streamUrl));
    if (trackUrlIsPoisonedYt) {
      track.streamUrl = '';
    }
    // Always prefer native HTML5 <audio> whenever a valid direct streamUrl exists so playback
    // NEVER stops when locking the screen, minimizing the browser, or switching tabs!
    // When a YouTube Bridge track is COLD, prefer any verified instant SoundCloud/Audius match first
    // (100% background-safe from second 0!). Otherwise start YouTube Asli instantaneously while warming
    // the VPS in parallel — and if the user locks their screen immediately, silent-hold keeps the tab alive
    // until VPS finishes (~21s) and switches automatically to real background audio!
    if (track.streamUrl && !failedStreamUrls.has(track.streamUrl)) {
      const isForegroundForInstantYt =
        isDesktopBrowser || typeof document === 'undefined' || !document.hidden;
      const isBridgeTrack = isYoutubeBridgeStreamUrl(track.streamUrl);
      if (!isRetry && isBridgeTrack && !isBridgeWarmed(track.videoId || track.streamUrl)) {
        const fastVerifiedFb = findVerifiedInstantBackgroundFallback(track);
        if (fastVerifiedFb?.streamUrl) {
          track.streamUrl = fastVerifiedFb.streamUrl;
          track.streamSource = String(fastVerifiedFb.source || '');
          track.matchedTitle = String(fastVerifiedFb.matchedTitle || track.matchedTitle || '');
          track.matchedArtist = String(fastVerifiedFb.matchedArtist || track.matchedArtist || '');
          track.verifiedMatch = true;
        } else if (isForegroundForInstantYt && track.videoId && !failedYtIframeVideoIds.has(track.videoId)) {
          const bridgeUrlToWarm = track.streamUrl;
          startYoutubePlaybackForTrack(track, targetStart, { quietSwap: false });
          warmAndUpgradeColdBridgeTrack(bridgeUrlToWarm, track, myEpoch);
          return;
        } else if (!isForegroundForInstantYt && !isDesktopBrowser) {
          isLoading = true;
          isPlaying = true;
          startSilentHoldForBackgroundTransition({ force: true });
          syncMediaSession(track);
          waitForBridgeWarmWhileSilentHold(track.streamUrl, track, myEpoch, targetStart);
          return;
        }
      }
      activeEngine = 'audio-el';
      pendingPlayTrack = null;
      pendingPlayStartSeconds = 0;
      isLoading = true;
      isPlaying = true;
      if (!isSearching) {
        beginLoadingProgress('buffering', 'Menyiapkan stream audio...', 32);
      }
      startTimeTicker();
      try {
        if (ytReady && ytPlayer?.pauseVideo) ytPlayer.pauseVideo();
      } catch {
        // Ignore
      }
      const targetStreamUrl = track.streamUrl;
      isSwitchingSource = true;
      stopSilentHold();
      const alreadyLoadedSameStream =
        isSameTrackRestart && activeAudioSourceUrl === targetStreamUrl && !audio.error && audio.readyState >= 1;
      let attachStatus = 'ready';
      if (!alreadyLoadedSameStream) {
        attachStatus = attachAudioStreamSource(targetStreamUrl, { startSeconds: targetStart });
      } else if (targetStart >= 0 && Math.abs((audio.currentTime || 0) - targetStart) > 2) {
        pendingSeekSeconds = targetStart;
      } else {
        pendingSeekSeconds = 0;
      }
      audio.muted = isMuted;
      audio.volume = isMuted ? 0 : volume;
      renderWidget();
      notifySubscribers('loading');
      if (attachStatus === 'hls-loading' || attachStatus === 'mse-loading') {
        return;
      }
      const playPromise = audio.play();
      playPromise
        .then(() => {
          clearSwitchingSourceSoon(250);
          if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id) return;
          applyPendingAudioSeek();
          const isTrulyPlaying = audio.readyState >= 3 || (audio.currentTime || 0) >= 0.25;
          isPlaying = true;
          if (isTrulyPlaying) {
            isLoading = false;
            finishLoadingProgress();
          }
          lastError = '';
          consecutiveErrors = 0;
          startTimeTicker();
          syncMediaPositionState();
          renderWidget();
          notifySubscribers(isTrulyPlaying ? 'play' : 'loading');
          // Pre-warm upcoming queue + playlist tracks cleanly in background
          if (isTrulyPlaying) {
            scheduleStreamPrewarm(600);
          }
        })
        .catch((err) => {
          clearSwitchingSourceSoon(0);
          if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id) return;
          if (
            (err?.name === 'AbortError' ||
              (err?.name === 'NotSupportedError' && isHlsAudioStreamUrl(targetStreamUrl))) &&
            (hlsInstance || activeAudioSourceUrl === targetStreamUrl)
          ) {
            // Valid HLS stream is mid-attachment; MANIFEST_PARSED will resume audio.play() cleanly
            return;
          }
          const fallbackResumeSec = getResumeSecondsForTrack(track);
          if (err?.name === 'NotAllowedError') {
            // Browser autoplay policy blocked unattended playback before a user tap:
            // keep the valid streamUrl and saved position intact so the first tap resumes it cleanly!
            isPlaying = false;
            isLoading = false;
            pendingSeekSeconds = fallbackResumeSec > 0.5 ? fallbackResumeSec : 0;
            stopSilentHoldAndSyncPaused({ pauseYt: false });
            renderWidget();
            notifySubscribers('pause');
            return;
          }
          invalidateCachedStreamUrl(track.videoId, targetStreamUrl);
          recordAudioFailureForTrack(track, targetStreamUrl, track.streamSource);
          if (
            track.videoId &&
            shouldPoisonExactYoutubeIdOnError({
              videoId: track.videoId,
              failedStreamUrl: targetStreamUrl,
            })
          ) {
            failedExactVideoIds.add(track.videoId);
          }
          // Clear broken streamUrl and try a DIFFERENT background-safe fallback (SoundCloud/Audius) FIRST
          // before ever dropping to yt-iframe (which Android Chrome suspends in background/lock screen!).
          track.streamUrl = '';
          const retriesSoFar = audioRetryCountByTrackId.get(track.id) || 0;
          const queuedFallback = consumeNextFallbackStream(track);
          if (
            queuedFallback &&
            shouldAllowSameTrackAudioRetry({
              streamSource: track.streamSource,
              streamUrl: queuedFallback,
              edgeYoutubeFailed:
                failedEdgeYoutubeIds.has(track.id) || (track.videoId && failedEdgeYoutubeIds.has(track.videoId)),
              bridgeYoutubeFailed:
                failedBridgeYoutubeIds.has(track.id) || (track.videoId && failedBridgeYoutubeIds.has(track.videoId)),
              retryCount: retriesSoFar,
              maxRetries: 2,
            })
          ) {
            audioRetryCountByTrackId.set(track.id, retriesSoFar + 1);
            propagateResolvedStreamToPools(track, queuedFallback);
            executePlaybackNow(track, { startSeconds: fallbackResumeSec, isRetry: true });
            return;
          }
          const isTabHidden = typeof document !== 'undefined' && document.hidden;
          const tryFreshFallbackThenYt = () => {
            const canYtFast =
              Boolean(track.videoId) && !failedYtIframeVideoIds.has(track.videoId) && (isDesktopBrowser || !isTabHidden);
            const bgRetryPromise = resolveBackgroundStreamForTrack(track, {
              allowAltYt: true,
              bypassCache: true,
              priority: true,
            });
            const racedRetry = canYtFast
              ? Promise.race([
                  bgRetryPromise,
                  new Promise((resolve) => setTimeout(() => resolve(''), 4000)),
                ])
              : bgRetryPromise;
            racedRetry
              .then((freshUrl) => {
                if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id) return;
                if (
                  freshUrl &&
                  !failedStreamUrls.has(freshUrl) &&
                  !isBlockedAudioWrapperUrl(freshUrl) &&
                  shouldAllowSameTrackAudioRetry({
                    streamSource: track.streamSource,
                    streamUrl: freshUrl,
                    edgeYoutubeFailed:
                      failedEdgeYoutubeIds.has(track.id) || (track.videoId && failedEdgeYoutubeIds.has(track.videoId)),
                    bridgeYoutubeFailed:
                      failedBridgeYoutubeIds.has(track.id) || (track.videoId && failedBridgeYoutubeIds.has(track.videoId)),
                    retryCount: retriesSoFar,
                    maxRetries: 2,
                  })
                ) {
                  audioRetryCountByTrackId.set(track.id, retriesSoFar + 1);
                  propagateResolvedStreamToPools(track, freshUrl);
                  executePlaybackNow(track, { startSeconds: getResumeSecondsForTrack(track), isRetry: true });
                  return;
                }
                if (track.videoId && !failedYtIframeVideoIds.has(track.videoId) && (isDesktopBrowser || !isTabHidden)) {
                  startYoutubePlaybackForTrack(track, getResumeSecondsForTrack(track), { quietSwap: true });
                  return;
                }
                consecutiveErrors += 1;
                if (shouldAutoSkipOnPlaybackError({ trackSelectionSource, consecutiveErrors }) && tracks.length > 0) {
                  controller.playNext({ reason: 'error-skip' });
                } else {
                  isPlaying = false;
                  isLoading = false;
                  finishLoadingProgress();
                  stopSilentHoldAndSyncPaused({ pauseYt: true });
                  lastError = 'Sumber audio lagu ini sedang bermasalah. Ketuk Putar untuk coba lagi.';
                  renderWidget();
                  notifySubscribers('error');
                }
              })
              .catch(() => {
                if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id) return;
                if (track.videoId && !failedYtIframeVideoIds.has(track.videoId) && (isDesktopBrowser || !isTabHidden)) {
                  startYoutubePlaybackForTrack(track, getResumeSecondsForTrack(track), { quietSwap: true });
                }
              });
          };
          if (retriesSoFar < 2 && !explicitPaused) {
            tryFreshFallbackThenYt();
          } else if (track.videoId && !failedYtIframeVideoIds.has(track.videoId) && (isDesktopBrowser || !isTabHidden)) {
            startYoutubePlaybackForTrack(track, fallbackResumeSec, { quietSwap: true });
          } else {
            tryFreshFallbackThenYt();
          }
        });
      return;
    }
    if (track.streamUrl && (failedStreamUrls.has(track.streamUrl) || isBlockedAudioWrapperUrl(track.streamUrl))) {
      track.streamUrl = '';
    }

    // Track does not have a cached direct streamUrl yet:
    // Unlock native <audio> inside the user gesture and race parallel Tioo/Ummy/Audius direct stream (3.6s window)
    // so mobile browsers lock onto native <audio> MediaSession inside the original user gesture!
    activeEngine = 'audio-el';
    isLoading = true;
    isPlaying = true;
    if (!isSearching) {
      beginLoadingProgress('buffering', 'Menyiapkan stream audio anti-henti...', 28);
    }
    startSilentHoldForBackgroundTransition({ force: true });
    renderWidget();
    notifySubscribers('loading');

    const bgPromise = resolveBackgroundStreamForTrack(track, { allowAltYt: true, priority: true });
    const isHiddenAtStart = typeof document !== 'undefined' && Boolean(document.hidden);
    const racePromise =
      (isDesktopBrowser || !isHiddenAtStart) && track.videoId && !failedYtIframeVideoIds.has(track.videoId)
        ? Promise.race([
            bgPromise,
            new Promise((resolve) => setTimeout(() => resolve('__YT_FAST_FALLBACK__'), 1600)),
          ])
        : bgPromise;

    racePromise
      .then((raceResult) => {
        if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id) return;
        if (!isSearching) finishLoadingProgress();
        if (
          raceResult &&
          raceResult !== '__YT_FAST_FALLBACK__' &&
          !failedStreamUrls.has(raceResult) &&
          !isBlockedAudioWrapperUrl(raceResult)
        ) {
          propagateResolvedStreamToPools(track, raceResult);
          executePlaybackNow(track, { startSeconds: getResumeSecondsForTrack(track) });
          return;
        }
        const isHiddenNow = typeof document !== 'undefined' && Boolean(document.hidden);
        if (raceResult === '__YT_FAST_FALLBACK__' && isHiddenNow && !isDesktopBrowser) {
          bgPromise
            .then((lateUrl) => {
              if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id) return;
              if (lateUrl && !failedStreamUrls.has(lateUrl) && !isBlockedAudioWrapperUrl(lateUrl)) {
                propagateResolvedStreamToPools(track, lateUrl);
                executePlaybackNow(track, { startSeconds: getResumeSecondsForTrack(track) });
              } else {
                // Retry once in background before giving up on a locked screen
                resolveBackgroundStreamForTrack(track, {
                  allowAltYt: true,
                  bypassCache: true,
                  priority: true,
                })
                  .then((retryUrl) => {
                    if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id) return;
                    if (retryUrl && !failedStreamUrls.has(retryUrl) && !isBlockedAudioWrapperUrl(retryUrl)) {
                      propagateResolvedStreamToPools(track, retryUrl);
                      executePlaybackNow(track, { startSeconds: getResumeSecondsForTrack(track) });
                    } else {
                      pauseSilentHoldOnBackgroundFailure('bg-unavailable');
                    }
                  })
                  .catch(() => {
                    if (myEpoch === playbackEpoch && !explicitPaused && currentTrack?.id === track.id) {
                      pauseSilentHoldOnBackgroundFailure('bg-unavailable');
                    }
                  });
              }
            })
            .catch(() => {
              if (myEpoch === playbackEpoch && !explicitPaused && currentTrack?.id === track.id) {
                pauseSilentHoldOnBackgroundFailure('bg-unavailable');
              }
            });
          return;
        }
        // Start full-length YouTube IFrame (always allowed on desktop/laptop even in background tab, or foreground on mobile)
        if ((isDesktopBrowser || !isHiddenNow) && track.videoId && !failedYtIframeVideoIds.has(track.videoId)) {
          startYoutubePlaybackForTrack(track, getResumeSecondsForTrack(track), { quietSwap: false });
          bgPromise
            .then((lateUrl) => {
              if (myEpoch !== playbackEpoch) return;
              if (lateUrl && !failedStreamUrls.has(lateUrl) && !isBlockedAudioWrapperUrl(lateUrl)) {
                propagateResolvedStreamToPools(track, lateUrl);
                if (isYoutubeBridgeStreamUrl(lateUrl) && !isBridgeWarmed(track.videoId || lateUrl)) {
                  const fastVerifiedFb = findVerifiedInstantBackgroundFallback(track);
                  if (fastVerifiedFb?.streamUrl) {
                    track.streamUrl = fastVerifiedFb.streamUrl;
                    track.streamSource = String(fastVerifiedFb.source || '');
                    track.verifiedMatch = true;
                    if (canHandoffCurrentTrack('late-resolved-upgrade')) {
                      handoffToBackgroundSafeAudio('late-resolved-upgrade');
                    }
                  } else {
                    warmAndUpgradeColdBridgeTrack(lateUrl, track, myEpoch);
                  }
                } else if (canHandoffCurrentTrack('late-resolved-upgrade')) {
                  handoffToBackgroundSafeAudio('late-resolved-upgrade');
                }
              } else if (
                !explicitPaused &&
                currentTrack?.id === track.id &&
                activeEngine === 'yt-iframe' &&
                canHandoffCurrentTrack('retry-resolved-upgrade')
              ) {
                setTimeout(() => {
                  if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id || track.streamUrl) return;
                  resolveBackgroundStreamForTrack(track, {
                    allowAltYt: true,
                    bypassCache: true,
                    priority: true,
                  })
                    .then((retryUrl) => {
                      if (myEpoch !== playbackEpoch) return;
                      if (retryUrl && !failedStreamUrls.has(retryUrl) && !isBlockedAudioWrapperUrl(retryUrl)) {
                        propagateResolvedStreamToPools(track, retryUrl);
                        if (isYoutubeBridgeStreamUrl(retryUrl) && !isBridgeWarmed(track.videoId || retryUrl)) {
                          const fastVerifiedFb = findVerifiedInstantBackgroundFallback(track);
                          if (fastVerifiedFb?.streamUrl) {
                            track.streamUrl = fastVerifiedFb.streamUrl;
                            track.streamSource = String(fastVerifiedFb.source || '');
                            track.verifiedMatch = true;
                            if (canHandoffCurrentTrack('retry-resolved-upgrade')) {
                              handoffToBackgroundSafeAudio('retry-resolved-upgrade');
                            }
                          } else {
                            warmAndUpgradeColdBridgeTrack(retryUrl, track, myEpoch);
                          }
                        } else if (canHandoffCurrentTrack('retry-resolved-upgrade')) {
                          handoffToBackgroundSafeAudio('retry-resolved-upgrade');
                        }
                      }
                    })
                    .catch(() => {});
                }, 2000);
              }
            })
            .catch(() => {});
        } else {
          pauseSilentHoldOnBackgroundFailure('bg-unavailable');
        }
        scheduleStreamPrewarm(300);
      })
      .catch(() => {
        if (!isSearching) finishLoadingProgress();
        if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== track.id) return;
        if (track.videoId && !failedYtIframeVideoIds.has(track.videoId)) {
          startYoutubePlaybackForTrack(track, getResumeSecondsForTrack(track), { quietSwap: true });
        }
      });
  }

  async function refreshRealtimeCategories({ force = false } = {}) {
    if (isSyncingTrends) return liveCategories;
    if (!force && trendUpdatedAt > 0 && Date.now() - trendUpdatedAt < 600000) {
      return liveCategories;
    }
    isSyncingTrends = true;
    notifySubscribers('trends');
    try {
      const dateKey = getLocalDateKey();
      const [ytTrendItems, audiusTrending] = await Promise.all([
        fetchEdgeDailyTrending(dateKey, { forceRefresh: force }).catch(() => []),
        fetchAudiusTrendingTracks(8).catch(() => []),
      ]);
      const merged = mergeRealtimeTrendCategories(MUSIC_PRESET_CATEGORIES, {
        ytTrendItems,
        audiusTrending,
        syncedAt: Date.now(),
      });
      liveCategories = merged.categories;
      liveTrendChips = merged.trendChips;
      trendUpdatedAt = merged.updatedAt || Date.now();
    } catch {
      // Keep previous live categories cleanly
    } finally {
      isSyncingTrends = false;
      notifySubscribers('trends');
    }
    return liveCategories;
  }

  async function ensureTrackPool() {
    if (poolPromise) return poolPromise;
    poolPromise = (async () => {
      try {
        ensureHlsJs().catch(() => {});
        const dateKey = getLocalDateKey();
        const dailyTracks = await fetchEdgeDailyTrending(dateKey).catch(() => []);
        if (!isSearching) {
          const freshPool = buildDailyFreshTrackPool({
            liveTracks: dailyTracks,
            seedTracks: SEED_VIRAL_INDO_TRACKS,
            blockedVideoIds,
            dateKey,
            maxTracks: 60,
          });
          freshPool.forEach(hydrateTrackStreamFromCache);
          if (freshPool.length > 0) {
            tracks = freshPool;
          }
          if (dailyTracks.length > 0 && liveTrendChips.length === 0) {
            const merged = mergeRealtimeTrendCategories(MUSIC_PRESET_CATEGORIES, {
              ytTrendItems: dailyTracks.slice(0, 12),
              audiusTrending: [],
              syncedAt: Date.now(),
            });
            liveCategories = merged.categories;
            liveTrendChips = merged.trendChips;
            trendUpdatedAt = merged.updatedAt || Date.now();
          }
        }
        poolLoaded = true;
        notifySubscribers('pool');
        scheduleStreamPrewarm(250);
        // Quietly enrich real-time trending chips in background
        refreshRealtimeCategories().catch(() => {});
      } catch {
        poolLoaded = true;
      }
      return tracks;
    })();
    return poolPromise;
  }

  function getSafeBottomInset() {
    if (window.innerWidth > 768) return 10;
    const cartBar = document.getElementById('mobile-cart-bar');
    const hasCart = Boolean(cartBar && !cartBar.hidden);
    const hasBottomNav = document.body.classList.contains('has-mobile-bottom-nav');
    if (hasBottomNav && hasCart) return 158;
    if (hasBottomNav) return 90;
    if (hasCart) return 96;
    return 10;
  }

  function applyRootPosition() {
    const fabSize = window.innerWidth <= 640 ? 44 : 44;
    if (customPos) {
      const clamped = clampMusicFabPosition({
        x: customPos.x,
        y: customPos.y,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        fabSize,
        margin: 10,
        bottomMargin: getSafeBottomInset(),
      });
      customPos = clamped;
      root.classList.add('is-custom-pos');
      root.style.left = `${clamped.x}px`;
      root.style.top = `${clamped.y}px`;
      root.style.bottom = 'auto';
      root.style.right = 'auto';
      const anchor = getPopoverAnchorClasses({
        ...clamped,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        fabSize,
      });
      root.dataset.hAnchor = anchor.horizontal;
      root.dataset.vAnchor = anchor.vertical;
      root.style.setProperty('--music-pop-offset-x', `${anchor.offsetX}px`);
    } else {
      root.classList.remove('is-custom-pos');
      root.style.left = '';
      root.style.top = '';
      root.style.bottom = '';
      root.style.right = '';
      root.style.removeProperty('--music-pop-offset-x');
      root.dataset.hAnchor = 'align-left';
      root.dataset.vAnchor = 'open-up';
    }
  }

  function updateCartOverlapOffset() {
    const cartBar = document.getElementById('mobile-cart-bar');
    const hasCart = Boolean(cartBar && !cartBar.hidden && window.innerWidth <= 768);
    if (customPos) {
      root.classList.remove('is-above-mobile-cart');
      const fabSize = 44;
      const safeBottom = getSafeBottomInset();
      const maxSafeTop = Math.max(12, window.innerHeight - safeBottom - fabSize);
      const clampedY = Math.min(customPos.y, maxSafeTop);
      root.style.top = `${clampedY}px`;
      return;
    }
    root.classList.toggle('is-above-mobile-cart', hasCart);
  }

  function syncPopoverProgressDom() {
    drawPipCanvasFrame();
    const dur = duration || currentTrack?.duration || 180;
    const cur = Math.min(dur, Math.max(0, currentTime || 0));
    const pct = dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;
    const pipFillEl = root.querySelector('#music-pip-progress-fill');
    const pipTimeEl = root.querySelector('#music-pip-time-label');
    if (pipFillEl) pipFillEl.style.width = `${pct}%`;
    if (pipTimeEl) pipTimeEl.textContent = `${formatAudioTime(cur)} / ${formatAudioTime(dur)}`;
    if (!isOpen || isSeeking) return;
    const slider = root.querySelector('#music-seek-slider');
    const timeEl = root.querySelector('#music-time-label');
    const fillEl = root.querySelector('#music-mini-progress-fill');
    if (slider && dur > 0) {
      slider.value = String(pct);
    }
    if (fillEl) {
      fillEl.style.width = `${pct}%`;
    }
    if (timeEl) {
      timeEl.textContent = `${formatAudioTime(cur)} / ${formatAudioTime(dur)}`;
    }
  }

  function renderWidget() {
    applyRootPosition();

    const active = currentTrack || tracks[0] || SEED_VIRAL_INDO_TRACKS[0];
    const durSec = duration || active?.duration || 180;
    const curSec = Math.min(durSec, Math.max(0, currentTime || 0));
    const pct = durSec > 0 ? Math.min(100, Math.round((curSec / durSec) * 100)) : 0;
    const isOnMusicTab =
      typeof window !== 'undefined' &&
      window.location.pathname.endsWith('tools.html') &&
      new URLSearchParams(window.location.search).get('tab') === 'music';

    const playIcon = isLoading
      ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 2v4"/><path d="m16.2 7.8 2.9-2.9"/><path d="M18 12h4"/><path d="M4.9 19.1 7.8 16.2"/><path d="M2 12h4"/></svg>`
      : isPlaying
      ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1.2"/><rect x="14" y="4" width="4" height="16" rx="1.2"/></svg>`
      : `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="7,4 20,12 7,20"/></svg>`;

    const muteIcon =
      isMuted || volume === 0
        ? `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/></svg>`
        : `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`;

    root.innerHTML = `
      <div
        id="music-pip-card"
        data-testid="music-pip-card"
        class="music-pip-card"
        role="region"
        aria-label="Gambar dalam Gambar (Picture-in-Picture) Pemutar Musik"
        ${isPipOpen && !pipHeadsetMode ? '' : 'hidden'}
      >
        <div class="music-pip-head">
          <span class="music-pip-badge">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/><rect x="11" y="11" width="9" height="7" rx="1" fill="currentColor"/></svg>
            <span>Gambar dalam Gambar</span>
          </span>
          <div class="music-pip-head-actions">
            <button
              type="button"
              id="music-pip-headset-btn"
              data-testid="music-pip-headset-btn"
              class="music-pip-headset-btn"
              data-music-control="true"
              title="Sembunyikan Gambar dalam Gambar namun lagu tetap berputar (Mode Headset)"
              aria-label="Mode Headset: Sembunyikan Gambar dalam Gambar namun lagu tetap berputar"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>
              <span>Headset</span>
            </button>
            <button
              type="button"
              id="music-pip-close-btn"
              class="music-pip-close-btn"
              data-music-control="true"
              title="Tutup Gambar dalam Gambar"
              aria-label="Tutup Gambar dalam Gambar"
            >
              ✕
            </button>
          </div>
        </div>

        <div class="music-pip-body">
          <div class="music-pip-art-wrap">
            ${
              active?.artwork
                ? `<img src="${escapeHtml(active.artwork)}" alt="" width="52" height="52" class="music-pip-art-img" onerror="this.src='${escapeHtml(active.artworkFallback || '')}'" />`
                : `<span class="music-art-fallback" aria-hidden="true">♪</span>`
            }
          </div>
          <div class="music-pip-meta">
            <strong class="music-pip-title" id="music-pip-title">${escapeHtml(currentTrack ? currentTrack.title : active?.title || 'YT Music Viral Indonesia')}</strong>
            <span class="music-pip-artist" id="music-pip-artist">${escapeHtml(currentTrack ? currentTrack.artist : active?.artist || 'Artis Indonesia')}</span>
          </div>
          <div class="music-pip-controls">
            <button
              type="button"
              id="music-pip-play-btn"
              class="music-pip-ctrl-btn is-primary"
              data-music-control="true"
              aria-label="${isPlaying ? 'Jeda lagu di PiP' : 'Putar lagu di PiP'}"
            >
              ${playIcon}
            </button>
            <button
              type="button"
              id="music-pip-next-btn"
              class="music-pip-ctrl-btn"
              data-music-control="true"
              aria-label="Lagu berikutnya di PiP"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 4 15 12 5 20 5 4"/><rect x="16.6" y="4" width="2.4" height="16" rx="1"/></svg>
            </button>
          </div>
        </div>

        <div class="music-pip-progress" aria-hidden="true">
          <div id="music-pip-progress-fill" class="music-pip-progress-fill" style="width: ${pct}%"></div>
        </div>
        <div class="music-pip-foot-tip">
          <span>Ketuk 🎧 Headset agar PiP sembunyi &amp; musik tetap jalan</span>
          <span class="mono-num" id="music-pip-time-label">${formatAudioTime(curSec)} / ${formatAudioTime(durSec)}</span>
        </div>
      </div>

      <div
        id="music-popover"
        class="music-popover music-popover-modern ytm-mini-popover"
        role="dialog"
        aria-label="Pemutar Musik YouTube Music Minimalis"
        ${isOpen ? '' : 'hidden'}
      >
        <div class="ytm-mini-top-progress" aria-hidden="true">
          <div id="music-mini-progress-fill" class="ytm-mini-top-progress-fill" style="width: ${pct}%"></div>
        </div>

        <div class="ytm-mini-brand-bar">
          <div class="ytm-mini-brand-badge">
            <span class="ytm-mini-logo-dot" aria-hidden="true">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><polygon points="8,5 19,12 8,19"/></svg>
            </span>
            <span class="ytm-mini-brand-name">Music</span>
            <span class="ytm-mini-live-pill ${isPlaying ? 'is-live' : ''}">${isPlaying ? 'Diputar' : 'Siap'}</span>
          </div>

          <div class="music-head-btns">
            <button
              type="button"
              class="music-icon-mini-btn ${isPipOpen && !pipHeadsetMode ? 'is-active' : ''}"
              id="music-mini-pip-btn"
              data-music-control="true"
              title="Gambar dalam Gambar (Picture-in-Picture)"
              aria-label="Buka atau tutup Gambar dalam Gambar"
              aria-pressed="${Boolean(isPipOpen && !pipHeadsetMode)}"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><rect x="11" y="11" width="9" height="7" rx="1" fill="currentColor"/></svg>
            </button>
            <button
              type="button"
              class="music-icon-mini-btn ${pipHeadsetMode ? 'is-headset-active' : ''}"
              id="music-mini-headset-btn"
              data-music-control="true"
              title="Mode Headset: Sembunyikan Gambar dalam Gambar namun lagu tetap berputar"
              aria-label="Aktifkan Mode Headset"
              aria-pressed="${Boolean(pipHeadsetMode)}"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>
            </button>
            <button
              type="button"
              class="music-icon-mini-btn ${autoClickPlayEnabled ? 'is-active' : ''}"
              id="music-autoclick-btn"
              data-music-control="true"
              title="${autoClickPlayEnabled ? 'Auto-putar saat klik aktif (Ketuk untuk mode manual)' : 'Mode manual aktif (Ketuk untuk aktifkan auto-putar saat klik)'}"
              aria-label="${autoClickPlayEnabled ? 'Nonaktifkan auto-putar saat klik' : 'Aktifkan auto-putar saat klik'}"
              aria-pressed="${autoClickPlayEnabled}"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg>
            </button>
            ${
              customPos
                ? `<button type="button" class="music-icon-mini-btn" id="music-reset-pos-btn" data-music-control="true" title="Reset posisi ikon" aria-label="Reset posisi ikon musik"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg></button>`
                : ''
            }
            <button
              type="button"
              class="music-icon-mini-btn"
              id="music-close-btn"
              data-music-control="true"
              aria-label="Tutup panel musik"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
            </button>
          </div>
        </div>

        <div class="music-pop-head ytm-mini-track-row">
          <div class="music-pop-track">
            <div class="music-art-wrap ytm-mini-art-wrap ${isPlaying ? 'is-playing' : ''}">
              ${
                active?.artwork
                  ? `<img src="${escapeHtml(active.artwork)}" alt="" width="48" height="48" class="music-art-img" onerror="this.src='${escapeHtml(active.artworkFallback || '')}'" />`
                  : `<span class="music-art-fallback" aria-hidden="true">♪</span>`
              }
            </div>
            <div class="music-meta">
              <strong class="music-title" id="music-now-title">${escapeHtml(currentTrack ? currentTrack.title : active?.title || 'YT Music Viral Indonesia')}</strong>
              <span class="music-artist" id="music-now-artist">${escapeHtml(currentTrack ? `${currentTrack.artist} • ${currentTrack.genre || 'Viral Indo'}` : autoClickPlayEnabled ? 'Artis Indonesia • Putar Otomatis' : 'Tekan ▶ Play untuk memutar')}</span>
            </div>
            <div class="ytm-mini-save-actions">
              <button
                type="button"
                class="music-icon-mini-btn ${active && isTrackInWatchLater(musicLibrary, active) ? 'is-active' : ''}"
                id="music-mini-watchlater-btn"
                data-music-control="true"
                title="${active && isTrackInWatchLater(musicLibrary, active) ? 'Hapus dari Tonton Nanti' : 'Simpan ke Tonton Nanti'}"
                aria-label="Simpan ke Tonton Nanti"
                aria-pressed="${Boolean(active && isTrackInWatchLater(musicLibrary, active))}"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${
                  active && isTrackInWatchLater(musicLibrary, active)
                    ? '<circle cx="12" cy="12" r="9" fill="currentColor" stroke="currentColor"/><polyline points="12 7 12 12 15 14" stroke="#ffffff"/>'
                    : '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/>'
                }</svg>
              </button>
              <button
                type="button"
                class="music-icon-mini-btn ${miniPlaylistPickerOpen ? 'is-active' : ''}"
                id="music-mini-playlist-btn"
                data-music-control="true"
                title="Tambah lagu ini ke Playlist"
                aria-label="Tambah ke Playlist"
                aria-expanded="${miniPlaylistPickerOpen}"
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>
              </button>
            </div>
          </div>
        </div>

        ${
          miniPlaylistPickerOpen
            ? `<div class="ytm-mini-playlist-drawer" id="music-mini-playlist-drawer" data-music-control="true">
                <div class="ytm-mini-pl-head">
                  <strong>Simpan ke Playlist</strong>
                  <span>${musicLibrary.playlists.length} playlist</span>
                </div>
                <form id="music-mini-create-pl-form" class="ytm-mini-create-pl-form">
                  <input
                    type="text"
                    id="music-mini-new-pl-input"
                    class="music-search-input"
                    placeholder="Nama playlist baru..."
                    maxlength="60"
                    aria-label="Nama playlist baru"
                  />
                  <button type="submit" class="btn btn-primary btn-xs" data-music-control="true">Buat</button>
                </form>
                ${
                  miniPlaylistFeedback
                    ? `<div class="music-search-note" role="status">${escapeHtml(miniPlaylistFeedback)}</div>`
                    : ''
                }
                ${
                  musicLibrary.playlists.length > 0
                    ? `<div class="ytm-mini-pl-list">
                        ${musicLibrary.playlists
                          .map((pl) => {
                            const hasTrack = active && pl.tracks.some((t) => t.id === active.id);
                            return `
                            <button
                              type="button"
                              class="music-search-hit ${hasTrack ? 'is-active' : ''}"
                              data-mini-add-pl-id="${escapeHtml(pl.id)}"
                              data-music-control="true"
                            >
                              <span class="music-search-hit-title">${escapeHtml(pl.name)} (${pl.tracks.length})</span>
                              <span class="music-search-hit-dur">${hasTrack ? '✓ Tersimpan' : '+ Tambah'}</span>
                            </button>
                          `;
                          })
                          .join('')}
                      </div>`
                    : `<div class="music-search-note">Belum ada playlist. Buat di atas!</div>`
                }
              </div>`
            : ''
        }

        <div class="ytm-mini-scrubber-wrap">
          <input
            type="range"
            id="music-seek-slider"
            class="music-seek-slider ytm-mini-seek-slider"
            data-music-control="true"
            min="0"
            max="100"
            step="0.5"
            value="${pct}"
            aria-label="Geser progres lagu"
          />
          <div class="ytm-mini-time-row">
            <span class="music-time mono-num" id="music-time-label">${formatAudioTime(curSec)} / ${formatAudioTime(durSec)}</span>
            <span class="ytm-mini-repeat-tag">${repeatMode === 'one' ? 'Ulang 1' : repeatMode === 'all' ? 'Auto-Next Aktif' : 'Ulang Nonaktif'}</span>
          </div>
        </div>

        <div class="ytm-mini-toolbar" role="group" aria-label="Toolbar Pemutar YouTube Music">
          <button
            type="button"
            class="ytm-mini-tool-btn ${shuffleEnabled ? 'is-active' : ''}"
            id="music-shuffle-btn"
            data-music-control="true"
            aria-label="Acak lagu"
            aria-pressed="${shuffleEnabled}"
            title="${shuffleEnabled ? 'Acak Aktif' : 'Acak Nonaktif'}"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>
          </button>

          <button
            type="button"
            class="ytm-mini-tool-btn"
            id="music-prev-btn"
            data-music-control="true"
            aria-label="Lagu sebelumnya"
            title="Sebelumnya"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="19 20 9 12 19 4 19 20"/><rect x="5" y="4" width="2.4" height="16" rx="1"/></svg>
          </button>

          <button
            type="button"
            class="ytm-mini-play-btn ${isPlaying ? 'is-playing' : ''}"
            id="music-playpause-btn"
            data-music-control="true"
            aria-label="${isPlaying ? 'Jeda musik' : 'Putar musik'}"
            title="${isPlaying ? 'Jeda' : 'Putar'}"
          >
            ${playIcon}
          </button>

          <button
            type="button"
            class="ytm-mini-tool-btn"
            id="music-next-btn"
            data-music-control="true"
            aria-label="Lagu berikutnya"
            title="Berikutnya"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 4 15 12 5 20 5 4"/><rect x="16.6" y="4" width="2.4" height="16" rx="1"/></svg>
          </button>

          <button
            type="button"
            class="ytm-mini-tool-btn ${repeatMode !== 'off' ? 'is-active' : ''}"
            id="music-repeat-btn"
            data-music-control="true"
            aria-label="Mode ulang lagu"
            title="Mode Ulang: ${repeatMode.toUpperCase()}"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>
            ${repeatMode === 'one' ? '<span class="ytm-mini-repeat-one">1</span>' : ''}
          </button>

          <button
            type="button"
            class="ytm-mini-tool-btn ${isMuted ? 'is-muted' : ''}"
            id="music-mute-btn"
            data-music-control="true"
            aria-label="${isMuted ? 'Nyalakan suara' : 'Bisukan suara'}"
            title="${isMuted ? 'Unmute' : 'Mute'}"
          >
            ${muteIcon}
          </button>
        </div>

        <form id="music-search-form" class="music-search-row ytm-mini-search-row">
          <input
            type="search"
            id="music-search-input"
            class="music-search-input"
            placeholder="Cari lagu atau artis di YT Music..."
            value="${escapeHtml(searchQuery)}"
            aria-label="Cari lagu YT Music"
          />
          <button type="submit" class="music-search-submit-btn" data-music-control="true" aria-label="Cari lagu">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
          </button>
        </form>

        ${(() => {
          const loader = getLoadingProgressMeta({
            isSearching,
            isLoading,
            isSyncingTrends,
            phase: loadingPhase,
            label: loadingLabel,
            progress: loadingProgress,
          });
          return `
            <div id="music-mini-loader-strip" class="ytm-mini-loader-strip" ${loader.active ? '' : 'hidden'} role="status">
              <div class="ytm-mini-loader-head">
                <span class="ytm-mini-loader-label">${escapeHtml(loader.label || 'Memuat...')}</span>
                <span class="ytm-mini-loader-pct mono-num">${loader.percent}%</span>
              </div>
              <div class="ytm-mini-loader-track"><div class="ytm-mini-loader-fill" style="width: ${loader.percent}%"></div></div>
            </div>
          `;
        })()}

        ${
          searchFeedback
            ? `<div class="music-search-note" role="status">${escapeHtml(searchFeedback)}</div>`
            : ''
        }

        ${
          searchResults.length > 0
            ? `<div class="music-search-results" role="listbox" aria-label="Hasil pencarian YT Music">
                ${searchResults
                  .slice(0, 4)
                  .map(
                    (t) => `
                  <div class="music-search-hit-row ${currentTrack?.id === t.id ? 'is-active' : ''}">
                    <button
                      type="button"
                      class="music-search-hit ${currentTrack?.id === t.id ? 'is-active' : ''}"
                      data-music-pick-id="${escapeHtml(t.id)}"
                      data-music-control="true"
                    >
                      <span class="music-search-hit-title">${escapeHtml(t.title)} — ${escapeHtml(t.artist)}</span>
                      <span class="music-search-hit-dur mono-num">${formatAudioTime(t.duration)}</span>
                    </button>
                    <button
                      type="button"
                      class="music-icon-mini-btn ${isTrackInWatchLater(musicLibrary, t) ? 'is-active' : ''}"
                      data-music-wl-id="${escapeHtml(t.id)}"
                      data-music-control="true"
                      title="Simpan ke Tonton Nanti"
                      aria-label="Simpan ${escapeHtml(t.title)} ke Tonton Nanti"
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${
                        isTrackInWatchLater(musicLibrary, t)
                          ? '<circle cx="12" cy="12" r="9" fill="currentColor" stroke="currentColor"/><polyline points="12 7 12 12 15 14" stroke="#ffffff"/>'
                          : '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/>'
                      }</svg>
                    </button>
                  </div>
                `
                  )
                  .join('')}
              </div>`
            : ''
        }

        <div class="music-pop-footer">
          ${
            isOnMusicTab
              ? `<span class="music-drag-tip">Pemutar YouTube Music aktif · Tekan &amp; geser tombol bulat untuk pindah posisi</span>`
              : `<a href="./tools.html?tab=music" class="music-open-hub-link ytm-mini-open-link" data-music-control="true">
                  <span>Buka Tampilan Penuh YouTube Music</span>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
                </a>`
          }
          <button
            type="button"
            id="music-dismiss-fab-btn"
            class="music-dismiss-fab-btn"
            data-music-control="true"
            aria-label="Tutup dan sembunyikan ikon musik sepenuhnya"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>
            <span>Tutup Ikon Musik Sepenuhnya</span>
          </button>
        </div>
      </div>

      <button
        type="button"
        id="music-fab-btn"
        data-music-control="true"
        class="music-fab-btn ytm-fab-btn ${isPlaying ? 'is-playing' : ''}"
        aria-label="${isOpen ? 'Tutup pemutar musik minimalis' : 'Buka pemutar musik YouTube Music (bisa digeser)'}"
        aria-expanded="${isOpen}"
        title="YouTube Music Player · Ketuk untuk buka atau tekan & geser"
      >
        <span class="music-fab-eq" aria-hidden="true">
          <span></span><span></span><span></span>
        </span>
      </button>
    `;

    root.hidden = fabDismissed;
    bindWidgetEvents();
  }

  function attachDragHandlers(fabBtn) {
    if (!fabBtn) return;
    let dragging = false;
    let moved = false;
    let pointerId = null;
    let startClientX = 0;
    let startClientY = 0;
    let originX = 0;
    let originY = 0;

    fabBtn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      dragging = true;
      moved = false;
      pointerId = e.pointerId;
      startClientX = e.clientX;
      startClientY = e.clientY;
      const rect = fabBtn.getBoundingClientRect();
      originX = rect.left;
      originY = rect.top;
      fabBtn.setPointerCapture?.(pointerId);
    });

    fabBtn.addEventListener('pointermove', (e) => {
      if (!dragging || e.pointerId !== pointerId) return;
      const dx = e.clientX - startClientX;
      const dy = e.clientY - startClientY;
      if (!moved && Math.hypot(dx, dy) > 6) {
        moved = true;
        suppressNextFabClick = true;
        fabBtn.classList.add('is-dragging');
      }
      if (!moved) return;
      const fabSize = 44;
      customPos = clampMusicFabPosition({
        x: originX + dx,
        y: originY + dy,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        fabSize,
        margin: 10,
        bottomMargin: getSafeBottomInset(),
      });
      applyRootPosition();
    });

    const finishDrag = (e) => {
      if (!dragging || e.pointerId !== pointerId) return;
      dragging = false;
      fabBtn.classList.remove('is-dragging');
      fabBtn.releasePointerCapture?.(pointerId);
      if (moved && customPos) {
        savePos(customPos);
        updateCartOverlapOffset();
        setTimeout(() => {
          suppressNextFabClick = false;
        }, 120);
      }
    };

    fabBtn.addEventListener('pointerup', finishDrag);
    fabBtn.addEventListener('pointercancel', finishDrag);
  }

  function bindWidgetEvents() {
    const fabBtn = root.querySelector('#music-fab-btn');
    attachDragHandlers(fabBtn);

    fabBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (suppressNextFabClick) {
        suppressNextFabClick = false;
        return;
      }
      isOpen = !isOpen;
      renderWidget();
      // Only auto-start playback on FAB open when Admin Auto-Play policy + Auto-Click-Play are active
      if (
        shouldAutoPlayOnFabOpen({
          siteAutoPlayOnInteraction,
          autoClickPlayEnabled,
          isOpen,
          isPlaying,
          isLoading,
          explicitPaused,
          hasCurrentTrack: Boolean(currentTrack),
        })
      ) {
        controller.playNext({ reason: 'fab-open' });
      }
    });

    root.querySelector('#music-pip-headset-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      controller.activateHeadsetMode();
    });

    root.querySelector('#music-pip-close-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      controller.closePiP();
    });

    root.querySelector('#music-pip-play-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      controller.togglePlayPause();
    });

    root.querySelector('#music-pip-next-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      controller.playNext({ userInitiated: true });
    });

    root.querySelector('#music-mini-pip-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      controller.togglePiP();
    });

    root.querySelector('#music-mini-headset-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      controller.toggleHeadsetMode();
    });

    root.querySelector('#music-autoclick-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      controller.toggleAutoClickPlay();
    });

    root.querySelector('#music-reset-pos-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      customPos = null;
      savePos(null);
      applyRootPosition();
      updateCartOverlapOffset();
      renderWidget();
    });

    root.querySelector('#music-close-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      isOpen = false;
      renderWidget();
    });

    root.querySelector('#music-dismiss-fab-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      controller.dismissFab();
    });

    root.querySelector('#music-playpause-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      controller.togglePlayPause();
    });

    root.querySelector('#music-next-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      controller.playNext({ userInitiated: true });
    });

    root.querySelector('#music-prev-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      controller.playPrev();
    });

    root.querySelector('#music-shuffle-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      controller.toggleShuffle();
      renderWidget();
    });

    root.querySelector('#music-repeat-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      controller.cycleRepeatMode();
      renderWidget();
    });

    root.querySelector('#music-mute-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      controller.toggleMute();
    });

    const slider = root.querySelector('#music-seek-slider');
    slider?.addEventListener('input', () => {
      isSeeking = true;
      const dur = duration || currentTrack?.duration || 180;
      const pctVal = Math.max(0, Math.min(100, Number(slider.value) || 0));
      const targetSec = (pctVal / 100) * dur;
      const timeEl = root.querySelector('#music-time-label');
      const fillEl = root.querySelector('#music-mini-progress-fill');
      if (fillEl) fillEl.style.width = `${pctVal}%`;
      if (timeEl) {
        timeEl.textContent = `${formatAudioTime(targetSec)} / ${formatAudioTime(dur)}`;
      }
    });
    slider?.addEventListener('change', () => {
      controller.seekToPercent(Number(slider.value));
      isSeeking = false;
    });

    root.querySelector('#music-mini-watchlater-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = currentTrack || tracks[0] || SEED_VIRAL_INDO_TRACKS[0];
      if (!target) return;
      controller.toggleWatchLater(target);
    });

    root.querySelector('#music-mini-playlist-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      miniPlaylistPickerOpen = !miniPlaylistPickerOpen;
      miniPlaylistFeedback = '';
      renderWidget();
    });

    root.querySelector('#music-mini-create-pl-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const input = root.querySelector('#music-mini-new-pl-input');
      const name = String(input?.value || '').trim();
      const active = currentTrack || tracks[0] || SEED_VIRAL_INDO_TRACKS[0] || null;
      if (!name) return;
      const pl = controller.createPlaylist(name, active);
      if (pl) {
        miniPlaylistFeedback = active
          ? `Playlist "${pl.name}" dibuat & lagu disimpan!`
          : `Playlist "${pl.name}" berhasil dibuat!`;
        renderWidget();
      }
    });

    root.querySelectorAll('[data-mini-add-pl-id]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const plId = btn.getAttribute('data-mini-add-pl-id');
        const active = currentTrack || tracks[0] || SEED_VIRAL_INDO_TRACKS[0];
        if (!plId || !active) return;
        const added = controller.addTrackToPlaylist(plId, active);
        miniPlaylistFeedback = added
          ? 'Lagu ditambahkan ke playlist.'
          : 'Lagu sudah ada di playlist ini.';
        renderWidget();
      });
    });

    const searchInput = root.querySelector('#music-search-input');
    searchInput?.addEventListener('input', (e) => {
      searchQuery = e.target.value;
    });

    root.querySelector('#music-search-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      e.stopPropagation();
      // Never auto-skip the currently playing song when submitting search
      controller.search(searchInput?.value || '', { autoPlayFirst: false });
    });

    root.querySelectorAll('[data-music-pick-id]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const pickId = btn.getAttribute('data-music-pick-id');
        controller.playTrackById(pickId);
      });
    });

    root.querySelectorAll('[data-music-wl-id]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const wlId = btn.getAttribute('data-music-wl-id');
        const target = findTrackInAllPools(wlId);
        if (target) controller.toggleWatchLater(target);
      });
    });
  }

  const controller = {
    getState: getSnapshot,

    subscribe(cb) {
      if (typeof cb !== 'function') return () => {};
      subscribers.add(cb);
      ensureHlsJs().catch(() => {});
      if (!poolLoaded && !poolPromise) {
        ensureTrackPool();
      }
      cb(getSnapshot(), 'init');
      return () => subscribers.delete(cb);
    },

    enterPiP() {
      const next = applyPipHeadsetTransition('enter-pip');
      return next.isPipOpen;
    },

    closePiP() {
      const next = applyPipHeadsetTransition('close-pip');
      return next.isPipOpen;
    },

    togglePiP() {
      const next = applyPipHeadsetTransition('toggle-pip');
      return next.isPipOpen;
    },

    activateHeadsetMode() {
      const next = applyPipHeadsetTransition('activate-headset');
      return next.pipHeadsetMode;
    },

    toggleHeadsetMode() {
      const action = isPipOpen ? 'activate-headset' : 'toggle-headset';
      const next = applyPipHeadsetTransition(action);
      return next.pipHeadsetMode;
    },

    setEqEnabled(enabled) {
      eqState = { ...eqState, enabled: Boolean(enabled) };
      saveEqState();
      if (eqState.enabled) {
        ensureEqGraphAttached();
      } else {
        applyEqGainsToNodes();
      }
      notifySubscribers('eq');
      return eqState.enabled;
    },

    setEqPreset(presetId) {
      const validPreset = EQ_PRESETS.some((p) => p.id === presetId) ? presetId : 'flat';
      eqState = {
        ...eqState,
        enabled: true,
        presetId: validPreset,
        gains: getEqPresetGains(validPreset),
      };
      saveEqState();
      ensureEqGraphAttached();
      applyEqGainsToNodes();
      notifySubscribers('eq');
      return { ...eqState };
    },

    setEqBandGain(index, gainDb) {
      const idx = Number(index);
      if (!Number.isInteger(idx) || idx < 0 || idx >= EQ_BANDS.length) return;
      const nextGains = [...eqState.gains];
      nextGains[idx] = clampEqGainDb(gainDb);
      eqState = { ...eqState, enabled: true, presetId: 'custom', gains: nextGains };
      saveEqState();
      ensureEqGraphAttached();
      applyEqGainsToNodes();
      notifySubscribers('eq');
    },

    resetEq() {
      eqState = { ...eqState, presetId: 'flat', gains: getEqPresetGains('flat') };
      saveEqState();
      applyEqGainsToNodes();
      notifySubscribers('eq');
    },

    setLyricsEnabled(enabled) {
      lyricsEnabled = Boolean(enabled);
      try {
        localStorage.setItem(MUSIC_LYRICS_ENABLED_KEY, String(lyricsEnabled));
      } catch {
        // Ignore
      }
      const previewTrack = currentTrack || tracks[0] || null;
      if (lyricsEnabled && previewTrack && lyricsState.trackId !== previewTrack.id) {
        fetchLyricsForTrack(previewTrack);
      }
      notifySubscribers('lyrics');
      return lyricsEnabled;
    },

    toggleLyrics() {
      return this.setLyricsEnabled(!lyricsEnabled);
    },

    refreshLyrics() {
      const target = currentTrack || tracks[0] || null;
      if (target) {
        return fetchLyricsForTrack(target, { force: true });
      }
      return Promise.resolve();
    },

    setVideoPreviewEnabled(enabled) {
      videoPreviewEnabled = Boolean(enabled);
      try {
        localStorage.setItem(MUSIC_VIDEO_PREVIEW_KEY, String(videoPreviewEnabled));
      } catch {
        // Ignore
      }
      notifySubscribers('video-preview');
      return videoPreviewEnabled;
    },

    toggleVideoPreview() {
      return this.setVideoPreviewEnabled(!videoPreviewEnabled);
    },

    dismissFab() {
      fabDismissed = true;
      isOpen = false;
      try {
        localStorage.setItem(MUSIC_FAB_HIDDEN_KEY, '1');
      } catch {
        // Ignore
      }
      if (isPlaying || isLoading) {
        this.pause({ external: false });
      }
      if (isPipOpen) {
        this.closePiP();
      }
      root.hidden = true;
      renderWidget();
    },

    restoreFab() {
      if (!fabDismissed && !root.hidden) return;
      fabDismissed = false;
      try {
        localStorage.removeItem(MUSIC_FAB_HIDDEN_KEY);
      } catch {
        // Ignore
      }
      root.hidden = false;
      renderWidget();
    },

    isFabDismissed() {
      return fabDismissed;
    },

    playTrack(track, { startSeconds = 0, queueMode = null, playlistId = '', selectionSource = 'user' } = {}) {
      if (!track) return;
      if (fabDismissed) this.restoreFab();
      trackSelectionSource = selectionSource === 'auto' ? 'auto' : 'user';
      if (queueMode) {
        activeQueueMode = queueMode;
        activeQueuePlaylistId = playlistId || '';
      }
      explicitPaused = false;
      requestSerial += 1;
      executePlaybackNow(track, { startSeconds });
    },

    playTrackById(trackId, options = {}) {
      const target = findTrackInAllPools(trackId);
      if (target) {
        this.playTrack(target, options);
      }
    },

    isInWatchLater(trackOrId) {
      return isTrackInWatchLater(musicLibrary, trackOrId);
    },

    toggleWatchLater(track = currentTrack) {
      const target = track || currentTrack;
      if (!target) return false;
      hydrateTrackStreamFromCache(target);
      const res = toggleTrackInWatchLater(musicLibrary, target);
      musicLibrary = saveMusicLibrary(res.library);
      if (res.added) scheduleStreamPrewarm(200);
      renderWidget();
      notifySubscribers('library');
      return res.added;
    },

    createPlaylist(name, initialTrack = null) {
      if (initialTrack) hydrateTrackStreamFromCache(initialTrack);
      const res = createUserPlaylist(musicLibrary, name, initialTrack);
      musicLibrary = saveMusicLibrary(res.library);
      if (initialTrack) scheduleStreamPrewarm(200);
      renderWidget();
      notifySubscribers('library');
      return res.playlist;
    },

    renamePlaylist(playlistId, nextName) {
      musicLibrary = saveMusicLibrary(renameUserPlaylist(musicLibrary, playlistId, nextName));
      renderWidget();
      notifySubscribers('library');
    },

    deletePlaylist(playlistId) {
      musicLibrary = saveMusicLibrary(deleteUserPlaylist(musicLibrary, playlistId));
      if (activeQueuePlaylistId === playlistId) {
        activeQueueMode = 'catalog';
        activeQueuePlaylistId = '';
      }
      renderWidget();
      notifySubscribers('library');
    },

    addTrackToPlaylist(playlistId, track = currentTrack) {
      const target = track || currentTrack;
      if (!playlistId || !target) return false;
      hydrateTrackStreamFromCache(target);
      const res = addTrackToPlaylist(musicLibrary, playlistId, target);
      musicLibrary = saveMusicLibrary(res.library);
      if (res.added) scheduleStreamPrewarm(200);
      renderWidget();
      notifySubscribers('library');
      return res.added;
    },

    removeTrackFromPlaylist(playlistId, trackId) {
      const res = removeTrackFromPlaylist(musicLibrary, playlistId, trackId);
      musicLibrary = saveMusicLibrary(res.library);
      renderWidget();
      notifySubscribers('library');
      return res.removed;
    },

    playWatchLater({ shuffle = false, startTrackId = null } = {}) {
      const list = musicLibrary.watchLater;
      if (!list || list.length === 0) return false;
      if (shuffle) {
        shuffleEnabled = true;
        try {
          localStorage.setItem(MUSIC_SHUFFLE_KEY, 'true');
        } catch {
          // Ignore
        }
      }
      const startTrack =
        (startTrackId && list.find((t) => t.id === startTrackId)) ||
        (shuffle ? list[Math.floor(Math.random() * list.length)] : list[0]);
      if (!startTrack) return false;
      this.playTrack(startTrack, { queueMode: 'watch-later' });
      return true;
    },

    playPlaylist(playlistId, { shuffle = false, startTrackId = null } = {}) {
      const pl = musicLibrary.playlists.find((p) => p.id === playlistId);
      if (!pl || !pl.tracks || pl.tracks.length === 0) return false;
      if (shuffle) {
        shuffleEnabled = true;
        try {
          localStorage.setItem(MUSIC_SHUFFLE_KEY, 'true');
        } catch {
          // Ignore
        }
      }
      const startTrack =
        (startTrackId && pl.tracks.find((t) => t.id === startTrackId)) ||
        (shuffle ? pl.tracks[Math.floor(Math.random() * pl.tracks.length)] : pl.tracks[0]);
      if (!startTrack) return false;
      this.playTrack(startTrack, { queueMode: 'playlist', playlistId: pl.id });
      return true;
    },

    play() {
      explicitPaused = false;
      pausedDueToBackgroundWait = false;
      backgroundAttemptDoneForTrackId = '';
      if (!currentTrack) {
        this.playNext({ userInitiated: true });
        return;
      }
      const resumeSec = getResumeSecondsForTrack(currentTrack);
      currentTime = resumeSec;
      saveMusicSession({
        explicitPaused: false,
        wasPlaying: true,
        lastTrackId: currentTrack?.id || '',
        lastTrack: currentTrack,
        currentTime: resumeSec,
        trackSelectionSource,
      });
      ensureBackgroundAudioKeepAlive();
      hydrateTrackStreamFromCache(currentTrack);
      if (activeEngine === 'audio-el' || currentTrack.streamUrl) {
        activeEngine = 'audio-el';
        isSwitchingSource = true;
        stopSilentHold();
        const attachStatus = currentTrack.streamUrl ? attachAudioStreamSource(currentTrack.streamUrl) : 'ready';
        audio.muted = isMuted;
        audio.volume = isMuted ? 0 : volume;
        if (resumeSec > 1 && Math.abs((audio.currentTime || 0) - resumeSec) > 2.5) {
          pendingSeekSeconds = resumeSec;
          applyPendingAudioSeek();
        }
        if (attachStatus === 'hls-loading') {
          isSwitchingSource = false;
          isLoading = true;
          isPlaying = true;
          renderWidget();
          notifySubscribers('loading');
          return;
        }
        const p = audio.play();
        isSwitchingSource = false;
        p.then(() => {
          applyPendingAudioSeek();
          isPlaying = true;
          isLoading = false;
          startTimeTicker();
          syncMediaPositionState();
          renderWidget();
          notifySubscribers('play');
        }).catch((err) => {
          if (err?.name === 'AbortError' && (hlsInstance || activeAudioSourceUrl === currentTrack.streamUrl)) {
            return;
          }
          this.playTrack(currentTrack, {
            startSeconds: resumeSec,
            selectionSource: trackSelectionSource,
          });
        });
      } else if (ytReady && ytPlayer?.playVideo) {
        try {
          startSilentHoldForBackgroundTransition();
          if (isMuted) ytPlayer.mute?.();
          else ytPlayer.unMute?.();
          ytPlayer.setVolume?.(Math.round(volume * 100));
          const ytCur = Number(ytPlayer.getCurrentTime?.() || 0);
          if (resumeSec > 2 && ytCur < Math.max(1.5, resumeSec - 4)) {
            pendingYtSeekSeconds = resumeSec;
            ytPlayer.seekTo?.(resumeSec, true);
          }
          ytPlayer.playVideo();
          isPlaying = true;
          startTimeTicker();
          syncMediaPositionState();
          renderWidget();
          notifySubscribers('play');
          // Also retry background audio resolution so subsequent lock/switch swaps seamlessly
          resolveBackgroundStreamForTrack(currentTrack, { allowAltYt: true, priority: true })
            .then((resolvedUrl) => {
              if (resolvedUrl) propagateResolvedStreamToPools(currentTrack, resolvedUrl);
              if (
                resolvedUrl &&
                currentTrack &&
                canHandoffCurrentTrack('play-retry-upgrade')
              ) {
                handoffToBackgroundSafeAudio('play-retry-upgrade');
              }
            })
            .catch(() => {});
        } catch {
          this.playTrack(currentTrack, {
            startSeconds: resumeSec,
            selectionSource: trackSelectionSource,
          });
        }
      } else {
        this.playTrack(currentTrack, {
          startSeconds: resumeSec,
          selectionSource: trackSelectionSource,
        });
      }
    },

    pause({ external = false } = {}) {
      explicitPaused = true;
      pausedDueToBackgroundWait = false;
      pendingPlayTrack = null;
      stopSilentHold({ clearSrc: activeEngine !== 'audio-el' });
      const preservedSec = getResumeSecondsForTrack(currentTrack);
      currentTime = preservedSec;
      if (!audio.paused) audio.pause();
      if (ytReady && ytPlayer?.pauseVideo) {
        try {
          ytPlayer.pauseVideo();
        } catch {
          // Ignore
        }
      }
      isPlaying = false;
      isLoading = false;
      stopTimeTicker();
      releaseWakeLock();
      if (stallRecoverTimer) {
        clearTimeout(stallRecoverTimer);
        stallRecoverTimer = null;
      }
      if (silentAudioCtx && silentAudioCtx.state === 'running') {
        silentAudioCtx.suspend().catch(() => {});
      }
      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
        try {
          navigator.mediaSession.playbackState = 'paused';
        } catch {
          // Ignore
        }
      }
      saveMusicSession({
        explicitPaused: true,
        wasPlaying: false,
        lastTrackId: currentTrack?.id || '',
        lastTrack: currentTrack,
        currentTime: preservedSec,
        trackSelectionSource,
      });
      syncMediaPositionState();
      if (external) {
        lastError = '';
      }
      renderWidget();
      notifySubscribers('pause');
    },

    togglePlayPause() {
      if (isPlaying) this.pause();
      else this.play();
    },

    syncSiteAutoPlayConfig(nextAutoPlay) {
      siteConfigResolved = true;
      const nextPolicy = resolveSiteMusicAutoPlayPolicy({ autoPlayOnInteraction: nextAutoPlay });
      if (typeof window !== 'undefined') {
        window.__manifestudioMusicSiteConfig = {
          resolved: true,
          autoPlayOnInteraction: nextPolicy,
        };
      }
      const prevPolicy = siteAutoPlayOnInteraction;
      const prevAutoClick = autoClickPlayEnabled;
      siteAutoPlayOnInteraction = nextPolicy;
      autoClickPlayEnabled = readSavedAutoClickPlay(siteAutoPlayOnInteraction);
      if (prevPolicy !== siteAutoPlayOnInteraction || prevAutoClick !== autoClickPlayEnabled) {
        renderWidget();
        notifySubscribers('mode');
      }
    },

    toggleAutoClickPlay() {
      autoClickPlayEnabled = !autoClickPlayEnabled;
      saveAutoClickPlay(autoClickPlayEnabled, siteAutoPlayOnInteraction);
      renderWidget();
      notifySubscribers('mode');
    },

    playNext({ userInitiated = false, reason = 'next' } = {}) {
      explicitPaused = false;
      if (userInitiated || reason === 'any-button-click' || reason === 'fab-open') {
        consecutiveErrors = 0;
      }

      if (reason === 'any-button-click' || reason === 'fab-open') {
        activeQueueMode = 'catalog';
        activeQueuePlaylistId = '';
      }
      const nextSelectionSource =
        reason === 'any-button-click' || reason === 'fab-open' || reason === 'error-skip'
          ? 'auto'
          : userInitiated
          ? 'user'
          : trackSelectionSource;

      // Custom Playlist or Watch Later queue navigation
      if (
        (activeQueueMode === 'playlist' || activeQueueMode === 'watch-later') &&
        reason !== 'error-skip'
      ) {
        const list = getActiveQueueList();
        if (list.length > 0) {
          const isHidden = typeof document !== 'undefined' && document.hidden;
          const hiddenReady = list.filter((t) => Boolean(t.streamUrl) && !failedStreamUrls.has(t.streamUrl));
          const pool = isHidden && hiddenReady.length > 0 ? hiddenReady : list;
          let picked = null;
          if (shuffleEnabled && pool.length > 1) {
            const candidates = pool.filter((t) => t.id !== currentTrack?.id);
            picked = candidates[Math.floor(Math.random() * candidates.length)] || pool[0];
          } else {
            const idx = currentTrack ? pool.findIndex((t) => t.id === currentTrack.id) : -1;
            picked = pool[(idx + 1) % pool.length] || pool[0];
          }
          if (picked) {
            this.playTrack(picked, {
              queueMode: activeQueueMode,
              playlistId: activeQueuePlaylistId,
              selectionSource: 'user',
            });
            return;
          }
        }
      }

      const activePool = searchResults.length > 0 && reason === 'ended' && !shuffleEnabled ? searchResults : tracks;
      if (!poolLoaded && !poolPromise) {
        ensureTrackPool();
      }

      const isHiddenNow = !isDesktopBrowser && typeof document !== 'undefined' && Boolean(document.hidden);
      const nextTrack = pickBackgroundSafeNextTrack({
        currentTrack,
        queue: activePool.length > 0 ? activePool : tracks.length > 0 ? tracks : SEED_VIRAL_INDO_TRACKS,
        fallbackPool: [...tracks, ...SEED_VIRAL_INDO_TRACKS],
        isHidden: isHiddenNow,
        shuffle:
          shuffleEnabled ||
          reason === 'any-button-click' ||
          reason === 'fab-open' ||
          reason === 'error-skip' ||
          activePool === tracks,
        repeatMode,
        recentTrackIds,
        blockedVideoIds,
        failedUrls: failedStreamUrls,
      });

      if (nextTrack) {
        this.playTrack(nextTrack, { queueMode: 'catalog', selectionSource: nextSelectionSource });
      } else if (userInitiated && tracks.length > 0) {
        this.playTrack(tracks[0], { queueMode: 'catalog', selectionSource: nextSelectionSource });
      }
    },

    playPrev() {
      explicitPaused = false;
      if (currentTime > 5) {
        this.seekToSeconds(0);
        return;
      }
      if (playHistory.length > 1) {
        playHistory.pop(); // Remove current
        const prevTrack = playHistory[playHistory.length - 1];
        if (prevTrack) {
          this.playTrack(prevTrack);
          return;
        }
      }
      this.playNext({ userInitiated: true });
    },

    seekToPercent(percent) {
      const pct = Math.max(0, Math.min(100, Number(percent) || 0));
      const dur = duration || currentTrack?.duration || 180;
      const targetSec = (pct / 100) * dur;
      this.seekToSeconds(targetSec);
    },

    seekToSeconds(sec) {
      const dur = duration || currentTrack?.duration || 180;
      const targetSec = Math.max(0, Math.min(dur, Number(sec) || 0));
      currentTime = targetSec;
      recordGoodPosition(currentTrack, targetSec, { force: true });
      if (activeEngine === 'audio-el') {
        if (mseState && typeof mseState.onSeek === 'function' && mseState.sidx) {
          mseState.onSeek(targetSec);
        }
        if (Number.isFinite(audio.duration) && audio.duration > 0 && audio.readyState >= 1) {
          audio.currentTime = targetSec;
          pendingSeekSeconds = 0;
        } else {
          pendingSeekSeconds = targetSec;
          applyPendingAudioSeek();
        }
      } else if (ytReady && ytPlayer?.seekTo) {
        try {
          pendingYtSeekSeconds = targetSec;
          ytPlayer.seekTo(targetSec, true);
        } catch {
          // Ignore seek error
        }
      }
      saveMusicSession({
        explicitPaused,
        wasPlaying: isPlaying,
        lastTrackId: currentTrack?.id || '',
        lastTrack: currentTrack,
        currentTime: targetSec,
      });
      syncMediaPositionState();
      syncPopoverProgressDom();
      notifySubscribers('seek');
    },

    setVolume(val) {
      const next = Math.max(0, Math.min(1, Number(val)));
      if (!Number.isFinite(next)) return;
      volume = next;
      isMuted = next === 0;
      saveVolume(volume);
      audio.volume = volume;
      audio.muted = isMuted;
      if (ytReady && ytPlayer) {
        try {
          ytPlayer.setVolume?.(Math.round(volume * 100));
          if (isMuted) ytPlayer.mute?.();
          else ytPlayer.unMute?.();
        } catch {
          // Ignore
        }
      }
      renderWidget();
      notifySubscribers('volume');
    },

    toggleMute() {
      isMuted = !isMuted;
      audio.muted = isMuted;
      if (ytReady && ytPlayer) {
        try {
          if (isMuted) ytPlayer.mute?.();
          else {
            ytPlayer.unMute?.();
            ytPlayer.setVolume?.(Math.round(volume * 100));
          }
        } catch {
          // Ignore
        }
      }
      renderWidget();
      notifySubscribers('volume');
    },

    toggleShuffle() {
      shuffleEnabled = !shuffleEnabled;
      try {
        localStorage.setItem(MUSIC_SHUFFLE_KEY, String(shuffleEnabled));
      } catch {
        // Ignore
      }
      notifySubscribers('mode');
    },

    cycleRepeatMode() {
      const order = ['all', 'one', 'off'];
      const idx = order.indexOf(repeatMode);
      repeatMode = order[(idx + 1) % order.length];
      try {
        localStorage.setItem(MUSIC_REPEAT_KEY, repeatMode);
      } catch {
        // Ignore
      }
      notifySubscribers('mode');
    },

    async refreshCategories() {
      return refreshRealtimeCategories({ force: true });
    },

    async loadPresetPlaylist(presetId) {
      const preset = liveCategories.find((p) => p.id === presetId) || liveCategories[0] || MUSIC_PRESET_CATEGORIES[0];
      activeCategory = preset.id;
      isSearching = true;
      searchQuery = '';
      searchResults = [];
      searchFeedback = '';
      beginLoadingProgress('category', `Memuat kategori "${preset.label}" dari YT Music...`, 24);
      renderWidget();
      notifySubscribers('search');
      try {
        const dateKey = getLocalDateKey();
        if (preset.id === 'trending-live') {
          const liveDaily = await fetchEdgeDailyTrending(dateKey, { forceRefresh: false }).catch(() => []);
          advanceLoadingProgress(78, `Menyusun chart harian "${preset.label}"...`);
          const dailyPool = buildDailyFreshTrackPool({
            liveTracks: liveDaily,
            seedTracks: SEED_VIRAL_INDO_TRACKS,
            blockedVideoIds,
            dateKey,
            maxTracks: 60,
          });
          if (dailyPool.length > 0) {
            dailyPool.forEach(hydrateTrackStreamFromCache);
            tracks = dailyPool;
          }
        } else {
          const jobs = (preset.queries || []).slice(0, 2).map((q) =>
            fetchYtMusicSearch(q, {
              genre: preset.label,
              isIndonesianViral: /indo|koplo|dj|galau|religi|nostalgia|daerah|trending/i.test(preset.id),
              limit: 16,
            }).catch(() => [])
          );
          const settled = await Promise.all(jobs);
          advanceLoadingProgress(76, `Menyusun daftar putar "${preset.label}"...`);
          const merged = new Map();
          for (const group of settled) {
            for (const t of group) {
              const key = t?.videoId ? `yt-${t.videoId}` : t?.id;
              if (key && (!t.videoId || !blockedVideoIds.has(t.videoId)) && !merged.has(key)) {
                merged.set(key, t);
              }
            }
          }
          // Only mix local seeds when live YT Music returned sparse results (< 8 tracks)
          if (merged.size < 8) {
            for (const seed of SEED_VIRAL_INDO_TRACKS) {
              if (
                preset.id === 'viral-indo' ||
                seed.genre.toLowerCase().includes(preset.id.split('-')[0])
              ) {
                if (!merged.has(seed.id)) merged.set(seed.id, seed);
              }
            }
          }
          const combinedRaw = [...merged.values()];
          const filtered = filterPresetCategoryTracks(combinedRaw, {
            minSeconds: MIN_FULL_TRACK_SECONDS,
            maxSeconds: 900,
          });
          const finalPool = filtered.length >= 6 ? filtered : combinedRaw;
          if (finalPool.length > 0) {
            finalPool.forEach(hydrateTrackStreamFromCache);
            tracks = shuffleTracksFisherYates(finalPool);
          }
        }
      } catch {
        // Keep existing pool on transient failure
      }
      isSearching = false;
      finishLoadingProgress();
      renderWidget();
      notifySubscribers('pool');
      scheduleStreamPrewarm(160);
    },

    async search(term, { autoPlayFirst = false } = {}) {
      const q = String(term || '').trim();
      searchQuery = q;
      if (!q) {
        this.clearSearch();
        return;
      }
      const mySerial = ++requestSerial;
      isSearching = true;
      searchFeedback = '';
      beginLoadingProgress('searching', `Mencari "${q}" di YouTube Music...`, 22);
      renderWidget();
      notifySubscribers('search');

      try {
        const directId = extractYouTubeVideoId(q);
        let fetched = [];
        if (directId) {
          advanceLoadingProgress(48, 'Membaca metadata tautan YouTube...');
          const oe = await fetchJsonTimeout(
            `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${directId}`)}&format=json`,
            5000
          ).catch(() => null);
          const directTrack = normalizeYtMusicTrack({
            videoId: directId,
            title: oe?.title || `Lagu YT (${directId})`,
            artist: oe?.author_name || 'YT Music',
            duration: 180,
            genre: 'YT Music',
            isIndonesianViral: true,
          });
          if (directTrack) {
            await resolveBackgroundStreamForTrack(directTrack).catch(() => {});
            fetched = [directTrack];
          }
        } else {
          fetched = await fetchYtMusicSearch(q, {
            genre: 'Pencarian YT Music',
            isIndonesianViral: /indo|viral|dj|koplo|galau|remix|bernadya|hindia|tulus|mahalini|tenxi|nd[x]*/i.test(q),
            limit: 40,
            exactYoutubeMusicOnly: true,
          });
        }

        if (mySerial !== requestSerial) return;
        advanceLoadingProgress(86, 'Menyusun hasil asli YouTube Music...');

        const byId = new Map();
        for (const r of fetched) {
          const key = r?.videoId ? `yt-${r.videoId}` : r?.id;
          if (key && !byId.has(key)) {
            byId.set(key, r);
          }
        }
        const finalResults = [...byId.values()];
        searchResults = finalResults;

        if (finalResults.length > 0) {
          finalResults.forEach(hydrateTrackStreamFromCache);
          const allMap = new Map(tracks.map((t) => [t.id, t]));
          for (const item of finalResults) {
            if (!allMap.has(item.id)) allMap.set(item.id, item);
          }
          tracks = [...allMap.values()];
          searchFeedback = '';
          scheduleStreamPrewarm(120);
          if (autoPlayFirst) {
            this.playTrack(finalResults[0], { selectionSource: 'user' });
          }
        } else {
          searchFeedback = `Belum ada hasil dari YouTube Music untuk "${q}". Periksa kata kunci atau coba tekan Cari lagi.`;
        }
      } catch {
        searchResults = [];
        searchFeedback = `Gagal memuat hasil langsung dari YouTube Music untuk "${q}". Silakan coba tekan Cari lagi.`;
      }

      isSearching = false;
      finishLoadingProgress();
      renderWidget();
      notifySubscribers('search');
    },

    clearSearch() {
      searchQuery = '';
      searchResults = [];
      searchFeedback = '';
      isSearching = false;
      finishLoadingProgress();
      renderWidget();
      notifySubscribers('search');
    },
  };

  controllerSingleton = controller;
  if (typeof window !== 'undefined') {
    window.__manifestudioMusic = controller;
  }

  function triggerSeamlessAutoNext(sourceReason = 'ended') {
    if (explicitPaused) return;
    const now = Date.now();
    if (now - lastAutoNextAt < 1200) return;
    lastAutoNextAt = now;
    ensureBackgroundAudioKeepAlive();
    if (repeatMode === 'one' && currentTrack) {
      executePlaybackNow(currentTrack, { startSeconds: 0 });
    } else if (repeatMode === 'off' && !shuffleEnabled) {
      isPlaying = false;
      stopTimeTicker();
      renderWidget();
      notifySubscribers('ended');
    } else {
      controller.playNext({ reason: sourceReason });
    }
  }

  // Native HTML5 <audio> lifecycle listeners (continues playing & auto-advancing when screen is off or tab is hidden!)
  ['loadedmetadata', 'durationchange', 'canplay'].forEach((evName) => {
    audio.addEventListener(evName, () => {
      if (isSilentHoldAudioSource() || isUnlockingAudio || activeEngine !== 'audio-el') return;
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        // Runtime guard: reject any short preview stream (< 75s) and switch to full-length track
        if (audio.duration < MIN_FULL_TRACK_SECONDS && currentTrack) {
          const badSrc = audio.src || currentTrack.streamUrl || '';
          invalidateCachedStreamUrl(currentTrack.videoId, badSrc);
          recordAudioFailureForTrack(currentTrack, badSrc, currentTrack.streamSource);
          currentTrack.streamUrl = '';
          const isHiddenNow = typeof document !== 'undefined' && Boolean(document.hidden);
          if ((isDesktopBrowser || !isHiddenNow) && currentTrack.videoId && !failedYtIframeVideoIds.has(currentTrack.videoId)) {
            startYoutubePlaybackForTrack(currentTrack, getResumeSecondsForTrack(currentTrack), { quietSwap: true });
          } else {
            controller.playNext({ reason: 'short-stream-skip' });
          }
          return;
        }
        duration = audio.duration;
      }
      applyPendingAudioSeek();
    });
  });

  audio.addEventListener('play', () => {
    if (isSilentHoldAudioSource() || isUnlockingAudio || activeEngine !== 'audio-el') return;
    audioElUnlocked = true;
    autoResumeAttempts = 0;
    const isTrulyPlaying = audio.readyState >= 3 || (audio.currentTime || 0) >= 0.25;
    isPlaying = true;
    if (isTrulyPlaying) {
      isLoading = false;
      finishLoadingProgress();
    }
    lastError = '';
    applyPendingAudioSeek();
    startTimeTicker();
    syncMediaSession(currentTrack);
    syncMediaPositionState();
    renderWidget();
    notifySubscribers(isTrulyPlaying ? 'play' : 'loading');
  });

  audio.addEventListener('playing', () => {
    if (isSilentHoldAudioSource() || isUnlockingAudio || activeEngine !== 'audio-el') return;
    if (isYoutubeBridgeStreamUrl(activeAudioSourceUrl) && currentTrack?.videoId) {
      markBridgeWarmed(currentTrack.videoId);
    }
    const wasLoadingOrPaused = !isPlaying || isLoading || Boolean(lastError);
    try {
      if (ytReady && ytPlayer?.pauseVideo) ytPlayer.pauseVideo();
    } catch {
      // Ignore YT pause error
    }
    isPlaying = true;
    isLoading = false;
    finishLoadingProgress();
    lastError = '';
    consecutiveErrors = 0;
    applyPendingAudioSeek();
    startTimeTicker();
    syncMediaSession(currentTrack);
    syncMediaPositionState();
    if (wasLoadingOrPaused) {
      renderWidget();
      notifySubscribers('play');
      scheduleStreamPrewarm(600);
    }
  });

  // Native timeupdate fires even when setInterval is throttled in background tabs or locked screens!
  // We also trigger auto-next 0.8s before track end so mobile OS audio focus never drops between tracks.
  audio.addEventListener('timeupdate', () => {
    if (isSilentHoldAudioSource() || isUnlockingAudio || activeEngine !== 'audio-el' || isSeeking || isSwitchingSource) {
      return;
    }
    const cur = Number.isFinite(audio.currentTime) ? audio.currentTime : currentTime;
    const dur =
      Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : duration || currentTrack?.duration || 0;

    if (shouldIgnoreTimeUpdateDuringPendingSeek({ pendingSeekSeconds, reportedTime: cur })) {
      applyPendingAudioSeek();
      return;
    }
    if (hasPendingSeekSettled({ pendingSeekSeconds, reportedTime: cur })) {
      pendingSeekSeconds = 0;
    }

    if (dur > 10 && cur >= dur - 0.8 && !explicitPaused) {
      triggerSeamlessAutoNext('ended');
      return;
    }

    if (isLoading && cur >= 0.15 && !audio.paused && activeEngine === 'audio-el') {
      isLoading = false;
      finishLoadingProgress();
      renderWidget();
      notifySubscribers('play');
    }

    if (Math.abs(cur - currentTime) >= 0.2 || Math.abs(dur - duration) >= 1) {
      const now = Date.now();
      currentTime = cur;
      currentTimeUpdatedAtMs = now;
      if (dur > 0) duration = dur;
      recordGoodPosition(currentTrack, cur);
      if (now - lastSessionSaveAt >= 1800) {
        lastSessionSaveAt = now;
        saveMusicSession({
          explicitPaused,
          wasPlaying: true,
          lastTrackId: currentTrack?.id || '',
          lastTrack: currentTrack,
          currentTime: cur,
          trackSelectionSource,
        });
      }
      syncMediaPositionState();
      syncPopoverProgressDom();
      notifySubscribers('time');
    }
  });

  audio.addEventListener('pause', () => {
    if (isUnlockingAudio || isSwitchingSource) return;
    if (isSilentHoldAudioSource()) {
      if (!explicitPaused && (isPlaying || isLoading)) {
        ensureBackgroundAudioKeepAlive();
        audio.play().catch(() => {});
      }
      return;
    }
    if (activeEngine !== 'audio-el') return;
    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration || 0;
    // If paused right at the end of track while in background, advance immediately
    if (!explicitPaused && (audio.ended || (dur > 10 && audio.currentTime >= dur - 1.2))) {
      triggerSeamlessAutoNext('ended');
      return;
    }
    const recentlyTransitioned = Date.now() - lastFocusTransitionAt < 6500;
    const isHiddenNow = typeof document !== 'undefined' && (document.hidden || !document.hasFocus?.());
    // Whenever user did NOT click Pause (explicitPaused === false) and audio stopped transiently
    // due to screen lock, tab switch, or app exit, auto-resume cleanly & keep watchdog alive!
    if (!explicitPaused && !audio.ended && audio.src && (isHiddenNow || recentlyTransitioned || isLoading) && autoResumeAttempts < 3) {
      autoResumeAttempts += 1;
      ensureBackgroundAudioKeepAlive();
      startBackgroundWatchdog();
      const attemptResume = () => {
        if (!explicitPaused && activeEngine === 'audio-el' && !isSilentHold && audio.paused && !audio.ended && audio.src && !isSwitchingSource) {
          ensureBackgroundAudioKeepAlive();
          audio.play().catch(() => {});
        }
      };
      audio.play().catch((err) => {
        if (err?.name === 'NotAllowedError' && !isHiddenNow && !recentlyTransitioned) {
          isPlaying = false;
          stopTimeTicker();
          renderWidget();
          notifySubscribers('pause');
        }
      });
      setTimeout(attemptResume, 350);
      setTimeout(attemptResume, 1100);
      return;
    }
    isPlaying = false;
    stopTimeTicker();
    syncMediaPositionState();
    renderWidget();
    notifySubscribers('pause');
  });

  audio.addEventListener('ended', () => {
    if (isSilentHoldAudioSource() || isUnlockingAudio || activeEngine !== 'audio-el') return;
    triggerSeamlessAutoNext('ended');
  });

  const resetStallTracker = (trackId = '') => {
    if (stallRecoverTimer) {
      clearTimeout(stallRecoverTimer);
      stallRecoverTimer = null;
    }
    stallTracker.trackId = trackId;
    stallTracker.prevTime = 0;
    stallTracker.prevBufEnd = 0;
    stallTracker.lastProgressAtMs = Date.now();
    stallTracker.attempts = 0;
  };

  const scheduleLongTrackStallRecovery = (overrideDelayMs = 0) => {
    if (stallRecoverTimer) clearTimeout(stallRecoverTimer);
    const trackedEpoch = playbackEpoch;
    const trackedId = currentTrack?.id || '';
    const nowInit = Date.now();
    if (stallTracker.trackId !== trackedId) {
      stallTracker.trackId = trackedId;
      stallTracker.prevTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      stallTracker.prevBufEnd = getBufferedEndForTime(audio, stallTracker.prevTime);
      stallTracker.lastProgressAtMs = nowInit;
      stallTracker.attempts = 0;
    }
    const waitMs = overrideDelayMs > 0 ? overrideDelayMs : 6000;
    stallRecoverTimer = setTimeout(async () => {
      stallRecoverTimer = null;
      if (
        trackedEpoch !== playbackEpoch ||
        explicitPaused ||
        !isPlaying ||
        activeEngine !== 'audio-el' ||
        isSilentHold ||
        !currentTrack ||
        currentTrack.id !== trackedId
      ) {
        return;
      }
      const now = Date.now();
      const curTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      const bufAhead = getBufferedAheadSec(audio);
      const bufEnd = curTime + bufAhead;
      const decision = computeNextStallRecoveryAction({
        readyState: audio.readyState,
        paused: audio.paused,
        currentTime: curTime,
        bufferedAheadSec: bufAhead,
        prevCheckTime: stallTracker.prevTime,
        prevBufferedEnd: stallTracker.prevBufEnd,
        elapsedSinceProgressMs: now - stallTracker.lastProgressAtMs,
        attempts: stallTracker.attempts,
        maxAttempts: 3,
      });
      if (mseState && mseState.pumping && !mseState.destroyed) {
        stallTracker.lastProgressAtMs = now;
        scheduleLongTrackStallRecovery(5000);
        return;
      }
      if (decision.reason === 'progressing') {
        stallTracker.prevTime = curTime;
        stallTracker.prevBufEnd = bufEnd;
        stallTracker.lastProgressAtMs = now;
        scheduleLongTrackStallRecovery(decision.nextDelayMs);
        return;
      }
      if (decision.action === 'nudge-play') {
        ensureBackgroundAudioKeepAlive();
        audio.play().catch(() => {});
        scheduleLongTrackStallRecovery(decision.nextDelayMs);
        return;
      }
      if (decision.action === 'wait' && decision.nextDelayMs > 0) {
        scheduleLongTrackStallRecovery(decision.nextDelayMs);
        return;
      }
      if (decision.action !== 'refresh') {
        return;
      }
      stallTracker.attempts += 1;
      stallTracker.lastProgressAtMs = now;
      const resumeSec = getResumeSecondsForTrack(currentTrack);
      const refreshed = await resolveBackgroundStreamForTrack(currentTrack, {
        allowAltYt: true,
        bypassCache: true,
        priority: true,
      }).catch(() => '');
      if (
        refreshed &&
        trackedEpoch === playbackEpoch &&
        !explicitPaused &&
        activeEngine === 'audio-el' &&
        currentTrack?.id === trackedId
      ) {
        executePlaybackNow(currentTrack, { startSeconds: resumeSec, isRetry: true });
      }
    }, waitMs);
  };

  audio.addEventListener('playing', () => {
    resetStallTracker(currentTrack?.id || '');
    autoResumeAttempts = 0;
    if (currentTrack) {
      syncMediaSession(currentTrack);
    }
    if (eqState.enabled) {
      ensureEqGraphAttached();
    }
  });

  audio.addEventListener('waiting', () => {
    if (isSilentHold || isUnlockingAudio || activeEngine !== 'audio-el' || explicitPaused) return;
    scheduleLongTrackStallRecovery();
  });

  audio.addEventListener('stalled', () => {
    if (isSilentHold || isUnlockingAudio || activeEngine !== 'audio-el' || explicitPaused) return;
    ensureBackgroundAudioKeepAlive();
    if (audio.paused && isPlaying && getBufferedAheadSec(audio) >= 1) {
      audio.play().catch(() => {});
    }
    scheduleLongTrackStallRecovery();
  });

  async function recoverFromAudioPlaybackError(explicitFailedSrc = '') {
    if (isSilentHold || isUnlockingAudio || isSwitchingSource || activeEngine !== 'audio-el' || explicitPaused) return;
    const myEpoch = playbackEpoch;
    const failedTrack = currentTrack;
    const resumeSec = getResumeSecondsForTrack(failedTrack);
    const failedSrc =
      explicitFailedSrc || failedTrack?.streamUrl || activeAudioSourceUrl || audio.currentSrc || audio.src || '';
    const failedSource = failedTrack?.streamSource || '';
    recordAudioFailureForTrack(failedTrack, failedSrc, failedSource);
    if (failedTrack?.videoId) {
      const vid = failedTrack.videoId;
      invalidateCachedStreamUrl(vid, failedSrc);
      if (shouldPoisonExactYoutubeIdOnError({ videoId: vid, failedStreamUrl: failedSrc })) {
        failedExactVideoIds.add(vid);
      }
    }
    if (failedTrack) {
      failedTrack.streamUrl = '';
    }
    // Attempt retry using a DIFFERENT verified background-safe source (SoundCloud/Audius) before yt-iframe!
    const retriesSoFar = failedTrack?.id ? (audioRetryCountByTrackId.get(failedTrack.id) || 0) : 99;
    if (failedTrack && retriesSoFar < 2 && !explicitPaused) {
      const queuedFallback = consumeNextFallbackStream(failedTrack);
      const canFastYtFallback =
        Boolean(failedTrack.videoId) &&
        !failedYtIframeVideoIds.has(failedTrack.videoId) &&
        (isDesktopBrowser || typeof document === 'undefined' || !document.hidden);
      const resolveFallback = () => {
        const p = resolveBackgroundStreamForTrack(failedTrack, {
          allowAltYt: true,
          bypassCache: true,
          priority: true,
        }).catch(() => '');
        return canFastYtFallback
          ? Promise.race([p, new Promise((resolve) => setTimeout(() => resolve(''), 4000))])
          : p;
      };
      const altResolved = queuedFallback || (await resolveFallback());
      if (
        myEpoch === playbackEpoch &&
        altResolved &&
        !failedStreamUrls.has(altResolved) &&
        currentTrack?.id === failedTrack.id &&
        !explicitPaused &&
        shouldAllowSameTrackAudioRetry({
          streamSource: failedTrack.streamSource,
          streamUrl: altResolved,
          edgeYoutubeFailed:
            failedEdgeYoutubeIds.has(failedTrack.id) || (failedTrack.videoId && failedEdgeYoutubeIds.has(failedTrack.videoId)),
          bridgeYoutubeFailed:
            failedBridgeYoutubeIds.has(failedTrack.id) || (failedTrack.videoId && failedBridgeYoutubeIds.has(failedTrack.videoId)),
          retryCount: retriesSoFar,
          maxRetries: 2,
        })
      ) {
        audioRetryCountByTrackId.set(failedTrack.id, retriesSoFar + 1);
        propagateResolvedStreamToPools(failedTrack, altResolved);
        executePlaybackNow(failedTrack, { startSeconds: resumeSec, isRetry: true });
        return;
      }
    }
    if (myEpoch !== playbackEpoch || explicitPaused || currentTrack?.id !== failedTrack?.id) return;
    if (
      failedTrack?.videoId &&
      !failedYtIframeVideoIds.has(failedTrack.videoId) &&
      (isDesktopBrowser || typeof document === 'undefined' || !document.hidden)
    ) {
      startYoutubePlaybackForTrack(failedTrack, resumeSec, { quietSwap: true });
      return;
    }
    if (failedTrack?.videoId && trackSelectionSource !== 'user') {
      blockedVideoIds.add(failedTrack.videoId);
      tracks = tracks.filter((t) => t.videoId !== failedTrack.videoId);
    }
    consecutiveErrors += 1;
    if (shouldAutoSkipOnPlaybackError({ trackSelectionSource, consecutiveErrors }) && tracks.length > 0) {
      lastError = 'Mengganti ke lagu YT Music lain yang tersedia...';
      controller.playNext({ reason: 'error-skip' });
    } else {
      isPlaying = false;
      isLoading = false;
      finishLoadingProgress();
      stopSilentHoldAndSyncPaused({ pauseYt: true });
      lastError =
        trackSelectionSource === 'user'
          ? 'Sumber audio lagu ini sedang bermasalah. Ketuk Putar untuk coba lagi atau buka di YT.'
          : 'Pemutar YT Music sedang menunggu koneksi atau memilih lagu lain.';
      renderWidget();
      notifySubscribers('error');
    }
  }

  audio.addEventListener('error', async () => {
    if (isSilentHold || isUnlockingAudio || isSwitchingSource || activeEngine !== 'audio-el' || explicitPaused) return;
    // If chunked MSE encountered a media error on a YouTube Bridge stream, gracefully fall back to native <audio src> once
    if (mseState && activeAudioSourceUrl && !mseBypassUrls.has(activeAudioSourceUrl)) {
      const bridgeUrl = activeAudioSourceUrl;
      const resumeSec = getResumeSecondsForTrack(currentTrack);
      mseBypassUrls.add(bridgeUrl);
      destroyChunkedMse();
      configureAudioCors(bridgeUrl);
      audio.src = bridgeUrl;
      audio.muted = isMuted;
      audio.volume = isMuted ? 0 : volume;
      startMountedNativePlayback(bridgeUrl, { startSeek: resumeSec });
      return;
    }
    await recoverFromAudioPlaybackError();
  });

  function keepAudioAliveOnLifecycle(reason = 'visibility') {
    const now = Date.now();
    if (shouldSuppressTransientLifecycleBurst({ lastEventAtMs: lastLifecycleEventAtMs, nowMs: now, minGapMs: 600 })) {
      return;
    }
    lastLifecycleEventAtMs = now;
    lastFocusTransitionAt = now;
    hiddenTransitionAt = now;
    if (explicitPaused) return;
    if (isPlaying || isLoading) {
      const resumeSec = getResumeSecondsForTrack(currentTrack);
      saveMusicSession({
        explicitPaused: false,
        wasPlaying: true,
        lastTrackId: currentTrack?.id || '',
        lastTrack: currentTrack,
        currentTime: resumeSec,
        trackSelectionSource,
      });

      // If native <audio> is ALREADY playing a real background-safe stream, do NOT disrupt it
      // with AudioContext oscillators or PiP DOM mutations on mobile tab-switch / browser exit!
      const isPlayingRealNativeAudio =
        activeEngine === 'audio-el' &&
        !isSilentHold &&
        Boolean(audio.src || activeAudioSourceUrl) &&
        !audio.paused &&
        !audio.error;
      if (isPlayingRealNativeAudio) {
        syncMediaSession(currentTrack);
        syncMediaPositionState();
        return;
      }

      ensureBackgroundAudioKeepAlive();
      if (activeEngine === 'yt-iframe') {
        if (isDesktopBrowser) {
          const ytState = getYtPlayerStateSafe();
          if (ytReady && ytPlayer && ytState !== 1 && ytState !== 3) {
            try {
              ytPlayer.playVideo?.();
            } catch {
              // Ignore
            }
          }
          if (canHandoffCurrentTrack(reason)) {
            handoffToBackgroundSafeAudio(reason, resumeSec);
          }
        } else {
          startSilentHoldForBackgroundTransition({ force: true });
          if (
            currentTrack &&
            backgroundAttemptDoneForTrackId === currentTrack.id &&
            !currentTrack.streamUrl &&
            !canHandoffCurrentTrack(reason)
          ) {
            if (trackSelectionSource !== 'user' && tracks.some((t) => Boolean(t.streamUrl) && !failedStreamUrls.has(t.streamUrl))) {
              controller.playNext({ reason: 'bg-fallback' });
              return;
            }
            pauseSilentHoldOnBackgroundFailure('bg-unavailable');
            return;
          }
          if (bridgeWarmPollActive && currentTrack && bridgeWarmWaitTrackId === currentTrack.id) {
            return;
          }
          if (canHandoffCurrentTrack(reason)) {
            handoffToBackgroundSafeAudio(reason, resumeSec).then((ok) => {
              if (
                !ok &&
                !bridgeWarmPollActive &&
                !explicitPaused &&
                document.hidden &&
                trackSelectionSource !== 'user' &&
                tracks.some((t) => Boolean(t.streamUrl) && !failedStreamUrls.has(t.streamUrl))
              ) {
                controller.playNext({ reason: 'bg-fallback' });
              }
            });
          }
        }
      } else if (audio.ended) {
        triggerSeamlessAutoNext('ended');
      } else if (audio.paused && (audio.src || activeAudioSourceUrl) && !isSwitchingSource) {
        if (!isSilentHold && audio.currentTime < 1.5 && resumeSec > 2) {
          pendingSeekSeconds = resumeSec;
          applyPendingAudioSeek();
        }
        audio.play().then(() => applyPendingAudioSeek()).catch(() => {});
      }
      syncMediaSession(currentTrack);
      syncMediaPositionState();
    }
  }

  function resumePlaybackOnForegroundReturn(reason = 'return-visible') {
    const now = Date.now();
    lastFocusTransitionAt = now;
    hiddenTransitionAt = 0;
    autoResumeAttempts = 0;
    const saved = readMusicSession();
    if (
      explicitPaused ||
      (!saved.wasPlaying && !isPlaying && !isLoading && !pausedDueToBackgroundWait) ||
      !currentTrack
    ) {
      return;
    }
    const wasPausedOnBgWait = pausedDueToBackgroundWait;
    pausedDueToBackgroundWait = false;
    const resumeSec = getResumeSecondsForTrack(currentTrack);
    if (activeEngine === 'audio-el') {
      if (audio.ended) {
        triggerSeamlessAutoNext('ended');
      } else if (isLoading && isSilentHold) {
        // Already actively resolving a stream in flight — do NOT restart executePlaybackNow and cause ghost flicker!
        return;
      } else if (!audio.paused && !isSilentHold && !audio.error) {
        if (lastError) {
          lastError = '';
          renderWidget();
          notifySubscribers('play');
        }
        syncMediaPositionState();
        return;
      } else if (audio.error || (!audio.src && !activeAudioSourceUrl) || isSilentHold) {
        const trackFailedRecently =
          (lastAudioFailureAtByTrackId.get(currentTrack.id) || 0) > 0 &&
          now - (lastAudioFailureAtByTrackId.get(currentTrack.id) || 0) < 15000;
        if (trackFailedRecently && currentTrack.videoId && !failedYtIframeVideoIds.has(currentTrack.videoId)) {
          startYoutubePlaybackForTrack(currentTrack, resumeSec, { quietSwap: true });
          return;
        }
        executePlaybackNow(currentTrack, { startSeconds: resumeSec, isRetry: true });
      } else {
        if (audio.currentTime < 1.5 && resumeSec > 2) {
          pendingSeekSeconds = resumeSec;
          applyPendingAudioSeek();
        }
        if (audio.paused && !isSwitchingSource) {
          audio
            .play()
            .then(() => {
              applyPendingAudioSeek();
              if (lastError) {
                lastError = '';
                renderWidget();
                notifySubscribers('play');
              }
            })
            .catch(() => {
              if (currentTrack?.videoId && !failedYtIframeVideoIds.has(currentTrack.videoId)) {
                startYoutubePlaybackForTrack(currentTrack, resumeSec, { quietSwap: true });
              }
            });
        }
      }
    } else if (activeEngine === 'yt-iframe') {
      const ytStateNow = getYtPlayerStateSafe();
      hydrateTrackStreamFromCache(currentTrack);
      const isColdBridgeOnReturn =
        Boolean(currentTrack.streamUrl) &&
        isYoutubeBridgeStreamUrl(currentTrack.streamUrl) &&
        !isBridgeWarmed(currentTrack.videoId || currentTrack.streamUrl);
      if (ytStateNow === 1 || ytStateNow === 3) {
        if (lastError) {
          lastError = '';
          renderWidget();
          notifySubscribers('play');
        }
        if (isColdBridgeOnReturn && (!bridgeWarmWaitTrackId || bridgeWarmWaitTrackId !== currentTrack.id)) {
          warmAndUpgradeColdBridgeTrack(currentTrack.streamUrl, currentTrack, playbackEpoch);
        }
        syncMediaPositionState();
        return;
      }
      if (isColdBridgeOnReturn) {
        if (!bridgeWarmWaitTrackId || bridgeWarmWaitTrackId !== currentTrack.id) {
          warmAndUpgradeColdBridgeTrack(currentTrack.streamUrl, currentTrack, playbackEpoch);
        }
      } else if (currentTrack.streamUrl && canHandoffCurrentTrack(reason)) {
        handoffToBackgroundSafeAudio(reason, resumeSec);
        return;
      }
      // Resume YT IFrame cleanly at saved timestamp immediately while foreground is back
      if (ytReady && ytPlayer?.playVideo) {
        try {
          if (wasPausedOnBgWait && !isSilentHold && backgroundAttemptDoneForTrackId !== currentTrack.id) {
            startSilentHoldForBackgroundTransition({ force: true });
          }
          const ytCur = Number(ytPlayer.getCurrentTime?.() || 0);
          if (resumeSec > 2 && ytCur < Math.max(1.5, resumeSec - 4)) {
            pendingYtSeekSeconds = resumeSec;
            ytPlayer.seekTo?.(resumeSec, true);
          }
          ytPlayer.playVideo();
          const ytActuallyPlaying = getYtPlayerStateSafe() === 1;
          const wasChanged = !isPlaying || Boolean(lastError) || isLoading !== !ytActuallyPlaying;
          isPlaying = true;
          if (ytActuallyPlaying) {
            isLoading = false;
            finishLoadingProgress();
          } else {
            isLoading = true;
          }
          lastError = '';
          startTimeTicker();
          syncMediaPositionState();
          if (wasChanged) {
            renderWidget();
            notifySubscribers(ytActuallyPlaying ? 'play' : 'loading');
          }
        } catch {
          // Ignore YT resume error
        }
      }
    }
  }

  // Keep music alive when switching tabs, minimizing browser, or locking screen
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        keepAudioAliveOnLifecycle('visibility-hidden');
      } else {
        resumePlaybackOnForegroundReturn('return-visible');
      }
    });

    document.addEventListener('resume', () => resumePlaybackOnForegroundReturn('page-resume'));
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('blur', () => {
      const now = Date.now();
      if (shouldSuppressTransientLifecycleBurst({ lastEventAtMs: lastLifecycleEventAtMs, nowMs: now, minGapMs: 600 })) {
        return;
      }
      lastLifecycleEventAtMs = now;
      lastFocusTransitionAt = now;
      if (!explicitPaused && (isPlaying || isLoading)) {
        const resumeSec = getResumeSecondsForTrack(currentTrack);
        saveMusicSession({
          explicitPaused: false,
          wasPlaying: true,
          lastTrackId: currentTrack?.id || '',
          lastTrack: currentTrack,
          currentTime: resumeSec,
          trackSelectionSource,
        });
        const isPlayingRealNativeAudio =
          activeEngine === 'audio-el' &&
          !isSilentHold &&
          Boolean(audio.src || activeAudioSourceUrl) &&
          !audio.paused &&
          !audio.error;
        if (isPlayingRealNativeAudio) {
          syncMediaPositionState();
          return;
        }
        if (activeEngine === 'yt-iframe') {
          ensureBackgroundAudioKeepAlive();
          if (!isDesktopBrowser) {
            startSilentHoldForBackgroundTransition({ force: true });
          }
          if (bridgeWarmPollActive && currentTrack && bridgeWarmWaitTrackId === currentTrack.id) {
            return;
          }
          if (canHandoffCurrentTrack('window-blur')) {
            handoffToBackgroundSafeAudio('window-blur', resumeSec);
          }
        } else if (activeEngine === 'audio-el') {
          if (audio.paused && !audio.ended && (audio.src || activeAudioSourceUrl) && !isSwitchingSource) {
            audio.play().catch(() => {});
          }
        }
      }
    });

    window.addEventListener('pageshow', () => resumePlaybackOnForegroundReturn('pageshow'));

    window.addEventListener('pagehide', () => {
      const now = Date.now();
      lastLifecycleEventAtMs = now;
      lastFocusTransitionAt = now;
      const resumeSec = getResumeSecondsForTrack(currentTrack);
      saveMusicSession({
        explicitPaused,
        wasPlaying: isPlaying,
        lastTrackId: currentTrack?.id || '',
        lastTrack: currentTrack,
        currentTime: resumeSec,
        trackSelectionSource,
      });
      if (!explicitPaused && (isPlaying || isLoading)) {
        const isPlayingRealNativeAudio =
          activeEngine === 'audio-el' &&
          !isSilentHold &&
          Boolean(audio.src || activeAudioSourceUrl) &&
          !audio.paused &&
          !audio.error;
        if (isPlayingRealNativeAudio) {
          return;
        }
        if (activeEngine === 'yt-iframe') {
          ensureBackgroundAudioKeepAlive();
          startSilentHoldForBackgroundTransition({ force: true });
          if (bridgeWarmPollActive && currentTrack && bridgeWarmWaitTrackId === currentTrack.id) {
            return;
          }
          if (canHandoffCurrentTrack('pagehide')) {
            handoffToBackgroundSafeAudio('pagehide', resumeSec);
          }
        } else if (activeEngine === 'audio-el' && audio.paused && !audio.ended && (audio.src || activeAudioSourceUrl)) {
          audio.play().catch(() => {});
        }
      }
    });
  }

  // Pause site music whenever external <video>/<audio> (e.g. Downloader video/audio preview) plays
  document.addEventListener(
    'play',
    (e) => {
      const target = e.target;
      if (target === audio || target === pipVideo || target?.dataset?.musicInternal === 'true') return;
      if (target instanceof HTMLMediaElement && !root.contains(target)) {
        controller.pause({ external: true });
      }
    },
    true
  );

  window.addEventListener('manifestudio:external-media-play', () => {
    controller.pause({ external: true });
  });

  /**
   * Capture-phase global click handler:
   * Automatically starts shuffled Viral Indonesian playback when the user presses ANY
   * interactive button/control across the entire website (unless explicitly paused,
   * auto-click-play is disabled by user, or external media is playing).
   */
  document.addEventListener(
    'click',
    (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (
        fabDismissed ||
        root.contains(target) ||
        target.closest('[data-music-control], .music-hub-panel, #feature-cs-root, .fcs-root, [data-open-feature-cs]')
      ) {
        return;
      }
      const isMediaElement = Boolean(target.closest('video, audio'));
      const isBannerControl = Boolean(
        target.closest('.banner-nav-btn, [data-slide-dot], .banner-slide, .banner-controls-bar, .banner-carousel')
      );
      const isVideoOrAudioTool = Boolean(
        target.closest('.dracin-panel, .audioeditor-panel, .songfinder-panel, .downloader-panel, #dracin-hub-mount, #audioeditor-hub-mount')
      );
      const clickedToolTabEl = target.closest('[data-tool-subtab], [data-tools-nav]');
      const clickedToolTab = (
        clickedToolTabEl?.getAttribute('data-tool-subtab') ||
        clickedToolTabEl?.getAttribute('data-tools-nav') ||
        ''
      ).toLowerCase();
      const activeToolTab = (
        clickedToolTab ||
        document.querySelector('.tools-subtab.is-active')?.getAttribute('data-tool-subtab') ||
        ''
      ).toLowerCase();
      if (
        clickedToolTab === 'dracin' ||
        clickedToolTab === 'audioeditor' ||
        clickedToolTab === 'songfinder' ||
        clickedToolTab === 'downloader'
      ) {
        if (isPlaying || isLoading) {
          controller.pause({ external: true });
        }
        return;
      }
      if (!shouldAllowAutoMusicTrigger({ isBannerControl, isMediaElement, isVideoOrAudioTool, activeToolTab })) {
        return;
      }
      const interactive = target.closest(
        'button, a, [role="button"], [role="tab"], input[type="button"], input[type="submit"], input[type="reset"], summary, label, .product-tile, [data-tools-nav]'
      );
      if (!interactive) return;
      if (!siteConfigResolved || explicitPaused || !autoClickPlayEnabled) return;
      const externalMediaPlaying = Array.from(document.querySelectorAll('video, audio')).some(
        (el) =>
          el !== audio &&
          el !== pipVideo &&
          el.dataset?.musicInternal !== 'true' &&
          !el.paused &&
          !el.ended
      );
      if (externalMediaPlaying) return;
      if (!isPlaying && !isLoading) {
        const resumeSec = getResumeSecondsForTrack(currentTrack);
        if (currentTrack && (resumeSec > 0 || trackSelectionSource === 'user')) {
          controller.play();
        } else {
          controller.playNext({ reason: 'any-button-click' });
        }
      }
    },
    true
  );

  const cartBarEl = document.getElementById('mobile-cart-bar');
  if (cartBarEl && typeof MutationObserver !== 'undefined') {
    const mo = new MutationObserver(updateCartOverlapOffset);
    mo.observe(cartBarEl, { attributes: true, attributeFilter: ['hidden'] });
  }

  if (typeof MutationObserver !== 'undefined') {
    const bodyMo = new MutationObserver(() => {
      if (customPos) {
        applyRootPosition();
      }
      updateCartOverlapOffset();
    });
    bodyMo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }

  window.addEventListener('resize', () => {
    if (customPos) {
      applyRootPosition();
      savePos(customPos);
    }
    updateCartOverlapOffset();
  });

  applyRootPosition();
  updateCartOverlapOffset();
  renderWidget();

  const urlTab = (() => {
    try {
      const p = new URLSearchParams(window.location.search);
      return (p.get('tab') || p.get('tool') || '').toLowerCase();
    } catch {
      return '';
    }
  })();
  const isMusicHubRoute = urlTab === 'music';
  const isVideoOrAudioRoute =
    urlTab === 'dracin' ||
    urlTab === 'audioeditor' ||
    urlTab === 'songfinder' ||
    urlTab === 'downloader';

  if (isMusicHubRoute) {
    ensureTrackPool();
  }

  // If user navigated from another page of the site while music was actively playing (and not paused),
  // attempt seamless auto-resume — EXCEPT when landing on a dedicated video/audio utility route
  // so Drama China / Audio Editor never fight YouTube IFrame for Android MediaCodec & audio focus.
  if (!explicitPaused && !isVideoOrAudioRoute && initialSession.wasPlaying && currentTrack) {
    initYouTubeEngine();
    ensureTrackPool();
    setTimeout(() => {
      if (!explicitPaused && !isPlaying && !isLoading && currentTrack) {
        const resumeSec = getResumeSecondsForTrack(currentTrack);
        executePlaybackNow(currentTrack, { startSeconds: resumeSec });
      }
    }, 180);
    scheduleStreamPrewarm(1500);
  }

  return controller;
}
