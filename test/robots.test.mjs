import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
process.env.SEO_TOOLKIT_ALLOW_LOCAL = '1';
const { parseRobots, isAllowed, audit } = await import('../tools/robots.mjs');

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/robots/${name}`, import.meta.url), 'utf8');
const allowed = (txt, ua, path) => isAllowed(parseRobots(txt), ua, path).allowed;
const checks = async (robotsTxt, extra = {}) => (await audit({ robotsTxt, ...extra })).issues.map((i) => i.check);

test('pattern matching follows the examples in Google documentation', () => {
  const cases = [
    // [rule, path, blocked?]
    ['/', '/anything/at/all', true],
    ['/fish', '/fish', true], ['/fish', '/fish.html', true], ['/fish', '/fishheads/yummy.html', true], ['/fish', '/fish.php?id=anything', true],
    ['/fish', '/Fish.asp', false], ['/fish', '/catfish', false], ['/fish', '/?id=fish', false], ['/fish', '/desert/fish', false],
    ['/fish*', '/fish.html', true], ['/fish*', '/catfish', false],
    ['/fish/', '/fish/', true], ['/fish/', '/fish/?id=anything', true], ['/fish/', '/fish', false], ['/fish/', '/fish.html', false], ['/fish/', '/Fish/Salmon.asp', false],
    ['/*.php', '/index.php', true], ['/*.php', '/folder/filename.php?parameters', true], ['/*.php', '/folder/any.php.file.html', true],
    ['/*.php', '/', false], ['/*.php', '/windows.PHP', false],
    ['/*.php$', '/filename.php', true], ['/*.php$', '/folder/filename.php', true],
    ['/*.php$', '/filename.php?parameters', false], ['/*.php$', '/filename.php/', false], ['/*.php$', '/filename.php5', false], ['/*.php$', '/windows.PHP', false],
    ['/fish*.php', '/fish.php', true], ['/fish*.php', '/fishheads/catfish.php?parameters', true], ['/fish*.php', '/Fish.PHP', false],
  ];
  for (const [rule, path, blocked] of cases) {
    assert.equal(allowed(`User-agent: *\nDisallow: ${rule}`, 'Googlebot', path), !blocked, `Disallow: ${rule} vs ${path}`);
  }
});

test('longest match wins and Allow wins a tie (Google examples)', () => {
  const cases = [
    ['Allow: /p\nDisallow: /', '/page', true],
    ['Allow: /folder\nDisallow: /folder', '/folder/page', true],
    ['Allow: /page\nDisallow: /*.htm', '/page.htm', false],
    ['Allow: /$\nDisallow: /', '/', true],
    ['Allow: /$\nDisallow: /', '/page.htm', false],
    ['Disallow: /a\nAllow: /a/b/', '/a/b/c', true],
  ];
  for (const [rules, path, ok] of cases) assert.equal(allowed(`User-agent: *\n${rules}`, 'Googlebot', path), ok, `${rules} vs ${path}`);
});

test('the most specific user-agent group applies, case-insensitively, else *', () => {
  const txt = 'User-agent: *\nDisallow: /\n\nUser-agent: googlebot\nDisallow: /private/\n\nUser-agent: Googlebot-News\nUser-agent: Bingbot\nDisallow: /news/';
  assert.equal(allowed(txt, 'Googlebot', '/page'), true);
  assert.equal(allowed(txt, 'GOOGLEBOT', '/private/x'), false);
  assert.equal(allowed(txt, 'Googlebot-Image', '/page'), true, 'falls back to the googlebot group, not *');
  assert.equal(allowed(txt, 'Bingbot', '/news/a'), false, 'two user-agent lines share one group');
  assert.equal(allowed(txt, 'Bingbot', '/page'), true);
  assert.equal(allowed(txt, 'GPTBot', '/page'), false, 'falls back to *');
  assert.equal(allowed('User-agent: *\nDisallow: /', 'AdsBot-Google', '/'), true, 'AdsBot ignores the * group');
});

test('empty Disallow allows everything; no group means allowed; rule and line are returned', () => {
  assert.equal(allowed('User-agent: *\nDisallow:', 'Googlebot', '/x'), true);
  assert.equal(allowed('', 'Googlebot', '/x'), true);
  assert.deepEqual(isAllowed(parseRobots('# c\nUser-agent: *\nDisallow: /tmp/ # note'), 'Googlebot', '/tmp/a'), { allowed: false, rule: 'Disallow: /tmp/', line: 3 });
});

test('parser records groups, sitemaps, crawl-delay, noindex and unknown directives', () => {
  const p = parseRobots('\uFEFFUser-agent: a\nUser-agent: b\nCrawl-delay: 5\nDisallow: /x\nSitemap: https://example.com/s.xml\nUser-agent: c\nNoindex: /y\nHost: example.com\nbroken');
  assert.equal(p.groups.length, 2);
  assert.deepEqual(p.groups[0].agents.map((a) => a.name), ['a', 'b']);
  assert.equal(p.sitemaps[0].line, 5);
  assert.equal(p.crawlDelays[0].value, '5');
  assert.equal(p.noindex.length, 1);
  assert.deepEqual(p.syntax.map((s) => s.kind), ['unknown-directive', 'missing-colon']);
});

// One positive and one negative robots.txt per check: [check, bad, good, options]
const OK = 'User-agent: *\nDisallow: /cart/\n\nSitemap: /sitemap.xml';
const CASES = [
  ['blocks-everything', 'User-agent: *\nDisallow: /', OK],
  ['blocks-everything', 'User-agent: Googlebot\nDisallow: /*', 'User-agent: Googlebot\nDisallow: /cart/'],
  ['important-url-blocked', 'User-agent: *\nDisallow: /pricing', OK, { importantUrls: ['https://example.com/pricing'] }],
  ['blocks-rendering-resources', 'User-agent: *\nDisallow: /*.js$', OK],
  ['blocks-rendering-resources', 'User-agent: Googlebot\nDisallow: /assets/', 'User-agent: Googlebot\nDisallow: /assets/private/'],
  ['broad-wildcard', 'User-agent: *\nDisallow: /*?', 'User-agent: *\nDisallow: /*?sessionid='],
  ['broad-wildcard', 'User-agent: *\nDisallow: /a', 'User-agent: *\nDisallow: /account/'],
  ['broad-wildcard', 'User-agent: *\nDisallow: /*.', 'User-agent: *\nDisallow: /*.pdf$'],
  ['sensitive-path-exposed', 'User-agent: *\nDisallow: /admin/', 'User-agent: *\nDisallow: /wp-admin/\nDisallow: /international/'],
  ['sensitive-path-exposed', 'User-agent: *\nDisallow: /*.sql$', OK],
  ['conflicting-rules', 'User-agent: *\nAllow: /x\nDisallow: /x', 'User-agent: *\nAllow: /x/public\nDisallow: /x/'],
  ['conflicting-rules', 'User-agent: *\nAllow: /shop/\nDisallow: /shop/*', OK],
  ['syntax', 'Disallow: /x\nUser-agent: *', OK],
  ['syntax', 'User-agent: *\nDisallow: private', OK],
  ['syntax', 'User-agent: *\nDisallow: /café', OK],
  ['syntax', 'User-agent: *\nFoo: bar', OK],
  ['syntax', 'User-agent: *\nDisallow /x', OK],
  ['syntax', 'User-agent: *\n\uFEFFDisallow: /x', OK],
  ['noindex-directive', 'User-agent: *\nNoindex: /x', OK],
  ['crawl-delay', 'User-agent: *\nCrawl-delay: 10', OK],
  ['no-sitemap', 'User-agent: *\nDisallow: /cart/', 'User-agent: *\nSitemap: /s.xml'],
  ['sitemap-relative-or-unreachable', 'User-agent: *\nSitemap: /sitemap.xml', 'User-agent: *\nDisallow: /cart/'],
  ['duplicate-groups', 'User-agent: *\nDisallow: /a/\n\nUser-agent: *\nDisallow: /b/', OK],
  ['ai-crawlers', OK, 'User-agent: *\n'],
];

test('each check fires on its bad input and stays quiet on its good input', async () => {
  for (const [check, bad, good, extra] of CASES) {
    const hit = await checks(bad, extra);
    assert.ok(hit.includes(check), `${check} should fire for: ${JSON.stringify(bad)}`);
    if (check !== 'ai-crawlers') assert.ok(!(await checks(good, extra)).includes(check), `${check} should not fire for: ${JSON.stringify(good)}`);
  }
});

test('broad-wildcard says what else the rule matches', async () => {
  const r = await audit({ robotsTxt: 'User-agent: *\nDisallow: /a' });
  const d = r.issues.find((i) => i.check === 'broad-wildcard').detail;
  assert.match(d, /\/about/);
  assert.match(d, /\/apps/);
});

test('crawler table and URL tester', async () => {
  const r = await audit({ robotsTxt: 'User-agent: *\nDisallow: /private/\nDisallow: /tmp/\n\nUser-agent: GPTBot\nDisallow: /\n\nUser-agent: ClaudeBot\nAllow: /private/ok\nDisallow: /private/',
    importantUrls: ['https://example.com/private/ok', '/tmp/x', '/'] });
  assert.equal(r.crawlers.length, 18);
  const gpt = r.crawlers.find((c) => c.name === 'GPTBot');
  assert.deepEqual([gpt.kind, gpt.group, gpt.allowed, gpt.disallowRules], ['AI training', 'gptbot', false, 1]);
  assert.equal(r.crawlers.find((c) => c.name === 'Googlebot').disallowRules, 2);
  assert.equal(r.crawlers.find((c) => c.name === 'OAI-SearchBot').group, '*');
  const [a, b, c] = r.tested;
  assert.deepEqual(a.results.ClaudeBot, { allowed: true, rule: 'Allow: /private/ok', line: 9 });
  assert.equal(a.results.Googlebot.allowed, false);
  assert.equal(b.results.GPTBot.rule, 'Disallow: /');
  assert.equal(c.results.Googlebot.allowed, true);
  assert.equal(r.issues.filter((i) => i.check === 'ai-crawlers').length, 14);
});

test('result follows the contract shape and orders groups high first', async () => {
  const r = await audit({ robotsTxt: fixture('messy.txt').replaceAll('SITEMAP_URL', 'http://127.0.0.1:1'), importantUrls: ['/pricing'] });
  assert.equal(r.tool, 'robots');
  assert.deepEqual(Object.keys(r.summary.bySeverity), ['high', 'medium', 'low']);
  assert.equal(r.summary.groups, 3);
  assert.equal(r.summary.capped, false);
  const rank = { high: 0, medium: 1, low: 2 };
  assert.deepEqual(r.groups.map((g) => rank[g.severity]), r.groups.map((g) => rank[g.severity]).sort());
  assert.ok(r.groups.every((g) => g.why && g.fix && g.count >= 1 && g.examples.length <= 25));
  for (const c of ['important-url-blocked', 'blocks-rendering-resources', 'broad-wildcard', 'sensitive-path-exposed', 'conflicting-rules', 'syntax', 'noindex-directive', 'crawl-delay', 'sitemap-relative-or-unreachable', 'duplicate-groups']) {
    assert.ok(r.groups.some((g) => g.check === c), `messy.txt should produce ${c}`);
  }
});

test('audit() fetches robots.txt from a local server', async () => {
  const server = http.createServer((req, res) => {
    const send = (code, body, type = 'text/plain') => { res.writeHead(code, { 'content-type': type }); res.end(body); };
    if (req.url === '/robots.txt') return send(200, fixture('good.txt').replace('SITEMAP_URL', `http://127.0.0.1:${server.address().port}/sitemap.xml`));
    if (req.url === '/sitemap.xml') return send(200, '<urlset/>', 'application/xml');
    send(404, 'no');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await audit({ site: `http://127.0.0.1:${server.address().port}`, importantUrls: ['/cart/', '/products/x'] });
    assert.deepEqual(r.groups.filter((g) => g.severity === 'high').map((g) => g.check), ['important-url-blocked']);
    assert.equal(r.summary.sitemaps, 1);
    assert.ok(!r.groups.some((g) => g.check === 'sitemap-relative-or-unreachable' || g.check === 'no-sitemap'));
    assert.equal(r.tested[0].results.Googlebot.allowed, false);
    assert.equal(r.tested[1].results.GPTBot.allowed, false);
    assert.equal(r.crawlers.find((c) => c.name === 'ClaudeBot').allowed, true);
  } finally { server.close(); }
});

test('audit() reports fetch problems', async () => {
  const modes = { '503': [503, 'down', 'text/plain'], '404': [404, 'no', 'text/plain'], html: [200, fixture('page.html'), 'text/html'],
    big: [200, 'User-agent: *\n' + '# x\n'.repeat(130000), 'text/plain'] };
  let mode;
  const server = http.createServer((req, res) => {
    if (mode === 'redirect' && req.headers.host.startsWith('127.')) { res.writeHead(301, { location: `http://localhost:${server.address().port}/other.txt` }); return res.end(); }
    const [code, body, type] = modes[mode] || [200, 'User-agent: *', 'text/plain'];
    res.writeHead(code, { 'content-type': type }); res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const run = (m) => { mode = m; return audit({ site: `http://127.0.0.1:${server.address().port}` }); };
  try {
    const down = await run('503');
    assert.equal(down.groups[0].check, 'fetch-error');
    assert.equal(down.groups[0].severity, 'high');
    assert.match(down.issues[0].detail, /whole site as blocked/);
    assert.equal(down.crawlers.length, 0);
    assert.equal(down.summary.checksSkipped.length, 1);
    const missing = await run('404');
    assert.deepEqual(missing.groups.map((g) => g.check).sort(), ['ai-crawlers', 'no-sitemap', 'robots-missing']);
    assert.equal(missing.groups.find((g) => g.check === 'robots-missing').severity, 'low');
    assert.match((await run('html')).issues[0].detail, /HTML/);
    assert.match((await run('big')).issues[0].detail, /500 KiB/);
    assert.match((await run('redirect')).issues[0].detail, /another host/);
  } finally { server.close(); }
});

test('audit() needs a site or text', async () => {
  await assert.rejects(audit({}), /site URL/);
});
