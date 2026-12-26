/**
 * Cloudflare Pages Edge Function: /api/yt-music (v138)
 *
 * Zero-dependency Edge API powering Manifestudio YT Music:
 *  - action=search    : Fast unblocked YouTube Music HTML search (music.youtube.com/search) + YT duration enrichment + InnerTube failover
 *  - action=trending  : Live daily YouTube Music Indonesia Charts (Trending 20 + Top Songs ID)
 *  - action=stream    : Full-length background-safe audio stream resolver
 *                       (Verified >1 MiB YT Edge -> Audius strict match -> SoundCloud full-length MP3/HLS + fallbacks)
 *  - action=sc-hls    : Same-origin CORS-safe SoundCloud HLS manifest proxy (strict CDN host allowlist)
 *  - action=sc-media  : Same-origin Range-capable audio segment/MP3 proxy (strict CDN host allowlist)
 */

const USER_AGENT_WEB =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
const YTM_CLIENT_VERSION = '1.20261101.01.00';
const YT_WEB_CLIENT_VERSION = '2.20261101.00.00';
const YTM_SONGS_SEARCH_PARAMS = 'EgWKAQIIAWoKEAMQBBAJEAoQBQ%3D%3D';
const AUDIUS_API_BASE = 'https://api.audius.co/v1';

// Official YouTube Music Indonesia daily chart playlist IDs (dynamically refreshed from FEmusic_charts)
const FALLBACK_ID_CHART_PLAYLISTS = [
  'VLOLAK5uy_n7Ig_LAUbKE6_ZeQ1pwHmJcEhwX7BekBo', // Trending 20 Indonesia
  'VLPL4fGSI1pDJn5QPpj0R4vVgRWk8sSq549G', // Top 100 Songs Indonesia
  'VLPL4fGSI1pDJn4lW6MJA2q37CfnraqAizqE', // Top Daily Music Videos Indonesia
];

const ALLOWED_MEDIA_HOST_PATTERNS = [
  /\.sndcdn\.com$/i,
  /\.soundcloud\.cloud$/i,
  /\.soundcloud\.com$/i,
  /\.googlevideo\.com$/i,
  /\.audius\.co$/i,
];

const SOUNDCLOUD_CLIENT_ID_TTL_MS = 6 * 60 * 60 * 1000;
let cachedScClientId = '';
let cachedScClientIdAt = 0;

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type, Accept-Ranges',
    ...extra,
  };
}

function jsonResponse(data, status = 200, cacheControl = 'no-store') {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
    }),
  });
}

export function isAllowedAudioProxyUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_MEDIA_HOST_PATTERNS.some((re) => re.test(host));
  } catch {
    return false;
  }
}

const MAX_GOOGLEVIDEO_RANGE_CHUNK = 900 * 1024; // 921,600 bytes (safely under 1 MiB cutoff)

export function isGoogleVideoUrl(rawUrl) {
  try {
    const host = new URL(String(rawUrl || '').trim()).hostname.toLowerCase();
    return /\.googlevideo\.com$/i.test(host);
  } catch {
    return false;
  }
}

export function normalizeMediaProxyRangeHeader(targetUrl, rangeHeader = '', method = 'GET') {
  const cleanMethod = String(method || 'GET').toUpperCase();
  const cleanRange = String(rangeHeader || '').trim();
  if (!isGoogleVideoUrl(targetUrl)) {
    return {
      method: cleanMethod === 'HEAD' ? 'HEAD' : 'GET',
      rangeHeader: cleanRange,
      syntheticHead: false,
      totalLength: 0,
    };
  }

  let clen = 0;
  try {
    const parsed = new URL(String(targetUrl || '').trim());
    const rawClen = Number(parsed.searchParams.get('clen') || 0);
    if (Number.isFinite(rawClen) && rawClen > 0) clen = Math.floor(rawClen);
  } catch {
    clen = 0;
  }

  if (cleanMethod === 'HEAD') {
    return {
      method: 'GET',
      rangeHeader: 'bytes=0-0',
      syntheticHead: true,
      totalLength: clen,
    };
  }

  const maxEndFor = (start) => {
    const bounded = start + MAX_GOOGLEVIDEO_RANGE_CHUNK - 1;
    if (clen > 0) return Math.max(start, Math.min(bounded, clen - 1));
    return bounded;
  };

  if (!cleanRange) {
    return {
      method: 'GET',
      rangeHeader: `bytes=0-${maxEndFor(0)}`,
      syntheticHead: false,
      totalLength: clen,
    };
  }

  const match = cleanRange.match(/^bytes=(\d+)-(\d*)$/i);
  if (!match) {
    return {
      method: 'GET',
      rangeHeader: `bytes=0-${maxEndFor(0)}`,
      syntheticHead: false,
      totalLength: clen,
    };
  }

  const start = Math.max(0, Number(match[1]) || 0);
  if (clen > 0 && start >= clen) {
    return {
      method: 'GET',
      rangeHeader: `bytes=${Math.max(0, clen - 1)}-${clen - 1}`,
      syntheticHead: false,
      totalLength: clen,
    };
  }

  const rawEnd = match[2] ? Number(match[2]) : NaN;
  const end =
    Number.isFinite(rawEnd) && rawEnd >= start
      ? Math.min(rawEnd, maxEndFor(start))
      : maxEndFor(start);

  return {
    method: 'GET',
    rangeHeader: `bytes=${start}-${end}`,
    syntheticHead: false,
    totalLength: clen,
  };
}

export function parseFlexibleDurationSeconds(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const val = Math.max(0, Math.round(raw));
    return val > 36000 ? Math.round(val / 1000) : val;
  }
  const str = String(raw || '').trim();
  if (!str) return 0;
  if (/^\d+$/.test(str)) {
    const val = Math.max(0, Number(str));
    return val > 36000 ? Math.round(val / 1000) : val;
  }
  // Support both colon ("3:45", "1:02:10") and Indonesian dot ("3.45", "1.02.10") formats
  const match = str.match(/^(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?$/);
  if (!match) return 0;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = match[3] !== undefined ? Number(match[3]) : null;
  if (c !== null) {
    if (b >= 60 || c >= 60) return 0;
    return a * 3600 + b * 60 + c;
  }
  if (b >= 60) return 0;
  return a * 60 + b;
}

function extractRunsText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node.trim();
  if (typeof node.simpleText === 'string') return node.simpleText.trim();
  if (Array.isArray(node.runs)) {
    return node.runs.map((r) => String(r?.text || '')).join('').trim();
  }
  return '';
}

const SKIP_TRAVERSE_KEYS = new Set([
  'trackingParams',
  'clickTrackingParams',
  'loggingDirectives',
  'serviceTrackingParams',
  'loggingContext',
  'accessibility',
  'elementRenderer',
  'frameworkUpdates',
  'microformat',
  'playerConfig',
]);

function collectNodesByKey(root, targetKey, out = [], depth = 0) {
  if (!root || typeof root !== 'object' || depth > 24) return out;
  if (Array.isArray(root)) {
    for (let i = 0; i < root.length; i += 1) {
      collectNodesByKey(root[i], targetKey, out, depth + 1);
    }
    return out;
  }
  if (Object.prototype.hasOwnProperty.call(root, targetKey) && root[targetKey]) {
    out.push(root[targetKey]);
  }
  const keys = Object.keys(root);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (k === targetKey || SKIP_TRAVERSE_KEYS.has(k)) continue;
    const v = root[k];
    if (v && typeof v === 'object') {
      collectNodesByKey(v, targetKey, out, depth + 1);
    }
  }
  return out;
}

const META_SEPARATOR_RE = /\s*[•·]\s*/;
const NOISE_META_RE =
  /^(?:lagu|song|video|episode|album|single|ep|artis|artist|playlist|live|podcast|\d[\d.,\s]*(?:jt|rb|k|m|b)?\s*(?:x\s*ditonton|views?|pemutaran|plays?|kali)|ditonton|\d{4})$/i;

function parseYtmArtistAndDuration(metaCols = [], fixedCols = []) {
  let duration = 0;
  let artist = '';

  for (const fc of fixedCols) {
    const dur = parseFlexibleDurationSeconds(fc);
    if (dur > 0) {
      duration = dur;
      break;
    }
  }

  for (const col of metaCols) {
    const parts = String(col || '')
      .split(META_SEPARATOR_RE)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const part of parts) {
      const dur = parseFlexibleDurationSeconds(part);
      if (dur > 0) {
        if (!duration) duration = dur;
        continue;
      }
      if (NOISE_META_RE.test(part)) continue;
      if (/\b(?:x\s*ditonton|views?|pemutaran|plays?|subscribers?|ditambahkan)\b/i.test(part)) continue;
      if (/^\d{1,2}\s+[a-z]{3,9}\s+\d{4}$/i.test(part)) continue;
      if (!artist) {
        artist = part.replace(/\s*-\s*Topic$/i, '').trim();
      }
    }
  }

  return { artist: artist || 'Artis YT Music', duration };
}

function upgradeYtmThumbUrl(rawUrl, videoId) {
  const url = String(rawUrl || '').trim();
  if (!url) return videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : '';
  if (/googleusercontent\.com/i.test(url) && /=w\d+-h\d+/i.test(url)) {
    return url.replace(/=w\d+-h\d+/i, '=w544-h544');
  }
  return url;
}

export function parseYtmInnerTubeItems(payload, { genre = 'YT Music', sourceLabel = 'YT Music Live' } = {}) {
  // Collect artist-card inheritance map so artist top-songs (e.g. "Pundhutna Rembulan | Lagu • 5.05")
  // preserve the exact real singer name from their parent musicCardShelfRenderer header.
  const cardArtistByVideoId = new Map();
  const cardTracks = [];
  const cardRenderers = collectNodesByKey(payload, 'musicCardShelfRenderer');
  for (const card of cardRenderers) {
    const cardTitle = extractRunsText(card?.title);
    const cardSubtitle = extractRunsText(card?.subtitle);
    if (!cardTitle) continue;
    const isArtistCard = /^(?:artis|artist)\b/i.test(cardSubtitle);
    if (isArtistCard) {
      const cleanCardArtist = cardTitle.replace(/\s*-\s*Topic$/i, '').trim();
      const subItems = collectNodesByKey(card?.contents || [], 'musicResponsiveListItemRenderer');
      for (const sub of subItems) {
        const vid = String(
          sub?.playlistItemData?.videoId ||
            sub?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
              ?.playNavigationEndpoint?.watchEndpoint?.videoId ||
            sub?.navigationEndpoint?.watchEndpoint?.videoId ||
            ''
        ).trim();
        if (/^[a-zA-Z0-9_-]{11}$/.test(vid) && !cardArtistByVideoId.has(vid)) {
          cardArtistByVideoId.set(vid, cleanCardArtist);
        }
      }
    } else {
      const cardVid = String(
        card?.title?.runs?.find((r) => r?.navigationEndpoint?.watchEndpoint?.videoId)?.navigationEndpoint
          ?.watchEndpoint?.videoId ||
          card?.buttons?.find((b) => b?.buttonRenderer?.command?.watchEndpoint?.videoId)?.buttonRenderer?.command
            ?.watchEndpoint?.videoId ||
          card?.thumbnailOverlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
            ?.playNavigationEndpoint?.watchEndpoint?.videoId ||
          ''
      ).trim();
      if (/^[a-zA-Z0-9_-]{11}$/.test(cardVid)) {
        const { artist, duration } = parseYtmArtistAndDuration(cardSubtitle ? [cardSubtitle] : [], []);
        const thumbList = card?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
        cardTracks.push({
          videoId: cardVid,
          title: cardTitle,
          artist,
          duration,
          thumbnail: upgradeYtmThumbUrl(thumbList[thumbList.length - 1]?.url, cardVid),
          genre,
          sourceLabel,
          fromYtSearch: true,
        });
      }
    }
  }

  const listRenderers = collectNodesByKey(payload, 'musicResponsiveListItemRenderer');
  const twoColRenderers = collectNodesByKey(payload, 'musicTwoColumnItemRenderer');
  const seen = new Set();
  const tracks = [];

  for (const ct of cardTracks) {
    if (seen.has(ct.videoId)) continue;
    seen.add(ct.videoId);
    tracks.push(ct);
  }

  for (const it of listRenderers) {
    const videoId = String(
      it?.playlistItemData?.videoId ||
        it?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
          ?.playNavigationEndpoint?.watchEndpoint?.videoId ||
        it?.navigationEndpoint?.watchEndpoint?.videoId ||
        ''
    ).trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId) || seen.has(videoId)) continue;

    const flexTexts = (it?.flexColumns || [])
      .map((c) => extractRunsText(c?.musicResponsiveListItemFlexColumnRenderer?.text))
      .filter(Boolean);
    const fixedTexts = (it?.fixedColumns || [])
      .map((c) => extractRunsText(c?.musicResponsiveListItemFixedColumnRenderer?.text))
      .filter(Boolean);

    const title = String(flexTexts[0] || '').trim();
    if (!title) continue;

    const parsed = parseYtmArtistAndDuration(flexTexts.slice(1), fixedTexts);
    const artist =
      parsed.artist && parsed.artist !== 'Artis YT Music'
        ? parsed.artist
        : cardArtistByVideoId.get(videoId) || parsed.artist;
    const thumbList = it?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
    const bestThumb = upgradeYtmThumbUrl(thumbList[thumbList.length - 1]?.url, videoId);

    seen.add(videoId);
    tracks.push({
      videoId,
      title,
      artist,
      duration: parsed.duration,
      thumbnail: bestThumb,
      genre,
      sourceLabel,
      fromYtSearch: true,
    });
  }

  for (const it of twoColRenderers) {
    const videoId = String(
      it?.navigationEndpoint?.watchEndpoint?.videoId ||
        it?.thumbnailOverlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
          ?.playNavigationEndpoint?.watchEndpoint?.videoId ||
        ''
    ).trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId) || seen.has(videoId)) continue;

    const title = extractRunsText(it?.title);
    if (!title) continue;

    const subtitleText = extractRunsText(it?.subtitle);
    const { artist, duration } = parseYtmArtistAndDuration(subtitleText ? [subtitleText] : [], []);
    const thumbList = it?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
    const bestThumb = upgradeYtmThumbUrl(thumbList[thumbList.length - 1]?.url, videoId);

    seen.add(videoId);
    tracks.push({
      videoId,
      title,
      artist,
      duration,
      thumbnail: bestThumb,
      genre,
      sourceLabel,
      fromYtSearch: true,
    });
  }

  return tracks;
}

function unescapeJsSingleQuotedLiteral(raw) {
  return String(raw || '').replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|u\{[0-9a-fA-F]+\}|.)/g, (_, seq) => {
    if (seq.startsWith('x')) return String.fromCharCode(parseInt(seq.slice(1), 16));
    if (seq.startsWith('u{')) return String.fromCodePoint(parseInt(seq.slice(2, -1), 16));
    if (seq.startsWith('u')) return String.fromCharCode(parseInt(seq.slice(1), 16));
    if (seq === 'n') return '\n';
    if (seq === 'r') return '\r';
    if (seq === 't') return '\t';
    if (seq === 'b') return '\b';
    if (seq === 'f') return '\f';
    if (seq === 'v') return '\v';
    return seq;
  });
}

export function parseYtmHtmlSearchItems(html, options = {}) {
  const str = String(html || '');
  if (!str) return [];
  const pushRe =
    /initialData\.push\(\{path:\s*'([^']+)',\s*params:\s*JSON\.parse\('((?:\\.|[^'\\])*)'\),\s*data:\s*'((?:\\.|[^'\\])*)'\}\)/g;
  let fallbackPush = '';
  let match;
  while ((match = pushRe.exec(str)) !== null) {
    const pushPath = match[1] || '';
    const rawData = match[3] || '';
    if (!rawData) continue;
    if (pushPath.includes('search')) {
      try {
        const json = JSON.parse(unescapeJsSingleQuotedLiteral(rawData));
        const items = parseYtmInnerTubeItems(json, options);
        if (items.length > 0) return items;
      } catch {
        // Ignore malformed push
      }
    } else if (rawData.length > fallbackPush.length) {
      fallbackPush = rawData;
    }
  }
  if (fallbackPush) {
    try {
      const json = JSON.parse(unescapeJsSingleQuotedLiteral(fallbackPush));
      return parseYtmInnerTubeItems(json, options);
    } catch {
      return [];
    }
  }
  return [];
}

export function parseYoutubeHtmlSearchItems(html, options = {}) {
  const str = String(html || '');
  if (!str) return [];
  const patterns = [
    /var\s+ytInitialData\s*=\s*(\{.+?\});<\/script>/s,
    /window\["ytInitialData"\]\s*=\s*(\{.+?\});<\/script>/s,
  ];
  for (const re of patterns) {
    const m = str.match(re);
    if (!m?.[1]) continue;
    try {
      const json = JSON.parse(m[1]);
      const items = parseYoutubeWebSearchItems(json, options);
      if (items.length > 0) return items;
    } catch {
      // Try next pattern
    }
  }
  return [];
}

export function parseYoutubeWebSearchItems(payload, { genre = 'YT Music', sourceLabel = 'YouTube Live' } = {}) {
  const renderers = collectNodesByKey(payload, 'videoRenderer');
  const seen = new Set();
  const tracks = [];

  for (const it of renderers) {
    const videoId = String(it?.videoId || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId) || seen.has(videoId)) continue;

    const title = extractRunsText(it?.title);
    if (!title) continue;

    // Skip livestreams with no fixed duration unless clearly a regular video
    const badgesText = JSON.stringify(it?.badges || '').toLowerCase();
    const lengthText = extractRunsText(it?.lengthText);
    const duration = parseFlexibleDurationSeconds(lengthText);
    if (duration === 0 && badgesText.includes('live')) continue;

    const artist = (
      extractRunsText(it?.ownerText) ||
      extractRunsText(it?.longBylineText) ||
      extractRunsText(it?.shortBylineText) ||
      'Artis YouTube'
    )
      .replace(/\s*-\s*Topic$/i, '')
      .trim();

    const thumbList = it?.thumbnail?.thumbnails || [];
    const bestThumb = thumbList[thumbList.length - 1]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

    seen.add(videoId);
    tracks.push({
      videoId,
      title,
      artist,
      duration,
      thumbnail: bestThumb,
      genre,
      sourceLabel,
      fromYtSearch: true,
    });
  }

  return tracks;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 4800) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function queryYtmSearchClient(query, { clientName, clientVersion, ua, origin = '', params = '', extraClient = {} }, timeoutMs = 3400) {
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': ua,
    'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
  };
  if (origin) {
    headers.Origin = origin;
    headers.Referer = `${origin}/`;
  }
  const body = {
    context: {
      client: {
        clientName,
        clientVersion,
        hl: 'id',
        gl: 'ID',
        ...extraClient,
      },
    },
    query,
  };
  if (params) body.params = params;

  const res = await fetchWithTimeout(
    'https://music.youtube.com/youtubei/v1/search?prettyPrint=false',
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    },
    timeoutMs
  );
  if (!res.ok) return [];
  const json = await res.json();
  return parseYtmInnerTubeItems(json, { genre: 'Pencarian YT Music', sourceLabel: 'YT Music Live' });
}

function dedupeTracksByVideoId(lists = []) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const item of list || []) {
      if (!item?.videoId || seen.has(item.videoId)) continue;
      seen.add(item.videoId);
      out.push(item);
    }
  }
  return out;
}

async function queryYtmSearch(query, timeoutMs = 3400) {
  // Primary: official YouTube Music WEB_REMIX (Songs first for 100% accurate songs, then All for live/covers/videos/DJ)
  const [webRemixSongs, webRemixAll] = await Promise.all([
    queryYtmSearchClient(
      query,
      {
        clientName: 'WEB_REMIX',
        clientVersion: YTM_CLIENT_VERSION,
        ua: USER_AGENT_WEB,
        origin: 'https://music.youtube.com',
        params: YTM_SONGS_SEARCH_PARAMS,
      },
      timeoutMs
    ).catch(() => []),
    queryYtmSearchClient(
      query,
      {
        clientName: 'WEB_REMIX',
        clientVersion: YTM_CLIENT_VERSION,
        ua: USER_AGENT_WEB,
        origin: 'https://music.youtube.com',
      },
      timeoutMs
    ).catch(() => []),
  ]);

  const webRemixMerged = dedupeTracksByVideoId([webRemixSongs, webRemixAll]);
  if (webRemixMerged.length > 0) {
    return { items: webRemixMerged, source: 'ytm-web-remix' };
  }

  // Failover: official YouTube Music mobile clients (IOS_MUSIC / ANDROID_MUSIC) if WEB_REMIX hangs on an edge PoP
  const [iosSongs, iosAll, androidSongs] = await Promise.all([
    queryYtmSearchClient(
      query,
      {
        clientName: 'IOS_MUSIC',
        clientVersion: '7.29.1',
        ua: 'com.google.ios.youtubemusic/7.29.1 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)',
        params: YTM_SONGS_SEARCH_PARAMS,
        extraClient: {
          deviceMake: 'Apple',
          deviceModel: 'iPhone16,2',
          osName: 'iPhone',
          osVersion: '18.3.2.22D82',
        },
      },
      3800
    ).catch(() => []),
    queryYtmSearchClient(
      query,
      {
        clientName: 'IOS_MUSIC',
        clientVersion: '7.29.1',
        ua: 'com.google.ios.youtubemusic/7.29.1 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)',
        extraClient: {
          deviceMake: 'Apple',
          deviceModel: 'iPhone16,2',
          osName: 'iPhone',
          osVersion: '18.3.2.22D82',
        },
      },
      3800
    ).catch(() => []),
    queryYtmSearchClient(
      query,
      {
        clientName: 'ANDROID_MUSIC',
        clientVersion: '7.27.52',
        ua: 'com.google.android.apps.youtube.music/7.27.52 (Linux; U; Android 14) gzip',
        params: YTM_SONGS_SEARCH_PARAMS,
        extraClient: {
          androidSdkVersion: 34,
          osName: 'Android',
          osVersion: '14',
        },
      },
      3800
    ).catch(() => []),
  ]);

  const mobileMerged = dedupeTracksByVideoId([iosSongs, androidSongs, iosAll]);
  if (mobileMerged.length > 0) {
    return {
      items: mobileMerged,
      source: iosSongs.length > 0 || iosAll.length > 0 ? 'ytm-ios-music' : 'ytm-android-music',
    };
  }

  return { items: [], source: 'none' };
}

async function queryYoutubeWebSearch(query, timeoutMs = 3400) {
  const res = await fetchWithTimeout(
    'https://www.youtube.com/youtubei/v1/search?prettyPrint=false',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT_WEB,
        Origin: 'https://www.youtube.com',
        Referer: 'https://www.youtube.com/',
        'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: YT_WEB_CLIENT_VERSION,
            hl: 'id',
            gl: 'ID',
          },
        },
        query,
      }),
    },
    timeoutMs
  );
  if (!res.ok) return [];
  const json = await res.json();
  return parseYoutubeWebSearchItems(json, { genre: 'Pencarian YT Music', sourceLabel: 'YouTube Live' });
}

async function queryYtmHtmlSearch(query, timeoutMs = 4500) {
  const res = await fetchWithTimeout(
    `https://music.youtube.com/search?q=${encodeURIComponent(query)}&hl=id&gl=ID`,
    {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT_WEB,
        'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
      },
    },
    timeoutMs
  );
  if (!res.ok) return [];
  const html = await res.text();
  return parseYtmHtmlSearchItems(html, { genre: 'Pencarian YT Music', sourceLabel: 'YT Music Live' });
}

async function queryYoutubeHtmlSearch(query, timeoutMs = 4500) {
  const res = await fetchWithTimeout(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=id&gl=ID`,
    {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT_WEB,
        'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
      },
    },
    timeoutMs
  );
  if (!res.ok) return [];
  const html = await res.text();
  return parseYoutubeHtmlSearchItems(html, { genre: 'Pencarian YT Music', sourceLabel: 'YouTube Live' });
}

export function mergeYtAndYtmSearchItems(ytmItems = [], webItems = [], limit = 40) {
  const webById = new Map();
  for (const w of webItems) {
    if (w?.videoId && !webById.has(w.videoId)) webById.set(w.videoId, w);
  }

  const merged = [];
  const seen = new Set();

  // Keep 100% of authentic YouTube Music results first in exact original order,
  // enriching only missing duration/artist from matching videoId on YouTube Web.
  for (let i = 0; i < ytmItems.length && merged.length < limit; i += 1) {
    const ytm = ytmItems[i];
    if (!ytm?.videoId || seen.has(ytm.videoId)) continue;
    const webMatch = webById.get(ytm.videoId);
    const enriched = {
      ...ytm,
      duration: ytm.duration || webMatch?.duration || 0,
      artist: ytm.artist && ytm.artist !== 'Artis YT Music' ? ytm.artist : webMatch?.artist || ytm.artist,
    };
    seen.add(ytm.videoId);
    merged.push(enriched);
  }

  for (let i = 0; i < webItems.length && merged.length < limit; i += 1) {
    const web = webItems[i];
    if (!web?.videoId || seen.has(web.videoId)) continue;
    seen.add(web.videoId);
    merged.push(web);
  }

  return merged.slice(0, limit);
}

async function browseYtmPlaylist(browseId, { genre = 'Sedang Tren', sourceLabel = 'YT Music Chart ID' } = {}) {
  const res = await fetchWithTimeout(
    'https://music.youtube.com/youtubei/v1/browse?prettyPrint=false',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT_WEB,
        Origin: 'https://music.youtube.com',
        Referer: 'https://music.youtube.com/',
        'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB_REMIX',
            clientVersion: YTM_CLIENT_VERSION,
            hl: 'id',
            gl: 'ID',
          },
        },
        browseId,
      }),
    },
    5200
  );
  if (!res.ok) return [];
  const json = await res.json();
  return parseYtmInnerTubeItems(json, { genre, sourceLabel });
}

async function discoverIndonesiaChartPlaylistIds(region = 'ID') {
  try {
    const res = await fetchWithTimeout(
      'https://music.youtube.com/youtubei/v1/browse?prettyPrint=false',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT_WEB,
          Origin: 'https://music.youtube.com',
          Referer: 'https://music.youtube.com/',
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB_REMIX',
              clientVersion: YTM_CLIENT_VERSION,
              hl: 'id',
              gl: region,
            },
          },
          browseId: 'FEmusic_charts',
          formData: { selectedValues: [region] },
        }),
      },
      4200
    );
    if (!res.ok) return FALLBACK_ID_CHART_PLAYLISTS;
    const text = await res.text();
    const matches = [...text.matchAll(/"browseId":"(VL[A-Za-z0-9_-]{12,})"/g)].map((m) => m[1]);
    const unique = [...new Set(matches)];
    return unique.length > 0 ? unique.slice(0, 3) : FALLBACK_ID_CHART_PLAYLISTS;
  } catch {
    return FALLBACK_ID_CHART_PLAYLISTS;
  }
}

async function handleTrendingAction(url) {
  const region = /^[A-Z]{2}$/.test(String(url.searchParams.get('region') || '').toUpperCase())
    ? String(url.searchParams.get('region')).toUpperCase()
    : 'ID';
  const chartDate =
    String(url.searchParams.get('date') || '').match(/^\d{4}-\d{2}-\d{2}$/)?.[0] ||
    new Date().toISOString().slice(0, 10);

  const playlistIds = await discoverIndonesiaChartPlaylistIds(region);
  const settled = await Promise.all(
    playlistIds.map((pid, idx) =>
      browseYtmPlaylist(pid, {
        genre: idx === 0 ? 'Sedang Tren' : 'Top Hits Indonesia',
        sourceLabel: idx === 0 ? 'YT Music Trending ID' : 'YT Music Top Chart ID',
      }).catch(() => [])
    )
  );

  // Interleave Trending 20 + Top Songs + Top Daily Videos so Beranda mixes fresh viral + top hits
  const merged = [];
  const seen = new Set();
  const maxLen = Math.max(...settled.map((list) => list.length), 0);
  for (let i = 0; i < maxLen && merged.length < 55; i += 1) {
    for (let g = 0; g < settled.length; g += 1) {
      const item = settled[g]?.[i];
      if (!item?.videoId || seen.has(item.videoId)) continue;
      if (item.duration > 0 && (item.duration < 75 || item.duration > 900)) continue;
      seen.add(item.videoId);
      merged.push({
        ...item,
        isIndonesianViral: true,
        isDailyChart: true,
        chartDate,
      });
      if (merged.length >= 55) break;
    }
  }

  return jsonResponse(
    {
      ok: true,
      region,
      chartDate,
      updatedAt: Date.now(),
      playlistIds,
      tracks: merged,
    },
    200,
    'public, max-age=1800'
  );
}

async function handleSearchAction(url) {
  const q = String(url.searchParams.get('q') || '').trim().slice(0, 160);
  if (!q) {
    return jsonResponse({ ok: false, error: 'Parameter q wajib diisi.', tracks: [] }, 400);
  }
  const limit = Math.max(5, Math.min(50, Number(url.searchParams.get('limit')) || 40));

  // Primary: fast unblocked GET music.youtube.com/search + GET youtube.com/results in parallel (~450ms total)
  // Avoids Google's automated-query 403 tarpit on POST /youtubei/v1/search while returning 100% genuine YT Music data.
  const [ytmHtmlItems, ytHtmlItems] = await Promise.all([
    queryYtmHtmlSearch(q, 4500).catch(() => []),
    queryYoutubeHtmlSearch(q, 4500).catch(() => []),
  ]);

  let tracks = [];
  let searchSource = 'none';

  if (ytmHtmlItems.length > 0) {
    // 100% pure YouTube Music database results in exact original order
    // (only fill missing duration/artist from matching videoId on YouTube HTML, never alter or inject unrelated items).
    const ytById = new Map();
    for (const w of ytHtmlItems) {
      if (w?.videoId && !ytById.has(w.videoId)) ytById.set(w.videoId, w);
    }
    tracks = ytmHtmlItems.slice(0, limit).map((ytm) => {
      const ytMatch = ytById.get(ytm.videoId);
      return {
        ...ytm,
        duration: ytm.duration || ytMatch?.duration || 0,
        artist: ytm.artist && ytm.artist !== 'Artis YT Music' ? ytm.artist : ytMatch?.artist || ytm.artist,
      };
    });
    searchSource = 'ytm-html';
  } else {
    // Failover: try InnerTube multi-client search before falling back to YouTube Web HTML results
    const ytmResult = await queryYtmSearch(q, 3200).catch(() => ({ items: [], source: 'none' }));
    if (ytmResult.items.length > 0) {
      const ytById = new Map();
      for (const w of ytHtmlItems) {
        if (w?.videoId && !ytById.has(w.videoId)) ytById.set(w.videoId, w);
      }
      tracks = ytmResult.items.slice(0, limit).map((ytm) => {
        const ytMatch = ytById.get(ytm.videoId);
        return {
          ...ytm,
          duration: ytm.duration || ytMatch?.duration || 0,
          artist: ytm.artist && ytm.artist !== 'Artis YT Music' ? ytm.artist : ytMatch?.artist || ytm.artist,
        };
      });
      searchSource = ytmResult.source;
    } else if (ytHtmlItems.length > 0) {
      tracks = ytHtmlItems.slice(0, limit);
      searchSource = 'yt-html';
    } else {
      const webItems = await queryYoutubeWebSearch(q, 3200).catch(() => []);
      if (webItems.length > 0) {
        tracks = webItems.slice(0, limit);
        searchSource = 'yt-web';
      }
    }
  }

  return jsonResponse(
    {
      ok: true,
      query: q,
      searchSource,
      updatedAt: Date.now(),
      tracks,
    },
    200,
    tracks.length > 0 ? 'public, max-age=300' : 'no-store'
  );
}

// ---------- Full-Length Background-Safe Audio Stream Resolution ----------

function normalizeTokens(raw) {
  return String(raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

const AUDIO_NOISE_SET = new Set([
  'official', 'music', 'video', 'mv', 'lyric', 'lyrics', 'lirik', 'audio', 'hd', 'hq',
  'mp3', 'youtube', 'topic', 'version', 'ver', 'full', 'lagu', 'terbaru', 'viral', 'feat', 'ft',
  'records', 'entertainment', 'channel', 'indonesia', 'live', 'tiktok', 'trend', 'trending',
  'preset', 'bass', 'horeg', 'kane', 'song', 'clip', '2024', '2025', '2026', '2027', 'terpopuler',
  'remix', 'breakbeat', 'mashup', 'slow', 'slowed', 'reverb', 'sound', 'jj', 'jedag', 'jedug',
  'funkot', 'fvnky', 'style', 'rmx', 'team', 'fyp', 'nonstop', 'edit',
]);

function collapseRepeatedPhrases(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length < 4) return words.join(' ');
  const out = [...words];
  for (let span = 5; span >= 2; span -= 1) {
    let i = 0;
    while (i + span * 2 <= out.length) {
      let same = true;
      for (let k = 0; k < span; k += 1) {
        if (out[i + k].toLowerCase() !== out[i + span + k].toLowerCase()) {
          same = false;
          break;
        }
      }
      if (same) {
        out.splice(i + span, span);
      } else {
        i += 1;
      }
    }
  }
  return out.join(' ');
}

function isPurePromoChunk(chunk) {
  const clean = String(chunk || '').trim();
  if (!clean) return true;
  if (/^(?:musik|lagu|lanjutan|kumpulan)\s+viral\b/i.test(clean)) return true;
  const tokens = normalizeTokens(clean);
  if (tokens.length === 0) return true;
  const nonNoise = tokens.filter((t) => !AUDIO_NOISE_SET.has(t) && t !== 'dj');
  return nonNoise.length === 0;
}

export function extractPrimarySongTitle(rawTitle) {
  let s = String(rawTitle || '').normalize('NFKC').trim();
  if (!s) return '';
  // Remove bracketed/parenthesized metadata tags like (Official Music Video), [HD], etc.
  s = s.replace(/\([^)]*\)|\[[^\]]*\]|【[^】]*】/g, ' ');
  // Split off mashup/event/channel/emoji suffixes separated by ||, |, //, •, —, or decorative emojis
  const parts = s
    .split(/\s*(?:\|\||\|+|\/\/+|•|—|[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F]+)\s*/u)
    .map((p) => p.trim())
    .filter(Boolean);
  // Skip pure promo prefixes like "MUSIK VIRAL ALA DRACIN!" or "DJ TIKTOK TERBARU 2026" if a real song title follows
  let primary = parts.find((p) => !isPurePromoChunk(p)) || parts[0] || s;
  primary = primary.replace(/^(?:musik|lagu|lanjutan)\s+viral[^!-]*[!:-]\s*/i, '');
  // If a DJ/Mashup title chains multiple tracks with " X ", keep the first primary track when it already has >= 3 words
  const xParts = primary.split(/\s+[xX×]\s+/).map((p) => p.trim()).filter(Boolean);
  if (xParts.length > 1 && xParts[0].split(/\s+/).length >= 3) {
    primary = xParts[0];
  }
  // Strip trailing/inline viral & DJ genre filler words that pollute SoundCloud/Audius search
  primary = primary
    .replace(
      /\b(?:official\s+(?:music\s+)?video|video\s+clip(?:\s+music)?|lyric\s+video|full\s+(?:song|bass|album)|viral\s+tiktok(?:\s+terbaru)?|trend\s+tiktok|remix\s+breakbeat|breakbeat|sound\s+jj|jedag\s+jedug|preset|terbaru|viral|tiktok|fyp|20\d\d)\b/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
  primary = collapseRepeatedPhrases(primary);
  return primary || s.replace(/\s+/g, ' ').trim();
}

function extractCoreTokens(raw) {
  const all = normalizeTokens(raw);
  const core = all.filter((w) => !AUDIO_NOISE_SET.has(w));
  return [...new Set(core.length > 0 ? core : all)];
}

function compactAlphaNum(raw) {
  return String(raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

const LABEL_OR_CHANNEL_UPLOADER_RE =
  /\b(?:studios?|records?|record\s+label|musikindo|musika?|music|entertainment|production|productions|media|channel|vevo|tv|official|topic|kenangan|collection|collections|archive|compilation|hits|playlist|playlists|lyrics?|lirik|audio|video|indo|indonesia|country|rock|pop|jazz|acoustic|akustik|karaoke|covers?|pro)\b/i;

export function extractEffectiveArtistForMatch(rawTitle = '', rawUploader = '') {
  const uploader = String(rawUploader || '').replace(/\s*-\s*Topic$/i, '').trim();
  const title = String(rawTitle || '').normalize('NFKC').trim();
  const isLabelUploader = !uploader || LABEL_OR_CHANNEL_UPLOADER_RE.test(uploader);

  if (title) {
    // Strip brackets/tags first, then check "Artist - Song" or "Song - Artist"
    const cleaned = title
      .replace(/\([^)]*\)|\[[^\]]*\]|【[^】]*】/g, ' ')
      .split(/\s*(?:\|\||\|+|\/\/+|•)\s*/)[0]
      .trim();
    const dashParts = cleaned.split(/\s+[-–—]\s+/).map((p) => p.trim()).filter(Boolean);
    if (dashParts.length >= 2) {
      const left = dashParts[0];
      const right = dashParts[1];
      const uploaderCore = extractCoreTokens(uploader);
      const titleTokens = new Set(normalizeTokens(`${left} ${right}`));
      const uploaderAppearsInTitle =
        uploaderCore.length > 0 && uploaderCore.some((tok) => titleTokens.has(tok));
      // Use the title's artist credit whenever uploader is a label/generic channel OR
      // a random third-party lyric/re-uploader channel not referenced in the "Artist - Song" title.
      if (isLabelUploader || !uploaderAppearsInTitle) {
        const leftWords = left.split(/\s+/).filter(Boolean).length;
        const rightWords = right.split(/\s+/).filter(Boolean).length;
        const candidateArtist =
          leftWords <= 3 && rightWords >= 3 ? left : rightWords <= 3 && leftWords >= 3 ? right : left;
        const cleanCand = candidateArtist.replace(/\s+/g, ' ').trim();
        if (cleanCand && !LABEL_OR_CHANNEL_UPLOADER_RE.test(cleanCand)) {
          return { artist: cleanCand, isLabelUploader: true, fromTitle: true };
        }
      }
    }
    if (isLabelUploader) {
      return { artist: '', isLabelUploader: true, fromTitle: false };
    }
  }

  return { artist: uploader, isLabelUploader: false, fromTitle: false };
}

export function scoreAudioCandidateMatch(target, candidate) {
  if (!target?.title || !candidate?.title) return 0;
  const candDur = Number(candidate.duration || 0);
  // Strict lower bound (>= 75s) to block all 30s previews; allow up to 30m for full DJ mixes
  if (candDur < 75 || candDur > 1800) return 0;

  const targetLower = `${target.title} ${target.artist || ''}`.toLowerCase();
  const candLower = `${candidate.title} ${candidate.artist || ''}`.toLowerCase();
  const targetWantsRemix = /\b(dj|remix|rmx|koplo|mashup|breakbeat|slowed|reverb|sped|cover|pop punk|acoustic|akustik|karaoke|instrumental|jedag|jedug|bootleg|funkot|fvnky|nonstop)\b/i.test(
    targetLower
  );

  const targetDur = Number(target.duration || 0);
  // Looped YouTube DJ/nonstop mixes (>= 7 min) frequently match the original 2.5–15 min full track on SoundCloud
  const isLoopedDjMix = targetWantsRemix && targetDur >= 420 && candDur >= 150;
  const maxDurDiff = targetWantsRemix ? (candDur >= 140 ? 240 : 185) : 45;
  if (targetDur > 0 && !isLoopedDjMix && Math.abs(targetDur - candDur) > maxDurDiff) return 0;

  const effectiveArtist = extractEffectiveArtistForMatch(target.title, target.artist || '');
  const primaryTitle = extractPrimarySongTitle(target.title);
  const primaryTokens = extractCoreTokens(primaryTitle);
  const fullTokens = extractCoreTokens(target.title);
  const targetArtistCore = extractCoreTokens(effectiveArtist.artist || '');

  const candTitleTokens = normalizeTokens(candidate.title);
  const candCoreTokens = extractCoreTokens(candidate.title);
  const candTitleSet = new Set(candTitleTokens);
  const candTitleCompact = compactAlphaNum(candidate.title);
  const candArtistTokens = normalizeTokens(candidate.artist || '');
  const candArtistSet = new Set(candArtistTokens);
  const candAllSet = new Set([...candTitleTokens, ...candArtistTokens]);

  const countHits = (tokens) => {
    let hits = 0;
    for (const tok of tokens) {
      if (
        candTitleSet.has(tok) ||
        (tok.length >= 4 && candTitleTokens.some((w) => w.startsWith(tok) || tok.startsWith(w))) ||
        (tok.length >= 4 && candTitleCompact.includes(tok))
      ) {
        hits += 1;
      }
    }
    return hits;
  };

  const primaryHits = countHits(primaryTokens);
  const fullHits = countHits(fullTokens);
  const usePrimary =
    primaryTokens.length > 0 &&
    primaryHits / primaryTokens.length >= (fullTokens.length > 0 ? fullHits / fullTokens.length : 0);
  const activeTokens = usePrimary ? primaryTokens : fullTokens;
  const titleHits = usePrimary ? primaryHits : fullHits;

  if (activeTokens.length === 0) return 0;

  // Detect exact compact-phrase match (handles Indonesian spacing like "goyangan mu" vs "goyanganmu" or "di cari" vs "dicari")
  const primaryCompact = compactAlphaNum(primaryTitle);
  const targetCompact = compactAlphaNum(target.title);
  const hasCompactPhraseMatch =
    (primaryCompact.length >= 8 && candTitleCompact.includes(primaryCompact)) ||
    (candTitleCompact.length >= 10 && targetCompact.includes(candTitleCompact));

  // Reverse containment for mashup titles (e.g. target "DJ BOSAN DENGAN GOYANGANMU BANG JONO" vs candidate "BOSAN DENGAN GOYANGANMU")
  const activeSet = new Set(activeTokens);
  let candInTargetHits = 0;
  for (const cTok of candCoreTokens) {
    if (
      activeSet.has(cTok) ||
      (cTok.length >= 4 && activeTokens.some((w) => w.startsWith(cTok) || cTok.startsWith(w))) ||
      (cTok.length >= 4 && targetCompact.includes(cTok))
    ) {
      candInTargetHits += 1;
    }
  }
  const hasMashupSubsongMatch =
    targetWantsRemix &&
    activeTokens.length >= 4 &&
    candCoreTokens.length >= 3 &&
    candInTargetHits >= 3 &&
    candInTargetHits / candCoreTokens.length >= 0.75;

  const requiredHits =
    activeTokens.length === 1
      ? 1
      : activeTokens.length === 2
      ? 2
      : Math.max(2, Math.ceil(activeTokens.length * 0.65));
  if (!hasCompactPhraseMatch && !hasMashupSubsongMatch && titleHits < requiredHits) return 0;

  const candTitleLower = String(candidate.title || '').toLowerCase();
  // Hard-reject unwanted acapella/vocals-only/karaoke/instrumental/cover/remix mismatches when the user did NOT ask for them
  const targetWantsAcapella = /(?:^|[^a-z])(?:acapella|a[\s_-]+cappella|vocals?[\s_-]*only|isolated[\s_-]*vocal|stems?)(?:$|[^a-z])/i.test(targetLower);
  if (
    !targetWantsAcapella &&
    /(?:^|[^a-z])(?:acapella|a[\s_-]+cappella|vocals?[\s_-]*only|isolated[\s_-]*vocal|drums?[\s_-]*only|bass[\s_-]*only|guitar[\s_-]*only)(?:$|[^a-z])/i.test(candLower)
  ) {
    return 0;
  }
  if (!targetWantsRemix) {
    if (/\b(karaoke|instrumental|minus one|backing track|playback)\b/i.test(candLower)) return 0;
    if (/\b(cover|tribute|parody|parodi|acoustic|akustik|unplugged|fingerstyle|piano ver|guitar ver|drum cover|violin cover)\b/i.test(candLower)) {
      return 0;
    }
    if (/\b(dj|remix|rmx|bootleg|jedag|jedug|koplo|pop punk|mashup|breakbeat|funkot|fvnky|slowed|sped up|speed up|nightcore|8d audio)\b/i.test(candLower)) {
      return 0;
    }
  }

  let artistHits = 0;
  let uploaderArtistHits = 0;
  for (const tok of targetArtistCore) {
    if (candAllSet.has(tok)) artistHits += 1;
    if (candArtistSet.has(tok)) uploaderArtistHits += 1;
  }

  // Strict artist verification: for non-remix songs with a known artist, ALWAYS require artist match
  // (closes the loophole where long song titles like "Negoro Angin" played Arif Project / Denny Caknan under Niken Salindry).
  if (targetArtistCore.length > 0 && !targetWantsRemix) {
    if (artistHits === 0) return 0;
    const minRequiredArtistHits = targetArtistCore.length >= 2 ? 2 : 1;
    if (artistHits < minRequiredArtistHits) return 0;
  } else if (
    targetArtistCore.length > 0 &&
    artistHits === 0 &&
    !hasCompactPhraseMatch &&
    !hasMashupSubsongMatch &&
    titleHits < 3
  ) {
    return 0;
  }

  const durDiff = targetDur > 0 ? Math.abs(targetDur - candDur) : 0;
  // Block likely third-party covers when uploader doesn't match the original artist and duration drifts significantly
  // (allow up to 28s for official music video intro/outro vs studio audio).
  if (
    !targetWantsRemix &&
    targetArtistCore.length > 0 &&
    uploaderArtistHits === 0 &&
    durDiff > 28
  ) {
    return 0;
  }

  // Block pipe/slash-credited covers like "Evaluasi - Hindia | Arif Project"
  const hasCoverSeparatorCredit =
    !targetWantsRemix &&
    targetArtistCore.length > 0 &&
    uploaderArtistHits === 0 &&
    /[|]/.test(candTitleLower) &&
    candArtistTokens.some((tok) => tok.length >= 3 && !AUDIO_NOISE_SET.has(tok) && candTitleLower.includes(tok));
  if (hasCoverSeparatorCredit) {
    return 0;
  }

  let score =
    titleHits * 22 +
    artistHits * 16 +
    uploaderArtistHits * 10 +
    (hasCompactPhraseMatch ? 24 : 0) +
    (hasMashupSubsongMatch ? 12 : 0);
  if (targetDur > 0) {
    if (durDiff <= 8) score += 24;
    else if (durDiff <= 18) score += 12;
    else if (durDiff <= 35) score += 4;
    else if (!isLoopedDjMix) score -= 12;
  }

  if (!targetWantsRemix) {
    // Only penalize "live/session" when duration drifts significantly; many official Indonesian releases
    // (e.g. Denny Caknan, Maulana Ardiansyah) ARE live-session recordings with exact-matching durations.
    if (/\b(live|concert|session|stage|fancam)\b/i.test(candLower) && (targetDur <= 0 || durDiff > 15)) {
      score -= 24;
    }
    if (targetArtistCore.length > 0 && uploaderArtistHits === 0) {
      score -= targetDur > 0 && durDiff <= 15 && artistHits >= 1 ? 6 : 18;
    }
    if (/\b(original|official|asli)\b/i.test(candLower)) score += 8;
  } else if (/\b(dj|remix|rmx|koplo|mashup|breakbeat|bootleg|kane|fvnky)\b/i.test(candLower)) {
    score += 10;
  }

  return Math.max(0, score);
}

export function buildEdgeAudioLookupQueries(target) {
  const primaryTitle = extractPrimarySongTitle(target.title);
  const eff = extractEffectiveArtistForMatch(target.title, target.artist || '');
  const cleanArtist = String(eff.artist || '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/\b(?:official|records|music|entertainment|channel|vevo|tv|pencarian\s+yt\s+music|rmx\s+team)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const queries = [];
  const pushQ = (q) => {
    const clean = String(q || '').replace(/\s+/g, ' ').trim().slice(0, 90);
    if (clean.length >= 2 && !queries.some((x) => x.toLowerCase() === clean.toLowerCase())) {
      queries.push(clean);
    }
  };

  const primaryWords = primaryTitle.split(/\s+/).filter(Boolean);
  if (
    primaryTitle &&
    cleanArtist &&
    primaryWords.length <= 5 &&
    !primaryTitle.toLowerCase().includes(cleanArtist.toLowerCase())
  ) {
    pushQ(`${primaryTitle} ${cleanArtist}`);
  }
  pushQ(primaryWords.slice(0, 7).join(' '));

  // If title mentions MASHUP in the middle (e.g. "DJ BANG JONO MASHUP BOSAN DENGAN GOYANGANMU"), query the second half too
  const mashupMatch = primaryTitle.match(/\bmashup\s+(.+)$/i);
  if (mashupMatch && mashupMatch[1].trim().split(/\s+/).length >= 2) {
    pushQ(`DJ ${mashupMatch[1].trim().split(/\s+/).slice(0, 5).join(' ')}`);
  }

  // Short 4-word core hook for long Indonesian DJ/remix titles
  if (primaryWords.length >= 5) {
    pushQ(primaryWords.slice(0, 4).join(' '));
  }

  // Also try compacting separated Indonesian words like "goyangan mu" -> "goyanganmu", "di cari" -> "dicari"
  const compacted = primaryTitle
    .replace(/\b(goyangan|bayangan|senyuman|pelukan|kenangan)\s+mu\b/gi, '$1mu')
    .replace(/\bdi\s+(cari|bayar|sayang|tinggal|sakiti|rindu)\b/gi, 'di$1');
  if (compacted !== primaryTitle) {
    pushQ(compacted.split(/\s+/).slice(0, 6).join(' '));
  }

  return queries.slice(0, 3);
}

const YT_PLAYER_CLIENTS = [
  {
    clientName: 'ANDROID_VR',
    clientVersion: '1.60.19',
    androidSdkVersion: 32,
    deviceMake: 'Oculus',
    deviceModel: 'Quest 3',
    osName: 'Android',
    osVersion: '12L',
    ua: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
  },
  {
    clientName: 'IOS',
    clientVersion: '20.10.4',
    deviceMake: 'Apple',
    deviceModel: 'iPhone16,2',
    osName: 'iPhone',
    osVersion: '18.3.2.22D82',
    ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)',
  },
  {
    clientName: 'ANDROID',
    clientVersion: '20.10.38',
    androidSdkVersion: 34,
    osName: 'Android',
    osVersion: '14',
    ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
  },
];

async function probeYoutubeStreamFullLength(mediaUrl, rawClen = 0, timeoutMs = 2200) {
  try {
    const clen = Number(rawClen || 0);
    // Probe the actual tail of the file (or >= 2 MiB if clen is unknown) so PO-Token-less c=IOS URLs
    // (which pass bytes=1048576-1049599 and then return 403 past ~1.1 MiB) are guaranteed rejected.
    let probeRange = 'bytes=2097152-2098175';
    if (clen > 2048) {
      const start = Math.max(0, clen - 1024);
      probeRange = `bytes=${start}-${clen - 1}`;
    } else if (clen > 0 && clen <= 2048) {
      return false;
    }
    const res = await fetchWithTimeout(
      mediaUrl,
      {
        method: 'GET',
        headers: {
          'User-Agent': USER_AGENT_WEB,
          Range: probeRange,
        },
      },
      timeoutMs
    );
    try {
      res.body?.cancel?.();
    } catch {
      // Ignore cancel error
    }
    return res.status === 206 || res.status === 200;
  } catch {
    return false;
  }
}

async function queryYoutubePlayerClient(videoId, spec, timeoutMs = 2800) {
  try {
    const clientPayload = {
      clientName: spec.clientName,
      clientVersion: spec.clientVersion,
      hl: 'id',
      gl: 'ID',
    };
    if (spec.androidSdkVersion) clientPayload.androidSdkVersion = spec.androidSdkVersion;
    if (spec.deviceMake) clientPayload.deviceMake = spec.deviceMake;
    if (spec.deviceModel) clientPayload.deviceModel = spec.deviceModel;
    if (spec.osName) clientPayload.osName = spec.osName;
    if (spec.osVersion) clientPayload.osVersion = spec.osVersion;

    const r = await fetchWithTimeout(
      'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': spec.ua,
        },
        body: JSON.stringify({
          context: { client: clientPayload },
          videoId,
          contentCheckOk: true,
          racyCheckOk: true,
        }),
      },
      timeoutMs
    );
    if (!r.ok) return null;
    const j = await r.json();
    if (j?.playabilityStatus?.status !== 'OK') return null;

    const adaptiveAudio = (j?.streamingData?.adaptiveFormats || [])
      .filter((f) => String(f?.mimeType || '').startsWith('audio/') && f?.url && isAllowedAudioProxyUrl(f.url))
      .sort((a, b) => {
        const aM4a = /mp4|aac/i.test(a.mimeType || '') ? 1 : 0;
        const bM4a = /mp4|aac/i.test(b.mimeType || '') ? 1 : 0;
        if (bM4a !== aM4a) return bM4a - aM4a;
        return Number(b.bitrate || 0) - Number(a.bitrate || 0);
      });

    const progressiveBackup = (j?.streamingData?.formats || [])
      .filter(
        (f) =>
          (Number(f?.itag) === 18 || /video\/mp4/i.test(String(f?.mimeType || ''))) &&
          f?.url &&
          isAllowedAudioProxyUrl(f.url)
      )
      .sort((a, b) => (Number(b.itag) === 18 ? 1 : 0) - (Number(a.itag) === 18 ? 1 : 0));

    const candidates = [...adaptiveAudio.slice(0, 2), ...progressiveBackup.slice(0, 1)];
    if (candidates.length === 0) return null;

    for (const best of candidates) {
      let clen = Number(best.contentLength || 0);
      if (!clen) {
        try {
          clen = Number(new URL(best.url).searchParams.get('clen') || 0);
        } catch {
          clen = 0;
        }
      }
      // Reject PO-Token-less 1 MiB-capped URLs (e.g. c=IOS returning 403 past byte 1,048,575)
      const isFullLength = await probeYoutubeStreamFullLength(best.url, clen, 2200);
      if (!isFullLength) continue;
      return {
        source: 'youtube-edge',
        streamType: 'direct',
        streamUrl: `/api/yt-music?action=sc-media&u=${encodeURIComponent(best.url)}`,
        duration: Math.round(Number(best.approxDurationMs || 0) / 1000) || 0,
        matchedTitle: String(j?.videoDetails?.title || '').trim(),
        matchedArtist: String(j?.videoDetails?.author || '').trim(),
        score: 120,
        verifiedMatch: true,
        clientName: spec.clientName,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveDirectYoutubeEdgeAudio(videoId) {
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return null;
  try {
    const results = await Promise.all(
      YT_PLAYER_CLIENTS.map((spec) => queryYoutubePlayerClient(videoId, spec, 2800))
    );
    return results.find(Boolean) || null;
  } catch {
    return null;
  }
}

async function resolveAudiusEdgeAudio(target) {
  const queries = buildEdgeAudioLookupQueries(target);
  if (queries.length === 0) return null;
  try {
    const responses = await Promise.all(
      queries.map((q) =>
        fetchWithTimeout(
          `${AUDIUS_API_BASE}/tracks/search?query=${encodeURIComponent(q)}&app_name=Manifestudio`,
          { headers: { 'User-Agent': USER_AGENT_WEB } },
          3200
        )
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)
      )
    );
    const seen = new Set();
    let best = null;
    let bestScore = 0;
    for (const json of responses) {
      const items = Array.isArray(json?.data) ? json.data : [];
      for (const item of items) {
        if (!item?.id || !item?.title || seen.has(item.id)) continue;
        seen.add(item.id);
        if (item.is_streamable === false || item.access?.stream === false) continue;
        const dur = Number(item.duration || 0);
        if (dur < 75 || dur > 1800) continue;
        const score = scoreAudioCandidateMatch(target, {
          title: item.title,
          artist: item.user?.name || item.user?.handle || '',
          duration: dur,
        });
        if (score > bestScore) {
          bestScore = score;
          best = item;
        }
      }
    }
    if (!best || bestScore < 58) return null;
    const bestArtist = best.user?.name || best.user?.handle || '';
    const durDiff = target.duration > 0 ? Math.abs(Number(target.duration) - Number(best.duration || 0)) : 0;
    const effectiveArtist = extractEffectiveArtistForMatch(target.title, target.artist || '');
    const targetArtistCore = extractCoreTokens(effectiveArtist.artist || '');
    const bestAllTokens = new Set(normalizeTokens(`${best.title || ''} ${bestArtist}`));
    const matchedArtistCount = targetArtistCore.filter((t) => bestAllTokens.has(t)).length;
    const artistVerified =
      targetArtistCore.length === 0 ||
      matchedArtistCount >= (targetArtistCore.length >= 2 ? 2 : 1);
    return {
      source: 'audius',
      streamType: 'direct',
      streamUrl: `${AUDIUS_API_BASE}/tracks/${encodeURIComponent(best.id)}/stream?app_name=Manifestudio`,
      duration: Number(best.duration || 0),
      matchedTitle: String(best.title || '').trim(),
      matchedArtist: String(bestArtist || '').trim(),
      score: bestScore,
      verifiedMatch: artistVerified && bestScore >= 62 && (target.duration <= 0 || durDiff <= 18),
    };
  } catch {
    return null;
  }
}

async function getSoundCloudClientId() {
  if (cachedScClientId && Date.now() - cachedScClientIdAt < SOUNDCLOUD_CLIENT_ID_TTL_MS) {
    return cachedScClientId;
  }
  try {
    const homeRes = await fetchWithTimeout(
      'https://soundcloud.com/',
      { headers: { 'User-Agent': USER_AGENT_WEB } },
      3500
    );
    if (!homeRes.ok) return '';
    const html = await homeRes.text();
    const scripts = [...html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)].map(
      (m) => m[1]
    );
    for (const sUrl of scripts.slice(-5).reverse()) {
      const jsRes = await fetchWithTimeout(sUrl, { headers: { 'User-Agent': USER_AGENT_WEB } }, 3000);
      if (!jsRes.ok) continue;
      const js = await jsRes.text();
      const m = js.match(/client_id[:=]"([a-zA-Z0-9]{24,40})"/);
      if (m) {
        cachedScClientId = m[1];
        cachedScClientIdAt = Date.now();
        return cachedScClientId;
      }
    }
  } catch {
    // Ignore transient SC client_id fetch error
  }
  return '';
}

async function resolveSoundCloudEdgeAudio(target) {
  const clientId = await getSoundCloudClientId();
  if (!clientId) return null;

  const queries = buildEdgeAudioLookupQueries(target);
  if (queries.length === 0) return null;

  try {
    const responses = await Promise.all(
      queries.map((q) =>
        fetchWithTimeout(
          `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(q)}&client_id=${encodeURIComponent(clientId)}&limit=15`,
          { headers: { 'User-Agent': USER_AGENT_WEB } },
          3600
        )
          .then(async (sr) => {
            if (!sr.ok) {
              if (sr.status === 401 || sr.status === 403) {
                cachedScClientId = '';
                cachedScClientIdAt = 0;
              }
              return null;
            }
            return sr.json();
          })
          .catch(() => null)
      )
    );

    const seen = new Set();
    const scored = [];
    for (const sj of responses) {
      const list = Array.isArray(sj?.collection) ? sj.collection : [];
      for (const item of list) {
        if (!item || !item.id || seen.has(item.id)) continue;
        seen.add(item.id);
        if (item.policy === 'SNIP' || item.policy === 'BLOCK') continue;
        const dur = Math.round(Number(item.duration || 0) / 1000);
        if (dur < 75 || dur > 1800) continue;
        const transcodings = Array.isArray(item.media?.transcodings) ? item.media.transcodings : [];
        const prog = transcodings.find((t) => t?.format?.protocol === 'progressive' && t?.url);
        const hlsAac = transcodings.find(
          (t) => t?.format?.protocol === 'hls' && /mp4|aac/i.test(t?.format?.mime_type || '') && t?.url
        );
        const hlsMpeg = transcodings.find(
          (t) => t?.format?.protocol === 'hls' && /mpeg/i.test(t?.format?.mime_type || '') && t?.url
        );
        const chosen = prog || hlsAac || hlsMpeg;
        if (!chosen) continue;

        const score = scoreAudioCandidateMatch(target, {
          title: item.title,
          artist: item.user?.username || item.user?.full_name || '',
          duration: dur,
        });
        if (score >= 38) {
          scored.push({
            score: score + (prog ? 6 : 0),
            rawScore: score,
            dur,
            chosen,
            isProgressive: Boolean(prog),
            matchedTitle: String(item.title || '').trim(),
            matchedArtist: String(item.user?.username || item.user?.full_name || '').trim(),
          });
        }
      }
    }

    if (scored.length === 0) return null;
    scored.sort((a, b) => b.score - a.score);

    const effectiveArtist = extractEffectiveArtistForMatch(target.title, target.artist || '');
    const targetArtistCore = extractCoreTokens(effectiveArtist.artist || '');

    for (const best of scored.slice(0, 4)) {
      const tr = await fetchWithTimeout(
        `${best.chosen.url}?client_id=${encodeURIComponent(clientId)}`,
        { headers: { 'User-Agent': USER_AGENT_WEB } },
        3200
      ).catch(() => null);
      if (!tr || !tr.ok) continue;
      const tj = await tr.json().catch(() => null);
      const resolvedUrl = String(tj?.url || '').trim();
      if (!resolvedUrl || !isAllowedAudioProxyUrl(resolvedUrl)) continue;

      const durDiff = target.duration > 0 ? Math.abs(Number(target.duration) - Number(best.dur || 0)) : 0;
      const bestAllTokens = new Set(normalizeTokens(`${best.matchedTitle || ''} ${best.matchedArtist || ''}`));
      const matchedArtistCount = targetArtistCore.filter((t) => bestAllTokens.has(t)).length;
      const isDjRemixTarget = /\b(dj|remix|rmx|fvnky|funkot|bootleg|mashup|breakbeat|koplo|jedag|jedug)\b/i.test(
        String(target.title || '')
      );
      // DJ/remix tracks are routinely re-uploaded under different channel names ("DJ REYHAN" vs "PBHA");
      // verify them when title score + duration match strongly.
      const strongDjTitleMatch = isDjRemixTarget && best.rawScore >= 90 && (target.duration <= 0 || durDiff <= 25);
      const artistVerified =
        targetArtistCore.length === 0 ||
        matchedArtistCount >= (targetArtistCore.length >= 2 ? 2 : 1) ||
        strongDjTitleMatch;
      const verifiedMatch = artistVerified && best.rawScore >= 58 && (target.duration <= 0 || durDiff <= 28);

      if (best.isProgressive) {
        return {
          source: 'soundcloud-mp3',
          streamType: 'direct',
          streamUrl: `/api/yt-music?action=sc-media&u=${encodeURIComponent(resolvedUrl)}`,
          duration: best.dur,
          matchedTitle: best.matchedTitle,
          matchedArtist: best.matchedArtist,
          score: best.score,
          verifiedMatch,
        };
      }

      return {
        source: 'soundcloud-hls',
        streamType: 'hls',
        streamUrl: `/api/yt-music?action=sc-hls&u=${encodeURIComponent(resolvedUrl)}`,
        duration: best.dur,
        matchedTitle: best.matchedTitle,
        matchedArtist: best.matchedArtist,
        score: best.score,
        verifiedMatch,
      };
    }
    return null;
  } catch {
    return null;
  }
}

const BRIDGE_HEALTH_OK_TTL_MS = 20000;
const BRIDGE_HEALTH_DOWN_TTL_MS = 25000;
const bridgeHealthCache = new Map();

function readRuntimeEnv(env, key) {
  if (env && typeof env[key] === 'string' && env[key].trim()) {
    return env[key].trim();
  }
  if (typeof process !== 'undefined' && process.env && typeof process.env[key] === 'string' && process.env[key].trim()) {
    return process.env[key].trim();
  }
  return '';
}

export function normalizeBridgeBaseUrl(rawUrl = '') {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    const host = parsed.hostname.toLowerCase();
    const isLocal = host === '127.0.0.1' || host === 'localhost';
    if (parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) {
      return '';
    }
    if (parsed.username || parsed.password) return '';
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return '';
  }
}

function bytesToBase64Url(bytes) {
  let binary = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i += 1) {
    binary += String.fromCharCode(arr[i]);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export async function buildSignedBridgeStreamUrl({
  bridgeUrl = '',
  videoId = '',
  secret = '',
  nowMs = Date.now(),
  ttlSeconds = 14400,
} = {}) {
  const base = normalizeBridgeBaseUrl(bridgeUrl);
  const cleanId = String(videoId || '').trim();
  const cleanSecret = String(secret || '').trim();
  if (!base || !/^[a-zA-Z0-9_-]{11}$/.test(cleanId) || !cleanSecret) {
    return '';
  }
  const expSec = Math.floor(Number(nowMs) / 1000) + Math.max(60, Math.floor(Number(ttlSeconds) || 14400));
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(cleanSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(`${cleanId}.${expSec}`));
  const sig = bytesToBase64Url(new Uint8Array(sigBuf));
  return `${base}/stream?v=${encodeURIComponent(cleanId)}&exp=${expSec}&sig=${encodeURIComponent(sig)}`;
}

export function resetBridgeHealthCache() {
  bridgeHealthCache.clear();
}

export async function checkYtBridgeAvailability(env = {}, { nowMs = Date.now(), forceProbe = false } = {}) {
  const base = normalizeBridgeBaseUrl(readRuntimeEnv(env, 'YT_BRIDGE_URL'));
  const secret = readRuntimeEnv(env, 'YT_BRIDGE_SECRET');
  if (!base || !secret) {
    return { available: false, base: '', secret: '', reason: 'not-configured' };
  }

  try {
    const kv = env?.STORE_ACCESS_KV;
    if (kv && typeof kv.get === 'function') {
      const routingRaw = await kv.get('yt_bridge:routing:v1');
      if (routingRaw) {
        const parsed = JSON.parse(routingRaw);
        if (parsed?.mode === 'fallback_only') {
          return { available: false, base, secret, reason: 'paused-by-admin' };
        }
      }
    }
  } catch {
    // Ignore KV lookup error and continue health probe
  }

  const cached = bridgeHealthCache.get(base);
  if (!forceProbe && cached) {
    const ttl = cached.available ? BRIDGE_HEALTH_OK_TTL_MS : BRIDGE_HEALTH_DOWN_TTL_MS;
    if (nowMs - cached.checkedAt < ttl) {
      return { available: cached.available, base, secret, reason: cached.reason };
    }
  }

  try {
    const res = await fetchWithTimeout(
      `${base}/health`,
      { headers: { 'User-Agent': 'Manifestudio-Edge/1.0' } },
      1250
    );
    const data = await res.json().catch(() => null);
    const authAlertCode = String(data?.authAlertCode || '').trim();
    const blockingAuthAlert =
      authAlertCode === 'cookies_rotated' ||
      authAlertCode === 'bot_check' ||
      authAlertCode === 'cookies_missing';
    const healthy = Boolean(
      res.ok &&
        data?.ok === true &&
        data?.secretConfigured === true &&
        data?.cookiesReady !== false &&
        !blockingAuthAlert
    );
    const entry = {
      available: healthy,
      checkedAt: Date.now(),
      reason: healthy
        ? 'ok'
        : blockingAuthAlert
          ? `auth-alert-${authAlertCode}`
          : `unhealthy-${res.status}`,
    };
    bridgeHealthCache.set(base, entry);
    return { available: healthy, base, secret, reason: entry.reason };
  } catch {
    bridgeHealthCache.set(base, {
      available: false,
      checkedAt: Date.now(),
      reason: 'unreachable',
    });
    return { available: false, base, secret, reason: 'unreachable' };
  }
}

async function resolveYtBridgeAudio(videoId, env = {}, target = {}) {
  if (!/^[a-zA-Z0-9_-]{11}$/.test(String(videoId || '').trim())) return null;
  const status = await checkYtBridgeAvailability(env);
  if (!status.available) return null;
  const signedUrl = await buildSignedBridgeStreamUrl({
    bridgeUrl: status.base,
    videoId,
    secret: status.secret,
  });
  if (!signedUrl) return null;
  return {
    source: 'youtube-bridge',
    streamType: 'direct',
    streamUrl: signedUrl,
    duration: Number(target.duration || 0) || 0,
    matchedTitle: String(target.title || '').trim(),
    matchedArtist: String(target.artist || '').trim(),
    score: 150,
    verifiedMatch: true,
  };
}

export function selectOrderedStreamCandidates({
  ytBridge = null,
  ytEdge = null,
  audiusHit = null,
  scHit = null,
  skipYtBridge = false,
  skipYtEdge = false,
} = {}) {
  const ordered = [];
  if (!skipYtBridge && ytBridge?.streamUrl) ordered.push(ytBridge);
  if (!skipYtEdge && ytEdge?.streamUrl) ordered.push(ytEdge);
  if (audiusHit?.streamUrl && scHit?.streamUrl) {
    // Prefer direct progressive Audius when score is competitive, else higher-scoring SoundCloud match
    if ((audiusHit.score || 0) + 5 >= (scHit.score || 0)) {
      ordered.push(audiusHit, scHit);
    } else {
      ordered.push(scHit, audiusHit);
    }
  } else if (audiusHit?.streamUrl) {
    ordered.push(audiusHit);
  } else if (scHit?.streamUrl) {
    ordered.push(scHit);
  }
  return ordered;
}

async function handleStreamAction(url, env = {}) {
  const videoId = String(url.searchParams.get('videoId') || '').trim();
  const title = String(url.searchParams.get('title') || '').trim().slice(0, 180);
  const artist = String(url.searchParams.get('artist') || '').trim().slice(0, 120);
  const duration = Number(url.searchParams.get('duration') || 0) || 0;
  const skipYtEdge = url.searchParams.get('skipYtEdge') === '1';
  const skipYtBridge = url.searchParams.get('skipYtBridge') === '1';

  if (!videoId && !title) {
    return jsonResponse({ ok: false, error: 'Parameter videoId atau title wajib diisi.' }, 400);
  }

  const target = { videoId, title, artist, duration };

  // Race Altare YT Audio Bridge (100% YT background tracks), Edge YT, Audius, and SoundCloud in parallel!
  const [ytBridge, ytEdge, audiusHit, scHit] = await Promise.all([
    !skipYtBridge && videoId ? resolveYtBridgeAudio(videoId, env, target) : Promise.resolve(null),
    !skipYtEdge && videoId ? resolveDirectYoutubeEdgeAudio(videoId) : Promise.resolve(null),
    title ? resolveAudiusEdgeAudio(target) : Promise.resolve(null),
    title ? resolveSoundCloudEdgeAudio(target) : Promise.resolve(null),
  ]);

  const ordered = selectOrderedStreamCandidates({
    ytBridge,
    ytEdge,
    audiusHit,
    scHit,
    skipYtBridge,
    skipYtEdge,
  });
  const winner = ordered[0] || null;
  if (!winner?.streamUrl) {
    return jsonResponse({ ok: false, streamUrl: '', source: 'none', fallbacks: [] }, 200, 'no-store');
  }

  const fallbacks = ordered.slice(1).map((cand) => ({
    streamUrl: cand.streamUrl,
    streamType: cand.streamType || 'direct',
    source: cand.source,
    duration: cand.duration || duration,
    matchedTitle: cand.matchedTitle || '',
    matchedArtist: cand.matchedArtist || '',
    matchScore: cand.score || 0,
    verifiedMatch: Boolean(cand.verifiedMatch),
  }));

  const cacheHeader = winner.source === 'youtube-bridge' ? 'no-store' : 'public, max-age=600';
  return jsonResponse(
    {
      ok: true,
      streamUrl: winner.streamUrl,
      streamType: winner.streamType || 'direct',
      source: winner.source,
      duration: winner.duration || duration,
      matchedTitle: winner.matchedTitle || '',
      matchedArtist: winner.matchedArtist || '',
      matchScore: winner.score || 0,
      verifiedMatch: Boolean(winner.verifiedMatch),
      fallbacks,
    },
    200,
    cacheHeader
  );
}

export function parseSyncedLrcLines(lrcText) {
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
      const timeSec = Math.round((min * 60 + sec + frac) * 100) / 100;
      lines.push({ timeSec, text });
    }
  }
  lines.sort((a, b) => a.timeSec - b.timeSec);
  return lines;
}

async function fetchYoutubeMusicOfficialLyrics(videoId) {
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return null;
  try {
    const nextRes = await fetchWithTimeout(
      'https://music.youtube.com/youtubei/v1/next?prettyPrint=false',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT_WEB,
          Origin: 'https://music.youtube.com',
          Referer: 'https://music.youtube.com/',
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB_REMIX',
              clientVersion: YTM_CLIENT_VERSION,
              hl: 'id',
              gl: 'ID',
            },
          },
          videoId,
        }),
      },
      4500
    );
    if (!nextRes.ok) return null;
    const nextJson = await nextRes.json();
    const tabs = collectNodesByKey(nextJson, 'tabRenderer');
    let browseId = '';
    for (const tab of tabs) {
      const bid = String(tab?.endpoint?.browseEndpoint?.browseId || '').trim();
      if (bid.startsWith('MPLYt_')) {
        browseId = bid;
        break;
      }
    }
    if (!browseId) return null;

    const browseRes = await fetchWithTimeout(
      'https://music.youtube.com/youtubei/v1/browse?prettyPrint=false',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT_WEB,
          Origin: 'https://music.youtube.com',
          Referer: 'https://music.youtube.com/',
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB_REMIX',
              clientVersion: YTM_CLIENT_VERSION,
              hl: 'id',
              gl: 'ID',
            },
          },
          browseId,
        }),
      },
      4500
    );
    if (!browseRes.ok) return null;
    const browseJson = await browseRes.json();

    // Check timed synced lyrics first if YT Music exposes them
    const timedRuns = collectNodesByKey(browseJson, 'timedLyricsData');
    if (timedRuns.length > 0 && Array.isArray(timedRuns[0])) {
      const lines = timedRuns[0]
        .map((it) => ({
          timeSec: Math.round((Number(it?.cueRange?.startTimeMilliseconds || 0) / 1000) * 100) / 100,
          text: String(it?.lyricLine || '').trim(),
        }))
        .filter((l) => l.text);
      if (lines.length > 0) {
        return {
          source: 'youtube-music-synced',
          sourceLabel: 'YouTube Music (Tersinkron)',
          synced: true,
          lines,
          plainText: lines.map((l) => l.text).join('\n'),
        };
      }
    }

    const shelfNodes = collectNodesByKey(browseJson, 'musicDescriptionShelfRenderer');
    const plainText = extractRunsText(shelfNodes[0]?.description || '');
    const footer = extractRunsText(shelfNodes[0]?.footer || '');
    if (!plainText || plainText.length < 20) return null;
    const lines = plainText
      .split(/\r?\n/)
      .map((text) => text.trim())
      .map((text) => ({ timeSec: null, text }));
    return {
      source: 'youtube-music',
      sourceLabel: footer ? `YouTube Music · ${footer}` : 'YouTube Music',
      synced: false,
      lines,
      plainText,
    };
  } catch {
    return null;
  }
}

async function fetchLrclibSyncedLyrics({ title, artist, duration }) {
  const cleanTitle = extractPrimarySongTitle(title);
  const cleanArtist = String(artist || '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/\b(?:official|records|music|entertainment|channel|vevo|tv)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const query = `${cleanTitle} ${cleanArtist}`.trim();
  if (query.length < 2) return null;

  try {
    const res = await fetchWithTimeout(
      `https://lrclib.net/api/search?q=${encodeURIComponent(query)}`,
      { headers: { 'User-Agent': 'Manifestudio/1.0 (https://manifestudio.my.id)' } },
      4500
    );
    if (!res.ok) return null;
    const items = await res.json();
    if (!Array.isArray(items) || items.length === 0) return null;

    const targetTitleTokens = extractCoreTokens(cleanTitle);
    const targetArtistTokens = extractCoreTokens(cleanArtist);
    const targetWantsRemix = /\b(dj|remix|rmx|koplo|mashup|breakbeat|slowed|reverb|sped|cover|acoustic|akustik|karaoke|instrumental|bootleg|funkot|fvnky)\b/i.test(
      `${title || ''} ${artist || ''}`
    );

    let best = null;
    let bestScore = 0;

    for (const item of items) {
      if (!item?.syncedLyrics && !item?.plainLyrics) continue;
      const trackName = String(item.trackName || '').trim();
      const artistName = String(item.artistName || '').trim();
      const candText = `${trackName} ${artistName} ${String(item.syncedLyrics || '').slice(0, 400)}`;
      if (
        !targetWantsRemix &&
        /\b(dj|remix|rmx|bootleg|fvnky|funkot|karaoke|instrumental|cover)\b/i.test(candText)
      ) {
        continue;
      }
      const itemDur = Number(item.duration || 0);
      if (duration > 0 && itemDur > 0 && Math.abs(duration - itemDur) > 20) continue;

      const candTitleSet = new Set(normalizeTokens(trackName));
      const candAllSet = new Set(normalizeTokens(`${trackName} ${artistName}`));

      let tHits = 0;
      for (const tok of targetTitleTokens) {
        if (candTitleSet.has(tok)) tHits += 1;
      }
      if (targetTitleTokens.length > 0 && tHits < Math.ceil(targetTitleTokens.length * 0.7)) continue;

      let aHits = 0;
      for (const tok of targetArtistTokens) {
        if (candAllSet.has(tok)) aHits += 1;
      }
      if (targetArtistTokens.length > 0 && aHits < (targetArtistTokens.length >= 2 ? 2 : 1)) continue;

      let score = tHits * 30 + aHits * 22 + (item.syncedLyrics ? 18 : 0);
      if (duration > 0 && itemDur > 0) {
        const diff = Math.abs(duration - itemDur);
        if (diff <= 5) score += 20;
        else if (diff <= 15) score += 10;
      }
      if (score > bestScore) {
        bestScore = score;
        best = item;
      }
    }

    if (!best || bestScore < 45) return null;
    if (best.syncedLyrics) {
      const lines = parseSyncedLrcLines(best.syncedLyrics);
      if (lines.length > 0) {
        return {
          source: 'lrclib-synced',
          sourceLabel: 'LRCLIB Synced LRC (Real-Time)',
          synced: true,
          lines,
          plainText: String(best.plainLyrics || lines.map((l) => l.text).join('\n')).trim(),
          matchedTitle: best.trackName || '',
          matchedArtist: best.artistName || '',
        };
      }
    }
    const plain = String(best.plainLyrics || '').trim();
    if (!plain) return null;
    return {
      source: 'lrclib-plain',
      sourceLabel: 'LRCLIB',
      synced: false,
      lines: plain.split(/\r?\n/).map((text) => ({ timeSec: null, text: text.trim() })),
      plainText: plain,
      matchedTitle: best.trackName || '',
      matchedArtist: best.artistName || '',
    };
  } catch {
    return null;
  }
}

async function handleLyricsAction(url) {
  const videoId = String(url.searchParams.get('videoId') || '').trim();
  const title = String(url.searchParams.get('title') || '').trim().slice(0, 180);
  const artist = String(url.searchParams.get('artist') || '').trim().slice(0, 120);
  const duration = Number(url.searchParams.get('duration') || 0) || 0;

  if (!videoId && !title) {
    return jsonResponse({ ok: false, error: 'Parameter videoId atau title wajib diisi.' }, 400);
  }

  const [ytmLyrics, lrcLyrics] = await Promise.all([
    videoId ? fetchYoutubeMusicOfficialLyrics(videoId) : Promise.resolve(null),
    title ? fetchLrclibSyncedLyrics({ title, artist, duration }) : Promise.resolve(null),
  ]);

  // Prefer real synced lyrics when matched cleanly; fallback to official YT Music lyrics
  let chosen = null;
  if (ytmLyrics?.synced) {
    chosen = ytmLyrics;
  } else if (lrcLyrics?.synced) {
    chosen = {
      ...lrcLyrics,
      hasOfficialYtmLyrics: Boolean(ytmLyrics),
      officialPlainText: ytmLyrics?.plainText || '',
    };
  } else {
    chosen = ytmLyrics || lrcLyrics;
  }

  if (!chosen) {
    return jsonResponse(
      {
        ok: false,
        videoId,
        synced: false,
        lines: [],
        plainText: '',
        source: 'none',
        sourceLabel: 'Lirik belum tersedia',
      },
      200,
      'public, max-age=300'
    );
  }

  return jsonResponse(
    {
      ok: true,
      videoId,
      ...chosen,
    },
    200,
    'public, max-age=3600'
  );
}

export function rewriteHlsManifest(manifestText, baseManifestUrl) {
  const lines = String(manifestText || '').split(/\r?\n/);
  const toProxy = (rawUri) => {
    try {
      const abs = new URL(rawUri, baseManifestUrl).toString();
      if (!isAllowedAudioProxyUrl(abs)) return rawUri;
      return `/api/yt-music?action=sc-media&u=${encodeURIComponent(abs)}`;
    } catch {
      return rawUri;
    }
  };

  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_m, uri) => `URI="${toProxy(uri)}"`);
      }
      return toProxy(trimmed);
    })
    .join('\n');
}

async function safeProxyFetch(target, options, timeoutMs) {
  let currentUrl = target;
  for (let hop = 0; hop < 2; hop += 1) {
    if (!isAllowedAudioProxyUrl(currentUrl)) {
      return null;
    }
    const res = await fetchWithTimeout(
      currentUrl,
      { ...options, redirect: 'manual' },
      timeoutMs
    );
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location') || '';
      if (!loc) return res;
      let nextUrl = '';
      try {
        nextUrl = new URL(loc, currentUrl).toString();
      } catch {
        return null;
      }
      if (!isAllowedAudioProxyUrl(nextUrl)) {
        return null;
      }
      currentUrl = nextUrl;
      continue;
    }
    return res;
  }
  return null;
}

async function handleScHlsProxy(url) {
  const target = String(url.searchParams.get('u') || '').trim();
  if (!isAllowedAudioProxyUrl(target)) {
    return jsonResponse({ ok: false, error: 'URL media tidak diizinkan.' }, 403);
  }
  try {
    const res = await safeProxyFetch(target, { headers: { 'User-Agent': USER_AGENT_WEB } }, 6000);
    if (!res) {
      return jsonResponse({ ok: false, error: 'Redirect media tidak diizinkan.' }, 403);
    }
    if (!res.ok) {
      return new Response('Upstream HLS error', {
        status: res.status,
        headers: corsHeaders({ 'Cache-Control': 'no-store' }),
      });
    }
    const text = await res.text();
    const rewritten = rewriteHlsManifest(text, target);
    return new Response(rewritten, {
      status: 200,
      headers: corsHeaders({
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
      }),
    });
  } catch {
    return new Response('HLS proxy timeout', {
      status: 504,
      headers: corsHeaders({ 'Cache-Control': 'no-store' }),
    });
  }
}

async function handleScMediaProxy(request, url) {
  const target = String(url.searchParams.get('u') || '').trim();
  if (!isAllowedAudioProxyUrl(target)) {
    return jsonResponse({ ok: false, error: 'URL media tidak diizinkan.' }, 403);
  }
  try {
    const normalized = normalizeMediaProxyRangeHeader(target, request.headers.get('range') || '', request.method);
    const reqHeaders = { 'User-Agent': USER_AGENT_WEB };
    if (normalized.rangeHeader) reqHeaders.Range = normalized.rangeHeader;

    const upstream = await safeProxyFetch(
      target,
      {
        method: normalized.method,
        headers: reqHeaders,
      },
      10000
    );
    if (!upstream) {
      return jsonResponse({ ok: false, error: 'Redirect media tidak diizinkan.' }, 403);
    }
    const cacheable = upstream.ok || upstream.status === 206;
    const outHeaders = corsHeaders({
      'Content-Type': upstream.headers.get('content-type') || 'audio/mpeg',
      'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes',
      'Cache-Control': cacheable ? 'public, max-age=3600' : 'no-store',
    });

    if (normalized.syntheticHead) {
      try {
        upstream.body?.cancel?.();
      } catch {
        // Ignore cancel error
      }
      const cr = upstream.headers.get('content-range') || '';
      const totalMatch = cr.match(/\/(\d+)$/);
      const total = totalMatch ? totalMatch[1] : normalized.totalLength > 0 ? String(normalized.totalLength) : '';
      if (total) outHeaders['Content-Length'] = total;
      return new Response(null, {
        status: cacheable ? 200 : upstream.status,
        headers: outHeaders,
      });
    }

    const contentLength = upstream.headers.get('content-length');
    const contentRange = upstream.headers.get('content-range');
    if (contentLength) outHeaders['Content-Length'] = contentLength;
    if (contentRange) outHeaders['Content-Range'] = contentRange;

    return new Response(request.method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch {
    return new Response('Media proxy error', {
      status: 502,
      headers: corsHeaders({ 'Cache-Control': 'no-store' }),
    });
  }
}

export async function handleYtMusicRequest(request, env = {}) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse({ ok: false, error: 'Method tidak didukung.' }, 405);
  }

  const url = new URL(request.url);
  const action = String(url.searchParams.get('action') || 'search').trim().toLowerCase();

  if (action === 'search') return handleSearchAction(url);
  if (action === 'trending') return handleTrendingAction(url);
  if (action === 'stream') return handleStreamAction(url, env);
  if (action === 'lyrics') return handleLyricsAction(url);
  if (action === 'sc-hls') return handleScHlsProxy(url);
  if (action === 'sc-media') return handleScMediaProxy(request, url);

  return jsonResponse({ ok: false, error: `Action tidak dikenal: ${action}` }, 400);
}

export async function onRequest(context) {
  return handleYtMusicRequest(context.request, context.env || {});
}
