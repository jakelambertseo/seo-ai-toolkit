import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { analyze, parseLine, detectFormat, readLog, classifyBot, inCidr, routes } from '../tools/logs.mjs';

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/logs/${name}`, import.meta.url), 'utf8').split('\n').filter(Boolean);
const GOOGLEBOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const SMARTPHONE = 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// ---- Parsing ----
test('detectFormat and parseLine: combined log with escaped quotes, IPv6, "-" bytes and a malformed line', () => {
  const [a, b, c, bad] = fixture('combined.log');
  assert.deepEqual(detectFormat([a, b, c, bad]), { name: 'combined' });
  const r1 = parseLine(a, 'combined');
  assert.deepEqual({ ...r1, time: r1.time.toISOString() }, { ip: '192.0.2.10', time: '2026-10-10T20:55:36.000Z', method: 'GET', path: '/tracking/parcels?utm_source=mail',
    status: 200, bytes: 2326, ua: GOOGLEBOT, referer: 'https://www.example.com/' });
  const r2 = parseLine(b, 'combined');
  assert.equal(r2.ip, '2001:db8::7');
  assert.equal(r2.bytes, 0);
  assert.equal(r2.ua, 'Mozilla/5.0 "quoted" Safari/537.36');
  assert.equal(r2.referer, '');
  assert.equal(parseLine(c, 'combined').status, 304);          // common log format: no referer or user agent
  assert.equal(parseLine(c, 'combined').ua, '');
  assert.equal(parseLine(bad, 'combined'), null);
});

test('parseLine: IIS W3C reads the #Fields header', () => {
  const lines = fixture('iis-w3c.log'), format = detectFormat(lines);
  assert.equal(format.name, 'w3c');
  const r = parseLine(lines[3], format);
  assert.equal(r.ip, '198.51.100.9');
  assert.equal(r.path, '/tracking/parcels?a=1');
  assert.equal(r.ua, 'Mozilla/5.0 (compatible; bingbot/2.0)');
  assert.equal(r.bytes, 5120);
  const r2 = parseLine(lines[4], format);
  assert.equal(r2.ip, '2001:db8::5');
  assert.equal(r2.bytes, 0);
  assert.equal(r2.path, '/rates');
  assert.equal(parseLine(lines[5], format), null);
});

test('parseLine: CloudFront (tabs, URL-encoded user agent)', () => {
  const lines = fixture('cloudfront.log'), format = detectFormat(lines);
  assert.equal(format.name, 'cloudfront');
  const r = parseLine(lines[2], format);
  assert.deepEqual([r.ip, r.path, r.status, r.bytes, r.ua], ['192.0.2.44', '/tracking/parcels?id=7', 200, 4321, 'Mozilla/5.0 (compatible; GPTBot/1.1)']);
});

test('parseLine: AWS ALB (no header, quoted fields, absolute request URL)', () => {
  const lines = fixture('alb.log');
  assert.deepEqual(detectFormat(lines), { name: 'alb' });
  const r = parseLine(lines[0], 'alb');
  assert.deepEqual([r.ip, r.path, r.status, r.bytes, r.ua], ['192.0.2.77', '/tracking/parcels?x=1', 200, 366, 'Mozilla/5.0 (compatible; ClaudeBot/1.0)']);
});

test('parseLine: JSON lines with different key names', () => {
  const lines = fixture('json.log');
  assert.deepEqual(detectFormat(lines), { name: 'json' });
  const a = parseLine(lines[0], 'json');
  assert.deepEqual([a.ip, a.method, a.path, a.status, a.referer], ['192.0.2.55', 'GET', '/rates?sort=price', 200, '']);
  const b = parseLine(lines[1], 'json');
  assert.deepEqual([b.ip, b.time.toISOString(), b.status, b.bytes, b.ua], ['2001:db8::9', '2026-10-10T13:55:37.000Z', 503, 0, 'curl/8.4.0']);
  assert.equal(parseLine(lines[2], 'json'), null);
  assert.equal(parseLine('not json', 'json'), null);
});

test('parseLine: a JSON record with no path field is unparsed, not a hit on "/"', () => {
  const rec = { ip: '192.0.2.1', time: '2026-10-10T13:55:37Z', status: 200, user_agent: 'curl/8' };
  assert.equal(parseLine(JSON.stringify(rec), 'json'), null);
  assert.equal(parseLine(JSON.stringify({ ...rec, path: '' }), 'json'), null);
  assert.equal(parseLine(JSON.stringify({ ...rec, path: 'https://www.example.com' }), 'json').path, '/');   // a real root request
  const info = readLog([JSON.stringify(rec), JSON.stringify({ ...rec, path: '/a' })].join('\n'), () => {});
  assert.deepEqual([info.parsed, info.unparsed], [1, 1]);
});

test('readLog counts unparsed lines and keeps 3 samples', () => {
  const seen = [];
  const info = readLog(fixture('combined.log').concat(['junk 1', 'junk 2', 'junk 3']).join('\n'), (r) => seen.push(r));
  assert.deepEqual([info.format, info.lines, info.parsed, info.unparsed], ['combined', 7, 3, 4]);
  assert.deepEqual(info.samples, ['this line is not a log line', 'junk 1', 'junk 2']);
  assert.equal(seen.length, 3);
  assert.throws(() => readLog('hello\nworld', () => {}), /not recognised/);
});

// ---- Bots ----
test('classifyBot', () => {
  const cases = [
    [GOOGLEBOT, 'Googlebot Desktop', 'search'], [SMARTPHONE, 'Googlebot Smartphone', 'search'], ['Googlebot-Image/1.0', 'Googlebot-Image', 'search'],
    ['Mozilla/5.0 (compatible; Google-InspectionTool/1.0)', 'Google-InspectionTool', 'search'], ['Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)', 'Bingbot', 'search'],
    ['Mozilla/5.0 AppleWebKit/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)', 'Applebot', 'search'],
    ['Mozilla/5.0 AppleWebKit/537.36 (compatible; GPTBot/1.1; +https://openai.com/gptbot)', 'GPTBot', 'ai-training'],
    ['Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)', 'ClaudeBot', 'ai-training'],
    ['Mozilla/5.0 AppleWebKit/537.36 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)', 'ChatGPT-User', 'ai-answer'],
    ['Claude-SearchBot/1.0', 'Claude-SearchBot', 'ai-answer'], ['Mozilla/5.0 (compatible; PerplexityBot/1.0)', 'PerplexityBot', 'ai-answer'],
    ['Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)', 'AhrefsBot', 'seo-tools'], ['Screaming Frog SEO Spider/19.0', 'Screaming Frog', 'seo-tools'],
    ['Mozilla/5.0 (compatible; ExampleBot/2.1)', 'ExampleBot', 'other-bot'], ['curl/8.4.0', 'curl', 'other-bot'], ['', '(no user agent)', 'other-bot'],
    [CHROME, 'Human', 'human'],
  ];
  for (const [ua, family, category] of cases) assert.deepEqual([classifyBot(ua).family, classifyBot(ua).category], [family, category], ua);
  assert.equal(classifyBot('Mozilla/5.0 (compatible; Applebot-Extended)').category, 'other-bot');   // a token, not a crawler: no search family
});

test('classifyBot: well-known crawlers are not human', () => {
  const cases = [['Mozilla/5.0 (compatible; GoogleOther)', 'GoogleOther', 'other-bot'], ['anthropic-ai', 'anthropic-ai', 'ai-training'],
    ['cohere-ai', 'cohere-ai', 'ai-training'], ['Mozilla/5.0 (compatible; cohere-training-data-crawler)', 'cohere-training-data-crawler', 'ai-training'],
    ['Mozilla/5.0 (compatible; Google-CloudVertexBot)', 'Google-CloudVertexBot', 'other-bot'], ['facebookexternalhit/1.1', 'facebookexternalhit', 'other-bot'],
    ['Mozilla/5.0 (compatible; FacebookBot/1.0)', 'FacebookBot', 'other-bot'], ['Twitterbot/1.0', 'Twitterbot', 'other-bot'], ['LinkedInBot/1.0', 'LinkedInBot', 'other-bot'],
    ['Slackbot-LinkExpanding 1.0', 'Slackbot', 'other-bot'], ['Mozilla/5.0 (compatible; PetalBot;+https://webmaster.petalsearch.com/site/petalbot)', 'PetalBot', 'search'],
    ['Mozilla/5.0 (compatible; SeznamBot/4.0)', 'SeznamBot', 'search'], ['Sogou web spider/4.0', 'Sogou', 'search'], ['Mozilla/5.0 (compatible; YisouSpider/5.0)', 'YisouSpider', 'search'],
    ['Mozilla/5.0 (compatible; ImagesiftBot)', 'ImagesiftBot', 'ai-training'], ['Mozilla/5.0 (compatible; Timpibot/0.9)', 'Timpibot', 'ai-training'],
    ['Mozilla/5.0 (compatible; omgili/0.5 +http://omgili.com)', 'Omgilibot', 'ai-training'], ['Mozilla/5.0 (compatible; Omgilibot/0.4)', 'Omgilibot', 'ai-training'],
    ['Mozilla/5.0 (compatible; AI2Bot/1.0)', 'AI2Bot', 'ai-training'], ['Mozilla/5.0 (compatible; Kangaroo Bot/1.0)', 'Kangaroo Bot', 'ai-training'],
    ['Mozilla/5.0 (compatible; PanguBot)', 'PanguBot', 'ai-training']];
  for (const [ua, family, category] of cases) assert.deepEqual([classifyBot(ua).family, classifyBot(ua).category], [family, category], ua);
});

test('classifyBot: a 40,000 character user agent takes well under 200 ms', () => {
  for (const ua of ['a'.repeat(40000), `Mobile ${'x'.repeat(40000)}`, `${'Mobile '.repeat(6000)}`, `${'x'.repeat(40000)}bot`]) {
    const t = performance.now();
    classifyBot(ua);
    assert.ok(performance.now() - t < 200, `${performance.now() - t} ms`);
  }
  assert.equal(classifyBot(`${'x'.repeat(600)} GPTBot`).category, 'human');   // cut at 512 characters
});

test('inCidr: IPv4 and IPv6 edges', () => {
  const yes = [['192.0.2.0', '192.0.2.0/24'], ['192.0.2.255', '192.0.2.0/24'], ['1.2.3.4', '0.0.0.0/0'], ['10.0.0.1', '10.0.0.1/32'], ['10.0.0.1', '10.0.0.1'],
    ['2001:db8::1', '2001:db8::/32'], ['2001:db8:ffff:ffff:ffff:ffff:ffff:ffff', '2001:db8::/32'], ['::1', '::1/128'], ['::', '::/0'], ['2001:DB8::1', '2001:db8::/32'],
    ['::ffff:192.0.2.5', '192.0.2.0/24'], ['192.0.2.5', '192.0.2.4/31'], ['2001:db8::a:1', '2001:db8::a:0/112']];
  const no = [['192.0.3.0', '192.0.2.0/24'], ['191.255.255.255', '192.0.2.0/24'], ['10.0.0.2', '10.0.0.1/32'], ['2001:db9::1', '2001:db8::/32'], ['2001:db8::1', '192.0.2.0/24'],
    ['192.0.2.1', '2001:db8::/32'], ['::2', '::1/128'], ['not an ip', '10.0.0.0/8'], ['10.0.0.1', '10.0.0.0/33'], ['10.0.0.1', 'garbage'], ['192.0.2.6', '192.0.2.4/31']];
  for (const [ip, c] of yes) assert.ok(inCidr(ip, c), `${ip} in ${c}`);
  for (const [ip, c] of no) assert.ok(!inCidr(ip, c), `${ip} not in ${c}`);
});

// ---- Analysis on hand-built logs ----
const stamp = (d, h = 10) => `${String(d).padStart(2, '0')}/Oct/2026:${String(h).padStart(2, '0')}:00:00 +0000`;
const line = (ip, d, path, status, ua) => `${ip} - - [${stamp(d)}] "GET ${path} HTTP/1.1" ${status} 100 "-" "${ua}"`;
const many = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
/** `n` Googlebot hits over days 1 to 10: path i to paths(i), status i to status(i). */
const gb = (n, paths, status = () => 200, ua = GOOGLEBOT) => many(n, (i) => line('192.0.2.1', (i % 10) + 1, paths(i), status(i), ua));
const run = (lines, opts = {}, deps) => analyze({ log: lines.join('\n'), ...opts }, deps);
const checks = (r) => r.groups.map((g) => g.check);
const issue = (r, check) => r.issues.find((i) => i.check === check);

// [check, lines that trigger it]. Each negative case below changes one thing in the positive one.
const POSITIVE = {
  'crawl-on-redirects': gb(30, (i) => `/p/${i}`, (i) => (i < 10 ? 301 : 200)),
  'crawl-on-errors': gb(30, (i) => `/p/${i}`, (i) => (i < 10 ? 404 : 200)),
  'crawl-on-server-errors': gb(100, (i) => `/p/${i}`, (i) => (i < 2 ? 503 : 200)),
  'crawl-on-parameters': gb(30, (i) => (i < 15 ? `/rates?color=red&p=${i}` : `/p/${i}`)),
  'crawl-on-non-html': gb(30, (i) => (i < 20 ? `/assets/a${i}.js` : `/p/${i}`)),
  'duplicate-url-variants': gb(50, (i) => (i < 15 ? '/Rates/' : i < 30 ? '/rates' : `/p/${i}`)),
  'crawl-concentration': gb(300, (i) => (i < 150 ? '/top' : `/p/${i}`)),
};
const NEGATIVE = {
  'crawl-on-redirects': gb(30, (i) => `/p/${i}`, (i) => (i < 10 ? 304 : 200)),             // 304 is a revalidation, not a redirect
  'crawl-on-errors': gb(30, (i) => `/p/${i}`, (i) => (i < 1 ? 404 : 200)),                 // 3%, under the 5% threshold
  'crawl-on-server-errors': gb(100, (i) => `/p/${i}`, (i) => (i < 4 ? 404 : 200)),         // 4xx, not 5xx
  'crawl-on-parameters': gb(30, (i) => (i < 2 ? `/rates?color=red&p=${i}` : `/p/${i}`)),
  'crawl-on-non-html': gb(30, (i) => (i < 5 ? `/assets/a${i}.js` : `/p/${i}`)),
  'duplicate-url-variants': gb(50, (i) => (i < 30 ? '/rates' : `/p/${i}`)),
  'crawl-concentration': gb(300, (i) => `/p/${i % 99}`),                                    // 99 URLs: too few to judge a top 1%
};
for (const check of Object.keys(POSITIVE)) {
  test(`check ${check}: found and not found`, async () => {
    const hit = await run(POSITIVE[check]);
    assert.ok(checks(hit).includes(check), `${check} expected in ${checks(hit)}`);
    assert.equal(issue(hit, check).url, 'Googlebot Desktop');
    assert.ok(!checks(await run(NEGATIVE[check])).includes(check));
  });
}

test('parameter detail names the parameters and what they are', async () => {
  const r = await run([...gb(20, (i) => `/s?color=red&utm_source=x&sort=price&sid=${i}`), ...gb(10, (i) => `/p/${i}`)]);
  const kinds = Object.fromEntries(r.parameters.map((p) => [p.param, p.kind]));
  assert.deepEqual(kinds, { color: 'facet', utm_source: 'tracking', sort: 'sorting', sid: 'session' });
  assert.ok(issue(r, 'crawl-on-parameters').detail.includes('color (20, facet)'));
});

test('a bot under 20 hits gets no waste checks, and the result says so', async () => {
  const r = await run(gb(10, (i) => `/p/${i}`, () => 404));
  assert.equal(r.groups.length, 0);
  assert.ok(r.summary.checksSkipped.some((s) => s.includes('Googlebot Desktop')));
});

test('status mix, bytes and hits per day per bot', async () => {
  const r = await run(gb(20, (i) => `/p/${i % 5}`, (i) => (i < 5 ? 301 : 200)));
  const [bot] = r.bots;
  assert.deepEqual([bot.hits, bot.uniqueUrls, bot.bytes, bot.perDay, bot.status], [20, 5, 2000, 2.2, { '2xx': 15, '3xx': 5, '4xx': 0, '5xx': 0 }]);
  assert.equal(r.summary.days, 9);
});

test('sections split the biggest folder and join the list', async () => {
  const log = [...gb(60, (i) => `/shop/${i % 3 ? 'a' : 'b'}/x${i}`), ...gb(20, (i) => `/help/h${i}`), ...gb(20, (i) => `/p/${i}`, () => 404)];
  const r = await run(log, { urls: ['/shop/a/x1', '/shop/b/never', '/help/h1'] });
  const by = Object.fromEntries(r.sections.map((s) => [s.section, s]));
  assert.deepEqual(Object.keys(by).sort(), ['/help/', '/p/', '/shop/a/', '/shop/b/']);       // /shop/ holds 60% of hits, so it splits
  assert.equal(by['/p/'].errorRate, 1);
  assert.deepEqual([by['/shop/b/'].listed, by['/shop/b/'].crawled, by['/shop/a/'].coverage], [1, 0, 1]);
});

const LIST = ['/a', '/b', '/c'];
const base = (days) => [...gb(40, (i) => (i % 2 ? '/a' : '/b'), () => 200), line('192.0.2.1', days, '/a', 200, GOOGLEBOT)];

test('never-crawled: high over 7 days, low and explained in a short window', async () => {
  const long = await run(base(10), { urls: LIST });
  assert.deepEqual([issue(long, 'never-crawled').url, issue(long, 'never-crawled').severity], ['/c', 'high']);
  assert.equal(long.groups.find((g) => g.check === 'never-crawled').count, 1);
  const short = await run(many(40, (i) => line('192.0.2.1', 1 + (i % 3), i % 2 ? '/a' : '/b', 200, GOOGLEBOT)), { urls: LIST });
  assert.equal(issue(short, 'never-crawled').severity, 'low');
  assert.match(issue(short, 'never-crawled').detail, /proves little/);
  assert.ok(short.summary.checksSkipped.some((s) => s.includes('Stale-priority')));
});

test('never-crawled counts search bots only, and none when the log has no search bot', async () => {
  const human = await run([...base(10), line('192.0.2.9', 3, '/c', 200, CHROME), line('192.0.2.9', 3, '/c', 200, 'GPTBot/1.1')], { urls: LIST });
  assert.equal(issue(human, 'never-crawled').url, '/c');
  const none = await run(many(30, (i) => line('192.0.2.9', 1 + (i % 9), `/a`, 200, 'GPTBot/1.1')), { urls: LIST });
  assert.ok(!checks(none).includes('never-crawled'));
  assert.ok(none.summary.checksSkipped.some((s) => s.includes('no search bot')));
});

test('crawled-not-listed: orphans fetched often, not parameters or one-off hits', async () => {
  const r = await run([...base(10), ...many(4, () => line('192.0.2.1', 5, '/orphan', 200, GOOGLEBOT)), ...many(2, () => line('192.0.2.1', 5, '/rare', 200, GOOGLEBOT)),
    ...many(4, () => line('192.0.2.1', 5, '/orphan?x=1', 200, GOOGLEBOT)), ...many(4, () => line('192.0.2.1', 5, '/broken', 404, GOOGLEBOT))], { urls: LIST });
  assert.deepEqual(r.issues.filter((i) => i.check === 'crawled-not-listed').map((i) => i.url), ['/orphan']);
});

test('stale-priority: listed URLs last crawled only in the oldest 20% of the window', async () => {
  const log = [...many(10, (i) => line('192.0.2.1', 2, '/old', 200, GOOGLEBOT)), ...many(30, (i) => line('192.0.2.1', 3 + (i % 8), '/a', 200, GOOGLEBOT))];
  const r = await run(log, { urls: ['/old', '/a'] });
  assert.deepEqual(r.issues.filter((i) => i.check === 'stale-priority').map((i) => i.url), ['/old']);
  assert.ok(!checks(await run(log, { urls: ['/a'] })).includes('stale-priority'));
});

test('ai-blocked-or-failing: an answer crawler refused, not a training crawler or a healthy one', async () => {
  const ua = (name) => `Mozilla/5.0 (compatible; ${name}/1.0)`;
  const lines = (name, status) => many(10, (i) => line('192.0.2.7', 1 + i, `/p/${i}`, status(i), ua(name)));
  const bad = await run([...gb(30, (i) => `/p/${i}`), ...lines('ChatGPT-User', (i) => (i < 8 ? 403 : 200))]);
  assert.equal(issue(bad, 'ai-blocked-or-failing').url, 'ChatGPT-User');
  assert.ok(!checks(await run([...gb(30, (i) => `/p/${i}`), ...lines('GPTBot', () => 403)])).includes('ai-blocked-or-failing'));
  assert.ok(!checks(await run([...gb(30, (i) => `/p/${i}`), ...lines('ChatGPT-User', () => 200)])).includes('ai-blocked-or-failing'));
  assert.equal(bad.aiTop[0].family, 'ChatGPT-User');
  assert.equal(bad.aiTop[0].top.length, 10);
});

// ---- Verification with injected range lists ----
const RANGES = { google: ['192.0.2.0/25', '2001:db8::/32'], bing: null };
const loadRanges = async (name) => RANGES[name] ?? null;
const BING = 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)';

test('verify: verified, spoofed and unverifiable hits', async () => {
  const log = [line('192.0.2.5', 1, '/a', 200, GOOGLEBOT), line('2001:db8::1', 2, '/b', 200, SMARTPHONE), ...many(3, () => line('198.51.100.8', 3, '/c', 200, GOOGLEBOT)),
    line('198.51.100.9', 3, '/c', 200, GOOGLEBOT), line('198.51.100.7', 3, '/a', 200, BING), line('192.0.2.200', 3, '/a', 200, CHROME), line('192.0.2.9', 3, '/a', 200, 'ClaudeBot/1.0')];
  const r = await run(log, { verify: true }, { loadRanges });
  const by = Object.fromEntries(r.bots.map((b) => [b.family, b]));
  assert.deepEqual([by['Googlebot Desktop'].hits, by['Googlebot Desktop'].spoofed, by['Googlebot Desktop'].verification], [1, 4, 'verified']);
  assert.deepEqual([by['Googlebot Smartphone'].hits, by['Googlebot Smartphone'].spoofed], [1, 0]);
  assert.deepEqual([by.Bingbot.hits, by.Bingbot.verification], [1, 'user agent only']);        // the list could not be loaded
  assert.equal(by.ClaudeBot.verification, 'user agent only');
  assert.deepEqual(r.spoofed, [{ family: 'Googlebot Desktop', ip: '198.51.100.8', hits: 3 }, { family: 'Googlebot Desktop', ip: '198.51.100.9', hits: 1 }]);
  assert.match(issue(r, 'spoofed-bots').detail, /4 hits claim to be Googlebot Desktop.*198\.51\.100\.8 \(3\)/);
  assert.equal(r.summary.hits, 4);                                                           // spoofed hits are not crawl statistics
  assert.equal(r.summary.verified, true);
  assert.equal(r.summary.uniqueUrls, 2);
  const skipped = r.summary.checksSkipped.join('\n');
  assert.match(skipped, /ranges for bing/);
  assert.match(skipped, /ClaudeBot/);
});

test('verify off: user agent only, no spoof check', async () => {
  const r = await run([line('198.51.100.8', 1, '/a', 200, GOOGLEBOT)]);
  assert.equal(r.summary.verified, false);
  assert.equal(r.bots[0].hits, 1);
  assert.equal(r.spoofed.length, 0);
  assert.ok(r.summary.checksSkipped.some((s) => /user agent only/.test(s)));
});

test('verify: a loader that throws makes the family unverifiable instead of failing', async () => {
  const r = await run([line('198.51.100.8', 1, '/a', 200, GOOGLEBOT)], { verify: true }, { loadRanges: async () => { throw new Error('offline'); } });
  assert.deepEqual([r.bots[0].hits, r.bots[0].spoofed], [1, 0]);
});

// ---- End to end on a generated log ----
/** Deterministic Northwind Parcel log: documentation-range IPs, invented paths. Returns the text and what it holds. */
function generate(n, seed = 7) {
  let s = seed;
  const rnd = () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const BOTS = [[0.3, SMARTPHONE, 'real'], [0.08, GOOGLEBOT, 'real'], [0.05, GOOGLEBOT, 'fake'], [0.1, BING, 'real'], [0.06, 'Mozilla/5.0 (compatible; GPTBot/1.1)', 'real'],
    [0.03, 'Mozilla/5.0 (compatible; AhrefsBot/7.0)', 'real'], [0.38, CHROME, 'human']];
  const counts = { fake: 0, lines: 0 };
  const out = [];
  for (let i = 0; i < n; i++) {
    let x = rnd(), pickBot = BOTS.find(([w]) => (x -= w) < 0) || BOTS[6];
    const [, ua, kind] = pickBot, r = rnd();
    const path = r < 0.4 ? `/tracking/NW${Math.floor(rnd() * 400)}` : r < 0.55 ? `/rates/zone-${Math.floor(rnd() * 20)}` : r < 0.7 ? `/locations/${pick(['leeds', 'bristol', 'cardiff'])}/depot-${Math.floor(rnd() * 60)}`
      : r < 0.78 ? `/help/faq-${Math.floor(rnd() * 30)}?sort=${pick(['new', 'old'])}&color=${Math.floor(rnd() * 90)}` : r < 0.86 ? `/old/page-${Math.floor(rnd() * 50)}` : r < 0.93 ? `/assets/app.${Math.floor(rnd() * 5)}.js` : '/';
    const status = path.startsWith('/old/') ? 301 : rnd() < 0.03 ? 404 : 200;
    const ip = kind === 'fake' ? `198.51.100.${1 + Math.floor(rnd() * 5)}` : kind === 'human' ? `2001:db8::${Math.floor(rnd() * 999).toString(16)}` : `192.0.2.${1 + Math.floor(rnd() * 100)}`;
    if (kind === 'fake') counts.fake++;
    out.push(line(ip, 1 + (i % 14), path, status, ua));
  }
  counts.lines = out.length;
  return { text: out.join('\n') + '\nthis is not a log line\n', counts };
}

test('analyze end to end on a 2,000 line generated log', async () => {
  const { text, counts } = generate(2000);
  const ranges = async (name) => (name === 'google' ? ['192.0.2.0/24'] : name === 'bing' ? ['192.0.2.0/24'] : null);
  const r = await analyze({ log: text, urls: ['/tracking/NW1', '/rates/zone-1', '/locations/leeds/depot-1', '/never/here'], verify: true }, { loadRanges: ranges });
  const s = r.summary;
  assert.deepEqual([s.lines, s.parsed, s.unparsed, s.format, s.days], [2001, 2000, 1, 'combined', 13]);
  assert.deepEqual(s.unparsedSamples, ['this is not a log line']);
  assert.equal(r.bots.find((b) => b.family === 'Googlebot Desktop').spoofed, counts.fake);
  assert.equal(r.spoofed.reduce((a, x) => a + x.hits, 0), counts.fake);
  assert.ok(r.bots.every((b) => b.family !== 'Human'));
  assert.ok(Math.abs(s.botShare - 0.62) < 0.05);
  assert.ok(Math.abs(Object.values(s.crawlShare).reduce((a, b) => a + b, 0) - 1) < 1e-9);
  for (const c of ['crawl-on-redirects', 'crawl-on-parameters', 'spoofed-bots', 'never-crawled']) assert.ok(checks(r).includes(c), c);
  assert.ok(r.issues.some((i) => i.check === 'never-crawled' && i.url === '/never/here'));
  assert.deepEqual(r.parameters.map((p) => p.param).sort(), ['color', 'sort']);
  assert.ok(r.sections.some((x) => x.section === '/tracking/'));
  assert.deepEqual(r.aiTop.map((b) => b.family), ['GPTBot']);
  assert.equal(r.groups.map((g) => g.severity).join(), r.groups.map((g) => g.severity).sort((a, b) => ({ high: 0, medium: 1, low: 2 })[a] - ({ high: 0, medium: 1, low: 2 })[b]).join());
  for (const g of r.groups) assert.ok(g.examples.length <= 25 && g.count >= g.examples.length);
});

test('analyze: performance on 200,000 lines', async () => {
  const { text } = generate(200000, 11);
  const t0 = performance.now();
  const r = await analyze({ log: text, urls: ['/tracking/NW1'], verify: true }, { loadRanges: async (n) => (n === 'google' ? ['192.0.2.0/24'] : null) });
  const seconds = (performance.now() - t0) / 1000;
  console.log(`analyze 200,000 lines (${(text.length / 1e6).toFixed(1)} MB): ${seconds.toFixed(2)} s, peak RSS ${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MB`);
  assert.equal(r.summary.parsed, 200000);
  assert.ok(seconds < 30);
});

test('analyze rejects an empty log, and the route works', async () => {
  await assert.rejects(analyze({ log: '  ' }), /access log/);
  await assert.rejects(analyze({ log: 'x'.repeat(10) }), /not recognised/);
  const r = await routes['POST /api/logs/analyze']({ log: gb(3, (i) => `/p/${i}`).join('\n') });
  assert.equal(r.tool, 'logs');
});

test('a sitemap index with 150,000 entries does not overflow the stack', async () => {
  process.env.SEO_TOOLKIT_ALLOW_LOCAL = '1';
  const index = `<sitemapindex>${Array.from({ length: 150000 }, (_, i) => `<sitemap><loc>http://127.0.0.1:1/s${i}.xml</loc></sitemap>`).join('')}</sitemapindex>`;
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/xml' }); res.end(req.url === '/index.xml' ? index : '<urlset></urlset>'); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const r = await run(base(10), { sitemapUrl: `http://127.0.0.1:${server.address().port}/index.xml` });
    assert.ok(r.summary.checksSkipped.some((s) => /Only the first 10 sitemap files were read; \d+ more/.test(s)));
  } finally { server.close(); }
});

test('a sitemap and a sitemap index feed the list; a missing sitemap is reported', async () => {
  process.env.SEO_TOOLKIT_ALLOW_LOCAL = '1';
  const server = http.createServer((req, res) => {
    const xml = { '/index.xml': '<sitemapindex><sitemap><loc>http://127.0.0.1:PORT/s1.xml</loc></sitemap></sitemapindex>', '/s1.xml': '<urlset><url><loc>https://www.example.com/a</loc></url><url><loc>https://www.example.com/c?x=1&amp;y=2</loc></url></urlset>' }[req.url];
    res.writeHead(xml ? 200 : 404, { 'content-type': 'application/xml' });
    res.end(xml?.replace('PORT', server.address().port) ?? '');
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const r = await run(base(10), { sitemapUrl: `${origin}/index.xml` });
    assert.deepEqual(r.issues.filter((i) => i.check === 'never-crawled').map((i) => i.url), ['/c?x=1&y=2']);
    const missing = await run(base(10), { sitemapUrl: `${origin}/nope.xml` });
    assert.ok(missing.summary.checksSkipped.some((s) => s.includes('Could not read the sitemap')));
  } finally { server.close(); }
});
