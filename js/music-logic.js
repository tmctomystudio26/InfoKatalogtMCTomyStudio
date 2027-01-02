/**
 * Pure logic for Manifestudio YT Music Player (Hub + Minimal Floating Dock).
 * - Uses community open-source YT Music API normalization & pure Fisher-Yates shuffle.
 * - Zero dependency on user search history or play-frequency weighting.
 * - Strictly prioritizes Indonesian Viral tracks during automatic shuffled playback.
 */

export const MIN_FULL_TRACK_SECONDS = 75;
export const REPEAT_MODES = ['all', 'one', 'off'];
export const MUSIC_MODES = ['yt-music'];

export function normalizeMusicMode(mode) {
  const clean = String(mode || '').trim().toLowerCase();
  return MUSIC_MODES.includes(clean) ? clean : 'yt-music';
}

export function normalizeRepeatMode(mode) {
  const clean = String(mode || '').trim().toLowerCase();
  return REPEAT_MODES.includes(clean) ? clean : 'all';
}

export function extractYouTubeVideoId(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (/^aud-/i.test(value)) return '';
  if (/^[a-zA-Z0-9_-]{11}$/.test(value)) return value;

  const queryMatch = value.match(/[?&]v=([a-zA-Z0-9_-]{11})(?:[&#?/]|$)/);
  if (queryMatch) return queryMatch[1];

  const pathMatch = value.match(
    /(?:youtu\.be\/|youtube\.com\/(?:embed|shorts|live)\/|music\.youtube\.com\/watch\?v=)([a-zA-Z0-9_-]{11})(?:[&#?/]|$)/i
  );
  if (pathMatch) return pathMatch[1];

  return '';
}

export function parseDurationSeconds(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const val = Math.max(0, Math.round(raw));
    return val > 36000 ? Math.round(val / 1000) : val;
  }
  if (raw && typeof raw === 'object') {
    return (
      parseDurationSeconds(raw.seconds) ||
      parseDurationSeconds(raw.duration) ||
      parseDurationSeconds(raw.lengthSeconds) ||
      parseDurationSeconds(raw.timestamp) ||
      parseDurationSeconds(raw.text) ||
      parseDurationSeconds(raw.label) ||
      0
    );
  }
  const str = String(raw || '').trim();
  if (!str) return 0;
  if (/^\d+$/.test(str)) {
    const val = Math.max(0, Number(str));
    return val > 36000 ? Math.round(val / 1000) : val;
  }
  const parts = str.split(/[:.]/).map((p) => Number(p.trim()));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 2 && parts[1] < 60) return parts[0] * 60 + parts[1];
  if (parts.length === 3 && parts[1] < 60 && parts[2] < 60) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

export function normalizeYtMusicTrack(item, options = {}) {
  if (!item || typeof item !== 'object') return null;
  const itemType = String(item.type || '').trim().toLowerCase();
  if (itemType && (itemType === 'playlist' || itemType === 'channel' || itemType === 'mix' || itemType === 'radio')) {
    return null;
  }
  const videoId =
    extractYouTubeVideoId(item.videoId) ||
    extractYouTubeVideoId(item.url) ||
    extractYouTubeVideoId(item.id);
  const rawStreamUrl = String(item.streamUrl || '').trim();
  const directStreamUrl =
    rawStreamUrl && !isBlockedAudioWrapperUrl(rawStreamUrl) && !isInstantAudioPreviewUrl(rawStreamUrl)
      ? rawStreamUrl
      : '';
  const customId = String(item.id || '').trim();
  if (!videoId && !directStreamUrl) return null;

  const title = String(item.title || '').trim();
  if (!title) return null;

  const duration =
    parseDurationSeconds(item.duration) ||
    parseDurationSeconds(item.seconds) ||
    parseDurationSeconds(item.lengthSeconds) ||
    parseDurationSeconds(item.timestamp);

  // Skip YouTube auto-generated endless Mix rows that have no duration
  if (duration === 0 && /^mix\s+[-–—]/i.test(title) && !directStreamUrl) {
    return null;
  }

  const artist = String(
    item.uploaderName ||
      item.artist ||
      item.author?.name ||
      item.author ||
      item.channel ||
      'Artis YT Music'
  )
    .replace(/\s*-\s*Topic$/i, '')
    .trim();

  const ytThumb = videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : '';
  const rawThumb = String(item.thumbnail || item.artwork || item.image || '').trim();
  const safeRawThumb = rawThumb.startsWith('http') && !/_custom_/i.test(rawThumb) ? rawThumb : '';
  const artwork = safeRawThumb || ytThumb || './assets/icons/brand-icon.svg';
  const artworkFallback =
    artwork !== ytThumb && ytThumb ? ytThumb : './assets/icons/brand-icon.svg';
  const isIndo =
    typeof options.isIndonesianViral === 'boolean'
      ? options.isIndonesianViral
      : typeof item.isIndonesianViral === 'boolean'
      ? item.isIndonesianViral
      : true;
  const genre = String(options.genre || item.genre || (isIndo ? 'Viral Indonesia' : 'YT Music')).trim();
  const sourceLabel = String(options.sourceLabel || item.sourceLabel || 'YT Music API').trim();
  const description = String(item.description || '').trim().slice(0, 220);
  const fromYtSearch = Boolean(options.fromYtSearch ?? item.fromYtSearch);
  const resolvedId = videoId ? `yt-${videoId}` : customId || `aud-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

  return {
    id: resolvedId,
    videoId: videoId || '',
    title,
    artist: artist || 'Artis YT Music',
    genre,
    tags: `${title} ${artist} ${description} ${genre} ${isIndo ? 'indonesia viral yt music' : 'yt music'}`.trim(),
    duration,
    artwork,
    artworkFallback,
    watchUrl: videoId
      ? `https://music.youtube.com/watch?v=${videoId}`
      : item.watchUrl || `https://music.youtube.com/search?q=${encodeURIComponent(`${title} ${artist}`)}`,
    isIndonesianViral: isIndo,
    sourceLabel,
    streamUrl: directStreamUrl,
    ...(fromYtSearch ? { fromYtSearch: true } : {}),
  };
}

export function filterFullLengthTracks(tracks = [], minSeconds = MIN_FULL_TRACK_SECONDS) {
  const minDur = Math.max(0, Number(minSeconds) || 0);
  if (!Array.isArray(tracks)) return [];
  return tracks.filter(
    (t) =>
      t &&
      t.id &&
      Boolean(t.videoId || t.streamUrl) &&
      Number(t.duration || 0) >= minDur
  );
}

const SONG_NOISE_TOKENS = new Set([
  'official',
  'music',
  'video',
  'mv',
  'lyric',
  'lyrics',
  'lirik',
  'audio',
  'hd',
  'hq',
  'kbps',
  '128kbps',
  '320kbps',
  'ft',
  'feat',
  'featuring',
  'remix',
  'cover',
  'live',
  'mp3',
  'youtube',
  'topic',
  'version',
  'ver',
  'edit',
  'mix',
  'y2mate',
  'com',
  'net',
  'lagu',
  'terbaru',
  'viral',
]);

export function normalizeMatchString(raw) {
  return String(raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u0430]/g, 'a')
    .replace(/[\u0435]/g, 'e')
    .replace(/[\u043e]/g, 'o')
    .replace(/[\u0440]/g, 'p')
    .replace(/[\u0441]/g, 'c')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenizeText(raw) {
  return normalizeMatchString(raw)
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

const DASH_SEPARATOR_RE = /\s+[-–—]\s+/;
const PIPE_NOISE_SUFFIX_RE = /\s*\|\s*(?:official|lirik|lyrics?|audio|video|hd|hq|full|music|soundtrack|ost).*$/i;
const PAREN_NOISE_RE = /\([^)]*(?:official|music|video|mv|lyric|lyrics|lirik|audio|live|cover|remix|ver\.?|version|hd|hq|kbps|feat\.?|ft\.?)[^)]*\)|\[[^\]]*(?:official|music|video|mv|lyric|lyrics|lirik|audio|live|cover|remix|ver\.?|version|hd|hq|kbps|feat\.?|ft\.?)[^\]]*\]/gi;

export function extractCoreSongTokens(title) {
  const tokens = tokenizeText(title).filter((w) => !SONG_NOISE_TOKENS.has(w));
  return [...new Set(tokens.length > 0 ? tokens : tokenizeText(title))];
}

function buildSongTitleHypotheses(rawTitle, rawArtist = '') {
  const genericArtists = new Set(['artis', 'music', 'youtube', 'topic', 'viral', 'indonesia', 'indo']);
  const baseArtistTokens = tokenizeText(rawArtist).filter((w) => !genericArtists.has(w));
  const fullCore = extractCoreSongTokens(rawTitle);
  const cleanedTitle = String(rawTitle || '')
    .replace(PIPE_NOISE_SUFFIX_RE, '')
    .replace(PAREN_NOISE_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (DASH_SEPARATOR_RE.test(cleanedTitle)) {
    const parts = cleanedTitle.split(DASH_SEPARATOR_RE).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const leftRaw = parts[0];
      const rightRaw = parts.slice(1).join(' ');
      const middleCore = parts.length >= 3 ? extractCoreSongTokens(parts[1]) : [];
      const leftCore = extractCoreSongTokens(leftRaw);
      const rightCore = extractCoreSongTokens(rightRaw);
      if (leftCore.length > 0 && rightCore.length > 0) {
        const artistSet = new Set(baseArtistTokens);
        const leftHasArtist = leftCore.some((tok) => artistSet.has(tok));
        const rightHasArtist = rightCore.some((tok) => artistSet.has(tok));
        const mergedRightArtist = [...new Set([...baseArtistTokens, ...leftCore])];

        if (leftHasArtist && !rightHasArtist) {
          const out = [
            {
              songTokens: rightCore,
              artistTokens: mergedRightArtist,
            },
          ];
          if (middleCore.length > 0 && middleCore.length < rightCore.length) {
            out.push({
              songTokens: middleCore,
              artistTokens: mergedRightArtist,
            });
          }
          return out;
        }
        if (rightHasArtist && !leftHasArtist) {
          return [
            {
              songTokens: leftCore,
              artistTokens: [...new Set([...baseArtistTokens, ...rightCore])],
            },
          ];
        }
        const both = [
          {
            songTokens: rightCore,
            artistTokens: mergedRightArtist,
          },
          {
            songTokens: leftCore,
            artistTokens: [...new Set([...baseArtistTokens, ...rightCore])],
          },
        ];
        if (middleCore.length > 0 && middleCore.length < rightCore.length) {
          both.push({
            songTokens: middleCore,
            artistTokens: mergedRightArtist,
          });
        }
        return both;
      }
    }
  }

  return [{ songTokens: fullCore, artistTokens: baseArtistTokens }];
}

export function buildCleanAudioLookupQuery(track) {
  if (!track || typeof track !== 'object') return '';
  const cleanedTitle = String(track.title || '')
    .replace(/\s*\|.*$/, '')
    .replace(PAREN_NOISE_RE, ' ')
    .replace(/\s+[-–—]\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const rawArtist = String(track.artist || '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/\b(?:official|records|music|entertainment|indonesia|channel|tv)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const titleLower = normalizeMatchString(cleanedTitle);
  const artistLower = normalizeMatchString(rawArtist);
  if (!artistLower || titleLower.includes(artistLower)) {
    return cleanedTitle;
  }
  return `${cleanedTitle} ${rawArtist}`.trim();
}

export function isInstantAudioPreviewUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  return /itunes\.apple\.com|mzstatic\.com|audiopreview|cdns-preview|dzcdn\.net\/stream/i.test(s);
}

export function isBlockedAudioWrapperUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return true;
  // Allow same-origin Edge audio stream endpoints (/api/yt-music?action=sc-hls|sc-media)
  const isSameOriginEdge = /^\/api\/yt-music\?/i.test(s);
  if (!isSameOriginEdge && !/^https?:\/\//i.test(s)) return true;
  if (/savetube\.vip|sf-converter\.com|ytshortdown\.com|y2mate\.com|ssyoutube\.com/i.test(s)) {
    return true;
  }
  if (isInstantAudioPreviewUrl(s)) return true;
  if (/\.html(\?|#|$)/i.test(s)) return true;
  return false;
}

export function isHlsAudioStreamUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  return /action=sc-hls\b|\.m3u8(?:[?#]|$)/i.test(s);
}

export function isYoutubeBridgeStreamUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  return /^https?:\/\/[^/]+\/stream\?(?:[^#]*&)?v=[a-zA-Z0-9_-]{11}(?:&|$)/i.test(s);
}

/**
 * Returns false for cross-origin media hosts (like Audius creator nodes) that omit CORS headers
 * on Range fetch() even though native <audio src="..."> plays them seamlessly, as well as
 * same-origin /api/yt-music endpoints and Altare YT Bridge /stream endpoints already verified server-side.
 */
export function shouldProbeViaFetch(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  if (/^\/api\/yt-music\?/i.test(s)) return false;
  if (isYoutubeBridgeStreamUrl(s)) return false;
  if (/^https?:\/\/(?:[^/]+\.)?audius\.co\//i.test(s)) return false;
  if (isHlsAudioStreamUrl(s)) return false;
  return true;
}

export function wrapMusicAudioCorsProxyIfNeeded(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (/^https?:\/\/[^/]*\.?googlevideo\.com\//i.test(s)) {
    return `https://api.vidsnap.app/proxy?u=${encodeURIComponent(s)}`;
  }
  return s;
}

export function selectUmmyAudioStreamCandidates(payload, { canPlayOpus = true } = {}) {
  const list = Array.isArray(payload?.data?.url)
    ? payload.data.url
    : Array.isArray(payload?.url)
    ? payload.url
    : [];
  const scored = [];
  const seen = new Set();

  for (const item of list) {
    const raw = String(item?.url || '').trim();
    if (!raw || isBlockedAudioWrapperUrl(raw)) continue;
    const ext = String(item?.ext || '').toLowerCase();
    const type = String(item?.type || '').toLowerCase();
    const noAudio = item?.no_audio;

    let tier = -1;
    if (ext === 'mp3' || ext === 'm4a' || ext === 'aac' || /audio\/mp4/i.test(type)) {
      tier = 4;
    } else if (ext === 'opus' || item?.audio === true || /audio/i.test(type)) {
      if (noAudio === true) continue;
      const isOpusCodec = ext === 'opus' || /opus|webm/i.test(type);
      if (isOpusCodec && !canPlayOpus) {
        tier = 1;
      } else {
        tier = 3;
      }
    } else if (ext === 'mp4' && (noAudio === false || !/dash/i.test(type))) {
      if (noAudio === true) continue;
      tier = 2;
    }
    if (tier < 0) continue;

    const finalUrl = wrapMusicAudioCorsProxyIfNeeded(raw);
    if (!finalUrl || seen.has(finalUrl)) continue;
    seen.add(finalUrl);
    const isIdBound = /[?&]gcr=id(?:[&#]|$)/i.test(raw);
    scored.push({
      url: finalUrl,
      tier: isIdBound ? tier : tier + 10,
      bitrate: Number(item?.bitrate || item?.quality || 0) || 0,
    });
  }

  scored.sort((a, b) => {
    if (b.tier !== a.tier) return b.tier - a.tier;
    return b.bitrate - a.bitrate;
  });

  return scored.map((entry) => entry.url);
}

/**
 * Strictly verifies whether a candidate track (YT alternate or Audius) genuinely matches
 * a target track's song title, artist, and duration (without requiring `streamUrl`).
 */
export function isStrictSongMetadataMatch(targetTrack, candidateTrack) {
  if (!targetTrack || !candidateTrack || !candidateTrack.title) return false;
  const candDur = Number(candidateTrack.duration || 0);
  if (candDur > 0 && (candDur < MIN_FULL_TRACK_SECONDS || candDur > 600)) return false;

  const targetDur = Number(targetTrack.duration || 0);
  if (targetDur > 0 && candDur > 0 && Math.abs(targetDur - candDur) > 95) {
    return false;
  }

  const hypotheses = buildSongTitleHypotheses(targetTrack.title, targetTrack.artist);
  if (hypotheses.length === 0) return false;

  const candTitleWords = new Set(tokenizeText(candidateTrack.title));
  const candAllWords = new Set(tokenizeText(`${candidateTrack.title} ${candidateTrack.artist || ''}`));

  const targetLower = `${targetTrack.title} ${targetTrack.artist || ''}`.toLowerCase();
  const candLower = `${candidateTrack.title} ${candidateTrack.artist || ''}`.toLowerCase();
  const targetWantsRemix = /\b(dj|remix|rmx|koplo|mashup|breakbeat|slowed|reverb|sped|cover|acoustic|akustik|karaoke|instrumental|jedag|jedug|bootleg|funkot|fvnky|nonstop)\b/i.test(
    targetLower
  );
  if (!targetWantsRemix) {
    if (/\b(karaoke|instrumental|minus one|cover|tribute|parody|parodi|dj|remix|rmx|bootleg|koplo|mashup|breakbeat|funkot|fvnky|slowed|sped up|nightcore)\b/i.test(candLower)) {
      return false;
    }
  }

  return hypotheses.some(({ songTokens, artistTokens }) => {
    if (!songTokens || songTokens.length === 0) return false;
    let titleHits = 0;
    for (const tok of songTokens) {
      if (candTitleWords.has(tok)) {
        titleHits += 1;
      }
    }

    // Must match whole-word song title tokens (for 1-2 word titles like "Mangu", "Stecu", "Tanpa Cinta", 100% must match)
    const requiredTitleHits =
      songTokens.length === 1
        ? 1
        : songTokens.length === 2
        ? 2
        : Math.max(2, Math.ceil(songTokens.length * 0.75));

    if (titleHits < requiredTitleHits) return false;

    if (artistTokens.length > 0) {
      const artistHitCount = artistTokens.filter((tok) => candAllWords.has(tok)).length;
      if (artistHitCount < 1) {
        if (targetWantsRemix && titleHits >= 3) {
          return true;
        }
        return false;
      }
    }

    return true;
  });
}

/**
 * Picks up to `maxAlts` unique strictly-matching alternate YouTube tracks for racing audio resolution.
 */
export function dedupeMatchingAltTracks(
  targetTrack,
  candidatePools = [],
  { failedIds = new Set(), maxAlts = 4 } = {}
) {
  if (!targetTrack) return [];
  const seenIds = new Set();
  const matching = [];
  for (const alt of candidatePools) {
    if (
      alt?.videoId &&
      alt.videoId !== targetTrack.videoId &&
      !seenIds.has(alt.videoId) &&
      !failedIds.has(alt.videoId) &&
      isStrictSongMetadataMatch(targetTrack, alt)
    ) {
      seenIds.add(alt.videoId);
      matching.push(alt);
    }
  }
  matching.sort((a, b) => {
    const aScore = /\b(lyrics?|lirik|audio|topic)\b/i.test(`${a.title || ''} ${a.artist || ''}`) ? 1 : 0;
    const bScore = /\b(lyrics?|lirik|audio|topic)\b/i.test(`${b.title || ''} ${b.artist || ''}`) ? 1 : 0;
    return bScore - aScore;
  });
  return matching.slice(0, maxAlts);
}

/**
 * Returns true on mobile touch platforms (Android/iOS/iPadOS) where OS backgrounding
 * suspends cross-origin YouTube iframes, and false on desktop/laptop browsers.
 */
export function isMobileTouchPlatform(userAgent = '', platform = '', maxTouchPoints = 0) {
  const ua = String(userAgent || '');
  if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua)) {
    return true;
  }
  const plat = String(platform || '');
  return plat === 'MacIntel' && Number(maxTouchPoints || 0) > 1;
}

/**
 * Determines whether the background silent-hold placeholder MUST stop and flip
 * OS media notification playbackState to 'paused' so mobile OS never plays silent loops forever.
 * Desktop/laptop browsers keep yt-iframe alive natively in background tabs & minimized windows.
 */
export function shouldStopSilentHoldAndPauseNotification({
  activeEngine = 'audio-el',
  isSilentHold = false,
  resolvedStreamUrl = '',
  isHidden = false,
  explicitPaused = false,
  timedOutOrFailed = false,
  isDesktopBrowser = false,
  ytPlayerState = -1,
} = {}) {
  if (isDesktopBrowser) return false;
  if (Number(ytPlayerState) === 1 || Number(ytPlayerState) === 3) return false;
  return Boolean(
    activeEngine === 'yt-iframe' &&
      isSilentHold &&
      !explicitPaused &&
      isHidden &&
      !resolvedStreamUrl &&
      timedOutOrFailed
  );
}

/**
 * Determines whether the native <audio> silent-hold PCM bridge MUST stay actively playing
 * so mobile OS / browsers keep background audio focus alive while YT IFrame plays or resolves.
 */
export function shouldKeepSilentHoldBridgeActive({
  activeEngine = 'audio-el',
  isPlaying = false,
  isLoading = false,
  explicitPaused = false,
  hasActiveRealAudioStream = false,
} = {}) {
  if (explicitPaused) return false;
  if (!isPlaying && !isLoading) return false;
  if (activeEngine === 'yt-iframe') return true;
  return !hasActiveRealAudioStream;
}

/**
 * Only mark a YouTube videoId as failed for exact YouTube stream resolution if the failed stream
 * actually came from a YouTube/vidsnap/googlevideo source (never when a 3P Audius stream fails).
 */
export function shouldPoisonExactYoutubeIdOnError({
  videoId = '',
  failedStreamUrl = '',
} = {}) {
  const vid = extractYouTubeVideoId(videoId) || String(videoId || '').trim();
  const url = String(failedStreamUrl || '').trim();
  if (!vid || !url) return false;
  return /vidsnap\.app|googlevideo\.com/i.test(url);
}

/**
 * Strictly verifies whether an audio candidate (e.g. from Audius) genuinely matches
 * a target track's song title and artist before attaching its direct `streamUrl`.
 * Prevents playing an unrelated track under another song's displayed title.
 */
export function isStrictAudioMatch(targetTrack, candidateTrack) {
  if (!candidateTrack || !candidateTrack.streamUrl) return false;
  if (isBlockedAudioWrapperUrl(candidateTrack.streamUrl) || isInstantAudioPreviewUrl(candidateTrack.streamUrl)) {
    return false;
  }
  if (Number(candidateTrack.duration || 0) < MIN_FULL_TRACK_SECONDS) return false;
  return isStrictSongMetadataMatch(targetTrack, candidateTrack);
}

export function shouldAutoSkipOnPlaybackError({
  trackSelectionSource = 'auto',
  consecutiveErrors = 0,
  maxSkips = 5,
} = {}) {
  if (trackSelectionSource === 'user') return false;
  return Number(consecutiveErrors || 0) <= Number(maxSkips || 5);
}

/**
 * Returns true when an HTML5 <audio> element MUST send CORS headers (`crossOrigin='anonymous'`)
 * so proxy hosts like api.vidsnap.app do not reject hotlink playback with HTTP 403.
 */
export function needsCorsAnonymousAudio(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  return /^https?:\/\/(?:[^/]+\.)?vidsnap\.app\//i.test(s);
}

/**
 * Computes the safest resume position in seconds across memory state, persisted session,
 * and last known good playback time without failing when media duration is NaN/Infinity.
 */
export function computeSafeResumeSeconds({
  currentTime = 0,
  sessionTime = 0,
  lastGoodTime = 0,
  sameTrack = true,
  duration = 0,
} = {}) {
  if (!sameTrack) return 0;
  const raw = Math.max(
    0,
    Number(currentTime) || 0,
    Number(sessionTime) || 0,
    Number(lastGoodTime) || 0
  );
  if (raw <= 0) return 0;
  const dur = Number(duration);
  if (Number.isFinite(dur) && dur > 4) {
    return Math.min(raw, Math.max(0, dur - 1.5));
  }
  return raw;
}

export function shouldIgnoreTimeUpdateDuringPendingSeek({
  pendingSeekSeconds = 0,
  reportedTime = 0,
} = {}) {
  const target = Number(pendingSeekSeconds) || 0;
  const cur = Number(reportedTime) || 0;
  return target > 1 && Math.abs(cur - target) > 2.5;
}

export function hasPendingSeekSettled({
  pendingSeekSeconds = 0,
  reportedTime = 0,
} = {}) {
  const target = Number(pendingSeekSeconds) || 0;
  const cur = Number(reportedTime) || 0;
  return target <= 0 || Math.abs(cur - target) <= 2.5;
}

export function shuffleTracksFisherYates(tracks = [], rng = Math.random) {
  if (!Array.isArray(tracks)) return [];
  const copy = [...tracks];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const r = Math.min(0.999999, Math.max(0, Number(rng?.() ?? Math.random())));
    const j = Math.floor(r * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Picks a track purely at random (no user search or play history bias),
 * strictly prioritizing Indonesian Viral tracks (`isIndonesianViral === true`)
 * while avoiding the current & recently played tracks when alternatives exist.
 */
export function pickShuffledViralTrack(tracks = [], options = {}) {
  const {
    currentTrackId = null,
    recentTrackIds = [],
    prioritizeIndonesianViral = true,
    blockedVideoIds = null,
    minSeconds = MIN_FULL_TRACK_SECONDS,
    rng = Math.random,
  } = options || {};

  if (!Array.isArray(tracks) || tracks.length === 0) return null;

  const isNotBlocked = (t) => {
    if (!t || !t.id || !(t.videoId || t.streamUrl)) return false;
    if (blockedVideoIds && t.videoId && blockedVideoIds.has(t.videoId)) return false;
    return true;
  };

  const fullOnly = filterFullLengthTracks(tracks, minSeconds).filter(isNotBlocked);
  const validFallback = tracks.filter(isNotBlocked);
  const basePool = fullOnly.length > 0 ? fullOnly : validFallback;
  if (basePool.length === 0) return null;

  const recentSet = new Set(Array.isArray(recentTrackIds) ? recentTrackIds : []);

  const withoutCurrent =
    basePool.length > 1 && currentTrackId
      ? basePool.filter((t) => t.id !== currentTrackId)
      : basePool;

  const viralCandidates = prioritizeIndonesianViral
    ? withoutCurrent.filter((t) => Boolean(t.isIndonesianViral))
    : [];

  const preferredPool = viralCandidates.length > 0 ? viralCandidates : withoutCurrent;
  const freshPool = preferredPool.filter((t) => !recentSet.has(t.id));
  const finalPool = freshPool.length > 0 ? freshPool : preferredPool;

  const r = Math.min(0.999999, Math.max(0, Number(rng?.() ?? Math.random())));
  const idx = Math.floor(r * finalPool.length);
  return finalPool[idx] || finalPool[0];
}

export function scoreSearchRelevance(track, query, options = {}) {
  if (!track || !(track.videoId || track.streamUrl)) return 0;
  const cleanQuery = normalizeMatchString(query);
  if (!cleanQuery) return 0;

  const { allowYoutubeSearchOrder = false, searchRankIndex = 0 } = options || {};
  const isLiveYtHit = Boolean(allowYoutubeSearchOrder && track.videoId);

  const title = normalizeMatchString(track.title);
  const artist = normalizeMatchString(track.artist);
  const tags = normalizeMatchString(track.tags || '');
  const titleWords = new Set(tokenizeText(track.title));
  const artistWords = new Set(tokenizeText(track.artist));
  const tagWords = new Set(tokenizeText(track.tags || ''));
  const combined = `${title} ${artist}`.trim();
  const tokens = tokenizeText(cleanQuery);
  if (tokens.length === 0) return 0;

  let score = 0;
  let titleOrArtistTokenHits = 0;
  let tagTokenHits = 0;

  const phraseWordRegex = new RegExp(`(?:^|\\s)${cleanQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`);
  if (title === cleanQuery) score += 80;
  else if (phraseWordRegex.test(title)) score += 50;

  if (artist === cleanQuery) score += 55;
  else if (phraseWordRegex.test(artist)) score += 35;

  if (phraseWordRegex.test(combined)) score += 25;
  else if (tags && phraseWordRegex.test(tags)) score += 12;

  for (const token of tokens) {
    const inTitle =
      titleWords.has(token) || (token.length >= 4 && [...titleWords].some((w) => w.startsWith(token)));
    const inArtist =
      artistWords.has(token) || (token.length >= 4 && [...artistWords].some((w) => w.startsWith(token)));
    const inTags =
      tagWords.has(token) || (token.length >= 4 && [...tagWords].some((w) => w.startsWith(token)));
    if (inTitle) score += 18;
    if (inArtist) score += 14;
    if (inTitle || inArtist) {
      titleOrArtistTokenHits += 1;
    } else if (inTags) {
      score += 6;
      tagTokenHits += 1;
    }
  }

  const minRequiredHits = tokens.length === 1 ? 1 : Math.ceil(tokens.length * 0.5);
  if (titleOrArtistTokenHits < minRequiredHits) {
    if (isLiveYtHit) {
      // YouTube Search already matched this video via lyrics, description, or translated title
      score = Math.max(score, Math.max(4, 22 - Number(searchRankIndex || 0) * 0.75) + tagTokenHits * 4);
    } else {
      return 0;
    }
  } else if (isLiveYtHit) {
    // Preserve slight tie-breaker preference for higher YouTube Search rank
    score += Math.max(0, 6 - Number(searchRankIndex || 0) * 0.25);
  }

  const dur = Number(track.duration || 0);
  if (dur > 0 && dur < MIN_FULL_TRACK_SECONDS) {
    if (!isLiveYtHit) return 0;
    score = Math.max(0, score - 22);
  }
  const wantsLongMix = /\b(album|full album|mix|nonstop|kompilasi|playlist|1 jam)\b/i.test(cleanQuery);
  if (!wantsLongMix && dur > 900) {
    if (!isLiveYtHit && dur > 720) return 0;
    score = Math.max(2, score - 14);
  }
  if (/\b(parody|parodi|lucu|shorts|#shorts|prank|sound effect|reaction)\b/i.test(combined)) {
    score = Math.max(0, score - 25);
  }

  if (score <= 0) return 0;
  if (track.isIndonesianViral) score += 2;
  return Number(score.toFixed(2));
}

export function rankSearchResults(tracks = [], query = '', minSeconds = MIN_FULL_TRACK_SECONDS, options = {}) {
  if (!Array.isArray(tracks) || tracks.length === 0) return [];
  const fullOnly = filterFullLengthTracks(tracks, minSeconds);
  const candidates =
    fullOnly.length > 0
      ? fullOnly
      : tracks.filter(
          (t) =>
            t &&
            t.id &&
            (t.videoId || t.streamUrl) &&
            (Number(t.duration || 0) >= 45 || (t.videoId && Number(t.duration || 0) === 0))
        );

  return candidates
    .map((track, idx) => ({
      track,
      relevance: scoreSearchRelevance(track, query, { ...options, searchRankIndex: idx }),
    }))
    .filter((entry) => entry.relevance > 0)
    .sort((a, b) => {
      if (b.relevance !== a.relevance) return b.relevance - a.relevance;
      const aNorm = a.track.duration <= 420 ? 1 : 0;
      const bNorm = b.track.duration <= 420 ? 1 : 0;
      if (bNorm !== aNorm) return bNorm - aNorm;
      return (b.track.duration || 0) - (a.track.duration || 0);
    })
    .map((entry) => entry.track);
}

export function formatAudioTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function clampMusicFabPosition({
  x,
  y,
  viewportWidth,
  viewportHeight,
  fabSize = 44,
  margin = 10,
  bottomMargin = margin,
}) {
  const vw = Math.max(fabSize + margin * 2, Number(viewportWidth) || 390);
  const vh = Math.max(fabSize + margin * 2, Number(viewportHeight) || 844);
  const safeBottom = Math.max(margin, Number(bottomMargin) || margin);
  const maxX = Math.max(margin, vw - fabSize - margin);
  const maxY = Math.max(margin, vh - fabSize - safeBottom);
  return {
    x: Math.round(Math.min(maxX, Math.max(margin, Number(x) || margin))),
    y: Math.round(Math.min(maxY, Math.max(margin, Number(y) || margin))),
  };
}

export function getPopoverAnchorClasses({
  x,
  y,
  viewportWidth,
  viewportHeight,
  fabSize = 44,
  margin = 16,
}) {
  const vw = Math.max(320, Number(viewportWidth) || 390);
  const vh = Math.max(480, Number(viewportHeight) || 844);
  const fabX = Number(x) || 0;
  const centerX = fabX + fabSize / 2;
  const centerY = (Number(y) || 0) + fabSize / 2;
  const horizontal = centerX > vw * 0.52 ? 'align-right' : 'align-left';
  const vertical = centerY < vh * 0.48 ? 'open-down' : 'open-up';

  const popWidth = Math.min(316, vw - margin * 2);
  const idealLeft = horizontal === 'align-right' ? fabX + fabSize - popWidth : fabX;
  const maxLeft = Math.max(margin, vw - popWidth - margin);
  const clampedLeft = Math.min(maxLeft, Math.max(margin, idealLeft));
  const offsetX = Math.round(clampedLeft - fabX);

  return {
    horizontal,
    vertical,
    offsetX,
  };
}

export function parseSavedVolume(raw, fallback = 0.72) {
  if (raw === null || raw === undefined) return fallback;
  const str = String(raw).trim();
  if (!str) return fallback;
  const num = Number(str);
  if (Number.isFinite(num) && num >= 0 && num <= 1) return num;
  return fallback;
}

export const MUSIC_LIBRARY_STORAGE_KEY = 'manifestudio_music_library_v1';

export function serializeMusicTrack(track, addedAt = '') {
  if (!track || typeof track !== 'object') return null;
  const normalized = normalizeYtMusicTrack(track, {
    genre: track.genre,
    isIndonesianViral: track.isIndonesianViral,
    sourceLabel: track.sourceLabel,
  });
  if (!normalized) return null;
  return {
    id: normalized.id,
    videoId: normalized.videoId || '',
    title: normalized.title,
    artist: normalized.artist,
    genre: normalized.genre,
    duration: normalized.duration,
    artwork: normalized.artwork,
    artworkFallback: normalized.artworkFallback,
    watchUrl: normalized.watchUrl,
    isIndonesianViral: Boolean(normalized.isIndonesianViral),
    sourceLabel: normalized.sourceLabel,
    streamUrl: normalized.streamUrl || '',
    addedAt: String(addedAt || track.addedAt || ''),
  };
}

function getTrackIdentityKey(trackOrId) {
  if (!trackOrId) return '';
  if (typeof trackOrId === 'string') return trackOrId.trim();
  return String(trackOrId.id || (trackOrId.videoId ? `yt-${trackOrId.videoId}` : '')).trim();
}

function isSameTrackItem(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id && a.id === b.id) return true;
  if (a.videoId && b.videoId && a.videoId === b.videoId) return true;
  return false;
}

export function normalizeMusicLibraryState(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const watchLaterMap = new Map();
  if (Array.isArray(src.watchLater)) {
    for (const item of src.watchLater) {
      const clean = serializeMusicTrack(item);
      if (clean && !watchLaterMap.has(clean.id)) {
        watchLaterMap.set(clean.id, clean);
      }
    }
  }

  const playlists = [];
  const seenPlaylistIds = new Set();
  if (Array.isArray(src.playlists)) {
    for (const pl of src.playlists) {
      if (!pl || typeof pl !== 'object') continue;
      const pid = String(pl.id || '').trim();
      const name = String(pl.name || '').trim().slice(0, 60);
      if (!pid || !name || seenPlaylistIds.has(pid)) continue;
      seenPlaylistIds.add(pid);
      const trackMap = new Map();
      if (Array.isArray(pl.tracks)) {
        for (const t of pl.tracks) {
          const clean = serializeMusicTrack(t);
          if (clean && !trackMap.has(clean.id)) {
            trackMap.set(clean.id, clean);
          }
        }
      }
      playlists.push({
        id: pid,
        name,
        createdAt: String(pl.createdAt || ''),
        updatedAt: String(pl.updatedAt || pl.createdAt || ''),
        tracks: [...trackMap.values()],
      });
    }
  }

  return {
    watchLater: [...watchLaterMap.values()],
    playlists,
  };
}

export function isTrackInWatchLater(library, trackOrId) {
  const lib = normalizeMusicLibraryState(library);
  const key = getTrackIdentityKey(trackOrId);
  if (!key) return false;
  return lib.watchLater.some(
    (t) => t.id === key || (typeof trackOrId === 'object' && isSameTrackItem(t, trackOrId))
  );
}

export function toggleTrackInWatchLater(library, track, nowIso = new Date().toISOString()) {
  const lib = normalizeMusicLibraryState(library);
  const clean = serializeMusicTrack(track, nowIso);
  if (!clean) {
    return { library: lib, added: false };
  }
  const existingIdx = lib.watchLater.findIndex((t) => isSameTrackItem(t, clean));
  if (existingIdx !== -1) {
    return {
      library: {
        ...lib,
        watchLater: lib.watchLater.filter((_, i) => i !== existingIdx),
      },
      added: false,
    };
  }
  return {
    library: {
      ...lib,
      watchLater: [clean, ...lib.watchLater],
    },
    added: true,
  };
}

export function createUserPlaylist(
  library,
  name,
  initialTrack = null,
  nowIso = new Date().toISOString(),
  customId = ''
) {
  const lib = normalizeMusicLibraryState(library);
  const cleanName = String(name || '').trim().slice(0, 60);
  if (!cleanName) {
    return { library: lib, playlist: null };
  }
  const id =
    String(customId || '').trim() ||
    `pl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const initialClean = initialTrack ? serializeMusicTrack(initialTrack, nowIso) : null;
  const playlist = {
    id,
    name: cleanName,
    createdAt: nowIso,
    updatedAt: nowIso,
    tracks: initialClean ? [initialClean] : [],
  };
  return {
    library: {
      ...lib,
      playlists: [playlist, ...lib.playlists],
    },
    playlist,
  };
}

export function renameUserPlaylist(library, playlistId, nextName, nowIso = new Date().toISOString()) {
  const lib = normalizeMusicLibraryState(library);
  const cleanName = String(nextName || '').trim().slice(0, 60);
  if (!cleanName) return lib;
  return {
    ...lib,
    playlists: lib.playlists.map((pl) =>
      pl.id === playlistId ? { ...pl, name: cleanName, updatedAt: nowIso } : pl
    ),
  };
}

export function deleteUserPlaylist(library, playlistId) {
  const lib = normalizeMusicLibraryState(library);
  return {
    ...lib,
    playlists: lib.playlists.filter((pl) => pl.id !== playlistId),
  };
}

export function addTrackToPlaylist(library, playlistId, track, nowIso = new Date().toISOString()) {
  const lib = normalizeMusicLibraryState(library);
  const clean = serializeMusicTrack(track, nowIso);
  if (!clean) return { library: lib, added: false };
  let added = false;
  const nextPlaylists = lib.playlists.map((pl) => {
    if (pl.id !== playlistId) return pl;
    if (pl.tracks.some((t) => isSameTrackItem(t, clean))) {
      return pl;
    }
    added = true;
    return {
      ...pl,
      updatedAt: nowIso,
      tracks: [...pl.tracks, clean],
    };
  });
  return {
    library: { ...lib, playlists: nextPlaylists },
    added,
  };
}

export function removeTrackFromPlaylist(library, playlistId, trackId, nowIso = new Date().toISOString()) {
  const lib = normalizeMusicLibraryState(library);
  let removed = false;
  const nextPlaylists = lib.playlists.map((pl) => {
    if (pl.id !== playlistId) return pl;
    const filtered = pl.tracks.filter((t) => t.id !== trackId && `yt-${t.videoId}` !== trackId);
    if (filtered.length !== pl.tracks.length) {
      removed = true;
      return { ...pl, updatedAt: nowIso, tracks: filtered };
    }
    return pl;
  });
  return {
    library: { ...lib, playlists: nextPlaylists },
    removed,
  };
}

/**
 * Extracts YouTube googlevideo `expire` unix timestamp in milliseconds (checks raw and ?u= proxy URLs).
 */
export function extractStreamExpiryMs(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return 0;
  const decodeLoop = [s];
  try {
    const parsed = new URL(s);
    const proxied = parsed.searchParams.get('u');
    if (proxied) decodeLoop.push(proxied);
  } catch {
    // Ignore malformed URL
  }
  for (const candidate of decodeLoop) {
    const match = String(candidate).match(/[?&](?:expire|exp)=(\d{9,12})(?:&|$)/i);
    if (match) {
      const sec = Number(match[1]);
      if (Number.isFinite(sec) && sec > 1000000000) {
        return sec * 1000;
      }
    }
  }
  return 0;
}

export function getValidCachedStreamUrl(
  cacheObj = {},
  videoId = '',
  { now = Date.now(), ttlMs = 5400000 } = {}
) {
  const key = extractYouTubeVideoId(videoId) || String(videoId || '').trim();
  if (!key || !cacheObj || typeof cacheObj !== 'object') return '';
  const entry = cacheObj[key];
  const url = typeof entry === 'string' ? entry : String(entry?.url || '').trim();
  if (!url || isBlockedAudioWrapperUrl(url)) return '';
  const savedAt = Number(entry?.savedAt || 0);
  if (savedAt > 0 && now - savedAt > ttlMs) return '';
  const expiresAt = Number(entry?.expiresAt || 0) || extractStreamExpiryMs(url);
  // Require at least 3 minutes remaining before signed googlevideo URL expires
  if (expiresAt > 0 && expiresAt - now < 180000) return '';
  return url;
}

export function pruneAndSerializeStreamCache(
  entries = [],
  { now = Date.now(), maxEntries = 60, ttlMs = 5400000 } = {}
) {
  const clean = {};
  const list = Array.isArray(entries)
    ? entries
    : entries && typeof entries === 'object'
    ? Object.entries(entries).map(([k, v]) => ({
        videoId: k,
        url: typeof v === 'string' ? v : v?.url,
        savedAt: v?.savedAt,
        expiresAt: v?.expiresAt,
      }))
    : [];

  const kept = [];
  for (const item of list) {
    const vid = extractYouTubeVideoId(item?.videoId) || String(item?.videoId || '').trim();
    const url = String(item?.url || '').trim();
    if (!vid || !url || isBlockedAudioWrapperUrl(url)) continue;
    const savedAt = Number(item?.savedAt || now);
    if (now - savedAt > ttlMs) continue;
    const expiresAt = Number(item?.expiresAt || 0) || extractStreamExpiryMs(url);
    if (expiresAt > 0 && expiresAt - now < 180000) continue;
    kept.push({ vid, url, savedAt, expiresAt });
  }

  kept.sort((a, b) => b.savedAt - a.savedAt);
  for (const row of kept.slice(0, maxEntries)) {
    clean[row.vid] = {
      url: row.url,
      savedAt: row.savedAt,
      ...(row.expiresAt > 0 ? { expiresAt: row.expiresAt } : {}),
    };
  }
  return clean;
}

/**
 * Picks up to `limit` tracks lacking verified direct streamUrl in priority order:
 * current track -> upcoming queue -> top search hits -> watch later & playlists -> seed queue.
 */
export function pickPrewarmQueueCandidates({
  currentTrack = null,
  activeQueue = [],
  searchResults = [],
  watchLater = [],
  playlists = [],
  seedTracks = [],
  failedIds = new Set(),
  failedUrls = new Set(),
  limit = 14,
} = {}) {
  const out = [];
  const seen = new Set();

  const pushIfNeeded = (track) => {
    if (!track || out.length >= limit) return;
    const key = track.videoId ? `yt-${track.videoId}` : track.id;
    if (!key || seen.has(key)) return;
    seen.add(key);
    if (track.videoId && failedIds.has(track.videoId)) return;
    if (track.streamUrl && !failedUrls.has(track.streamUrl)) return;
    if (!track.videoId && !track.title) return;
    out.push(track);
  };

  pushIfNeeded(currentTrack);

  if (Array.isArray(activeQueue) && activeQueue.length > 0) {
    const idx = currentTrack
      ? activeQueue.findIndex(
          (t) => t && (t.id === currentTrack.id || (currentTrack.videoId && t.videoId === currentTrack.videoId))
        )
      : -1;
    const start = idx >= 0 ? idx + 1 : 0;
    for (let offset = 0; offset < Math.min(3, activeQueue.length); offset += 1) {
      pushIfNeeded(activeQueue[(start + offset) % activeQueue.length]);
    }
  }

  if (Array.isArray(searchResults)) {
    searchResults.slice(0, 5).forEach(pushIfNeeded);
  }
  if (Array.isArray(watchLater)) {
    watchLater.slice(0, 6).forEach(pushIfNeeded);
  }
  if (Array.isArray(playlists)) {
    for (const pl of playlists) {
      if (Array.isArray(pl?.tracks)) {
        pl.tracks.slice(0, 6).forEach(pushIfNeeded);
      }
    }
  }
  if (Array.isArray(seedTracks)) {
    seedTracks.forEach(pushIfNeeded);
  }

  return out;
}

/**
 * Deprecated/blocked 30-second preview normalizer:
 * Apple iTunes Search API only returns ~29.7s preview clips (`AudioPreview...m4a`).
 * To guarantee every song plays full-length (>= 75s), 30-second preview URLs are rejected.
 */
export function normalizeItunesTrack(item, options = {}) {
  if (!item || typeof item !== 'object') return null;
  const videoId = extractYouTubeVideoId(item.videoId);
  const previewUrl = String(item.previewUrl || item.streamUrl || '').trim();
  if (isInstantAudioPreviewUrl(previewUrl) && !videoId) {
    return null;
  }
  return normalizeYtMusicTrack(item, options);
}

/**
 * Pure state machine for Picture-in-Picture (Gambar dalam Gambar) and Headset Mode (Audio-Only background).
 * Clicking the Headset button hides PiP (`isPipOpen: false`, `pipHeadsetMode: true`) while keeping audio playing!
 */
export function resolvePipHeadsetStateTransition({
  isPipOpen = false,
  pipHeadsetMode = false,
  isPlaying = false,
  action = 'toggle-pip',
} = {}) {
  if (action === 'activate-headset') {
    return {
      isPipOpen: false,
      pipHeadsetMode: true,
      shouldExitNativePip: true,
      shouldKeepPlaying: Boolean(isPlaying),
      statusMessage:
        'Mode Headset aktif — Gambar-dalam-Gambar disembunyikan, musik tetap berputar di latar belakang.',
    };
  }
  if (action === 'toggle-headset') {
    const nextHeadset = !pipHeadsetMode;
    return {
      isPipOpen: false,
      pipHeadsetMode: nextHeadset,
      shouldExitNativePip: nextHeadset,
      shouldKeepPlaying: Boolean(isPlaying),
      statusMessage: nextHeadset
        ? 'Mode Headset aktif — Gambar-dalam-Gambar disembunyikan, musik tetap berputar di latar belakang.'
        : 'Mode Headset dinonaktifkan.',
    };
  }
  if (action === 'enter-pip') {
    return {
      isPipOpen: true,
      pipHeadsetMode: false,
      shouldExitNativePip: false,
      shouldKeepPlaying: Boolean(isPlaying),
      statusMessage: 'Gambar-dalam-Gambar (PiP) aktif — ketuk ikon Headset untuk sembunyikan layar PiP.',
    };
  }
  if (action === 'close-pip') {
    return {
      isPipOpen: false,
      pipHeadsetMode: Boolean(pipHeadsetMode),
      shouldExitNativePip: true,
      shouldKeepPlaying: Boolean(isPlaying),
      statusMessage: '',
    };
  }
  if (action === 'auto-pip-background') {
    if (pipHeadsetMode || !isPlaying) {
      return {
        isPipOpen: false,
        pipHeadsetMode: Boolean(pipHeadsetMode),
        shouldExitNativePip: false,
        shouldKeepPlaying: Boolean(isPlaying),
        statusMessage: '',
      };
    }
    return {
      isPipOpen: true,
      pipHeadsetMode: false,
      shouldExitNativePip: false,
      shouldKeepPlaying: true,
      statusMessage: 'Gambar-dalam-Gambar (PiP) otomatis aktif.',
    };
  }
  // Default: 'toggle-pip'
  if (isPipOpen) {
    return {
      isPipOpen: false,
      pipHeadsetMode: false,
      shouldExitNativePip: true,
      shouldKeepPlaying: Boolean(isPlaying),
      statusMessage: '',
    };
  }
  return {
    isPipOpen: true,
    pipHeadsetMode: false,
    shouldExitNativePip: false,
    shouldKeepPlaying: Boolean(isPlaying),
    statusMessage: 'Gambar-dalam-Gambar (PiP) aktif — ketuk ikon Headset untuk sembunyikan layar PiP.',
  };
}

/**
 * Normalizes and scores Tioo (`backend1..4.tioo.eu.org/youtube`) audio/video responses.
 * Prioritizes direct `mp3` / `audio` over `mp4` and non-region-locked (`!gcr=id`) proxies.
 */
export function selectTiooAudioStreamCandidates(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const rawEntries = [];
  const pushCandidate = (url, tier) => {
    if (Array.isArray(url)) {
      url.forEach((u) => pushCandidate(u, tier));
      return;
    }
    if (url && typeof url === 'object') {
      pushCandidate(url.url || url.mp3 || url.audio || url.mp4, tier);
      return;
    }
    const clean = String(url || '').trim();
    if (clean) rawEntries.push({ url: clean, tier });
  };

  pushCandidate(payload.mp3, 5);
  pushCandidate(payload.audio, 4);
  pushCandidate(payload.url, 3);
  pushCandidate(payload.mp4, 2);
  if (payload.result && typeof payload.result === 'object') {
    pushCandidate(payload.result.mp3, 5);
    pushCandidate(payload.result.audio, 4);
    pushCandidate(payload.result.url, 3);
    pushCandidate(payload.result.mp4, 2);
  }

  const scored = [];
  const seen = new Set();
  for (const entry of rawEntries) {
    if (isBlockedAudioWrapperUrl(entry.url)) continue;
    const wrapped = wrapMusicAudioCorsProxyIfNeeded(entry.url);
    if (!wrapped || seen.has(wrapped)) continue;
    seen.add(wrapped);
    let inspectedUrl = wrapped;
    try {
      const uParam = new URL(wrapped).searchParams.get('u');
      if (uParam) inspectedUrl = decodeURIComponent(uParam);
    } catch {
      // Ignore parse error
    }
    const isIdBound = /[?&]gcr=id(?:[&#]|$)/i.test(inspectedUrl);
    scored.push({
      url: wrapped,
      score: isIdBound ? entry.tier : entry.tier + 10,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((item) => item.url);
}

/**
 * Generates an 8-bit unsigned PCM sample (around 128 midpoint) containing a tiny 40Hz
 * micro-dither (+/- 1 quantization step ~ -42 dBFS). Imperceptible to ears, yet ensures
 * mobile Android/iOS MediaSession audibility checks keep background audio focus active.
 */
export function getSilentHoldPcmSample(sampleIndex, sampleRate = 8000) {
  const idx = Math.max(0, Number(sampleIndex) || 0);
  const sr = Math.max(1000, Number(sampleRate) || 8000);
  const phase = (2 * Math.PI * 40 * idx) / sr;
  return 128 + Math.round(Math.sin(phase));
}

/**
 * Dynamically enriches YT Music preset categories with live YT Music Indonesia trends
 * and Audius chart signals so category labels, badges, queries, and trend chips update in real time.
 */
export function mergeRealtimeTrendCategories(
  baseCategories = [],
  { ytTrendItems = [], audiusTrending = [], syncedAt = 0 } = {}
) {
  const list = Array.isArray(baseCategories) ? baseCategories.map((c) => ({ ...c })) : [];
  const cleanChips = [];
  const seenChipKeys = new Set();

  const pushChip = (label, query, kind = 'yt') => {
    const cleanLabel = String(label || '')
      .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 32);
    const cleanQuery = String(query || cleanLabel).trim();
    const key = cleanLabel.toLowerCase();
    if (!cleanLabel || cleanLabel.length < 3 || seenChipKeys.has(key)) return;
    seenChipKeys.add(key);
    cleanChips.push({
      id: `trend-${seenChipKeys.size}`,
      label: cleanLabel,
      query: cleanQuery,
      kind,
    });
  };

  const trendTermsCorpus = [];
  const liveTrendQueries = [];

  for (const item of Array.isArray(ytTrendItems) ? ytTrendItems.slice(0, 10) : []) {
    const rawTitle = String(item?.title || '').trim();
    const rawArtist = String(item?.artist || '')
      .replace(/\s*-\s*Topic$/i, '')
      .trim();
    if (!rawTitle) continue;
    trendTermsCorpus.push(`${rawTitle} ${rawArtist}`.toLowerCase());

    const shortTitle = rawTitle
      .replace(/\(.*?\)|\[.*?\]/g, ' ')
      .replace(/\s*[-–|].*$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    const firstArtist = rawArtist.split(/[,&]|feat\.?|ft\.?/i)[0]?.trim() || '';
    const chipText = firstArtist && shortTitle && !shortTitle.toLowerCase().includes(firstArtist.toLowerCase())
      ? `${firstArtist} - ${shortTitle}`
      : shortTitle || firstArtist;
    if (chipText && cleanChips.length < 6) {
      pushChip(chipText, `${firstArtist} ${shortTitle}`.trim(), 'yt');
    }
    if (liveTrendQueries.length < 2 && firstArtist && shortTitle) {
      liveTrendQueries.push(`${firstArtist} ${shortTitle}`.trim());
    }
  }

  for (const track of Array.isArray(audiusTrending) ? audiusTrending.slice(0, 8) : []) {
    const genre = String(track?.genre || '').trim();
    const title = String(track?.title || '').trim();
    const artist = String(track?.artist || '').trim();
    trendTermsCorpus.push(`${title} ${artist} ${genre}`.toLowerCase());
    if (genre && cleanChips.length < 8) {
      pushChip(`${genre} Trending`, `${genre} hits viral`, 'chart');
    }
  }

  const corpusText = trendTermsCorpus.join(' ');
  const updatedCategories = list.map((cat) => {
    const next = {
      ...cat,
      queries: Array.isArray(cat.queries) ? [...cat.queries] : [],
      keywords: Array.isArray(cat.keywords) ? [...cat.keywords] : [],
    };
    if (cat.id === 'trending-live') {
      next.isLiveTrend = true;
      next.trendUpdatedAt = syncedAt || 0;
      if (liveTrendQueries.length > 0) {
        for (let i = liveTrendQueries.length - 1; i >= 0; i -= 1) {
          if (!next.queries.includes(liveTrendQueries[i])) {
            next.queries.unshift(liveTrendQueries[i]);
          }
        }
        next.queries = next.queries.slice(0, 4);
      }
      if (cleanChips.length > 0) {
        next.trendSummary = cleanChips
          .slice(0, 2)
          .map((c) => c.label)
          .join(' • ');
        next.badge = 'Live Tren';
      }
    } else if (corpusText && next.keywords.some((kw) => kw && corpusText.includes(String(kw).toLowerCase()))) {
      next.isHot = true;
    }
    return next;
  });

  return {
    categories: updatedCategories,
    trendChips: cleanChips.slice(0, 8),
    updatedAt: Number(syncedAt) || 0,
  };
}

/**
 * Normalizes animated progress bar state across music search, category load, trend sync, and buffering.
 */
export function getLoadingProgressMeta({
  isSearching = false,
  isLoading = false,
  isSyncingTrends = false,
  phase = 'idle',
  label = '',
  progress = 0,
} = {}) {
  const active = Boolean(isSearching || isLoading || isSyncingTrends);
  if (!active) {
    return { active: false, phase: 'idle', label: '', percent: 0 };
  }
  const cleanPhase =
    phase && phase !== 'idle'
      ? phase
      : isSearching
      ? 'searching'
      : isSyncingTrends
      ? 'trend-sync'
      : 'buffering';
  const defaultLabel =
    cleanPhase === 'searching'
      ? 'Mencari lagu di YouTube Music...'
      : cleanPhase === 'category'
      ? 'Memuat lagu kategori YT Music...'
      : cleanPhase === 'trend-sync'
      ? 'Menyinkronkan tren real-time YT Music...'
      : 'Menyiapkan stream audio latar belakang...';
  const pct = Math.max(8, Math.min(99, Math.round(Number(progress) || (cleanPhase === 'buffering' ? 36 : 28))));
  return {
    active: true,
    phase: cleanPhase,
    label: String(label || defaultLabel).trim(),
    percent: pct,
  };
}

const COMPILATION_MIX_TITLE_RE =
  /\b(nonstop|full\s*album|kompilasi|compilation|kumpulan\s*lagu|mixtape|megamix|playlist\s*lagu|lagu\s*santai\s*viral|top\s*hits\s*spotify|lagu\s*hits\s*indonesia\s*20\d{2}|lagu\s*terbaru\s*viral|\d+\s*jam)\b/i;

/**
 * Returns true when a track looks like a single song (75s..15m by default) rather than a long compilation mix.
 */
export function isSingleSongTrack(
  track,
  { minSeconds = MIN_FULL_TRACK_SECONDS, maxSeconds = 900 } = {}
) {
  if (!track || !track.id || !(track.videoId || track.streamUrl)) return false;
  const dur = Number(track.duration || 0);
  if (dur > 0 && (dur < minSeconds || dur > maxSeconds)) return false;
  if (dur === 0 && !track.streamUrl) return false;
  if (COMPILATION_MIX_TITLE_RE.test(String(track.title || ''))) return false;
  return true;
}

/**
 * Excludes multi-hour compilation videos from curated category rails while preserving single full-length songs.
 */
export function filterPresetCategoryTracks(
  tracks = [],
  { minSeconds = MIN_FULL_TRACK_SECONDS, maxSeconds = 900, allowLongFallback = false } = {}
) {
  if (!Array.isArray(tracks) || tracks.length === 0) return [];
  const singles = tracks.filter((t) => isSingleSongTrack(t, { minSeconds, maxSeconds }));
  if (singles.length > 0) return singles;
  const maxRelaxed = Math.max(maxSeconds, 1200);
  const relaxed = tracks.filter(
    (t) =>
      t &&
      t.id &&
      Boolean(t.videoId || t.streamUrl) &&
      Number(t.duration || 0) >= minSeconds &&
      Number(t.duration || 0) <= maxRelaxed &&
      !COMPILATION_MIX_TITLE_RE.test(String(t.title || ''))
  );
  if (relaxed.length > 0) return relaxed;
  return allowLongFallback ? filterFullLengthTracks(tracks, minSeconds) : [];
}

/**
 * Produces 1-2 clean Audius lookup queries for a YouTube track without polluting searches
 * with unrelated YouTube channel names (e.g. "Aneka Safari Records", "zgssn").
 */
export function buildAudiusLookupQueries(track) {
  if (!track || typeof track !== 'object') return [];
  const rawTitle = String(track.title || '')
    .replace(PIPE_NOISE_SUFFIX_RE, '')
    .replace(PAREN_NOISE_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const queries = [];
  const seen = new Set();
  const push = (val) => {
    const clean = String(val || '').replace(/\s+/g, ' ').trim();
    const key = clean.toLowerCase();
    if (clean.length >= 3 && !seen.has(key)) {
      seen.add(key);
      queries.push(clean);
    }
  };

  const primary = buildCleanAudioLookupQuery(track);
  push(primary);

  // If title already contains "Artist - Title" or brackets, add stripped core query
  if (DASH_SEPARATOR_RE.test(rawTitle)) {
    push(rawTitle.replace(/\s+[-–—]\s+/g, ' '));
  } else {
    const cleanTitleOnly = rawTitle.replace(/\|.*$/, '').trim();
    const artistFirstWord = String(track.artist || '')
      .replace(/\s*-\s*Topic$/i, '')
      .replace(/\b(?:official|records|music|entertainment|indonesia|channel|tv|vevo)\b/gi, ' ')
      .trim();
    if (cleanTitleOnly && !normalizeMatchString(cleanTitleOnly).includes(normalizeMatchString(artistFirstWord))) {
      push(`${cleanTitleOnly} ${artistFirstWord}`.trim());
    }
    if (cleanTitleOnly && cleanTitleOnly.split(/\s+/).length >= 2) {
      push(cleanTitleOnly);
    }
  }

  return queries.slice(0, 2);
}

/**
 * Selects the next playable track safely, ensuring background auto-advance (when tab/screen is hidden)
 * prefers tracks with pre-resolved native <audio> `streamUrl` so playback never stalls on dead iframes.
 */
export function pickBackgroundSafeNextTrack({
  currentTrack = null,
  queue = [],
  fallbackPool = [],
  isHidden = false,
  shuffle = false,
  repeatMode = 'all',
  recentTrackIds = [],
  blockedVideoIds = new Set(),
  failedUrls = new Set(),
} = {}) {
  const isPlayableBg = (t) =>
    Boolean(
      t &&
        t.id &&
        t.streamUrl &&
        !failedUrls.has(t.streamUrl) &&
        !isBlockedAudioWrapperUrl(t.streamUrl) &&
        (!t.videoId || !blockedVideoIds.has(t.videoId))
    );

  const isPlayableAny = (t) =>
    Boolean(t && t.id && (t.videoId || t.streamUrl) && (!t.videoId || !blockedVideoIds.has(t.videoId)));

  if (repeatMode === 'one' && currentTrack && (!isHidden || isPlayableBg(currentTrack))) {
    return currentTrack;
  }

  const primaryList = Array.isArray(queue) && queue.length > 0 ? queue : [];
  const combinedPool = [...primaryList, ...(Array.isArray(fallbackPool) ? fallbackPool : [])];

  if (isHidden) {
    const bgQueue = primaryList.filter(isPlayableBg);
    const bgFallback = combinedPool.filter(isPlayableBg);
    const bgPool = bgQueue.length > 0 ? bgQueue : bgFallback;
    if (bgPool.length > 0) {
      if (shuffle && bgPool.length > 1) {
        return (
          pickShuffledViralTrack(bgPool, {
            currentTrackId: currentTrack?.id || null,
            recentTrackIds,
            prioritizeIndonesianViral: true,
            blockedVideoIds,
            minSeconds: MIN_FULL_TRACK_SECONDS,
          }) || bgPool[0]
        );
      }
      const idx = currentTrack
        ? bgPool.findIndex((t) => t.id === currentTrack.id || (currentTrack.videoId && t.videoId === currentTrack.videoId))
        : -1;
      return bgPool[(idx + 1) % bgPool.length] || bgPool[0];
    }
  }

  const activePool = primaryList.filter(isPlayableAny);
  if (activePool.length === 0) return null;
  if (shuffle) {
    const bgReady = activePool.filter(isPlayableBg);
    const pickPool = bgReady.length > 0 ? bgReady : activePool;
    return pickShuffledViralTrack(pickPool, {
      currentTrackId: currentTrack?.id || null,
      recentTrackIds,
      prioritizeIndonesianViral: true,
      blockedVideoIds,
      minSeconds: MIN_FULL_TRACK_SECONDS,
    });
  }
  const idx = currentTrack
    ? activePool.findIndex((t) => t.id === currentTrack.id || (currentTrack.videoId && t.videoId === currentTrack.videoId))
    : -1;
  return activePool[(idx + 1) % activePool.length] || activePool[0];
}

export function getLocalDateKey(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function hashSeedString(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function createSeededRng(seedStr) {
  let state = hashSeedString(seedStr) || 123456789;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Builds the daily-fresh Beranda track pool so live YouTube Music Indonesia charts
 * ALWAYS appear first and rotate cleanly every calendar day (`YYYY-MM-DD`),
 * rather than repeating the same static seed list every day.
 */
export function buildDailyFreshTrackPool({
  liveTracks = [],
  seedTracks = [],
  blockedVideoIds = new Set(),
  dateKey = getLocalDateKey(),
  maxTracks = 48,
} = {}) {
  const seen = new Set();
  const pushUnique = (list, target) => {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item) continue;
      const key = item.videoId ? `yt-${item.videoId}` : item.id;
      if (!key || seen.has(key)) continue;
      if (item.videoId && blockedVideoIds.has(item.videoId)) continue;
      seen.add(key);
      target.push(item);
    }
  };

  const cleanLive = [];
  pushUnique(liveTracks, cleanLive);

  // Preserve top fresh chart tracks near the top with deterministic daily rotation so
  // the Beranda feels fresh each day without hiding #1-#15 trending songs
  if (cleanLive.length > 0) {
    const rng = createSeededRng(`manifestudio-daily-${dateKey}`);
    const topBand = shuffleTracksFisherYates(cleanLive.slice(0, Math.min(18, cleanLive.length)), rng);
    const restBand = shuffleTracksFisherYates(cleanLive.slice(Math.min(18, cleanLive.length)), rng);
    const combined = [...topBand, ...restBand];
    if (combined.length < 18 && Array.isArray(seedTracks) && seedTracks.length > 0) {
      const seedTail = [];
      pushUnique(shuffleTracksFisherYates(seedTracks, rng), seedTail);
      combined.push(...seedTail.slice(0, Math.max(0, 24 - combined.length)));
    }
    return combined.slice(0, maxTracks);
  }

  // Offline fallback only: deterministic daily-rotated seed catalog
  const fallback = [];
  const rng = createSeededRng(`manifestudio-seed-${dateKey}`);
  pushUnique(shuffleTracksFisherYates(seedTracks, rng), fallback);
  return fallback.slice(0, maxTracks);
}

/**
 * Resolves the site-wide Admin setting controlling whether background music
 * automatically starts when a visitor interacts with the page (`true`)
 * or stays silent until the visitor explicitly clicks Play (`false`).
 */
export function resolveSiteMusicAutoPlayPolicy(musicHeroConfig = {}) {
  if (!musicHeroConfig || typeof musicHeroConfig !== 'object') return true;
  return musicHeroConfig.autoPlayOnInteraction !== false;
}

/**
 * Serializes visitor auto-click-play toggle alongside the active Admin default policy
 * so any later Admin policy switch automatically resets stale visitor defaults.
 */
export function serializeAutoClickPlayPreference(enabled, siteAutoPlayOnInteraction = true) {
  return JSON.stringify({
    value: Boolean(enabled),
    adminDefault: siteAutoPlayOnInteraction !== false,
  });
}

/**
 * Computes effective auto-click-play state from Admin policy + optional stored preference.
 * Whenever Admin changes `autoPlayOnInteraction`, stale stored preferences from the
 * previous policy are ignored so the new Admin setting takes effect immediately.
 */
export function resolveEffectiveAutoClickPlay({
  siteAutoPlayOnInteraction = true,
  storedPreferenceRaw = null,
} = {}) {
  const adminDefault = siteAutoPlayOnInteraction !== false;
  if (storedPreferenceRaw === null || storedPreferenceRaw === undefined) {
    return adminDefault;
  }
  const raw = String(storedPreferenceRaw).trim();
  if (!raw) return adminDefault;

  if (raw === 'true' || raw === 'false') {
    // Legacy unversioned flag: never allow stale 'true' to override Admin Manual mode
    if (!adminDefault) return false;
    return raw === 'true';
  }

  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.value === 'boolean' &&
      typeof parsed.adminDefault === 'boolean'
    ) {
      if (parsed.adminDefault !== adminDefault) {
        return adminDefault;
      }
      return parsed.value;
    }
  } catch {
    // Ignore malformed JSON
  }
  return adminDefault;
}

/**
 * Determines whether clicking/opening the floating Music FAB should immediately
 * start playback, or simply open the mini player so user clicks Play explicitly.
 */
export function shouldAutoPlayOnFabOpen({
  siteAutoPlayOnInteraction = true,
  autoClickPlayEnabled = true,
  isOpen = false,
  isPlaying = false,
  isLoading = false,
  explicitPaused = false,
  hasCurrentTrack = false,
} = {}) {
  if (siteAutoPlayOnInteraction === false || autoClickPlayEnabled === false) {
    return false;
  }
  return Boolean(isOpen && !isPlaying && !isLoading && !explicitPaused && !hasCurrentTrack);
}

/**
 * 5-band Equalizer configuration for YT Music Web Audio BiquadFilterNode chain.
 */
export const EQ_BANDS = [
  { id: 'bass', freq: 60, label: '60Hz', name: 'Sub Bass', type: 'lowshelf', q: 0.7 },
  { id: 'lowMid', freq: 230, label: '230Hz', name: 'Bass', type: 'peaking', q: 1.0 },
  { id: 'mid', freq: 910, label: '910Hz', name: 'Vokal / Mid', type: 'peaking', q: 1.0 },
  { id: 'highMid', freq: 3600, label: '3.6kHz', name: 'Treble Mid', type: 'peaking', q: 1.0 },
  { id: 'treble', freq: 14000, label: '14kHz', name: 'Air / Treble', type: 'highshelf', q: 0.7 },
];

export const EQ_PRESETS = [
  { id: 'flat', label: 'Normal', gains: [0, 0, 0, 0, 0] },
  { id: 'bass', label: 'Bass Boost', gains: [6, 4.5, 0, 1, 1.5] },
  { id: 'vocal', label: 'Vokal Jernih', gains: [-2, -1, 4, 3.5, 1.5] },
  { id: 'pop', label: 'Pop', gains: [1.5, 3, 2, 3, 1.5] },
  { id: 'rock', label: 'Rock', gains: [4.5, 2, -1, 3, 4.5] },
  { id: 'electronic', label: 'EDM / DJ', gains: [5.5, 3.5, 0, 2.5, 5] },
  { id: 'jazz', label: 'Jazz / Akustik', gains: [3, 1.5, 0.5, 2, 3] },
  { id: 'treble', label: 'Treble Boost', gains: [-1, 0, 1.5, 4.5, 6] },
];

export function clampEqGainDb(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-12, Math.min(12, Math.round(n * 2) / 2));
}

export function getEqPresetGains(presetId) {
  const found = EQ_PRESETS.find((p) => p.id === presetId) || EQ_PRESETS[0];
  return found.gains.map(clampEqGainDb);
}

export function normalizeEqState(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabled = Boolean(src.enabled);
  const presetId =
    src.presetId === 'custom' || EQ_PRESETS.some((p) => p.id === src.presetId) ? src.presetId : 'flat';
  const gains =
    Array.isArray(src.gains) && src.gains.length === EQ_BANDS.length
      ? src.gains.map(clampEqGainDb)
      : getEqPresetGains(presetId);
  return { enabled, presetId, gains };
}

/**
 * Checks whether an audio element URL is same-origin (proxied) so attaching
 * Web Audio MediaElementAudioSourceNode will never mute playback via CORS taint.
 */
export function isCorsSafeForWebAudioEq(streamUrl, currentOrigin = '') {
  const raw = String(streamUrl || '').trim();
  if (!raw) return false;
  if (raw.startsWith('/api/yt-music')) return true;
  if (raw.startsWith('blob:') || raw.startsWith('data:')) return true;
  if (isYoutubeBridgeStreamUrl(raw)) return true;
  try {
    const parsed = new URL(raw, currentOrigin || 'https://manifestudio.my.id');
    if (currentOrigin && parsed.origin === currentOrigin) return true;
    if (parsed.pathname.startsWith('/api/yt-music')) return true;
    if (parsed.hostname === 'api.audius.co' || parsed.hostname.endsWith('.audius.co')) return true;
  } catch {
    return false;
  }
  return false;
}

/**
 * Parses standard synced LRC text into ordered { timeSec, text } cues.
 */
export function parseSyncedLrc(lrcText) {
  const lines = [];
  const rawLines = String(lrcText || '').split(/\r?\n/);
  const tagRe = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  for (const raw of rawLines) {
    const matches = [...raw.matchAll(tagRe)];
    if (matches.length === 0) continue;
    const text = raw.replace(tagRe, '').trim();
    if (!text) continue;
    for (const m of matches) {
      const min = Number(m[1]) || 0;
      const sec = Number(m[2]) || 0;
      const fracRaw = String(m[3] || '0');
      const frac = Number(fracRaw) / Math.pow(10, fracRaw.length);
      lines.push({
        timeSec: Math.round((min * 60 + sec + frac) * 100) / 100,
        text,
      });
    }
  }
  lines.sort((a, b) => a.timeSec - b.timeSec);
  return lines;
}

/**
 * Finds the active lyric line index for the current playback position.
 */
export function findActiveLyricIndex(lines, currentTimeSec) {
  if (!Array.isArray(lines) || lines.length === 0) return -1;
  const t = Number(currentTimeSec);
  if (!Number.isFinite(t) || t < 0) return -1;
  let active = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const cue = Number(lines[i]?.timeSec);
    if (!Number.isFinite(cue)) continue;
    if (cue <= t + 0.15) active = i;
    else break;
  }
  return active;
}

/**
 * Formats a concise, honest badge describing which audio source is playing.
 */
export function getAudioSourceBadgeMeta(activeEngine, streamSource = '', verifiedMatch = true) {
  if (activeEngine === 'yt-iframe') {
    return { label: 'YouTube Asli', tone: 'native', title: 'Diputar langsung dari pemutar YouTube asli' };
  }
  const src = String(streamSource || '').toLowerCase();
  if (src === 'youtube-bridge' || src === 'youtube-edge') {
    return { label: 'Audio Asli YT', tone: 'native', title: 'Aliran audio penuh langsung dari YouTube' };
  }
  if (src === 'soundcloud-mp3' || src === 'soundcloud-hls') {
    return verifiedMatch
      ? { label: 'Audio BG Terverifikasi', tone: 'bg', title: 'Stream audio latar belakang terverifikasi cocok judul & durasi' }
      : { label: 'Audio Alternatif', tone: 'warn', title: 'Menggunakan sumber audio alternatif untuk pemutaran latar belakang' };
  }
  if (src === 'audius') {
    return verifiedMatch
      ? { label: 'Audio BG Terverifikasi', tone: 'bg', title: 'Stream audio Audius terverifikasi cocok judul & durasi' }
      : { label: 'Audio Alternatif', tone: 'warn', title: 'Menggunakan sumber audio alternatif Audius' };
  }
  return { label: 'Audio Latar Belakang', tone: 'bg', title: 'Audio latar belakang aktif' };
}

const ALLOWED_YT_VIDEO_QUALITIES = new Set(['tiny', 'small', 'medium', 'large', 'hd720', 'hd1080']);

/**
 * Picks optimal YouTube preview resolution based on live connection speed, Data Saver mode,
 * device RAM, and screen size so video never stalls and falls behind audio.
 */
export function selectAdaptiveVideoQuality({
  effectiveType = '',
  downlinkMbps = 0,
  saveData = false,
  deviceMemoryGb = 0,
  viewportWidth = 1024,
  devicePixelRatio = 1,
} = {}) {
  const netType = String(effectiveType || '').trim().toLowerCase();
  const downlink = Number(downlinkMbps) || 0;
  const mem = Number(deviceMemoryGb) || 0;
  const vw = Math.max(240, Number(viewportWidth) || 1024);
  const dpr = Math.max(1, Number(devicePixelRatio) || 1);
  const isMobile = vw <= 768;

  if (saveData || netType === 'slow-2g' || netType === '2g' || (downlink > 0 && downlink < 0.8)) {
    return { vq: 'small', suggestedQuality: 'small', shortLabel: '240p', label: 'Hemat Koneksi · 240p' };
  }
  if (
    netType === '3g' ||
    (downlink > 0 && downlink < 2.2) ||
    (isMobile && mem > 0 && mem <= 2)
  ) {
    return { vq: 'medium', suggestedQuality: 'medium', shortLabel: '360p', label: 'Adaptif · 360p' };
  }
  if (isMobile) {
    if (downlink >= 5.5 || (!downlink && netType === '4g' && dpr >= 2)) {
      return { vq: 'large', suggestedQuality: 'large', shortLabel: '480p', label: 'Adaptif Mobile · 480p' };
    }
    return { vq: 'medium', suggestedQuality: 'medium', shortLabel: '360p', label: 'Adaptif Mobile · 360p' };
  }
  if (
    downlink >= 8 ||
    (!downlink && (!netType || netType === '4g') && (mem === 0 || mem >= 4))
  ) {
    return { vq: 'hd720', suggestedQuality: 'hd720', shortLabel: '720p', label: 'Adaptif HD · 720p' };
  }
  if (downlink >= 2.2 || netType === '4g') {
    return { vq: 'large', suggestedQuality: 'large', shortLabel: '480p', label: 'Adaptif · 480p' };
  }
  return { vq: 'medium', suggestedQuality: 'medium', shortLabel: '360p', label: 'Adaptif · 360p' };
}

/**
 * Builds a muted, chromeless YouTube embed URL configured for JS API time/state sync and adaptive quality.
 */
export function buildSyncedVideoPreviewUrl(
  videoId,
  { startSeconds = 0, autoplay = false, origin = '', quality = '' } = {}
) {
  const cleanId = String(videoId || '').trim();
  if (!/^[a-zA-Z0-9_-]{11}$/.test(cleanId)) return '';
  const startSec = Math.max(0, Math.round(Number(startSeconds) || 0));
  const params = new URLSearchParams({
    enablejsapi: '1',
    controls: '0',
    disablekb: '1',
    fs: '0',
    iv_load_policy: '3',
    modestbranding: '1',
    playsinline: '1',
    rel: '0',
    mute: '1',
    autoplay: autoplay ? '1' : '0',
  });
  if (startSec > 0) params.set('start', String(startSec));
  const cleanQuality = String(quality || '').trim();
  if (ALLOWED_YT_VIDEO_QUALITIES.has(cleanQuality)) {
    params.set('vq', cleanQuality);
  }
  const cleanOrigin = String(origin || '').trim();
  if (/^https?:\/\//i.test(cleanOrigin)) {
    params.set('origin', cleanOrigin);
  }
  return `https://www.youtube-nocookie.com/embed/${cleanId}?${params.toString()}`;
}

/**
 * Formats a YouTube IFrame JS API command payload for postMessage.
 */
export function buildYtIframeCommand(func, args = []) {
  return JSON.stringify({
    event: 'command',
    func: String(func || ''),
    args: Array.isArray(args) ? args : [],
  });
}

/**
 * Safely parses infoDelivery / onStateChange / onError postMessage payloads from YouTube embeds.
 */
export function parseYtIframePostMessage(rawData) {
  let payload = rawData;
  if (typeof rawData === 'string') {
    try {
      payload = JSON.parse(rawData);
    } catch {
      return null;
    }
  }
  if (!payload || typeof payload !== 'object') return null;
  if (payload.event === 'infoDelivery' && payload.info && typeof payload.info === 'object') {
    const out = {};
    if (typeof payload.info.currentTime === 'number' && Number.isFinite(payload.info.currentTime)) {
      out.currentTime = payload.info.currentTime;
    }
    if (typeof payload.info.playerState === 'number' && Number.isFinite(payload.info.playerState)) {
      out.playerState = payload.info.playerState;
    }
    if (typeof payload.info.errorCode === 'number' && Number.isFinite(payload.info.errorCode)) {
      out.errorCode = payload.info.errorCode;
    }
    return Object.keys(out).length > 0 ? out : null;
  }
  if (payload.event === 'onStateChange' && typeof payload.info === 'number' && Number.isFinite(payload.info)) {
    return { playerState: payload.info };
  }
  if (payload.event === 'onError' && typeof payload.info === 'number' && Number.isFinite(payload.info)) {
    return { errorCode: payload.info };
  }
  if (payload.event === 'initialDelivery' && payload.info && typeof payload.info === 'object') {
    const out = { ready: true };
    if (typeof payload.info.currentTime === 'number' && Number.isFinite(payload.info.currentTime)) {
      out.currentTime = payload.info.currentTime;
    }
    if (typeof payload.info.playerState === 'number' && Number.isFinite(payload.info.playerState)) {
      out.playerState = payload.info.playerState;
    }
    return out;
  }
  return null;
}

/**
 * Decides whether the muted video preview iframe should hard-seek (with latency lead compensation),
 * rapidly catch up via native YouTube playback rates (1.25x / 0.75x with hysteresis), or play/pause.
 */
export function computeVideoPreviewSyncActions({
  audioTime = 0,
  audioPlaying = false,
  previewTime = null,
  previewPlayerState = null,
  currentPlaybackRate = 1,
  lastSeekSyncAtMs = 0,
  nowMs = 0,
  force = false,
  toleranceSec = 0.72,
  softDriftEnterSec = 0.22,
  softDriftExitSec = 0.1,
  latencyLeadSec = 0.5,
  cooldownMs = 1600,
} = {}) {
  const actions = [];
  const targetSec = Math.max(0, Number(audioTime) || 0);
  const canSeekByCooldown = force || nowMs - lastSeekSyncAtMs >= cooldownMs;
  const hasPreviewTime = typeof previewTime === 'number' && Number.isFinite(previewTime);
  const signedDrift = hasPreviewTime ? targetSec - previewTime : 0; // positive = video is lagging behind audio
  const absDrift = Math.abs(signedDrift);
  const lead = audioPlaying ? Math.max(0, Number(latencyLeadSec) || 0) : 0;
  const curRate = Number(currentPlaybackRate) || 1;
  let desiredRate = 1;

  if (force || (hasPreviewTime && absDrift > toleranceSec && canSeekByCooldown)) {
    const seekTarget = Math.round((targetSec + lead) * 100) / 100;
    actions.push({ func: 'seekTo', args: [seekTarget, true] });
    desiredRate = 1;
  } else if (audioPlaying && hasPreviewTime && previewPlayerState === 1) {
    const alreadyAdjusting = Math.abs(curRate - 1) >= 0.05;
    const threshold = alreadyAdjusting ? softDriftExitSec : softDriftEnterSec;
    if (absDrift > threshold) {
      // YouTube embeds reliably execute standard playback rates (0.75x / 1x / 1.25x)
      desiredRate = signedDrift > 0 ? 1.25 : 0.75;
    }
  }

  // YT player states: -1 unstarted, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued
  if (audioPlaying) {
    if (previewPlayerState !== 1 && previewPlayerState !== 3) {
      actions.push({ func: 'playVideo', args: [] });
    }
    if (Math.abs(desiredRate - curRate) >= 0.05) {
      actions.push({ func: 'setPlaybackRate', args: [desiredRate] });
    }
  } else {
    if (previewPlayerState === 1 || previewPlayerState === 3) {
      actions.push({ func: 'pauseVideo', args: [] });
    }
    if (Math.abs(curRate - 1) >= 0.05) {
      actions.push({ func: 'setPlaybackRate', args: [1] });
    }
  }

  return actions;
}

/**
 * Resolves a calm, non-flickering status badge state for synced video preview:
 * either green animated "Sinkronisasi berjalan" or red "Gagal menyinkronkan".
 */
export function resolveVideoSyncIndicatorState({
  audioPlaying = false,
  ready = false,
  hasError = false,
  syncStartedAtMs = 0,
  lastGoodSyncAtMs = 0,
  consecutiveSeekFails = 0,
  absDrift = 0,
  nowMs = 0,
} = {}) {
  const timedOutWithoutFrame =
    Boolean(audioPlaying) &&
    !ready &&
    syncStartedAtMs > 0 &&
    nowMs - syncStartedAtMs >= 14000 &&
    (!lastGoodSyncAtMs || nowMs - lastGoodSyncAtMs >= 14000);
  const persistentSeekFailure = Number(consecutiveSeekFails) >= 3 && Number(absDrift) > 2.5;

  if (hasError || timedOutWithoutFrame || persistentSeekFailure) {
    return {
      mode: 'failed',
      text: 'Gagal menyinkronkan',
      animate: false,
    };
  }
  return {
    mode: 'running',
    text: 'Sinkronisasi berjalan',
    animate: Boolean(audioPlaying),
  };
}

/**
 * Computes exact centered scrollTop inside a lyrics scroll container using viewport rects
 * so nested offsetParent elements can never shove the scroll position to the bottom.
 */
export function computeLyricsScrollTop({
  lineTop = 0,
  lineHeight = 0,
  boxTop = 0,
  boxScrollTop = 0,
  boxClientHeight = 0,
  boxScrollHeight = 0,
} = {}) {
  const maxScroll = Math.max(0, Number(boxScrollHeight) - Number(boxClientHeight));
  const rawTarget =
    Number(boxScrollTop) +
    (Number(lineTop) - Number(boxTop)) -
    Number(boxClientHeight) / 2 +
    Number(lineHeight) / 2;
  return Math.round(Math.max(0, Math.min(maxScroll, rawTarget)));
}

/**
 * Detects whether a stream URL points to the proxied YouTube Edge googlevideo audio route.
 * Needed because YouTube rotates signed query params on each fetch, so exact-URL blacklists alone
 * cannot stop retry ping-pong loops when googlevideo rejects playback on a track.
 */
export function isYoutubeEdgeProxyStreamUrl(url = '') {
  const raw = String(url || '').trim().toLowerCase();
  if (!raw) return false;
  if (raw.includes('action=sc-media') && (raw.includes('googlevideo.com') || raw.includes('youtube'))) {
    return true;
  }
  return raw.includes('googlevideo.com');
}

const PROACTIVE_HANDOFF_REASONS = new Set([
  'fg-watchdog-upgrade',
  'instant-warm-upgrade',
  'bridge-warm-ready',
  'late-resolved-upgrade',
  'retry-resolved-upgrade',
  'error-recovery-upgrade',
  'play-retry-upgrade',
  'window-blur',
  'return-visible',
  'pageshow',
  'page-resume',
]);

/**
 * Pure guard preventing rapid yt-iframe <-> audio-el ping-pong loops.
 * Enforces cooldowns after handoff attempts and audio failures, plus strict per-track caps.
 */
export function shouldAllowAudioHandoff({
  trackId = '',
  handoffFailures = 0,
  lastHandoffAttemptAtMs = 0,
  lastAudioFailAtMs = 0,
  isHidden = false,
  isDesktopBrowser = false,
  activeEngine = 'yt-iframe',
  backgroundHandoffInFlight = false,
  explicitPaused = false,
  reason = 'background',
  nowMs = 0,
  attemptCooldownMs = 4000,
  failureCooldownMs = 15000,
} = {}) {
  if (!trackId || explicitPaused || backgroundHandoffInFlight) return false;
  if (activeEngine !== 'yt-iframe') return false;

  const fails = Math.max(0, Number(handoffFailures) || 0);
  const now = Math.max(0, Number(nowMs) || 0);
  const lastAttempt = Math.max(0, Number(lastHandoffAttemptAtMs) || 0);
  const lastFail = Math.max(0, Number(lastAudioFailAtMs) || 0);
  const cleanReason = String(reason || '').trim().toLowerCase();
  const isProactive = PROACTIVE_HANDOFF_REASONS.has(cleanReason);

  // Never jump back to <audio> immediately after an audio failure on this track
  if (lastFail > 0 && now - lastFail < failureCooldownMs) return false;

  // Throttle consecutive handoff attempts so blur/visibility/watchdog bursts coalesce
  if (lastAttempt > 0 && now - lastAttempt < attemptCooldownMs) return false;

  // After 2 failed native <audio> attempts on a track, lock playback on yt-iframe
  if (fails >= 2) return false;

  // For proactive/foreground/blur upgrades, lock on yt-iframe after the very first failure
  if (fails >= 1 && (isProactive || !isHidden || isDesktopBrowser)) return false;

  return true;
}

/**
 * Guards automatic same-track <audio> retries after an error event so broken YouTube Edge
 * streams with rotated signed URLs cannot loop forever.
 */
export function shouldAllowSameTrackAudioRetry({
  streamSource = '',
  streamUrl = '',
  edgeYoutubeFailed = false,
  bridgeYoutubeFailed = false,
  retryCount = 0,
  maxRetries = 1,
} = {}) {
  if (Math.max(0, Number(retryCount) || 0) >= Math.max(0, Number(maxRetries) || 0)) {
    return false;
  }
  const src = String(streamSource || '').trim().toLowerCase();
  const isBridgeYt = src === 'youtube-bridge' || isYoutubeBridgeStreamUrl(streamUrl);
  if (bridgeYoutubeFailed && isBridgeYt) {
    return false;
  }
  const isEdgeYt = src === 'youtube-edge' || isYoutubeEdgeProxyStreamUrl(streamUrl);
  if (edgeYoutubeFailed && isEdgeYt) {
    return false;
  }
  return Boolean(String(streamUrl || '').trim());
}

/**
 * Debounces rapid Android Chrome tab-switcher lifecycle bursts (blur -> visibilitychange -> pageshow).
 */
export function shouldSuppressTransientLifecycleBurst({
  lastEventAtMs = 0,
  nowMs = 0,
  minGapMs = 600,
} = {}) {
  const last = Math.max(0, Number(lastEventAtMs) || 0);
  const now = Math.max(0, Number(nowMs) || 0);
  return last > 0 && now >= last && now - last < Math.max(0, Number(minGapMs) || 0);
}

/**
 * Determines whether a YouTube Bridge stream URL should use chunked Range MSE playback
 * to bypass GoogleVideo open-ended Range throttling (~2.7 KB/s -> ~1.6-2.4 MB/s).
 * Enabled for ALL youtube-bridge tracks (not just duration >= 300s) because long 1h-3h
 * tracks frequently report duration=0 in search metadata.
 */
export function shouldUseChunkedMseStream({
  streamUrl = '',
  canPlayMseMp4 = false,
  isIosSafari = false,
  bypassed = false,
} = {}) {
  if (bypassed || isIosSafari || !canPlayMseMp4) return false;
  const clean = String(streamUrl || '').trim();
  if (!clean || isHlsAudioStreamUrl(clean)) return false;
  return isYoutubeBridgeStreamUrl(clean);
}

/**
 * Reads an unsigned 32-bit big-endian integer from a Uint8Array.
 */
function readU32BE(bytes, offset) {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  ) >>> 0;
}

/**
 * Reads an unsigned 64-bit big-endian integer as a safe JS Number.
 */
function readU64BE(bytes, offset) {
  const hi = readU32BE(bytes, offset);
  const lo = readU32BE(bytes, offset + 4);
  return hi * 4294967296 + lo;
}

/**
 * Reads a 4-character ASCII box type from a Uint8Array.
 */
function readBoxType(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

/**
 * Detects the AAC/audio codec string inside an ISO BMFF `moov` box (defaults to `mp4a.40.2`).
 */
function detectMp4AudioCodec(bytes, moovStart, moovEnd) {
  let hasMp4a = false;
  let hasOpus = false;
  let hasFlac = false;
  let objectTypeIndication = 0;

  for (let i = moovStart; i + 4 <= moovEnd; i += 1) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const b3 = bytes[i + 3];
    // 'mp4a'
    if (b0 === 0x6d && b1 === 0x70 && b2 === 0x34 && b3 === 0x61) {
      hasMp4a = true;
    }
    // 'Opus'
    if (b0 === 0x4f && b1 === 0x70 && b2 === 0x75 && b3 === 0x73) {
      hasOpus = true;
    }
    // 'fLaC'
    if (b0 === 0x66 && b1 === 0x4c && b2 === 0x61 && b3 === 0x43) {
      hasFlac = true;
    }
    // 'esds' box -> locate DecoderConfigDescriptor tag (0x04)
    if (b0 === 0x65 && b1 === 0x73 && b2 === 0x64 && b3 === 0x73 && i + 20 <= moovEnd) {
      for (let j = i + 8; j + 2 < Math.min(moovEnd, i + 40); j += 1) {
        if (bytes[j] === 0x04 && bytes[j + 1] > 0) {
          // Skip optional 0x80 0x80 0x80 extended size bytes
          let k = j + 1;
          while (k < Math.min(moovEnd, j + 5) && (bytes[k] & 0x80) !== 0) k += 1;
          if (k + 1 < moovEnd) {
            objectTypeIndication = bytes[k + 1];
          }
          break;
        }
      }
      // AudioSpecificConfig tag (0x05) inside esds gives exact AAC objectType (e.g. 2=LC, 5=HE-AAC)
      for (let j = i + 12; j + 4 < Math.min(moovEnd, i + 64); j += 1) {
        if (bytes[j] === 0x05) {
          let k = j + 1;
          while (k < Math.min(moovEnd, j + 5) && (bytes[k] & 0x80) !== 0) k += 1;
          if (k + 1 < moovEnd) {
            const ascByte0 = bytes[k + 1];
            const audioObjectType = (ascByte0 >> 3) & 0x1f;
            if (audioObjectType > 0 && objectTypeIndication === 0x40) {
              return `mp4a.40.${audioObjectType}`;
            }
          }
          break;
        }
      }
    }
  }
  if (hasOpus) return 'opus';
  if (hasFlac) return 'flac';
  if (hasMp4a) return 'mp4a.40.2';
  return '';
}

/**
 * Parses ISO BMFF fragmented MP4 top-level `ftyp`, `moov`, and `sidx` boxes from a leading byte buffer.
 * Returns `{ status: 'ok' | 'need-more' | 'unsupported', requiredBytes?, initEndByte?, mimeCodec?, timescale?, totalDurationSec?, segments? }`.
 */
export function parseIsoBmffInitAndSidx(inputBytes) {
  const bytes =
    inputBytes instanceof Uint8Array
      ? inputBytes
      : inputBytes instanceof ArrayBuffer
        ? new Uint8Array(inputBytes)
        : null;
  if (!bytes || bytes.length < 16) {
    return { status: 'need-more', requiredBytes: 65536 };
  }

  let offset = 0;
  let hasFtyp = false;
  let moovStart = -1;
  let moovEnd = -1;
  let sidxStart = -1;
  let sidxEnd = -1;

  while (offset + 8 <= bytes.length) {
    let size = readU32BE(bytes, offset);
    const type = readBoxType(bytes, offset + 4);
    let headerSize = 8;
    if (size === 1) {
      if (offset + 16 > bytes.length) {
        return { status: 'need-more', requiredBytes: offset + 65536 };
      }
      size = readU64BE(bytes, offset + 8);
      headerSize = 16;
    } else if (size === 0) {
      return { status: 'unsupported', reason: 'unbounded-box' };
    }
    if (size < headerSize) {
      return { status: 'unsupported', reason: 'invalid-box-size' };
    }
    const boxEnd = offset + size;

    if (offset === 0 && type !== 'ftyp') {
      return { status: 'unsupported', reason: 'not-iso-bmff' };
    }
    if (type === 'ftyp') {
      hasFtyp = true;
    } else if (type === 'moov') {
      moovStart = offset;
      moovEnd = boxEnd;
      if (boxEnd > bytes.length) {
        return { status: 'need-more', requiredBytes: boxEnd + 32768 };
      }
    } else if (type === 'sidx') {
      sidxStart = offset;
      sidxEnd = boxEnd;
      if (boxEnd > bytes.length) {
        return { status: 'need-more', requiredBytes: boxEnd };
      }
      break;
    } else if (type === 'moof' || type === 'mdat') {
      // Reached media data without finding sidx
      return { status: 'unsupported', reason: 'missing-sidx' };
    }

    if (boxEnd > bytes.length) {
      return { status: 'need-more', requiredBytes: boxEnd + 8192 };
    }
    offset = boxEnd;
  }

  if (!hasFtyp || moovStart < 0 || sidxStart < 0) {
    return { status: 'need-more', requiredBytes: Math.max(bytes.length * 2, 65536) };
  }

  const codec = detectMp4AudioCodec(bytes, moovStart, moovEnd);
  if (!codec || !codec.startsWith('mp4a')) {
    return { status: 'unsupported', reason: `codec:${codec || 'unknown'}` };
  }

  // Parse sidx box (ISO/IEC 14496-12 §8.16.3)
  const version = bytes[sidxStart + 8];
  const timescale = readU32BE(bytes, sidxStart + 16);
  if (!timescale || timescale <= 0) {
    return { status: 'unsupported', reason: 'invalid-timescale' };
  }
  let pos = sidxStart + 20;
  let earliestPresentationTime = 0;
  let firstOffset = 0;
  if (version === 0) {
    if (pos + 12 > sidxEnd) return { status: 'unsupported', reason: 'truncated-sidx-v0' };
    earliestPresentationTime = readU32BE(bytes, pos);
    firstOffset = readU32BE(bytes, pos + 4);
    pos += 8;
  } else if (version === 1) {
    if (pos + 20 > sidxEnd) return { status: 'unsupported', reason: 'truncated-sidx-v1' };
    earliestPresentationTime = readU64BE(bytes, pos);
    firstOffset = readU64BE(bytes, pos + 8);
    pos += 16;
  } else {
    return { status: 'unsupported', reason: 'unknown-sidx-version' };
  }
  pos += 2; // reserved
  const referenceCount = (bytes[pos] << 8) | bytes[pos + 1];
  pos += 2;

  if (referenceCount <= 0 || pos + referenceCount * 12 > sidxEnd) {
    return { status: 'unsupported', reason: 'invalid-sidx-refs' };
  }

  const segments = [];
  let cursorByte = sidxEnd + firstOffset;
  let cursorTime = earliestPresentationTime;
  for (let i = 0; i < referenceCount; i += 1) {
    const typeAndSize = readU32BE(bytes, pos);
    const referenceType = (typeAndSize >>> 31) & 1;
    const refSize = typeAndSize & 0x7fffffff;
    const subDur = readU32BE(bytes, pos + 4);
    pos += 12;
    if (referenceType === 1 || refSize <= 0) {
      return { status: 'unsupported', reason: 'hierarchical-sidx' };
    }
    const startTimeSec = cursorTime / timescale;
    const durationSec = subDur / timescale;
    segments.push({
      index: i,
      startByte: cursorByte,
      endByte: cursorByte + refSize - 1,
      size: refSize,
      startTimeSec,
      durationSec,
      endTimeSec: startTimeSec + durationSec,
    });
    cursorByte += refSize;
    cursorTime += subDur;
  }

  return {
    status: 'ok',
    initEndByte: sidxEnd - 1,
    dataStartByte: sidxEnd + firstOffset,
    timescale,
    codec,
    mimeCodec: `audio/mp4; codecs="${codec}"`,
    totalDurationSec: (cursorTime - earliestPresentationTime) / timescale,
    totalBytes: cursorByte,
    segments,
  };
}

/**
 * Binary-searches the `sidx` segment index containing `targetSec`.
 */
export function findSidxSegmentIndexForTime(segments = [], targetSec = 0) {
  if (!Array.isArray(segments) || segments.length === 0) return 0;
  const target = Math.max(0, Number(targetSec) || 0);
  if (target <= segments[0].startTimeSec) return 0;
  let lo = 0;
  let hi = segments.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (segments[mid].startTimeSec <= target) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

/**
 * Groups consecutive `sidx` fragments into bounded HTTP Range batches (default 2 MB first burst,
 * 4 MB steady-state chunks) aligned strictly to exact `moof`/`mdat` boundaries so GoogleVideo
 * serves every batch at unthrottled ~1.6-2.4 MB/s speed with zero partial fragments.
 */
export function pickNextSidxBatch(
  segments = [],
  {
    startIndex = 0,
    targetBytes = 4 * 1024 * 1024,
    maxBytes = 6 * 1024 * 1024,
  } = {}
) {
  if (!Array.isArray(segments) || segments.length === 0) return null;
  const startIdx = Math.max(0, Math.floor(Number(startIndex) || 0));
  if (startIdx >= segments.length) return null;
  const target = Math.max(256 * 1024, Number(targetBytes) || 4 * 1024 * 1024);
  const cap = Math.max(target, Number(maxBytes) || 6 * 1024 * 1024);

  let endIdx = startIdx;
  let totalBytes = segments[startIdx].size;
  while (endIdx + 1 < segments.length) {
    const nextSize = segments[endIdx + 1].size;
    if (totalBytes >= target) break;
    if (totalBytes + nextSize > cap && totalBytes >= Math.min(target, 1024 * 1024)) break;
    totalBytes += nextSize;
    endIdx += 1;
  }

  return {
    startIndex: startIdx,
    endIndex: endIdx,
    startByte: segments[startIdx].startByte,
    endByte: segments[endIdx].endByte,
    byteLength: totalBytes,
    startTimeSec: segments[startIdx].startTimeSec,
    endTimeSec: segments[endIdx].endTimeSec,
    isLast: endIdx >= segments.length - 1,
  };
}

/**
 * Smart anti-thrash stall detector for HTML5 <audio> playback (especially 10m-3h tracks).
 * Prevents resetting/destroying an actively downloading buffer during slow network moments
 * and applies escalating backoff with a strict cap so tracks never stutter in an endless loop.
 */
export function computeNextStallRecoveryAction({
  readyState = 0,
  paused = false,
  currentTime = 0,
  bufferedAheadSec = 0,
  prevCheckTime = 0,
  prevBufferedEnd = 0,
  elapsedSinceProgressMs = 0,
  attempts = 0,
  maxAttempts = 3,
} = {}) {
  const cur = Math.max(0, Number(currentTime) || 0);
  const ahead = Math.max(0, Number(bufferedAheadSec) || 0);
  const prevCur = Math.max(0, Number(prevCheckTime) || 0);
  const prevBufEnd = Math.max(0, Number(prevBufferedEnd) || 0);
  const bufEnd = cur + ahead;
  const elapsed = Math.max(0, Number(elapsedSinceProgressMs) || 0);
  const count = Math.max(0, Math.floor(Number(attempts) || 0));
  const limit = Math.max(0, Math.floor(Number(maxAttempts) || 0));

  // If playback time advanced or buffer grew meaningfully, leave the stream completely alone!
  if (cur - prevCur >= 0.4 || bufEnd - prevBufEnd >= 1.5) {
    return { action: 'wait', nextDelayMs: 6000, reason: 'progressing' };
  }

  // If enough audio is already buffered ahead, only nudge play() — NEVER destroy the buffer!
  if (ahead >= 2.5 || (readyState >= 3 && ahead >= 1)) {
    return {
      action: paused ? 'nudge-play' : 'wait',
      nextDelayMs: 4500,
      reason: 'buffer-ready',
    };
  }

  if (count >= limit) {
    return { action: 'exhausted', nextDelayMs: 0, reason: 'max-attempts' };
  }

  const backoffSchedule = [8000, 16000, 30000];
  const requiredWaitMs = backoffSchedule[Math.min(count, backoffSchedule.length - 1)];
  if (elapsed < requiredWaitMs) {
    return {
      action: 'wait',
      nextDelayMs: Math.max(2000, requiredWaitMs - elapsed),
      reason: 'backoff-pending',
    };
  }

  return {
    action: 'refresh',
    nextDelayMs: backoffSchedule[Math.min(count + 1, backoffSchedule.length - 1)],
    reason: 'stalled-dry',
  };
}

/**
 * Computes a bounded HTTP Range chunk plan for server-side YouTube Bridge streaming
 * so open-ended client requests (`bytes=0-`, `bytes=start-`, or missing Range) never get
 * throttled by GoogleVideo down to ~2.7 KB/s.
 */
export function buildBridgeChunkRangePlan({
  rangeHeader = '',
  totalSize = 0,
  chunkBytes = 4 * 1024 * 1024,
} = {}) {
  const safeChunk = Math.max(256 * 1024, Math.floor(Number(chunkBytes) || 4 * 1024 * 1024));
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
    // Suffix byte range: bytes=-N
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
