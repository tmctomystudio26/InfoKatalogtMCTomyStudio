/**
 * Cloudflare Pages Edge Function: /api/drama-proxy
 *
 * Zero-dependency Edge API for Manifestudio Drama Pendek:
 *  - action=shopee-feed : Live 100% free Shopee Drama & Indonesian Short Drama discovery/search via YouTube InnerTube WEB
 *  - action=comments    : Real-time per-episode comments from platforms that natively support public comments
 *                         (YouTube InnerTube `next` & Dailymotion API). Returns supported: false when unavailable.
 *  - action=image       : Strict HTTPS-only CORS/Referer-safe image proxy with host allowlist & private-IP SSRF guards.
 */

const USER_AGENT_WEB =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
const YT_WEB_CLIENT_VERSION = '2.20261101.00.00';

const SHOPEE_DISCOVERY_QUERIES = [
  'short drama shopee full episode sub indo',
  'ShopeeDrama Indonesia full episode',
  'drama pendek shopee cinta ceo sub indo',
  'drama china pendek full episode sub indo dub indo',
  'Shopee Video short drama full gratis',
  'kompilasi drama pendek shopee sub indo',
];

const NON_DRAMA_OR_PAID_RE =
  /\b(?:cara\s+(?:daftar|nonton|akses|pakai|mengaktifkan|dapat)|daftar shopee|shopee affiliate|affiliate program|penghasil uang|dapat(?:kan)? koin|koin shopee|shopee paylater|spaylater|tutorial shopee|bongkar rahasia|apa itu fitur|belanja instant|flash sale|unboxing|review produk|review aplikasi|keuntungannya|dibanding platform|kode promo|voucher gratis ongkir|trailer saja|teaser only|berbayar|beli koin|unlock\s+coins?|isi saldo|vip only|subscribers only|drakor|drama korea|korean drama|welcome to waikiki|running man|k-drama|kdrama)\b/i;

const DRAMA_SIGNAL_RE =
  /\b(?:drama|dracin|short\s*drama|mini\s*drama|shopee\s*drama|episode|eps\.?|ep\s*\d+|full\s*movie|sub\s*indo|indosub|dub\s*indo|cerita\s*cinta|ceo|reinkarnasi|presdir|menantu|pengantin|tabib|dewa\s*perang|kerajaan|istri|suami|balas\s*dendam|miliarder|pewaris|bos|cinta|nikah)\b/i;

const ALLOWED_IMAGE_HOST_SUFFIXES = [
  '.tiktokcdn.com',
  '.tiktokcdn-us.com',
  '.tiktokv.com',
  '.ibyteimg.com',
  '.byteimg.com',
  '.fizzopic.org',
  '.dramaboxdb.com',
  '.dramaboxapp.com',
  '.goodreels.com',
  '.goodshort.com',
  '.reelshort.com',
  '.mydramawave.com',
  '.flickreels.com',
  '.netshort.com',
  '.shortmax.app',
  '.stardusttv.net',
  '.nunodrama.my.id',
  '.anichin.bio',
  '.susercontent.com',
  '.shopeemobile.com',
  '.shopee.co.id',
  '.ytimg.com',
  '.ggpht.com',
  '.googleusercontent.com',
  '.dmcdn.net',
  '.dailymotion.com',
  '.weserv.nl',
  '.wsrv.nl',
  '.wp.com',
  '.cloudfront.net',
  '.akamaized.net',
  '.aliyuncs.com',
  '.myqcloud.com',
];

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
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

function isPrivateOrDisallowedHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }
  // Reject raw IPv4 / IPv6 literals directly to block loopback/RFC1918/metadata SSRF
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[')) {
    return true;
  }
  return false;
}

export function isAllowedDramaImageUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (isPrivateOrDisallowedHost(host)) return false;
    return ALLOWED_IMAGE_HOST_SUFFIXES.some(
      (suffix) => host === suffix.slice(1) || host.endsWith(suffix)
    );
  } catch {
    return false;
  }
}

function extractRunsText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node.trim();
  if (typeof node.simpleText === 'string') return node.simpleText.trim();
  if (typeof node.content === 'string') return node.content.trim();
  if (Array.isArray(node.runs)) {
    return node.runs.map((r) => String(r?.text || '')).join('').trim();
  }
  return '';
}

function collectNodesByKey(root, targetKey, out = [], depth = 0) {
  if (!root || typeof root !== 'object' || depth > 30) return out;
  if (Array.isArray(root)) {
    for (let i = 0; i < root.length; i += 1) {
      collectNodesByKey(root[i], targetKey, out, depth + 1);
    }
    return out;
  }
  if (Object.prototype.hasOwnProperty.call(root, targetKey) && root[targetKey]) {
    out.push(root[targetKey]);
  }
  const values = Object.values(root);
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (v && typeof v === 'object') {
      collectNodesByKey(v, targetKey, out, depth + 1);
    }
  }
  return out;
}

function parseFlexibleDurationSeconds(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.round(raw));
  }
  const str = String(raw || '').trim();
  if (!str) return 0;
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

async function fetchWithTimeout(url, options = {}, timeoutMs = 5500) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function isLikelyFreeShopeeDrama(item) {
  const normalized = typeof item === 'string' ? { title: item } : item;
  const title = String(normalized?.title || '').trim();
  const channel = String(normalized?.channel || normalized?.owner || '').trim();
  const dur = Number(normalized?.durationSec || 0);
  if (!title || title.length < 4) return false;
  if (NON_DRAMA_OR_PAID_RE.test(title)) return false;
  if (dur > 0 && dur < 120) return false; // Exclude <2 min ads/shorts promos
  const hay = `${title} ${channel}`;
  const isOfficialShopeeDrama =
    /shopee\s*(indonesia|drama|cerita|video)/i.test(hay) &&
    !/tutorial|affiliate|paylater|koin|belanja\s*instant/i.test(title);
  if (isOfficialShopeeDrama) return true;
  if (!DRAMA_SIGNAL_RE.test(hay)) return false;
  // Require short-drama / dracin / full episode / compilation signal for non-official channels
  const hasShortDramaContext =
    /shopee|short\s*drama|mini\s*drama|dracin|drama\s*china|drama\s*pendek|kompilasi|compilation|dub\s*indo|full\s*ep(?:isode)?/i.test(
      hay
    );
  if (!hasShortDramaContext) return false;
  // Require episode/compilation duration >= 3 minutes for non-official drama uploads
  if (dur > 0 && dur < 180) return false;
  return true;
}

export function parseYoutubeShopeeDramaItems(payload, { sourceTag = 'Shopee Drama' } = {}) {
  const renderers = collectNodesByKey(payload, 'videoRenderer');
  const seen = new Set();
  const items = [];

  for (const it of renderers) {
    const videoId = String(it?.videoId || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId) || seen.has(videoId)) continue;

    const title = extractRunsText(it?.title);
    if (!title) continue;

    const badgesText = JSON.stringify(it?.badges || '').toLowerCase();
    const lengthText = extractRunsText(it?.lengthText);
    const durationSec = parseFlexibleDurationSeconds(lengthText);
    if (durationSec === 0 && badgesText.includes('live')) continue;

    const channel =
      extractRunsText(it?.ownerText) ||
      extractRunsText(it?.longBylineText) ||
      extractRunsText(it?.shortBylineText) ||
      sourceTag;

    const candidate = {
      videoId,
      title,
      channel,
      durationSec,
    };
    if (!isLikelyFreeShopeeDrama(candidate)) continue;

    const thumbList = it?.thumbnail?.thumbnails || [];
    const bestThumb =
      thumbList[thumbList.length - 1]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    const snippet = extractRunsText(it?.detailedMetadataSnippets?.[0]?.snippetText) || '';

    const estimatedEpCount = Math.max(
      1,
      Math.min(120, Math.round(durationSec >= 300 ? Math.max(12, durationSec / 120) : 1))
    );

    seen.add(videoId);
    items.push({
      id: `shopee::${videoId}`,
      sourceId: videoId,
      youtubeId: videoId,
      platformId: 'shopee',
      platformName: 'Shopee Drama',
      title: title.replace(/\s+/g, ' ').trim(),
      altTitle: `${channel} · Shopee Drama Gratis`,
      cover: bestThumb,
      poster: bestThumb,
      durationSec,
      episodes: estimatedEpCount,
      totalEpisodes: estimatedEpCount,
      synopsis:
        snippet ||
        `${title} — Tonton gratis full episode Shopee Drama tanpa koin & tanpa VIP dengan komentar penonton real-time.`,
      genres: ['shopee', 'full-free', 'indonesia', 'trending'],
      tags: ['Shopee Drama', '100% Gratis', 'Tanpa Koin'],
      isFullFree: true,
      isVipUnlocked: true,
      commentsSupported: true,
      liveSection: 'latest',
      viewsLabel: extractRunsText(it?.shortViewCountText) || 'HD Gratis',
    });
  }

  return items;
}

async function queryYoutubeWebSearch(query, timeoutMs = 4800) {
  try {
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
    if (res.ok) {
      const json = await res.json().catch(() => null);
      if (json) return json;
    }
  } catch {
    // Fall through to HTML search fallback
  }

  try {
    const htmlRes = await fetchWithTimeout(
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
    if (!htmlRes.ok) return null;
    const html = await htmlRes.text();
    const match = html.match(/var\s+ytInitialData\s*=\s*(\{.+?\})\s*;\s*(?:<\/script>|var\s)/s);
    if (match?.[1]) {
      return JSON.parse(match[1]);
    }
  } catch {
    // Ignore HTML parse failures
  }
  return null;
}

async function handleShopeeFeedAction(url) {
  const q = String(url.searchParams.get('q') || '').trim().slice(0, 120);
  const page = Math.max(1, Number(url.searchParams.get('page')) || 1);

  let queries = [];
  if (q) {
    queries = [
      `${q} short drama sub indo full episode`,
      `${q} drama pendek shopee`,
      `${q} drama sub indo gratis`,
    ];
  } else {
    const startIdx = (page - 1) % SHOPEE_DISCOVERY_QUERIES.length;
    queries = [
      SHOPEE_DISCOVERY_QUERIES[startIdx],
      SHOPEE_DISCOVERY_QUERIES[(startIdx + 1) % SHOPEE_DISCOVERY_QUERIES.length],
    ];
  }

  const results = await Promise.all(
    queries.map((qry) =>
      queryYoutubeWebSearch(qry, 4800)
        .then((json) => (json ? parseYoutubeShopeeDramaItems(json) : []))
        .catch(() => [])
    )
  );

  const seen = new Set();
  const merged = [];
  for (const list of results) {
    for (const item of list) {
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
      if (merged.length >= 24) break;
    }
    if (merged.length >= 24) break;
  }

  return jsonResponse(
    {
      ok: true,
      platform: 'shopee',
      page,
      query: q,
      updatedAt: Date.now(),
      hasMore: merged.length >= 6 && page < 6,
      items: merged,
    },
    200,
    q ? 'no-store' : 'public, max-age=180'
  );
}

export function extractYoutubeCommentEntities(payload, limit = 30) {
  const comments = [];
  const seen = new Set();

  const entityPayloads = collectNodesByKey(payload, 'commentEntityPayload');
  for (const ent of entityPayloads) {
    const id = String(ent?.properties?.commentId || ent?.key || '').trim();
    const text = extractRunsText(ent?.properties?.content);
    const author = String(ent?.author?.displayName || '').trim() || 'Penonton';
    if (!text) continue;
    const dedupeKey = id || `${author}:${text.slice(0, 40)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    comments.push({
      id: dedupeKey,
      author,
      avatar: String(ent?.author?.avatarThumbnailUrl || ''),
      text,
      publishedText: String(ent?.properties?.publishedTime || '').trim() || 'Baru saja',
      likeCount: String(ent?.toolbar?.likeCountNotliked || '').trim(),
    });
    if (comments.length >= limit) return comments;
  }

  const legacyRenderers = collectNodesByKey(payload, 'commentRenderer');
  for (const cr of legacyRenderers) {
    const id = String(cr?.commentId || '').trim();
    const text = extractRunsText(cr?.contentText);
    const author = extractRunsText(cr?.authorText) || 'Penonton';
    if (!text) continue;
    const dedupeKey = id || `${author}:${text.slice(0, 40)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const thumbs = cr?.authorThumbnail?.thumbnails || [];
    comments.push({
      id: dedupeKey,
      author,
      avatar: String(thumbs[thumbs.length - 1]?.url || ''),
      text,
      publishedText: extractRunsText(cr?.publishedTimeText) || 'Baru saja',
      likeCount: extractRunsText(cr?.voteCount) || '',
    });
    if (comments.length >= limit) return comments;
  }

  return comments;
}

async function fetchYoutubeVideoComments(videoId, limit = 25) {
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return { supported: false, comments: [] };
  }

  const nextRes = await fetchWithTimeout(
    'https://www.youtube.com/youtubei/v1/next?prettyPrint=false',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT_WEB,
        Origin: 'https://www.youtube.com',
        Referer: `https://www.youtube.com/watch?v=${videoId}`,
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
        videoId,
      }),
    },
    4800
  );
  if (!nextRes.ok) {
    return { supported: false, comments: [] };
  }
  const nextJson = await nextRes.json();

  const contNodes = collectNodesByKey(nextJson, 'continuationCommand');
  const tokens = [];
  for (const cn of contNodes) {
    const tk = String(cn?.token || '').trim();
    if (tk && !tokens.includes(tk)) tokens.push(tk);
  }
  if (!tokens.length) {
    return { supported: false, comments: [] };
  }

  // Try comment section continuation tokens (skip up-next feed tokens that do not yield comments)
  for (const token of tokens.slice(0, 6)) {
    const cmRes = await fetchWithTimeout(
      'https://www.youtube.com/youtubei/v1/next?prettyPrint=false',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT_WEB,
          Origin: 'https://www.youtube.com',
          Referer: `https://www.youtube.com/watch?v=${videoId}`,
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
          continuation: token,
        }),
      },
      4800
    ).catch(() => null);

    if (!cmRes || !cmRes.ok) continue;
    const cmJson = await cmRes.json().catch(() => null);
    if (!cmJson) continue;
    const list = extractYoutubeCommentEntities(cmJson, limit);
    if (list.length > 0) {
      return {
        supported: true,
        sourceLabel: 'Komentar Penonton Real-Time (Shopee Drama / YouTube)',
        comments: list,
      };
    }
    const rawStr = JSON.stringify(cmJson);
    if (
      rawStr.includes('engagementPanelTitleHeaderRenderer') ||
      rawStr.includes('commentsHeaderRenderer')
    ) {
      return {
        supported: true,
        sourceLabel: 'Komentar Penonton Real-Time',
        comments: [],
      };
    }
  }

  return { supported: false, comments: [] };
}

async function fetchDailymotionVideoComments(videoId, limit = 25) {
  if (!/^[a-zA-Z0-9]{5,20}$/.test(videoId)) {
    return { supported: false, comments: [] };
  }
  const res = await fetchWithTimeout(
    `https://api.dailymotion.com/video/${encodeURIComponent(videoId)}/comments?fields=id,message,created_time,owner.screenname,owner.avatar_60_url&limit=${limit}`,
    { headers: { 'User-Agent': USER_AGENT_WEB } },
    4500
  ).catch(() => null);
  if (!res || !res.ok) return { supported: false, comments: [] };
  const json = await res.json().catch(() => null);
  if (!json || !Array.isArray(json.list)) return { supported: false, comments: [] };
  const comments = json.list
    .filter((c) => c && c.message)
    .map((c) => ({
      id: String(c.id || ''),
      author: String(c['owner.screenname'] || 'Penonton').trim(),
      avatar: String(c['owner.avatar_60_url'] || ''),
      text: String(c.message || '').trim(),
      publishedText: c.created_time
        ? new Date(Number(c.created_time) * 1000).toLocaleDateString('id-ID')
        : 'Baru saja',
      likeCount: '',
    }));
  return {
    supported: true,
    sourceLabel: 'Komentar Penonton Real-Time (Dailymotion)',
    comments,
  };
}

async function handleCommentsAction(url) {
  const source = String(url.searchParams.get('source') || '').trim().toLowerCase();
  const id = String(url.searchParams.get('id') || '').trim();
  const limit = Math.max(5, Math.min(40, Number(url.searchParams.get('limit')) || 25));

  if (!id) {
    return jsonResponse({ ok: true, supported: false, comments: [] }, 200, 'no-store');
  }

  if (source === 'youtube' || source === 'shopee') {
    const out = await fetchYoutubeVideoComments(id, limit);
    return jsonResponse(
      { ok: true, ...out, updatedAt: Date.now() },
      200,
      'no-store'
    );
  }

  if (source === 'dailymotion') {
    const out = await fetchDailymotionVideoComments(id, limit);
    return jsonResponse(
      { ok: true, ...out, updatedAt: Date.now() },
      200,
      'no-store'
    );
  }

  // Platforms without a native public comment API return supported: false
  return jsonResponse({ ok: true, supported: false, comments: [] }, 200, 'no-store');
}

async function handleImageProxyAction(url) {
  const rawTarget = String(url.searchParams.get('url') || '').trim();
  if (!isAllowedDramaImageUrl(rawTarget)) {
    return new Response('Image URL tidak diizinkan.', {
      status: 403,
      headers: corsHeaders({ 'X-Content-Type-Options': 'nosniff' }),
    });
  }

  let refererOrigin = '';
  try {
    const u = new URL(rawTarget);
    if (/tiktok|fizzopic|ibyteimg|byteimg/i.test(u.hostname)) {
      refererOrigin = 'https://www.tiktok.com/';
    } else if (/shopee|susercontent/i.test(u.hostname)) {
      refererOrigin = 'https://shopee.co.id/';
    } else if (/goodreels|goodshort/i.test(u.hostname)) {
      refererOrigin = 'https://www.goodshort.com/';
    } else if (/dramabox/i.test(u.hostname)) {
      refererOrigin = 'https://www.dramaboxapp.com/';
    }
  } catch {
    // Ignore
  }

  try {
    const upstream = await fetchWithTimeout(
      rawTarget,
      {
        headers: {
          'User-Agent': USER_AGENT_WEB,
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          ...(refererOrigin ? { Referer: refererOrigin } : {}),
        },
        redirect: 'manual',
      },
      6000
    );

    // Follow at most 1 verified HTTPS redirect within allowlist
    let finalRes = upstream;
    if (upstream.status >= 300 && upstream.status < 400) {
      const loc = upstream.headers.get('location');
      if (loc) {
        const nextUrl = new URL(loc, rawTarget).toString();
        if (!isAllowedDramaImageUrl(nextUrl)) {
          return new Response('Redirect image tidak diizinkan.', {
            status: 403,
            headers: corsHeaders({ 'X-Content-Type-Options': 'nosniff' }),
          });
        }
        finalRes = await fetchWithTimeout(
          nextUrl,
          {
            headers: {
              'User-Agent': USER_AGENT_WEB,
              Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
            },
            redirect: 'manual',
          },
          6000
        );
      }
    }

    if (!finalRes.ok) {
      return new Response('Gambar tidak tersedia', {
        status: finalRes.status === 403 || finalRes.status === 404 ? 404 : 502,
        headers: corsHeaders({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }),
      });
    }

    const contentType = String(finalRes.headers.get('content-type') || '').toLowerCase();
    if (!contentType.startsWith('image/') && !contentType.includes('octet-stream')) {
      return new Response('Tipe konten bukan gambar', {
        status: 415,
        headers: corsHeaders({ 'X-Content-Type-Options': 'nosniff' }),
      });
    }

    return new Response(finalRes.body, {
      status: 200,
      headers: corsHeaders({
        'Content-Type': contentType.startsWith('image/') ? contentType : 'image/jpeg',
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      }),
    });
  } catch {
    return new Response('Timeout memuat gambar', {
      status: 504,
      headers: corsHeaders({ 'X-Content-Type-Options': 'nosniff' }),
    });
  }
}

export async function handleDramaProxyRequest(request) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse({ ok: false, error: 'Method tidak didukung.' }, 405);
  }

  const url = new URL(request.url);
  const action = String(url.searchParams.get('action') || '').trim().toLowerCase();

  if (action === 'shopee-feed') return handleShopeeFeedAction(url);
  if (action === 'comments') return handleCommentsAction(url);
  if (action === 'image') return handleImageProxyAction(url);

  return jsonResponse({ ok: false, error: `Action tidak dikenal: ${action}` }, 400);
}

export async function onRequest(context) {
  return handleDramaProxyRequest(context.request);
}
