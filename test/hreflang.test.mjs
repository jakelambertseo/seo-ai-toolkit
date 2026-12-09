process.env.SEO_TOOLKIT_ALLOW_LOCAL = '1';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { audit, validateHreflang, parseSitemap, parseLinkHeader, normalizeUrl, runChecks, findClusters } from '../tools/hreflang.mjs';

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/hreflang/${name}`, import.meta.url), 'utf8');
const PORT = 4802;
const BASE = `http://127.0.0.1:${PORT}`;

// A map from { url: [[hreflang, href], ...] }. Returns the checks that fired.
const map = (o) => new Map(Object.entries(o).map(([u, l]) => [u, l.map(([hreflang, href]) => ({ hreflang, href }))]));
const fired = (m, info) => runChecks(map(m), info).map((i) => i.check);
const A = 'https://example.com/en/', B = 'https://example.com/de/';

test('code validation', () => {
  for (const c of ['en', 'en-GB', 'zh-Hant', 'zh-Hant-TW', 'es-419', 'x-default', 'EN-us']) assert.equal(validateHreflang(c), '', c);
  const bad = { 'en-UK': /GB/, en_US: /hyphen/, US: /region on its own/, 'US-en': /region first/, xx: /not an ISO 639-1/, english: /not an ISO 639-1/ };
  for (const [c, re] of Object.entries(bad)) assert.match(validateHreflang(c), re, c);
});

test('normalizeUrl', () => {
  assert.equal(normalizeUrl('HTTPS://Example.com:443/a/?q=1#top'), 'https://example.com/a/?q=1');
  assert.equal(normalizeUrl('/relative'), null);
});

test('sitemap parsing: entities, CDATA, alternates only', () => {
  const { entries, children } = parseSitemap(fixture('sitemap.xml'));
  assert.equal(children.length, 0);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].url, 'https://www.example.com/en/shop?cat=a&page=2');
  assert.equal(entries[0].alternates.length, 3);
  assert.equal(entries[0].alternates[1].href, 'https://www.example.com/de/shop?cat=a&page=2');
  assert.equal(entries[1].url, 'https://www.example.com/de/shop?cat=a&page=2');
  assert.equal(entries[1].alternates.length, 2);   // the stylesheet link is skipped
  assert.deepEqual(parseSitemap(fixture('index.xml')).children, ['https://www.example.com/sitemap-en.xml', 'https://www.example.com/sitemap-de.xml']);
});

test('Link header parsing', () => {
  const h = '<https://example.com/de/>; rel="alternate"; hreflang="de", <https://example.com/fr/>; rel=alternate; hreflang=fr, <https://example.com/style.css>; rel="preload"';
  assert.deepEqual(parseLinkHeader(h), [{ hreflang: 'de', href: 'https://example.com/de/' }, { hreflang: 'fr', href: 'https://example.com/fr/' }]);
  assert.deepEqual(parseLinkHeader(undefined), []);
});

test('a sitemap uploaded as XML audits clean, and skips the checks that need fetching', async () => {
  const r = await audit({ sitemapXml: fixture('sitemap.xml') });
  assert.deepEqual(r.summary.bySeverity, { high: 0, medium: 0, low: 0 });
  assert.equal(r.summary.pages, 2);
  assert.equal(r.summary.clusters, 1);
  assert.equal(r.summary.annotations, 5);
  assert.ok(r.summary.checksSkipped.some((s) => s.startsWith('target-not-200')));
  const idx = await audit({ sitemapXml: fixture('index.xml') });
  assert.match(idx.summary.checksSkipped[0], /sitemap index/);
  await assert.rejects(audit({ sitemapXml: '\u001f�\b\0' }), /Gzip/);
});

test('invalid-code, relative-or-bad-url', () => {
  assert.deepEqual(fired({ [A]: [['en', A], ['x-default', A]] }), []);
  const bad = fired({ [A]: [['en', A], ['en-UK', B], ['de', '/de/']] });
  assert.ok(bad.includes('invalid-code') && bad.includes('relative-or-bad-url'));
});

test('missing-self', () => {
  assert.ok(fired({ [A]: [['de', B]], [B]: [['en', A], ['de', B]] }).includes('missing-self'));
  assert.ok(!fired({ [A]: [['en', A], ['de', B]], [B]: [['en', A], ['de', B]] }).includes('missing-self'));
});

test('no-return and trailing-slash-mismatch', () => {
  const ok = { [A]: [['en', A], ['de', B], ['x-default', A]], [B]: [['en', A], ['de', B]] };
  assert.ok(!fired(ok).some((c) => c === 'no-return' || c === 'trailing-slash-mismatch'));
  assert.ok(fired({ ...ok, [B]: [['de', B]] }).includes('no-return'));
  const noSlash = 'https://example.com/en';
  const slash = fired({ ...ok, [B]: [['en', noSlash], ['de', B]] });
  assert.ok(slash.includes('trailing-slash-mismatch') && !slash.includes('no-return'));
  // an unknown target page is not judged
  assert.ok(!fired({ [A]: [['en', A], ['de', B]] }).includes('no-return'));
});

test('duplicate-code and duplicate-target', () => {
  const dup = fired({ [A]: [['en', A], ['en', B]] });
  assert.ok(dup.includes('duplicate-code'));
  assert.ok(fired({ [A]: [['en', A], ['de', B], ['fr', B]] }).includes('duplicate-target'));
  assert.ok(!fired({ [A]: [['en', A], ['x-default', A]] }).includes('duplicate-target'));
  assert.ok(!fired({ [A]: [['en', A], ['EN', A]] }).includes('duplicate-code'));
});

test('missing-x-default and clusters', () => {
  const m = map({ [A]: [['en', A], ['de', B]], [B]: [['en', A], ['de', B]], 'https://other.com/': [['en', 'https://other.com/']] });
  assert.equal(findClusters(m).length, 2);
  assert.equal(runChecks(m).filter((i) => i.check === 'missing-x-default').length, 2);
  assert.ok(!fired({ [A]: [['en', A], ['x-default', A]] }).includes('missing-x-default'));
});

test('mixed-protocol', () => {
  assert.ok(fired({ [A]: [['en', A], ['de', 'http://example.com/de/']] }).includes('mixed-protocol'));
  assert.ok(!fired({ [A]: [['en', A], ['de', B]] }).includes('mixed-protocol'));
});

test('crawl checks from fetched page facts', () => {
  const m = map({ [A]: [['en', A], ['de', B]], [B]: [['en', A], ['de', B]] });
  const page = (o) => ({ status: 200, finalUrl: o.url, chain: [{ url: o.url, status: 200 }], canonical: '', robots: '', xRobots: '', lang: '', ...o });
  const good = new Map([[A, page({ url: A, canonical: A, lang: 'en' })], [B, page({ url: B, lang: 'de-DE' })]]);
  assert.deepEqual(runChecks(m, good).map((i) => i.check).filter((c) => c !== 'missing-x-default'), []);
  const bad = new Map([[A, page({ url: A, canonical: B, lang: 'fr' })], [B, page({ url: B, xRobots: 'noindex' })]]);
  const checks = runChecks(m, bad).map((i) => i.check);
  for (const c of ['canonical-conflict', 'noindex-in-cluster', 'lang-mismatch']) assert.ok(checks.includes(c), c);
});

test('crawl mode against a local server', async (t) => {
  const pages = { '/en/': 'en.html', '/de/': 'de.html', '/fr/': 'fr.html', '/nl/': 'nl.html', '/es-new/': 'es-new.html' };
  const server = http.createServer((req, res) => {
    if (req.url === '/es/') { res.writeHead(301, { location: '/es-new/' }); return res.end(); }
    if (!pages[req.url]) { res.writeHead(404); return res.end('not found'); }
    const headers = { 'content-type': 'text/html' };
    if (req.url === '/nl/') headers.link = `<${BASE}/nl/>; rel="alternate"; hreflang="nl", <${BASE}/en/>; rel="alternate"; hreflang="en"`;
    res.writeHead(200, headers);
    res.end(fixture(pages[req.url]).replaceAll('{{BASE}}', BASE));
  }).listen(PORT, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((r) => server.once('listening', r));

  const r = await audit({ urls: [`${BASE}/en/`] });
  const at = (check) => r.issues.filter((i) => i.check === check);
  assert.equal(at('target-not-200')[0].target, `${BASE}/it/`);
  assert.equal(at('target-redirects')[0].target, `${BASE}/es/`);
  assert.equal(at('no-return')[0].target, `${BASE}/fr/`);                         // fr lists only itself
  assert.equal(at('no-return').length, 1);                                         // nl returns through its Link header
  assert.equal(at('canonical-conflict')[0].url, `${BASE}/de/`);
  assert.equal(at('noindex-in-cluster')[0].url, `${BASE}/fr/`);
  assert.equal(at('lang-mismatch')[0].url, `${BASE}/fr/`);
  assert.equal(at('missing-x-default').length, 1);
  assert.equal(r.groups[0].severity, 'high');
  assert.equal(r.summary.fetched, 6);
});
