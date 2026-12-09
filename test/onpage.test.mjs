process.env.SEO_TOOLKIT_ALLOW_LOCAL = '1';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { audit, readPage, checkPages, routes } from '../tools/onpage.mjs';

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/onpage/${name}`, import.meta.url), 'utf8');
const GOOD = fixture('good.html');
const URL1 = 'https://www.example.com/tracking';
const checksOf = (html) => checkPages([{ ...readPage(html, URL1), url: URL1, status: 200 }]).map((i) => i.check);
// Every mutation below starts from the good page, so each case changes one thing.
const edit = (from, to) => GOOD.replace(from, to);

test('readPage: outline, images, schema', () => {
  const p = readPage(fixture('messy.html'), 'https://www.example.com/x/');
  assert.deepEqual(p.outline.map((h) => `h${h.level}`), ['h2', 'h4', 'h1', 'h1']);
  assert.deepEqual(p.h1, ['', 'Second & last']);
  assert.deepEqual(p.images.missingAlt, ['https://www.example.com/x/a.jpg', 'https://www.example.com/x/d.jpg']);
  assert.equal(p.images.emptyAlt, 1);
  assert.deepEqual(p.schema.types, ['Organization', 'Product', 'Thing', 'BreadcrumbList']);
  assert.equal(p.schema.errors.length, 1);
  assert.equal(p.schema.blocks, 2);
  assert.equal(p.viewport, '');
  assert.ok(p.wordCount < 10);
});

test('readPage: head facts on the good page', () => {
  const p = readPage(GOOD, URL1);
  assert.equal(p.lang, 'en');
  assert.equal(p.canonical, URL1);
  assert.equal(p.og.image, 'https://www.example.com/og.png');
  assert.equal(p.images.count, 2);
  assert.ok(p.wordCount >= 150);
  assert.deepEqual(checksOf(GOOD), []);
});

// [check, html that has it]. The negative case for each is the good page, which has none of them.
const POSITIVE = [
  ['missing-h1', edit('<h1>Parcel tracking</h1>', '')],
  ['empty-h1', edit('<h1>Parcel tracking</h1>', '<h1> </h1>')],
  ['multiple-h1', edit('<h2>Book a pickup</h2>', '<h1>Another</h1>')],
  ['missing-title', edit(/<title>.*<\/title>/, '')],
  ['title-too-long', edit('Parcel Tracking and Delivery', 'Parcel Tracking and Delivery Options and Rates for Business Senders')],
  ['title-too-short', edit(/<title>.*<\/title>/, '<title>Tracking</title>')],
  ['missing-description', edit(/<meta name="description"[^>]*>/, '')],
  ['description-too-long', edit('Rates are shown', `${'More words here. '.repeat(10)}Rates are shown`)],
  ['description-too-short', edit(/(<meta name="description" content=")[^"]*/, '$1Track a parcel.')],
  ['heading-skip', edit('<h2>Book a pickup</h2>', '<h4>Book a pickup</h4>')],
  ['images-missing-alt', edit('alt="A Northwind Parcel van"', '')],
  ['schema-invalid-json', edit('"url":"https://www.example.com/"}', '"url":}')],
  ['schema-missing', edit(/<script type="application\/ld\+json">.*<\/script>/, '')],
  ['schema-missing-fields', edit(',"url":"https://www.example.com/"', '')],
  ['missing-viewport', edit(/<meta name="viewport"[^>]*>/, '')],
  ['missing-lang', edit('<html lang="en">', '<html>')],
  ['missing-canonical', edit(/<link rel="canonical"[^>]*>/, '')],
  ['missing-open-graph', edit(/<meta property="og:image"[^>]*>/, '')],
  ['thin-content', '<html lang="en"><head><title>A short page title here</title></head><body><h1>Hi</h1><p>Few words.</p></body></html>'],
  ['noindex', edit('<meta charset="utf-8">', '<meta charset="utf-8"><meta name="robots" content="noindex, follow">')],
];
for (const [check, html] of POSITIVE) {
  test(`check ${check}: flagged on a bad page, not on the good one`, () => {
    assert.ok(checksOf(html).includes(check), `${check} was not found`);
    assert.ok(!checksOf(GOOD).includes(check));
  });
}

test('missing-h1 names a top heading that is not an h1', () => {
  const [issue] = checkPages([{ ...readPage('<html><body><h2>Intro</h2><h3>More</h3></body></html>', URL1), url: URL1, status: 200 }])
    .filter((i) => i.check === 'missing-h1');
  assert.match(issue.detail, /top heading is an h2: change it to an h1/);
});

test('an h1 equal to the title, and alt="", are not flagged', () => {
  const html = edit('<h1>Parcel tracking</h1>', '<h1>Parcel Tracking and Delivery Options | Northwind Parcel</h1>');
  assert.deepEqual(checksOf(html), []);
});

test('required schema fields: Product accepts offers, review or aggregateRating', () => {
  const page = (json) => edit(/<script type="application\/ld\+json">.*<\/script>/, `<script type="application/ld+json">${json}</script>`);
  assert.ok(checksOf(page('{"@type":"Product","name":"Box"}')).includes('schema-missing-fields'));
  assert.ok(!checksOf(page('{"@type":"Product","name":"Box","review":{"@type":"Review"}}')).includes('schema-missing-fields'));
});

test('duplicates are found across pages and name the others', () => {
  const mk = (url, title, description) => ({ ...readPage(GOOD.replace(/<title>.*<\/title>/, `<title>${title}</title>`)
    .replace(/(<meta name="description" content=")[^"]*/, `$1${description}`), url), url, status: 200 });
  const issues = checkPages([mk('https://a.example.com/', 'Same title here', 'First description of the page, long enough to pass.'),
    mk('https://b.example.com/', 'same title here', 'Another description of the other page, long enough to pass.'),
    mk('https://c.example.com/', 'Unique title here', 'Another description of the other page, long enough to pass.')]);
  const dupTitle = issues.filter((i) => i.check === 'duplicate-title');
  assert.deepEqual(dupTitle.map((i) => i.url), ['https://a.example.com/', 'https://b.example.com/']);
  assert.match(dupTitle[0].detail, /b\.example\.com/);
  assert.deepEqual(issues.filter((i) => i.check === 'duplicate-description').map((i) => i.url), ['https://b.example.com/', 'https://c.example.com/']);
});

test('page-not-200 leaves the page out of other checks', () => {
  const issues = checkPages([{ url: 'https://a.example.com/', status: 404 }]);
  assert.deepEqual(issues.map((i) => i.check), ['page-not-200']);
});

// A local site: good page, messy page, 404.
async function withSite(fn) {
  const server = http.createServer((req, res) => {
    const page = { '/good': GOOD, '/messy': fixture('messy.html') }[req.url];
    res.writeHead(page ? 200 : 404, { 'content-type': 'text/html' });
    res.end(page || 'nope');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

test('audit end to end, without rewrite', async () => {
  await withSite(async (base) => {
    const r = await audit({ urls: [`${base}/good`, `${base}/messy`, `${base}/gone`] });
    assert.equal(r.tool, 'onpage');
    assert.equal(r.summary.pages, 3);
    assert.equal(r.summary.pagesOk, 2);
    assert.equal(r.groups[0].severity, 'high');
    assert.ok(r.groups.some((g) => g.check === 'page-not-200' && g.count === 1));
    assert.equal(r.pages[0].issues, 0);
    assert.equal(r.pages[1].h1Count, 2);
    assert.equal(r.rewrites, undefined);
    const out = await routes['POST /api/onpage/audit']({ urls: [`${base}/good`] });
    assert.equal(out.summary.pagesOk, 1);
  });
});

test('audit rejects empty and oversized lists', async () => {
  await assert.rejects(audit({ urls: [] }), /at least one/);
  await assert.rejects(audit({ urls: Array.from({ length: 51 }, (_, i) => `https://example.com/${i}`) }), /at most 50/);
});

test('rewrite: calls ask once per page with issues, marks over-length answers, totals usage', async () => {
  await withSite(async (base) => {
    const calls = [];
    const ask = async (args) => {
      calls.push(args);
      const long = JSON.parse(args.content).currentTitle === 'Hi';
      return { data: { title: long ? 'T'.repeat(61) : 'Fine title', description: 'D'.repeat(130), reason: 'Clearer.' },
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 } };
    };
    const r = await audit({ urls: [`${base}/good`, `${base}/messy`], rewrite: true }, ask);
    assert.equal(calls.length, 1);
    assert.match(calls[0].system, /at most 60 characters/);
    assert.equal(r.rewrites.length, 1);
    assert.equal(r.rewrites[0].overLength, true);
    assert.equal(r.rewrites[0].currentTitle, 'Hi');
    assert.deepEqual(r.usage, { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 });
    assert.equal(r.rewritesSkipped, 0);
  });
});

test('rewrite: missing credentials keep the findings', async () => {
  await withSite(async (base) => {
    const ask = async () => { throw new Error('No Claude credentials found.'); };
    const r = await audit({ urls: [`${base}/messy`], rewrite: true }, ask);
    assert.equal(r.rewriteError, 'No Claude credentials found.');
    assert.deepEqual(r.rewrites, []);
    assert.ok(r.issues.length > 0);
  });
});
