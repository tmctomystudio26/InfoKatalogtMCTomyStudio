import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('SEO & Agentic Discovery files exist and are valid (robots.txt, sitemap.xml, llms.txt, ard.json)', () => {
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
  assert.equal(ard.name, 'Manifestudio');
  assert.ok(Array.isArray(ard.resources) && ard.resources.length >= 5);

  const sitemap = fs.readFileSync(path.join(root, 'sitemap.xml'), 'utf8');
  assert.match(sitemap, /<urlset[\s\S]*https:\/\/manifestudio\.my\.id\//);
});

test('Cloudflare Pages _headers and _middleware preserve discovery files and security headers', () => {
  const headers = fs.readFileSync(path.join(root, '_headers'), 'utf8');
  assert.match(headers, /Strict-Transport-Security:/);
  assert.match(headers, /Cross-Origin-Opener-Policy:/);
  assert.match(headers, /X-Frame-Options:/);
  assert.match(headers, /Content-Security-Policy:/);
  assert.match(headers, /\/robots\.txt/);
  assert.match(headers, /\/llms\.txt/);
  assert.match(headers, /\/\.well-known\/ard\.json/);

  const middleware = fs.readFileSync(path.join(root, 'functions', '_middleware.js'), 'utf8');
  assert.ok(middleware.includes("lowerPath === '/robots.txt'"));
  assert.ok(middleware.includes("lowerPath === '/llms.txt'"));
  assert.ok(middleware.includes("lowerPath.startsWith('/.well-known/')"));
});

test('tools.html has non-blocking CSS/fonts, ARIA role="tab" dots, WCAG AA light accent, and single guarded SW v112', () => {
  const html = fs.readFileSync(path.join(root, 'tools.html'), 'utf8');
  assert.match(html, /rel="ard"\s+href="\/\.well-known\/ard\.json"/);
  assert.match(html, /rel="preload"\s+href="\.\/css\/styles\.min\.css\?v=112"\s+as="style"/);
  assert.match(html, /role="tab"\s+class="banner-dot is-active"/);
  assert.match(html, /--accent:#0e7490/);
  assert.match(html, /__manifestudioSwRegistered/);
  assert.match(html, /sw\.js\?v=112/);

  const pwa = fs.readFileSync(path.join(root, 'js', 'pwa.js'), 'utf8');
  assert.ok(!pwa.includes('sw.js?v=95'), 'pwa.js must not register stale sw.js?v=95');
  assert.ok(pwa.includes('__manifestudioSwRegistered'));
});
