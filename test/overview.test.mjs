import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
process.env.SEO_TOOLKIT_ALLOW_LOCAL = '1';
const { overview, digest, fallbackDocument, toMarkdown, findSitemap } = await import('../tools/overview.mjs');

const group = (severity, title, count) => ({ check: 'x', severity, title, why: `why ${title}`, fix: `fix ${title}`, count, examples: [{ url: 'https://example.com/a', detail: 'd' }] });
const result = (groups) => ({ summary: { bySeverity: {} }, groups, issues: groups.flatMap((g) => Array(g.count).fill({})) });
const fakeAudits = {
  robotsAudit: async () => result([group('medium', 'Sensitive path exposed', 2)]),
  sitemapAudit: async () => result([group('high', 'Redirect in sitemap', 3)]),
  hreflangAudit: async () => { throw new Error('boom'); },
  linksAudit: async () => result([]),
  onpageAudit: async () => result([group('high', 'Missing H1', 1), group('low', 'Thin content', 4)]),
};

test('digest keeps counts, reasons and two examples; names a failed audit', () => {
  const d = digest({ robots: result([group('high', 'T', 5)]), hreflang: { error: 'boom' } });
  assert.equal(d[0].area, 'Robots.txt');
  assert.equal(d[0].findings[0].count, 5);
  assert.equal(d[1].failed, 'boom');
});

test('fallback document orders areas by severity, then crawl order', () => {
  const doc = fallbackDocument('https://example.com', { robots: result([group('medium', 'A', 2)]), sitemap: result([group('high', 'B', 3)]), links: result([]) });
  assert.deepEqual(doc.priorities.map((p) => [p.priority, p.area]), [['High', 'XML Sitemap'], ['Medium', 'Robots.txt']]);
  assert.match(doc.headline, /5 technical SEO findings across 2 areas/);
});

test('overview uses the writer and survives one failed audit', async () => {
  let seen;
  const ask = async (req) => { seen = req; return { data: { headline: 'H', summary: ['S'], risks: ['R'], outcomes: ['O'],
    priorities: [{ priority: 'High', bucket: 'Crawling', area: 'XML Sitemap', reason: 'a|b' }],
    sections: [{ area: 'XML Sitemap', intro: 'I', problems: ['P'], impact: ['M'], solutions: ['F'] }] }, usage: { input_tokens: 1 } }; };
  const r = await overview({ site: 'https://example.com/page', sitemapUrl: 'https://example.com/s.xml' }, ask, fakeAudits);
  assert.equal(r.site, 'https://example.com');
  assert.equal(r.written, 'ai');
  assert.equal(r.audits.hreflang.error, 'boom');
  assert.match(seen.content, /Redirect in sitemap/);
  assert.match(r.markdown, /## XML Sitemap\n\nI\n\n### Problems\n- P/);
  assert.match(r.markdown, /\| High \| Crawling \| XML Sitemap \| a\/b \|/);
});

test('overview falls back to the plain document when the writer fails', async () => {
  const r = await overview({ site: 'https://example.com', sitemapUrl: 'https://example.com/s.xml' }, async () => { throw new Error('No Claude credentials found.'); }, fakeAudits);
  assert.equal(r.written, 'fallback');
  assert.match(r.writerError, /credentials/);
  assert.equal(r.document.sections.length, 3);
  assert.match(toMarkdown(r.site, r.document, '2026-01-01'), /Missing H1 \(1\)/);
});

test('overview rejects a bad site', async () => {
  await assert.rejects(overview({ site: 'not a url' }, null, fakeAudits), /full URL/);
});

test('findSitemap reads robots.txt, else falls back', async () => {
  const srv = http.createServer((q, s) => { if (q.url === '/robots.txt' && srv.withLine) s.end('User-agent: *\nSitemap: http://x.test/map.xml\n'); else { s.statusCode = 404; s.end(); } }).listen(4807, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  try {
    assert.equal(await findSitemap('http://127.0.0.1:4807'), 'http://127.0.0.1:4807/sitemap.xml');
    srv.withLine = true;
    assert.equal(await findSitemap('http://127.0.0.1:4807'), 'http://x.test/map.xml');
  } finally { srv.close(); }
});
