import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SEO_TOOLKIT_ALLOW_LOCAL = '1';
const { audit, extractLinks, classify } = await import('../tools/links.mjs');

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'links');
const PORT = 4805, HOME = `http://127.0.0.1:${PORT}/`;
const REDIRECTS = { '/old-page': '/new-page', '/chain-a': '/chain-b', '/chain-b': '/chain-c', '/ext-moved': '/about' };

let server;
before(async () => {
  server = http.createServer((req, res) => {
    const p = req.url === '/' ? '/home' : req.url.split('?')[0];
    const file = path.join(DIR, `${p.slice(1)}.html`);
    if (REDIRECTS[p]) { res.writeHead(301, { location: REDIRECTS[p] }); return res.end(); }
    if (p === '/blocked') { res.writeHead(403); return res.end(); }
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(fs.readFileSync(file));
  });
  await new Promise((ok) => server.listen(PORT, '127.0.0.1', ok));
});
after(() => server.close());

test('extractLinks resolves relative URLs and a base href', () => {
  const html = '<base href="/shop/"><a href="item">Item</a><a href="/top#part">Top</a>';
  assert.deepEqual(extractLinks(html, 'https://example.com/a/b').map((l) => l.href),
    ['https://example.com/shop/item', 'https://example.com/top']);
});

test('extractLinks skips mailto, tel, javascript and same-page fragments', () => {
  const html = '<a href="mailto:a@example.com">m</a><a href="tel:123">t</a><a href="javascript:void(0)">j</a>'
    + '<a href="#top">up</a><a href="/page#x">same page</a><a href="/other">ok</a>';
  assert.deepEqual(extractLinks(html, 'https://example.com/page').map((l) => l.href), ['https://example.com/other']);
});

test('extractLinks reads anchor text, image alt, empty anchors and nofollow', () => {
  const html = '<a href="/a">Plain <b>bold</b> text</a><a href="/b"><img src="x.png" alt="Logo"></a>'
    + '<a href="/c"></a><a href="/d" rel="noopener nofollow">Ad</a>';
  const [a, b, c, d] = extractLinks(html, 'https://example.com/');
  assert.equal(a.text, 'Plain bold text');
  assert.equal(b.text, 'Logo');
  assert.equal(c.text, '(no text)');
  assert.deepEqual([a.nofollow, d.nofollow], [false, true]);
});

test('extractLinks marks links inside nav, header and footer', () => {
  const html = '<header><a href="/h">h</a></header><nav><a href="/n">n</a></nav><main><a href="/m">m</a></main><footer><a href="/f">f</a></footer>';
  assert.deepEqual(extractLinks(html, 'https://example.com/').map((l) => l.nav), [true, true, false, true]);
});

test('classify flags an http link on an https page', () => {
  const link = { href: 'http://example.com/x', text: 'X', internal: true, https: true };
  assert.deepEqual(classify(link, null).map((f) => [f.check, f.to]), [['http-link-on-https-page', 'https://example.com/x']]);
  assert.deepEqual(classify({ ...link, https: false }, null), []);
});

test('audit finds every check on the fixture site', async () => {
  const r = await audit({ urls: [HOME, `${HOME}about`] });
  const by = (check) => r.issues.filter((i) => i.check === check);
  assert.equal(r.tool, 'links');
  assert.equal(r.summary.sourcePages, 2);

  const broken = by('internal-broken');
  assert.ok(broken.some((i) => i.target.endsWith('/missing-body') && !i.sitewide));
  const nav = broken.filter((i) => i.target.endsWith('/broken-nav'));
  assert.equal(nav.length, 2, 'the nav link is broken on both pages');
  assert.ok(nav.every((i) => i.sitewide));

  assert.equal(by('internal-redirect')[0].to, `${HOME}new-page`);
  const chain = by('internal-redirect-chain')[0];
  assert.equal(chain.to, `${HOME}chain-c`);
  assert.match(chain.detail, /2 hops/);
  assert.equal(by('internal-to-non-canonical')[0].to, `${HOME}canonical-page`);
  assert.equal(by('internal-to-noindex').length, 1);
  assert.equal(by('empty-anchor').length, 1);
  assert.equal(by('external-broken').length, 1);
  assert.equal(by('external-redirect').length, 1);
  assert.ok(!r.issues.some((i) => i.target.endsWith('/blocked')), 'a 403 is not reported as broken');
  assert.ok(r.summary.checksSkipped.some((s) => /could not be verified/.test(s)));
  assert.equal(r.summary.bySeverity.high, broken.length + 1);
  assert.deepEqual(r.groups.map((g) => g.severity), [...r.groups.map((g) => g.severity)].sort((a, b) => 'highmediumlow'.indexOf(a) - 'highmediumlow'.indexOf(b)));
});

test('batches put the sitewide template link first, with the pages it affects', async () => {
  const r = await audit({ urls: [HOME, `${HOME}about`] });
  const group = r.groups.find((g) => g.check === 'internal-broken');
  assert.match(group.batches[0].target, /broken-nav$/);
  assert.equal(group.batches[0].pages, 2);
  assert.equal(group.batches[0].sitewide, true);
  assert.equal(group.batches[1].sitewide, false);
});

test('priorityPatterns move matching source pages to the top', async () => {
  const r = await audit({ urls: [HOME, `${HOME}about`], priorityPatterns: ['/about'] });
  assert.ok(r.issues[0].priority && r.issues[0].url.endsWith('/about'));
  assert.ok(r.issues.some((i) => !i.priority));
});

test('followInternal audits the pages the start page links to, up to the limit, and reports failed sources', async () => {
  const r = await audit({ urls: [HOME], followInternal: true, limit: 100 });
  assert.ok(r.summary.sourcePages >= 4);
  assert.ok(r.summary.failedSources.some((f) => f.url.endsWith('/broken-nav')));
  const capped = await audit({ urls: [HOME], followInternal: true, limit: 2 });
  assert.equal(capped.summary.sourcePages + capped.summary.failedSources.length, 2);
});

test('audit rejects bad input', async () => {
  await assert.rejects(audit({ urls: [] }), /at least one/);
  await assert.rejects(audit({ urls: [HOME, `${HOME}about`], followInternal: true }), /exactly one/);
  await assert.rejects(audit({ urls: Array.from({ length: 26 }, (_, i) => `${HOME}p${i}`) }), /at most 25/);
});
