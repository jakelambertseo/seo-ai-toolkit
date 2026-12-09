process.env.SEO_TOOLKIT_ALLOW_LOCAL = '1';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { normalise, parseList, inferRules, matchUrls, findProblems, buildExports, mapRedirects, routes } from '../tools/migration.mjs';

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/migration/${name}`, import.meta.url), 'utf8');
const O = (p) => `https://old.northwind.example${p}`;
const N = (p) => `https://www.northwind.example${p}`;
const byOld = (rows, p) => rows.find((r) => r.old === O(p));

test('normalise: host, case, trailing slash, index files, extensions, tracking parameters', () => {
  const same = ['https://OLD.northwind.example/Products/Widget.html?utm_source=a&gclid=1', 'https://old.northwind.example/products/widget/',
    'https://old.northwind.example/products/widget/index.php', '/products//widget.aspx'];
  for (const u of same) assert.equal(normalise(u).path, '/products/widget', u);
  const e = normalise('HTTP://Old.Northwind.example/a/default.aspx?b=2&A=1&fbclid=x');
  assert.deepEqual([e.host, e.path, e.query, e.key], ['old.northwind.example', '/a', 'a=1&b=2', '/a?a=1&b=2']);
  assert.equal(normalise(O('/index.html')).path, '/');
  assert.equal(normalise('/relative/page').host, '');
});

test('parseList: lines, CSV first column with header, sitemap XML, duplicates', () => {
  assert.deepEqual(parseList(fixture('old.csv')), [O('/about/index.html'), O('/Contact.aspx?utm_source=mail')]);
  assert.deepEqual(parseList(fixture('new-sitemap.xml')), [N('/about'), N('/contact?a=1&b=2'), N('/shop?x=1&y=2')]);
  assert.deepEqual(parseList(`${O('/a')}\r\n\r\n${O('/a')}\n/b`), [O('/a'), '/b']);
  assert.deepEqual(parseList(null), []);
});

test('matchUrls: every stage on a hand-built case', () => {
  const olds = [O('/about/index.html'), O('/Contact.aspx?utm_source=x'),
    O('/products/red-box'), O('/products/green-box'), O('/products/yellow-box'), O('/products/blue-box'),
    O('/guides/pallet-labels'), O('/old/box-sizes')];
  const news = [N('/about'), N('/contact'), N('/shop/red-box'), N('/shop/green-box'), N('/shop/yellow-box'), N('/shop/blue-box'),
    N('/archive/blue-box'), N('/guide/pallet-label'), N('/guide/pallet-pricing'), N('/a/box-sizes'), N('/b/box-sizes')];
  const { rows, rules } = matchUrls(olds, news);
  const method = (p) => byOld(rows, p).method;
  assert.deepEqual(rows.slice(0, 2).map((r) => [r.method, r.target, r.confidence]), [['exact-path', N('/about'), 100], ['exact-path', N('/contact'), 100]]);
  assert.deepEqual(rules, [{ from: '^/products/(.*)$', to: '/shop/$1', support: 3 }]);
  // blue-box is a tie between two new URLs, so only the rule can place it
  assert.deepEqual([method('/products/blue-box'), byOld(rows, '/products/blue-box').target, byOld(rows, '/products/blue-box').confidence], ['path-rule', N('/shop/blue-box'), 90]);
  assert.equal(method('/products/red-box'), 'path-rule');
  // plural stem: guides/pallet-labels is the same as guide/pallet-label; pallet-pricing is clearly behind
  const slug = byOld(rows, '/guides/pallet-labels');
  assert.deepEqual([slug.method, slug.target, slug.confidence], ['slug', N('/guide/pallet-label'), 85]);
  // two equal candidates: the margin rule leaves it unclear and keeps them
  const tie = byOld(rows, '/old/box-sizes');
  assert.deepEqual([tie.method, tie.target], ['none', null]);
  assert.deepEqual(tie.candidates.slice(0, 2).map((c) => c.url), [N('/a/box-sizes'), N('/b/box-sizes')]);
});

test('matchUrls: the margin rule is what leaves the tie unclear', () => {
  const { rows } = matchUrls([O('/old/box-sizes')], [N('/a/box-sizes'), N('/zzz/other')]);
  assert.equal(rows[0].method, 'slug');
});

test('matchUrls: content similarity places a URL whose words do not match', () => {
  const pages = new Map([
    [O('/legacy/p1'), { text: 'Parcel insurance cover claims for damaged parcels' }],
    [N('/help/a'), { text: 'Parcel insurance cover claims damaged parcels Northwind' }],
    [N('/help/b'), { text: 'Careers jobs hiring Northwind' }]]);
  const { rows } = matchUrls([O('/legacy/p1')], [N('/help/a'), N('/help/b')], pages);
  assert.equal(rows[0].method, 'content');
  assert.equal(rows[0].target, N('/help/a'));
  assert.ok(rows[0].confidence > 50 && rows[0].confidence <= 88);
});

test('matchUrls: fallback goes to the nearest parent folder, then home, else nothing', () => {
  const old = [O('/support/legacy/xyzzy'), O('/other/qqq')];
  let { rows } = matchUrls(old, [N('/support'), N('/')]);
  assert.deepEqual([rows[0].target, rows[0].fallback, rows[0].confidence], [N('/support'), true, 30]);
  assert.deepEqual([rows[1].target, rows[1].fallback, rows[1].reason], [N('/'), true, 'No match. Fallback to the home page.']);
  ({ rows } = matchUrls(old, [N('/else')]));
  assert.deepEqual([rows[0].target, rows[0].fallback], [null, false]);
});

test('inferRules: a folder move, a locale change and a dropped id need 3 agreeing pairs', () => {
  const pairs = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  const move = (i) => [`/products/p${i}`, `/shop/p${i}`];
  assert.deepEqual(inferRules(pairs(3, move)), [{ from: '^/products/(.*)$', to: '/shop/$1', support: 3 }]);
  assert.deepEqual(inferRules(pairs(2, move)), []);
  assert.deepEqual(inferRules(pairs(3, (i) => [`/en-us/a/p${i}`, `/en/us/a/p${i}`])), [{ from: '^/en-us/(.*)$', to: '/en/us/$1', support: 3 }]);
  assert.deepEqual(inferRules(pairs(4, (i) => [`/blog/post-${i}-${100 + i}`, `/blog/post-${i}`])), [{ from: '^(.*)[-_]\\d+$', to: '$1', support: 4 }]);
  assert.equal(inferRules(pairs(3, (i) => [`/v1.0/p${i}`, `/v2/p${i}`]))[0].from, '^/v1\\.0/(.*)$');
  assert.deepEqual(inferRules(pairs(3, (i) => [`/same/p${i}`, `/same/p${i}`])), []);
});

// A baseline map with no problems; each case below changes one thing.
const row = (old, target, extra = {}) => ({ old: O(old), target: target && N(target), confidence: 100, method: 'exact-path', reason: 'r', candidates: [], fallback: false, ...extra });
const okPage = (url) => ({ status: 200, chain: [{ url, status: 200 }], noindex: false, canonical: '' });
const fetched = (...urls) => new Map(urls.map((u) => [u, okPage(u)]));
const problems = ({ rows = [row('/a', '/a')], news = [N('/a')], info = fetched(O('/a'), N('/a')) } = {}) => [...new Set(findProblems(rows, news, info).map((i) => i.check))];
const many = (n, target) => Array.from({ length: n }, (_, i) => row(`/m${i}`, target));
const withInfo = (patch) => { const info = fetched(O('/a'), N('/a')); info.set(patch[0], { ...info.get(patch[0]), ...patch[1] }); return { info }; };
const none = { target: null, confidence: 0, method: 'none' };
const onHost = (p, t) => ({ ...row('/x', t), old: N(p) });

test('problems: the baseline map has none', () => assert.deepEqual(problems(), []));

const CASES = [
  ['unmapped', { rows: [row('/a', null, none)], news: [] }],
  ['home-fallback', { rows: [row('/a', '/', { fallback: true, confidence: 30, method: 'none' })], news: [N('/')], info: new Map() }],
  ['low-confidence', { rows: [row('/a', '/a', { confidence: 59 })] }],
  ['many-to-one', { rows: many(6, '/a'), news: [N('/a')], info: new Map() }],
  ['map-chain', { rows: [onHost('/a', '/b'), onHost('/b', '/c')], news: [N('/b'), N('/c')], info: new Map() }],
  ['orphan-new', { news: [N('/a'), N('/z')] }],
  ['old-already-redirects', withInfo([O('/a'), { chain: [{ url: O('/a'), status: 301 }, { url: O('/old-home'), status: 200 }] }])],
  ['old-broken', withInfo([O('/a'), { status: 404 }])],
  ['target-not-200', withInfo([N('/a'), { status: 500 }])],
  ['target-redirects', withInfo([N('/a'), { chain: [{ url: N('/a'), status: 301 }, { url: N('/b'), status: 200 }] }])],
  ['target-noindex', withInfo([N('/a'), { noindex: true }])],
  ['target-canonical-elsewhere', withInfo([N('/a'), { canonical: N('/other') }])],
];
for (const [check, scenario] of CASES) {
  test(`problem ${check}: flagged here, not on the baseline`, () => {
    assert.ok(problems(scenario).includes(check), `${check} was not found`);
    assert.ok(!problems().includes(check));
  });
}

test('problems: negative edges', () => {
  assert.ok(!problems({ rows: many(5, '/a'), news: [N('/a')], info: new Map() }).includes('many-to-one'));
  assert.ok(!problems({ rows: [row('/a', '/a', { confidence: 60 })] }).includes('low-confidence'));
  // a parent-folder fallback needs a human, but it is not a home-page fallback
  const parent = problems({ rows: [row('/a', '/shop', { fallback: true, confidence: 30, method: 'none' })], news: [N('/shop')], info: new Map() });
  assert.deepEqual(parent, ['low-confidence']);
  // the target is an old URL that stays where it is: no chain
  assert.ok(!problems({ rows: [onHost('/a', '/b'), onHost('/b', '/b')], news: [N('/b')], info: new Map() }).includes('map-chain'));
  // the checks that fetch results feed stay quiet without a fetch
  assert.deepEqual(problems({ info: new Map() }), []);
});

test('problems: a loop is named as a loop', () => {
  const [issue] = findProblems([onHost('/a', '/b'), onHost('/b', '/a')], [N('/a'), N('/b')]).filter((i) => i.check === 'map-chain');
  assert.match(issue.detail, /^Loop:/);
});

const rule = { from: '^/products/(.*)$', to: '/shop/$1', support: 3 };
const lines = (text) => text.split('\n').filter((l) => l && !l.startsWith('#'));
const ORIGIN = 'https://www.northwind.example';

test('exports: rules come first and cover their rows; query rows, fallbacks and gaps stay out', () => {
  const rows = [row('/products/red', '/shop/red', { method: 'path-rule', confidence: 90 }), row('/about.html', '/about-us'),
    row('/find?id=3', '/find'), row('/f', '/shop', { fallback: true, confidence: 30, method: 'none' }), row('/gone', null, none)];
  const { apache, nginx } = buildExports(rows, [rule], ORIGIN);
  assert.deepEqual(lines(apache), [
    String.raw`RedirectMatch 301 ^/products/(.*?)(?:\.(?:html?|php|aspx?))?/?$ ${ORIGIN}/shop/$1`,
    String.raw`RedirectMatch 301 ^/about\.html/?$ ${N('/about-us')}`]);
  assert.deepEqual(lines(nginx), [
    String.raw`rewrite ^/products/(.*?)(?:\.(?:html?|php|aspx?))?/?$ ${ORIGIN}/shop/$1 permanent;`,
    `location = /about.html { return 301 ${N('/about-us')}; }`]);
  // the pattern keeps working on a real request that still has an extension
  const pattern = new RegExp(lines(apache)[0].split(' ')[2]);
  assert.equal('/products/red-box.html'.replace(pattern, '/shop/$1'), '/shop/red-box');
});

test('exports: a rule that would also catch a row mapped elsewhere is not exported; its rows become single lines', () => {
  const rows = [row('/products/red', '/shop/red', { method: 'path-rule', confidence: 90 }), row('/products/special', '/special', { method: 'slug', confidence: 70 })];
  const { apache } = buildExports(rows, [rule], ORIGIN);
  assert.deepEqual(lines(apache), [String.raw`RedirectMatch 301 ^/products/red/?$ ${N('/shop/red')}`, String.raw`RedirectMatch 301 ^/products/special/?$ ${N('/special')}`]);
});

test('exports: a rule that would catch an unmapped URL is not exported', () => {
  const rows = [row('/products/red', '/shop/red', { method: 'path-rule' }), row('/products/gone', null, none)];
  assert.ok(!buildExports(rows, [rule], ORIGIN).apache.includes('(.*?)'));
});

test('exports: a root rule and the id rule are not exported when they would catch other URLs', () => {
  const rows = [row('/a', '/company/a', { method: 'path-rule' }), row('/b', '/other'), row('/c-12', '/c', { method: 'path-rule' }), row('/d-5', null, none)];
  const { apache, nginx } = buildExports(rows, [{ from: '^/(.*)$', to: '/company/$1', support: 3 }, { from: '^(.*)[-_]\\d+$', to: '$1', support: 3 }], ORIGIN);
  for (const f of [apache, nginx]) assert.ok(!f.includes('(.*?)'), f);
  assert.equal(lines(apache).length, 3);
  assert.deepEqual(inferRules([['/a', '/company/a'], ['/b', '/company/b'], ['/c', '/company/c']]), []);
});

test('exports: single URLs are anchored, so /news does not catch /newsletter', () => {
  const { apache } = buildExports([row('/news', '/blog'), row('/a/b/', '/y')], []);
  assert.deepEqual(lines(apache), [`RedirectMatch 301 ^/news/?$ ${N('/blog')}`, `RedirectMatch 301 ^/a/b/?$ ${N('/y')}`]);
  const re = new RegExp(lines(apache)[0].split(' ')[2]);
  assert.ok(re.test('/news') && re.test('/news/') && !re.test('/newsletter'));
});

test('exports: percent-encoded paths stay encoded', () => {
  const { apache, nginx } = buildExports([row('/two%20words', '/z')], []);
  assert.ok(lines(apache)[0].includes('^/two%20words/?$'));
  assert.ok(nginx.includes('location = /two%20words {'));
});

test('exports: unsafe characters never reach the server files, and the CSV keeps the rows', () => {
  const bad = (p, target) => row(p, '/x', { target });
  const rows = [row('/a%0Adeny%20all', '/x'), row('/ok', '/y'), bad('/semi;colon', N('/y')), bad('/b', `${N('/t')}\nx`),
    bad('/c', `${N('/d')};return 200`), bad('/e', `${N('/f')}"x`), bad('/g', `${N('/h')} deny`)];
  const { apache, nginx, csv } = buildExports(rows, []);
  assert.deepEqual(lines(apache).map((l) => l.split(' ')[2]), ['^/a%0Adeny%20all/?$', '^/ok/?$']);   // encoded text is plain text
  assert.deepEqual(lines(nginx).map((l) => l.split(' ')[2]), ['/a%0Adeny%20all', '/ok']);
  assert.match(apache, /unsafe characters: 5\)/);
  assert.ok(csv.includes('/semi;colon'));
});

test('parseList: control characters in a URL drop the line', () => {
  assert.deepEqual(parseList(`<urlset><loc>${O('/a')}</loc><loc>${O('/b&#10;deny all')}</loc><loc>${O('/c&#9;x')}</loc></urlset>`), [O('/a')]);
  assert.deepEqual(parseList(`${O('/a')}\n${O('/b')}\u0007x`), [O('/a')]);
});

test('vectorizer: a page with 200,000 distinct words does not throw', () => {
  const text = Array.from({ length: 200000 }, (_, i) => `word${i.toString(36)}x`).join(' ');
  const pages = new Map([[O('/a'), { text }], [N('/b'), { text }]]);
  assert.doesNotThrow(() => matchUrls([O('/a')], [N('/b'), N('/c')], pages));
});

test('ai: a failed batch is not counted as sent', async () => {
  let n = 0;
  const r = await mapRedirects({ ...tied(25), useAi: true }, async () => { if (n++) throw new Error('rate limited'); return { usage, data: { matches: [] } }; });
  assert.deepEqual([r.summary.aiUsed, r.summary.aiSkipped, r.aiError], [10, 15, 'rate limited']);
  assert.ok(r.summary.checksSkipped.some((s) => /15 unclear URLs got no AI answer/.test(s)));
});

test('exports: csv has every row and guards formulas and commas', () => {
  const { csv } = buildExports([row('/a', '/a', { reason: 'Words, "quoted"' }), row('/b', null, { ...none, reason: '=SUM(A1)' })], []);
  assert.deepEqual(csv.split('\r\n'), ['old,new,confidence,method,reason',
    `${O('/a')},${N('/a')},100,exact-path,"Words, ""quoted"""`, `${O('/b')},,0,none,'=SUM(A1)`]);
});

// Unclear rows for the AI stage: each old URL has two equal candidates.
const tied = (n) => ({ oldUrls: Array.from({ length: n }, (_, i) => O(`/old/topic${i}-guide`)),
  newUrls: Array.from({ length: n }, (_, i) => [N(`/a/topic${i}-guide`), N(`/b/topic${i}-guide`)]).flat() });
const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 };

test('ai: accepts a listed candidate, rejects an unlisted one, keeps null as unmapped', async () => {
  const { oldUrls, newUrls } = tied(3);
  const calls = [];
  const ask = async (args) => {
    calls.push(args);
    return { usage, data: { matches: [
      { old: O('/old/topic0-guide'), target: N('/b/topic0-guide'), reason: 'Same topic.' },
      { old: O('/old/topic1-guide'), target: 'https://www.northwind.example/not-listed', reason: 'Made up.' },
      { old: O('/old/topic2-guide'), target: null, reason: 'Nothing fits.' }] } };
  };
  const r = await mapRedirects({ oldUrls, newUrls, useAi: true }, ask);
  assert.equal(calls.length, 1);
  assert.match(calls[0].system, /choose only from the candidates/i);
  const [a, b, c] = r.rows;
  assert.deepEqual([a.method, a.target, a.confidence, a.reason], ['ai', N('/b/topic0-guide'), 75, 'Same topic.']);
  assert.deepEqual([b.method, b.target], ['none', null]);
  assert.deepEqual([c.method, c.target], ['none', null]);
  assert.deepEqual([r.summary.aiUsed, r.summary.byMethod.ai, r.usage], [3, 1, usage]);
  assert.ok(r.rows.every((x) => x.candidates.length <= 3));
});

test('ai: 10 old URLs per call, at most 100, and it says so', async () => {
  const calls = [];
  const r = await mapRedirects({ ...tied(105), useAi: true }, async (args) => { calls.push(JSON.parse(args.content).length); return { usage, data: { matches: [] } }; });
  assert.deepEqual(calls, Array(10).fill(10));
  assert.deepEqual([r.summary.aiUsed, r.summary.aiSkipped], [100, 5]);
  assert.ok(r.summary.checksSkipped.some((s) => /5 unclear URLs were not sent to AI/.test(s)));
});

test('ai: off means no call; missing credentials keep the map', async () => {
  const input = { ...tied(2), oldUrls: [O('/old/topic0-guide'), O('/about')], newUrls: [N('/a/topic0-guide'), N('/b/topic0-guide'), N('/about')] };
  const never = async () => { throw new Error('must not be called'); };
  assert.equal((await mapRedirects(input, never)).aiError, undefined);
  const r = await mapRedirects({ ...input, useAi: true }, async () => { throw new Error('No Claude credentials found.'); });
  assert.equal(r.aiError, 'No Claude credentials found.');
  assert.equal(r.rows[1].method, 'exact-path');
  assert.equal(r.summary.mapped, 1);
});

test('priority: sorts rows and sums the priority of unmapped and weak rows', async () => {
  const r = await mapRedirects({ oldUrls: `${O('/a')}\n${O('/b-unmatched')}`, newUrls: N('/a'),
    priority: `url,clicks\n${O('/a')},100\n${O('/b-unmatched')}, 500` });
  assert.deepEqual(r.rows.map((x) => x.priority), [500, 100]);
  assert.equal(r.summary.priorityAtRisk, 500);
});

test('mapRedirects rejects empty and oversized lists', async () => {
  await assert.rejects(mapRedirects({ oldUrls: '', newUrls: N('/a') }), /at least one old URL and one new URL/);
  await assert.rejects(mapRedirects({ oldUrls: Array.from({ length: 5001 }, (_, i) => O(`/p${i}`)), newUrls: N('/a') }), /at most 5000/);
});

// A local site that holds both the old and the new pages.
const PAGE = fixture('page.html');
const html = (title, head = '') => PAGE.replaceAll('{{title}}', title).replace('{{head}}', head);
const SITE = {
  '/legacy/alpha': [200, html('Alpha')], '/legacy/bravo': [404, 'gone'], '/legacy/charlie': [301, '/legacy/alpha'], '/legacy/delta': [200, html('Delta')],
  '/legacy/echo': [200, html('Echo')], '/legacy/foxtrot': [200, html('Foxtrot')], '/legacy/golf': [200, html('Golf')], '/legacy/zulu': [404, 'gone'],
  '/current/alpha': [200, html('Alpha')], '/current/bravo': [200, html('Bravo')], '/current/charlie': [200, html('Charlie')],
  '/current/delta': [301, '/current/alpha'], '/current/echo': [200, html('Echo', '<meta name="robots" content="noindex">')],
  '/current/foxtrot': [200, html('Foxtrot', '<link rel="canonical" href="https://www.northwind.example/elsewhere">')],
  '/current/golf': [404, 'gone'], '/current/orphan': [200, html('Orphan')],
};
async function withSite(fn) {
  const server = http.createServer((req, res) => {
    const [status, body] = SITE[req.url] || [404, 'nope'];
    res.writeHead(status, status === 301 ? { location: body } : { 'content-type': 'text/html' });
    res.end(status === 301 ? '' : body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

test('mapRedirects end to end with fetched pages', async () => {
  await withSite(async (base) => {
    const names = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'zulu'];
    const r = await mapRedirects({ oldUrls: names.map((n) => `${base}/legacy/${n}`), newUrls: [...names.slice(0, 7), 'orphan'].map((n) => `${base}/current/${n}`), fetch: true });
    assert.equal(r.summary.fetched, 16);
    assert.equal(r.summary.notFetched, 0);
    assert.deepEqual(r.rules, [{ from: '^/legacy/(.*)$', to: '/current/$1', support: 7 }]);
    assert.deepEqual([r.summary.mapped, r.summary.unmapped], [7, 1]);
    const count = (check) => r.groups.find((g) => g.check === check)?.count;
    for (const check of ['unmapped', 'old-broken', 'old-already-redirects', 'target-redirects', 'target-noindex', 'target-canonical-elsewhere', 'target-not-200', 'orphan-new']) {
      assert.equal(count(check), check === 'old-broken' ? 2 : 1, check);   // bravo and zulu both return 404
    }
    assert.deepEqual(r.groups.map((g) => g.severity), [...r.groups.map((g) => g.severity)].sort((a, b) => 'high medium low'.indexOf(a) - 'high medium low'.indexOf(b)));
    assert.match(r.exports.apache, /^# 301 redirects/);
    assert.equal(lines(r.exports.apache)[0].split(' ')[0], 'RedirectMatch');
    assert.deepEqual(r.summary.checksSkipped, []);
    const answer = await routes['POST /api/migration/map']({ oldUrls: `${base}/legacy/alpha`, newUrls: `${base}/current/alpha` });
    assert.equal(answer.summary.mapped, 1);
    assert.ok(answer.summary.checksSkipped[0].includes('Fetch pages was off'));
  });
});

test('mapRedirects fetches at most 300 old and 300 new pages and says so', async () => {
  await withSite(async (base) => {
    const oldUrls = Array.from({ length: 301 }, (_, i) => `${base}/legacy/n${i}`);
    const r = await mapRedirects({ oldUrls, newUrls: `${base}/current/alpha`, fetch: true });
    assert.deepEqual([r.summary.fetched, r.summary.notFetched, r.summary.capped], [301, 1, true]);
    assert.ok(r.summary.checksSkipped[0].includes('300 of 301 old'));
  });
});
