import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('SEO & Agentic Discovery files exist and conform to ARD v0.91+ schema', () => {
  const robots = fs.readFileSync(path.join(root, 'robots.txt'), 'utf8');
  assert.match(robots, /User-agent:\s*\*/);
  assert.match(robots, /Allow:\s*\//);
  assert.match(robots, /Sitemap:\s*https:\/\/manifestudio\.my\.id\/sitemap\.xml/);
  assert.ok(!robots.includes('<!doctype'), 'robots.txt must never contain HTML');

  const llms = fs.readFileSync(path.join(root, 'llms.txt'), 'utf8');
  assert.match(llms, /^#\s+Manifestudio/m, 'llms.txt must start with an H1 heading');
  assert.match(llms, /\[[^\]]+\]\(https:\/\/manifestudio\.my\.id/, 'llms.txt must contain Markdown links');

  const ardRaw = fs.readFileSync(path.join(root, '.well-known', 'ard.json'), 'utf8');
  const ard = JSON.parse(ardRaw);
  assert.ok(Array.isArray(ard.entries), 'ARD v0.91+ requires a root entries array');

  const sitemap = fs.readFileSync(path.join(root, 'sitemap.xml'), 'utf8');
  assert.match(sitemap, /<urlset[\s\S]*https:\/\/manifestudio\.my\.id\//);
});

test('Cloudflare Pages _headers and _middleware preserve discovery files, immutable cache, canonical rewrite, and security headers', () => {
  const headers = fs.readFileSync(path.join(root, '_headers'), 'utf8');
  assert.match(headers, /Strict-Transport-Security:/);
  assert.match(headers, /Cross-Origin-Opener-Policy:/);
  assert.match(headers, /X-Frame-Options:/);
  assert.match(headers, /Content-Security-Policy:/);
  assert.match(headers, /\/robots\.txt/);
  assert.match(headers, /\/llms\.txt/);
  assert.match(headers, /\/\.well-known\/ard\.json/);
  assert.match(headers, /\/css\/\*\.css[\s\S]*max-age=0,\s*must-revalidate/);
  assert.match(headers, /\/js\/\*\.js[\s\S]*max-age=0,\s*must-revalidate/);
  assert.match(headers, /\/assets\/\*[\s\S]*max-age=3600,\s*must-revalidate/);
  assert.match(headers, /\/js\/vendor\/\*[\s\S]*max-age=31536000,\s*immutable/);

  const middleware = fs.readFileSync(path.join(root, 'functions', '_middleware.js'), 'utf8');
  assert.ok(middleware.includes("lowerPath === '/robots.txt'"));
  assert.ok(middleware.includes("lowerPath === '/llms.txt'"));
  assert.ok(middleware.includes("lowerPath.startsWith('/.well-known/')"));
  assert.ok(middleware.includes('withCanonicalForRequest'), 'middleware must rewrite canonical per route/host');
});

test('tools.html & index.html have non-blocking CSS/fonts, responsive WebP LCP preloads, ARIA dots, WCAG AA contrast, single-row category tabs, and SW v116', () => {
  for (const file of ['tools.html', 'index.html']) {
    const html = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(html, /rel="ard"\s+href="\/\.well-known\/ard\.json"/, `${file} must link ard.json`);
    assert.match(html, /rel="preload"\s+href="\.\/css\/styles\.min\.css\?v=\d+"\s+as="style"/, `${file} must load styles.min.css async`);
    assert.match(html, /imagesrcset="/, `${file} must preload responsive WebP hero banner`);
    assert.match(html, /brand-mwj42bno-72\.webp/, `${file} must use 72x72 WebP brand logo`);
    assert.match(html, /role="tab"\s+class="banner-dot is-active"/, `${file} must have role="tab" banner dots`);
    assert.match(html, /--accent:#0e7490/, `${file} must enforce WCAG AA light accent`);
    assert.match(html, /__manifestudioSwRegistered/, `${file} must guard single SW registration`);
    assert.match(html, /sw\.js\?v=\d+/, `${file} must register versioned sw.js`);
    assert.match(html, /\.category-tabs\{[^}]*flex-wrap:nowrap/, `${file} critical CSS must keep category-tabs on a single scrollable row`);
  }

  const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(indexHtml, /\.utilities-callout-desc\{[^}]*white-space:nowrap/, 'index.html callout description must stay compact single-line');

  const pwa = fs.readFileSync(path.join(root, 'js', 'pwa.js'), 'utf8');
  assert.ok(!pwa.includes('sw.js?v=95'), 'pwa.js must not register stale sw.js?v=95');
  assert.ok(pwa.includes('__manifestudioSwRegistered'));
});

test('Manifestore legal policy page (kebijakan.html) has zero redirect loop, complete policies, and protects private home address', async () => {
  const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(indexHtml, /href="\.\/kebijakan#syarat-ketentuan"/);
  assert.match(indexHtml, /href="\.\/kebijakan#kebijakan-privasi"/);
  assert.match(indexHtml, /href="\.\/kebijakan#kebijakan-refund"/);
  assert.match(indexHtml, /href="\.\/kebijakan#kontak-resmi"/);
  assert.ok(!/RT 001|Singaraja|Dayeuhluhur|53266/i.test(indexHtml), 'index.html must not expose private home address');

  const policyHtml = fs.readFileSync(path.join(root, 'kebijakan.html'), 'utf8');
  assert.match(policyHtml, /id="syarat-ketentuan"/);
  assert.match(policyHtml, /id="pengiriman-digital"/);
  assert.match(policyHtml, /id="kebijakan-refund"/);
  assert.match(policyHtml, /id="kebijakan-privasi"/);
  assert.match(policyHtml, /id="kontak-resmi"/);
  assert.match(policyHtml, /rel="canonical"\s+href="https:\/\/manifestore\.my\.id\/kebijakan"/);
  assert.ok(!/RT 001|Singaraja|Dayeuhluhur|53266|Tomi Nur Diyana/i.test(policyHtml), 'kebijakan.html must not expose private home address or KTP full name');

  const { onRequest } = await import(new URL('../functions/_middleware.js', import.meta.url));
  let assetsFetchCalled = false;
  const res = await onRequest({
    request: new Request('https://manifestore.my.id/kebijakan'),
    env: {
      ASSETS: {
        fetch() {
          assetsFetchCalled = true;
          return new Response(null, { status: 308, headers: { Location: '/kebijakan' } });
        },
      },
    },
    next: async () => new Response('<html><head><link rel="canonical" href="https://manifestore.my.id/kebijakan"></head></html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    }),
  });
  assert.equal(res.status, 200, '/kebijakan on manifestore.my.id must return 200 without redirect loop');
  assert.equal(assetsFetchCalled, false, '/kebijakan must use next() and never call env.ASSETS.fetch(/kebijakan.html)');

  const utilRedirect = await onRequest({
    request: new Request('https://manifestudio.my.id/kebijakan'),
    env: { ASSETS: { fetch: async () => new Response('', { status: 404 }) } },
    next: async () => new Response('', { status: 200 }),
  });
  assert.equal(utilRedirect.status, 302, '/kebijakan on manifestudio.my.id must redirect back to utilities root');
});

test('Catalog product logos are local optimized WebP/SVG assets and restock tiles avoid whole-card opacity dimming', () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(root, 'data', 'catalog.json'), 'utf8'));
  assert.equal(catalog.brand.logo, './assets/logos/uploads/brand-mwj42bno-72.webp');
  for (const product of catalog.products || []) {
    assert.ok(
      !String(product.logo || '').startsWith('http'),
      `Product ${product.id} logo should be locally optimized, got ${product.logo}`
    );
    const localPath = path.join(root, String(product.logo).replace(/^\.\//, ''));
    assert.ok(fs.existsSync(localPath), `Missing local logo asset: ${localPath}`);
  }

  const css = fs.readFileSync(path.join(root, 'css', 'styles.css'), 'utf8');
  const restockBlock = css.match(/\.product-tile\.is-restock\s*\{[^}]+\}/)?.[0] || '';
  assert.ok(!restockBlock.includes('opacity:'), '.product-tile.is-restock must not dim text with whole-card opacity');
});

test('Slide 0 LCP DOM preservation and deferred music loading are enforced in tools-page.js and app.js', () => {
  const toolsJs = fs.readFileSync(path.join(root, 'js', 'tools-page.js'), 'utf8');
  assert.ok(toolsJs.includes('canReuseSlide0'), 'tools-page.js must preserve Slide 0 LCP DOM node');
  assert.ok(!toolsJs.includes('window.scrollY > 0'), 'tools-page.js must avoid synchronous window.scrollY forced reflow');

  const appJs = fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8');
  assert.ok(appJs.includes('canReuseSlide0'), 'app.js must preserve Slide 0 LCP DOM node');
  assert.ok(!appJs.includes('scheduleIdleTask(bootMusicLazy'), 'app.js must defer music.js until first interaction');
});
