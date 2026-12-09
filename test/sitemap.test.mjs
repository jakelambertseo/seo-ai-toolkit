process.env.SEO_TOOLKIT_ALLOW_LOCAL = '1';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { audit, parseSitemap, structuralIssues } from '../tools/sitemap.mjs';

const fx = (name) => fs.readFileSync(new URL(`./fixtures/sitemap/${name}`, import.meta.url), 'utf8');
const NOW = Date.parse('2026-06-01T00:00:00Z');
const urlset = (...entries) => `<urlset>${entries.map(([loc, lastmod]) => `<url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`).join('')}</urlset>`;
const file = (xml, extra = {}) => ({ name: 's.xml', bytes: xml.length, ...extra, ...parseSitemap(xml) });
const issues = (xml, check, opts = {}) => structuralIssues([file(xml)], { now: NOW, ...opts }).filter((i) => i.check === check);
const H = 'https://www.northwind.example';

test('parseSitemap reads a urlset, decodes entities and ignores image:loc', () => {
  const r = parseSitemap(fx('entities.xml'));
  assert.equal(r.type, 'urlset');
  assert.deepEqual(r.urls.map((u) => u.loc), [`${H}/shop?color=red&size=m`, `${H}/a&b`, `${H}/café`]);
  assert.equal(r.urls[0].lastmod, '2026-02-01');
  assert.deepEqual(r.problems, []);
});

test('parseSitemap reads a sitemap index', () => {
  const r = parseSitemap(fx('index.xml'));
  assert.equal(r.type, 'index');
  assert.deepEqual(r.sitemaps, [`${H}/sitemap-1.xml`, `${H}/sitemap-2.xml`]);
  assert.deepEqual(r.urls, []);
});

test('parseSitemap reports bad XML', () => {
  assert.equal(parseSitemap(fx('bad.xml')).type, null);
  const r = parseSitemap(fx('broken.xml'));
  assert.equal(r.urls.length, 1);
  assert.equal(r.problems.length, 3);   // unescaped &, entry without loc, missing closing tag
});

test('not-xml', () => {
  assert.equal(issues(fx('bad.xml'), 'not-xml').length, 1);
  assert.equal(issues(fx('broken.xml'), 'not-xml').length, 3);
  assert.equal(issues(fx('entities.xml'), 'not-xml').length, 0);
});

test('too-large and empty-sitemap', () => {
  const big = urlset(...Array.from({ length: 50001 }, (_, i) => [`${H}/p${i}`, `2026-01-${String(1 + (i % 28)).padStart(2, '0')}`]));
  assert.equal(issues(big, 'too-large').length, 1);
  assert.equal(structuralIssues([file(urlset([`${H}/a`]), { bytes: 51 * 1048576 })]).filter((i) => i.check === 'too-large').length, 1);
  assert.equal(issues(urlset([`${H}/a`]), 'too-large').length, 0);
  assert.equal(issues('<urlset></urlset>', 'empty-sitemap').length, 1);
  assert.equal(issues(urlset([`${H}/a`]), 'empty-sitemap').length, 0);
});

test('duplicate-url', () => {
  assert.equal(issues(urlset([`${H}/a`], [`${H}/a`], [`${H}/b`]), 'duplicate-url').length, 1);
  assert.equal(issues(urlset([`${H}/a`], [`${H}/b`]), 'duplicate-url').length, 0);
});

test('relative-url and wrong-protocol', () => {
  const xml = urlset(['/relative'], ['//cdn.example/x'], ['ftp://files.example/x'], [`${H}/ok`]);
  assert.equal(issues(xml, 'relative-url').length, 2);
  assert.equal(issues(xml, 'wrong-protocol').length, 1);
  assert.equal(issues(urlset([`${H}/ok`]), 'relative-url').length, 0);
});

test('other-host', () => {
  const r = issues(urlset([`${H}/a`], [`${H}/b`], ['https://other.example/c']), 'other-host');
  assert.equal(r.length, 1);
  assert.equal(r[0].url, 'https://other.example/c');
  assert.equal(issues(urlset([`${H}/a`], [`${H}/b`]), 'other-host').length, 0);
  assert.equal(issues(urlset([`${H}/a`]), 'other-host', { host: 'www.elsewhere.example' }).length, 1);
});

test('mixed-protocol', () => {
  const r = issues(urlset([`${H}/a`], [`${H}/b`], ['http://www.northwind.example/c']), 'mixed-protocol');
  assert.deepEqual(r.map((i) => i.url), ['http://www.northwind.example/c']);
  assert.equal(issues(urlset([`${H}/a`], [`${H}/b`]), 'mixed-protocol').length, 0);
});

test('lastmod', () => {
  assert.match(issues(urlset([`${H}/a`], [`${H}/b`]), 'lastmod')[0].detail, /No URL has a lastmod/);
  assert.equal(issues(urlset([`${H}/a`, '01/02/2026'], [`${H}/b`, '2026-02-30']), 'lastmod').length, 2);
  assert.match(issues(urlset([`${H}/a`, '2027-01-01'], [`${H}/b`, '2026-01-01']), 'lastmod')[0].detail, /future/);
  assert.match(issues(urlset([`${H}/a`, '2026-01-01'], [`${H}/b`, '2026-01-01']), 'lastmod')[0].detail, /same lastmod/);
  assert.equal(issues(urlset([`${H}/a`, '2026-01-01'], [`${H}/b`, '2026-01-02T08:30:00Z']), 'lastmod').length, 0);
});

test('test-or-low-value-url gives the matched pattern', () => {
  const bad = { '/staging/home': '/staging', '/blog/draft/post': '/draft', '/cart': '/cart', '/search?q=x': '/search?', '/lorem-ipsum': 'lorem',
    '/a?utm_source=x': 'session or tracking parameter', '/a/copy-of-page': 'copy-of', '/thank-you': '/thank-you' };
  for (const [path, label] of Object.entries(bad)) {
    const r = issues(urlset([`${H}${path}`]), 'test-or-low-value-url');
    assert.equal(r.length, 1, path);
    assert.match(r[0].detail, new RegExp(label.replace(/[?/]/g, '\\$&')));
  }
  for (const path of ['/testimonials', '/products/shoes?color=red', '/developers', '/search', '/blog/previews-of-2026', '/cart-abandonment-tips', '/test-drive-review']) {
    assert.equal(issues(urlset([`${H}${path}`]), 'test-or-low-value-url').length, 0, path);
  }
});

// End to end against a local server.
let server, base, robots;
const pages = { '/good': 'good.html', '/hidden': 'hidden.html', '/duplicate-page': 'duplicate-page.html', '/thin': 'thin.html' };
before(async () => {
  server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    const send = (code, body, type = 'text/html', headers = {}) => { res.writeHead(code, { 'content-type': type, ...headers }); res.end(body); };
    if (path === '/sitemap.xml') return send(200, fx('sitemap.xml').replaceAll('{{base}}', base), 'application/xml');
    if (path === '/robots.txt') return send(200, robots(), 'text/plain');
    if (path === '/moved') return send(301, '', 'text/html', { location: '/good' });
    if (pages[path]) return send(200, fx(pages[path]).replaceAll('{{base}}', base));
    send(404, 'Not found');
  });
  await new Promise((r) => server.listen(4804, '127.0.0.1', r));
  base = 'http://127.0.0.1:4804';
  robots = () => `User-agent: *\nSitemap: ${base}/sitemap.xml\n`;
});
after(() => server.close());

test('audit() finds every kind of bad URL and keeps the good one', async () => {
  const r = await audit({ sitemapUrl: `${base}/sitemap.xml` });
  assert.equal(r.tool, 'sitemap');
  const by = Object.fromEntries(r.issues.map((i) => [i.check, i]));
  assert.deepEqual(r.groups.map((g) => g.check).sort(), ['broken-in-sitemap', 'noindex-in-sitemap', 'non-canonical-in-sitemap', 'redirect-in-sitemap', 'soft-404']);
  assert.equal(by['redirect-in-sitemap'].url, `${base}/moved`);
  assert.equal(by['redirect-in-sitemap'].target, `${base}/good`);
  assert.match(by['redirect-in-sitemap'].detail, /1 hop/);
  assert.equal(by['broken-in-sitemap'].url, `${base}/gone`);
  assert.match(by['noindex-in-sitemap'].detail, /noindex/);
  assert.equal(by['non-canonical-in-sitemap'].target, `${base}/good`);
  assert.equal(by['soft-404'].url, `${base}/thin`);
  assert.equal(r.groups[0].severity, 'high');
  const s = r.summary;
  assert.deepEqual([s.urls, s.checked, s.notChecked, s.sitemaps, s.ok, s.healthPercent], [6, 6, 0, 1, 1, 17]);
  assert.deepEqual(s.bySeverity, { high: 4, medium: 1, low: 0 });
});

test('audit() reports a limit in the summary and samples evenly', async () => {
  const r = await audit({ sitemapUrl: `${base}/sitemap.xml`, limit: 3, sample: true });
  assert.equal(r.summary.checked, 3);
  assert.equal(r.summary.notChecked, 3);
  assert.match(r.summary.checksSkipped.join(' '), /3 of 6 URLs \(evenly sampled\)/);
  const first = await audit({ sitemapUrl: `${base}/sitemap.xml`, limit: 1 });
  assert.equal(first.summary.ok, 1);   // the first URL is the good page
});

test('audit() flags a sitemap missing from robots.txt, and skips that check for an upload', async () => {
  robots = () => 'User-agent: *\nDisallow:\n';
  const r = await audit({ sitemapUrl: `${base}/sitemap.xml`, limit: 1 });
  assert.equal(r.issues.filter((i) => i.check === 'not-in-robots').length, 1);
  const up = await audit({ sitemapXml: fx('sitemap.xml').replaceAll('{{base}}', base), limit: 1 });
  assert.equal(up.issues.filter((i) => i.check === 'not-in-robots').length, 0);
  assert.match(up.summary.checksSkipped.join(' '), /not-in-robots/);
});

test('audit() needs an input and rejects a gzip sitemap', async () => {
  await assert.rejects(audit({}), /sitemap URL/);
  await assert.rejects(audit({ sitemapUrl: `${base}/sitemap.xml.gz` }), /HTTP 404|Gzip/);
});
