/**
 * Cloudflare Pages Edge Middleware — Dual-Domain 1-Repo Router & Privacy Filter (v85)
 *
 * Powers two distinct domains & standalone PWAs from 1 GitHub repository:
 *  - https://manifestudio.my.id  -> Utilities Hub (rewrites `/` & `/index.html` -> `/tools.html` at the edge)
 *  - https://manifestore.my.id   -> Manifestore Storefront (serves `/index.html`, redirects `/tools.html` -> manifestudio.my.id)
 *
 * Zero-Leak Edge Privacy Guard (v85):
 *  - On manifestudio.my.id, requests to `/data/catalog.json` (except from `/admin.html`) are sanitized
 *    at the Cloudflare Edge to strip Store catalog products, pricing, vouchers, payment methods, and
 *    raw WhatsApp/Instagram/TikTok contacts so they never appear in browser DevTools or AI context.
 *  - On manifestudio.my.id, `/order.html` redirects back to `/` without exposing manifestore.my.id.
 */

const STORE_HOSTS = new Set([
  'manifestore.my.id',
  'www.manifestore.my.id',
  'store.manifestudio.my.id',
  'toko.manifestudio.my.id',
]);

const UTILITIES_HOSTS = new Set([
  'manifestudio.my.id',
  'www.manifestudio.my.id',
  'tools.manifestudio.my.id',
  'utilitas.manifestudio.my.id',
]);

const UTILITIES_ORIGIN = 'https://manifestudio.my.id';

const MUSIC_ADMIN_HOST_PREFIXES = [
  'music-admin.',
  'admin-music.',
  'audio-admin.',
  'musicpanel.',
];

export function isMusicAdminHostname(hostname = '', env = {}) {
  const cleanHost = String(hostname || '').trim().toLowerCase().replace(/:\d+$/, '');
  if (!cleanHost) return false;
  const customHost = String(env?.MUSIC_ADMIN_HOST || '').trim().toLowerCase().replace(/:\d+$/, '');
  if (customHost && cleanHost === customHost) return true;
  return MUSIC_ADMIN_HOST_PREFIXES.some((prefix) => cleanHost.startsWith(prefix));
}

export async function handleMusicAdminMiddleware(context) {
  const { request, env, next } = context;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return next();
  }
  const url = new URL(request.url);
  if (!isMusicAdminHostname(url.hostname, env || {})) {
    return next();
  }
  const lowerPath = url.pathname.toLowerCase();

  const attachAdminHeaders = (res) => {
    const headers = new Headers(res.headers);
    headers.set('X-Robots-Tag', 'noindex, nofollow');
    headers.set('Cache-Control', 'no-store, must-revalidate');
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  };

  // Serve /music-admin directly without rewriting back into /music-admin.html
  if (lowerPath === '/music-admin' || lowerPath === '/music-admin/') {
    const res = await next();
    if (res.status >= 300 && res.status < 400 && env?.ASSETS?.fetch) {
      const loc = res.headers.get('location');
      if (loc) {
        const nextUrl = new URL(loc, url.origin);
        const followRes = await env.ASSETS.fetch(new Request(nextUrl.toString(), request));
        return attachAdminHeaders(followRes);
      }
    }
    return attachAdminHeaders(res);
  }

  if (lowerPath !== '/' && lowerPath !== '/index.html') {
    return next();
  }
  if (!env?.ASSETS || typeof env.ASSETS.fetch !== 'function') {
    return next();
  }

  // Try Pretty URL first (/music-admin) and follow up to 2 internal redirects (never send 308 loop to browser)
  let targetUrl = new URL('/music-admin', url.origin);
  targetUrl.search = url.search;
  let assetRes = await env.ASSETS.fetch(new Request(targetUrl.toString(), request));
  for (let hop = 0; hop < 2 && assetRes.status >= 300 && assetRes.status < 400; hop += 1) {
    const loc = assetRes.headers.get('location');
    if (!loc) break;
    targetUrl = new URL(loc, url.origin);
    assetRes = await env.ASSETS.fetch(new Request(targetUrl.toString(), request));
  }
  if (assetRes.status === 404) {
    const fallbackUrl = new URL('/music-admin.html', url.origin);
    fallbackUrl.search = url.search;
    assetRes = await env.ASSETS.fetch(new Request(fallbackUrl.toString(), request));
  }
  return attachAdminHeaders(assetRes);
}

function sanitizeCatalogForUtilitiesHost(rawCatalog) {
  if (!rawCatalog || typeof rawCatalog !== 'object') return rawCatalog;
  const brand = rawCatalog.brand && typeof rawCatalog.brand === 'object' ? rawCatalog.brand : {};
  const rawAccess =
    brand.storeAccess && typeof brand.storeAccess === 'object' ? brand.storeAccess : {};
  const utilBanners = Array.isArray(rawCatalog.banners)
    ? rawCatalog.banners.filter((b) => {
        if (!b || b.enabled === false) return false;
        const href = String(b.href || '').toLowerCase();
        const id = String(b.id || '').toLowerCase();
        return (
          href.includes('tools.html') ||
          href.includes('?tab=') ||
          id.startsWith('banner-tool-') ||
          id.startsWith('banner-util-') ||
          /prayer|weather|worldclock|speedtest|downloader|compressor|converter|songfinder|music|dracin|audioeditor|manifestai|plagiarism|novel|callerid/i.test(
            `${id} ${href}`
          )
        );
      })
    : [];

  return {
    version: rawCatalog.version || 1,
    updatedAt: rawCatalog.updatedAt || null,
    brand: {
      name: String(rawAccess.utilitiesBrandName || brand.name || 'Manifestudio'),
      tagline: String(brand.tagline || 'by Tomy'),
      logo: brand.logo || './assets/icons/brand-icon.svg',
      footerText: String(brand.footerText || 'Dikelola oleh Manifestudio by Tomy © 2026').replace(
        /Manifestore/gi,
        'Manifestudio'
      ),
      socials: [],
      storeAccess: {
        enabled: rawAccess.enabled !== false,
        utilitiesBrandName: String(rawAccess.utilitiesBrandName || 'Manifestudio'),
        utilitiesOrigin: String(rawAccess.utilitiesOrigin || UTILITIES_ORIGIN),
        promptTitle: String(rawAccess.promptTitle || 'Akses Khusus Store'),
        promptDescription: String(
          rawAccess.promptDescription || 'Masukkan kunci akses yang valid untuk melanjutkan.'
        ),
        contactPromptTitle: String(rawAccess.contactPromptTitle || 'Akses Kontak Resmi'),
        contactPromptDescription: String(
          rawAccess.contactPromptDescription ||
            'Masukkan kunci akses untuk membuka tautan kontak resmi.'
        ),
      },
    },
    categories: [],
    products: [],
    vouchers: [],
    paymentOptions: [],
    faq: [],
    banners: utilBanners,
    utilities: rawCatalog.utilities || {},
  };
}

function withCanonicalForRequest(response, canonicalHref) {
  if (!response || !canonicalHref || typeof HTMLRewriter !== 'function') {
    return response;
  }
  const ct = String(response.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('text/html')) {
    return response;
  }
  return new HTMLRewriter()
    .on('link[rel="canonical"]', {
      element(el) {
        el.setAttribute('href', canonicalHref);
      },
    })
    .on('meta[property="og:url"]', {
      element(el) {
        el.setAttribute('content', canonicalHref);
      },
    })
    .transform(response);
}

export async function onRequest(context) {
  const { request, env, next } = context;

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return next();
  }

  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();
  const lowerPath = url.pathname.toLowerCase();

  // Edge Privacy Filter for /data/catalog.json on Manifestudio public pages (preserve full catalog only for same-host /admin pages)
  if (UTILITIES_HOSTS.has(host) && lowerPath === '/data/catalog.json') {
    const rawReferer = String(request.headers.get('referer') || '').trim();
    let isAdminReferer = false;
    if (rawReferer) {
      try {
        const refUrl = new URL(rawReferer);
        const refPath = refUrl.pathname.toLowerCase();
        isAdminReferer =
          refUrl.host.toLowerCase() === url.host.toLowerCase() &&
          (refPath === '/admin' || refPath === '/admin/' || refPath === '/admin.html');
      } catch {
        isAdminReferer = false;
      }
    }
    if (!isAdminReferer) {
      const originRes = await next();
      if (!originRes.ok) return originRes;
      try {
        const rawJson = await originRes.json();
        const sanitized = sanitizeCatalogForUtilitiesHost(rawJson);
        return new Response(JSON.stringify(sanitized), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store, private',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      } catch {
        return originRes;
      }
    }
    return next();
  }

  if (
    lowerPath.startsWith('/api/') ||
    lowerPath.startsWith('/assets/') ||
    lowerPath.startsWith('/css/') ||
    lowerPath.startsWith('/js/') ||
    lowerPath.startsWith('/data/') ||
    lowerPath.startsWith('/.well-known/') ||
    lowerPath === '/robots.txt' ||
    lowerPath === '/sitemap.xml' ||
    lowerPath === '/llms.txt' ||
    lowerPath === '/sw.js' ||
    lowerPath === '/admin.html' ||
    lowerPath === '/admin' ||
    lowerPath === '/music-admin.html'
  ) {
    return next();
  }

  if (isMusicAdminHostname(host, env || {})) {
    return handleMusicAdminMiddleware(context);
  }

  const siteOverride = (url.searchParams.get('site') || '').trim().toLowerCase();
  if (siteOverride === 'store' || siteOverride === 'utilities') {
    return next();
  }

  if (UTILITIES_HOSTS.has(host)) {
    if (lowerPath === '/' || lowerPath === '/index.html') {
      const targetUrl = new URL(`/tools.html${url.search}`, url.origin);
      const res = await env.ASSETS.fetch(new Request(targetUrl.toString(), request));
      return withCanonicalForRequest(res, `${UTILITIES_ORIGIN}/`);
    }
    if (lowerPath === '/tools' || lowerPath === '/tools.html') {
      const res = await next();
      return withCanonicalForRequest(res, `${UTILITIES_ORIGIN}${url.pathname === '/tools.html' ? '/tools.html' : '/tools'}`);
    }
    if (lowerPath === '/manifest.webmanifest') {
      const targetUrl = new URL('/manifest-utilities.webmanifest', url.origin);
      return env.ASSETS.fetch(new Request(targetUrl.toString(), request));
    }
    if (lowerPath === '/order.html' || lowerPath === '/order' || lowerPath === '/kebijakan.html' || lowerPath === '/kebijakan') {
      return Response.redirect(`${UTILITIES_ORIGIN}/`, 302);
    }
    return next();
  }

  if (STORE_HOSTS.has(host)) {
    if (lowerPath === '/' || lowerPath === '/index.html') {
      const res = await next();
      return withCanonicalForRequest(res, `${url.origin}/`);
    }
    if (lowerPath === '/kebijakan' || lowerPath === '/kebijakan.html') {
      const res = await next();
      return withCanonicalForRequest(res, `${url.origin}/kebijakan`);
    }
    if (lowerPath === '/manifest.webmanifest') {
      const targetUrl = new URL('/manifest-store.webmanifest', url.origin);
      return env.ASSETS.fetch(new Request(targetUrl.toString(), request));
    }
    if (lowerPath === '/tools.html' || lowerPath === '/tools') {
      const tab = url.searchParams.get('tab') || url.searchParams.get('tool') || '';
      const qs = tab ? `?tab=${encodeURIComponent(tab)}` : '';
      return Response.redirect(`${UTILITIES_ORIGIN}/${qs}`, 302);
    }
    return next();
  }

  return next();
}
