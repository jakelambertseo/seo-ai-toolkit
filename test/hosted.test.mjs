// The hosted (Cloudflare Worker) version: request context, the key, the fetch guard, the limits and the API wrapper.
// No test here reaches the network: globalThis.fetch is replaced by a stub.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const { newContext, runWithContext, current, cap, scoped, keyFromHeader, redact, HOSTED_LIMITS } = await import('../lib/context.mjs');
const { hostedUrlProblem, checkUrl, fetchOnce, fetchPage } = await import('../lib/fetch.mjs');
const { getClient, askJson } = await import('../lib/claude.mjs');
const { handleApi } = await import('../worker/api.mjs');
const { audit: linksAudit } = await import('../tools/links.mjs');
const { guideBlock } = await import('../tools/brand-voice.mjs');
const { z } = await import('zod');

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const hosted = (over = {}) => newContext({ hosted: true, limits: { ...HOSTED_LIMITS, ...over } });
const KEY = 'sk-ant-test-0123456789abcdef';

// ---- context -------------------------------------------------------------------------------------------------
test('cap: unchanged locally, the smaller value when hosted, and scoped() tightens it', () => {
  assert.equal(cap('pages', 500), 500);
  runWithContext(hosted(), () => {
    assert.equal(cap('pages', 500), HOSTED_LIMITS.pages);
    assert.equal(cap('pages', 3), 3);
    assert.equal(cap('nothing-like-this', 7), 7);
    scoped({ pages: 2 }, () => assert.equal(cap('pages', 500), 2));
    assert.equal(cap('pages', 500), HOSTED_LIMITS.pages);
  });
});

test('scoped() shares the counters with its parent', async () => {
  const ctx = hosted();
  await runWithContext(ctx, () => scoped({ pages: 2 }, () => { current().used.fetches += 5; }));
  assert.equal(ctx.used.fetches, 5);
});

test('keyFromHeader accepts a plain key, ignores an empty header and rejects a malformed one', () => {
  assert.equal(keyFromHeader(` ${KEY} `), KEY);
  assert.equal(keyFromHeader(undefined), '');
  assert.equal(keyFromHeader(''), '');
  for (const bad of ['short', 'has space inside-the-key', 'new\nline-in-key-xx', 'x'.repeat(301), 'ключ-ключ-ключ']) assert.equal(keyFromHeader(bad), null);
});

test('redact removes the key wherever it appears', () => {
  assert.equal(redact(`bad key ${KEY} and ${KEY}`, KEY), 'bad key [your key] and [your key]');
  assert.equal(redact('nothing here', ''), 'nothing here');
});

// ---- the address guard ---------------------------------------------------------------------------------------
test('hosted guard blocks private, loopback and link-local literals, local names and odd ports', () => {
  const blocked = ['http://127.0.0.1/', 'http://10.1.2.3/', 'http://192.168.0.5/', 'http://172.16.0.1/', 'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1/', 'http://0.0.0.0/', 'http://[::1]/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://[::ffff:127.0.0.1]/',
    'http://2130706433/', 'http://0x7f.0.0.1/', 'http://localhost/', 'http://LOCALHOST./', 'http://app.localhost/', 'http://printer.local/',
    'http://db.internal/', 'http://intranet/', 'https://example.com:22/', 'https://example.com:3000/', 'http://example.com:8081/'];
  for (const u of blocked) assert.ok(hostedUrlProblem(new URL(u)), `${u} should be blocked`);
  const allowed = ['https://example.com/', 'http://example.com/', 'https://example.com:443/x', 'http://example.com:8080/', 'https://example.com:8443/', 'https://[2606:4700::1111]/', 'http://93.184.216.34/'];
  for (const u of allowed) assert.equal(hostedUrlProblem(new URL(u)), '', `${u} should be allowed`);
});

test('hosted checkUrl refuses other schemes and never resolves a name', async () => {
  await runWithContext(hosted(), async () => {
    await assert.rejects(checkUrl('ftp://example.com/'), /Only http and https/);
    await assert.rejects(checkUrl('file:///etc/passwd'), /Only http and https/);
    await assert.rejects(checkUrl('http://127.0.0.1:80/'), /Private and local/);
    assert.equal((await checkUrl('https://example.com/a')).href, 'https://example.com/a');   // no DNS needed: this name does not have to resolve
  });
});

test('hosted: a redirect to a blocked target is reported, not followed', async () => {
  const seen = [];
  globalThis.fetch = async (u) => { seen.push(String(u)); return new Response('', { status: 302, headers: { location: 'http://169.254.169.254/latest/' } }); };
  const r = await runWithContext(hosted(), () => fetchPage('https://example.com/go'));
  assert.deepEqual(seen, ['https://example.com/go']);
  assert.equal(r.status, 0);
  assert.match(r.error, /Private and local/);
  assert.equal(r.chain.length, 2);
});

test('hosted fetch: descriptive user agent without personal details, redirect handling manual', async () => {
  let init;
  globalThis.fetch = async (u, i) => { init = i; return new Response('<html></html>', { status: 200 }); };
  await runWithContext(hosted(), () => fetchOnce('https://example.com/'));
  assert.equal(init.redirect, 'manual');
  assert.match(init.headers['user-agent'], /seo-ai-toolkit/);
  assert.doesNotMatch(init.headers['user-agent'], /@|\buser\b|jake/i);
});

// ---- the request budget --------------------------------------------------------------------------------------
test('hosted fetch budget: stops at the limit, says so, and does not call fetch again', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('ok', { status: 200 }); };
  const ctx = hosted({ fetches: 2 });
  const rs = await runWithContext(ctx, () => Promise.all([1, 2, 3, 4].map((i) => fetchOnce(`https://example.com/${i}`))));
  assert.equal(calls, 2);
  assert.equal(rs.filter((r) => r.status === 200).length, 2);
  const skipped = rs.filter((r) => r.skippedByLimit);
  assert.equal(skipped.length, 2);
  assert.match(skipped[0].error, /at most 2 URLs per run.*run it locally for more/);
  assert.equal(ctx.used.limitHit, true);
});

test('hosted fetch: a redirect hop counts as a request', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('', { status: 301, headers: { location: `https://example.com/${calls}` } }); };
  const r = await runWithContext(hosted({ fetches: 3 }), () => fetchPage('https://example.com/start'));
  assert.equal(calls, 3);
  assert.equal(r.skippedByLimit, true);
});

test('hosted fetch: the deadline stops further requests', async () => {
  globalThis.fetch = async () => new Response('ok');
  const ctx = hosted();
  ctx.deadline = Date.now() - 1;
  const r = await runWithContext(ctx, () => fetchOnce('https://example.com/'));
  assert.equal(r.skippedByLimit, true);
  assert.match(r.error, /stops a run after 25 seconds/);
});

test('hosted fetch: a big file is cut at the hosted size and the result says so', async () => {
  globalThis.fetch = async () => new Response('x'.repeat(4e6), { status: 200 });
  const ctx = hosted();
  const r = await runWithContext(ctx, () => fetchOnce('https://example.com/big.xml', { maxBytes: 50e6 }));
  assert.equal(r.body.length, 3e6);
  assert.match([...ctx.notes].join(' '), /read only up to 3 MB/);
});

test('a link check stopped by the budget leaves the link unchecked instead of calling it broken', async () => {
  const page = '<html><head><title>t</title></head><body><a href="/a">a</a><a href="/b">b</a><a href="https://other.example.org/c">c</a></body></html>';
  globalThis.fetch = async () => new Response(page, { status: 200, headers: { 'content-type': 'text/html' } });
  const result = await runWithContext(hosted({ fetches: 1 }), () => linksAudit({ urls: ['https://example.com/'] }));
  assert.equal(result.issues.filter((i) => /broken/.test(i.check)).length, 0);
  assert.ok(result.summary.linksFound >= 3);
});

// ---- the key -------------------------------------------------------------------------------------------------
test('getClient: the request key wins over the environment, hosted has no environment key and no retries', () => {
  const before = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-from-the-environment';
  try {
    assert.equal(runWithContext(newContext({ apiKey: KEY }), () => getClient().apiKey), KEY);
    const h = runWithContext(newContext({ apiKey: KEY, hosted: true }), () => getClient());
    assert.equal(h.apiKey, KEY);
    assert.equal(h.maxRetries, 0);
    assert.throws(() => runWithContext(hosted(), () => getClient()), /No Claude credentials found\. Enter your Anthropic API key/);
  } finally { if (before === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = before; }
});

test('getClient: two requests at once each use their own key', async () => {
  const pick = (key, wait) => runWithContext(newContext({ apiKey: key }), async () => { await new Promise((r) => setTimeout(r, wait)); return getClient().apiKey; });
  assert.deepEqual(await Promise.all([pick('key-one-aaaaaaaa', 20), pick('key-two-bbbbbbbb', 1)]), ['key-one-aaaaaaaa', 'key-two-bbbbbbbb']);
});

test('askJson without a key in hosted mode answers with the no-key message and makes no request', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('{}'); };
  await assert.rejects(runWithContext(hosted(), () => askJson({ system: 's', content: 'c', schema: z.object({ a: z.string() }) })), /No Claude credentials found/);
  assert.equal(calls, 0);
});

test('askJson sends the visitor key as the Anthropic key header, and an error never carries it', async () => {
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), headers: new Headers(init.headers) });
    return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `bad request for ${KEY}` } }), { status: 400, headers: { 'content-type': 'application/json' } });
  };
  const ctx = newContext({ apiKey: KEY, hosted: true });
  const err = await runWithContext(ctx, () => askJson({ system: 's', content: 'c', schema: z.object({ a: z.string() }) })).catch((e) => e);
  assert.equal(sent.length, 1);   // hosted: no retries
  assert.ok([sent[0].headers.get('x-api-key'), sent[0].headers.get('authorization')].some((h) => h?.includes(KEY)));
  assert.ok(!sent[0].url.includes(KEY));
  assert.match(err.message, /Claude rejected the request/);
  assert.ok(!err.message.includes(KEY));
});

test('a rejected key gives a plain message', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), { status: 401, headers: { 'content-type': 'application/json' } });
  const err = await runWithContext(newContext({ apiKey: KEY, hosted: true }), () => askJson({ system: 's', content: 'c', schema: z.object({ a: z.string() }) })).catch((e) => e);
  assert.match(err.message, /did not accept the API key/);
});

test('hosted AI requests are limited per run', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'no' } }), { status: 400, headers: { 'content-type': 'application/json' } });
  const ctx = newContext({ apiKey: KEY, hosted: true, limits: { ...HOSTED_LIMITS, aiCalls: 1 } });
  const ask = () => runWithContext(ctx, () => askJson({ system: 's', content: 'c', schema: z.object({ a: z.string() }) })).catch((e) => e.message);
  assert.match(await ask(), /Claude rejected/);
  assert.match(await ask(), /at most 1 AI requests per run/);
});

// ---- tools in hosted mode ------------------------------------------------------------------------------------
test('a .docx guide is refused in hosted mode with a clear message, and read normally elsewhere', async () => {
  const guide = { name: 'guide.docx', type: '', base64: Buffer.from('not a real docx').toString('base64') };
  await assert.rejects(runWithContext(hosted(), () => guideBlock(guide)), /\.docx\) guides cannot be read in the hosted version/);
  await assert.rejects(guideBlock(guide), (e) => !/hosted version/.test(e.message));   // locally mammoth runs (and rejects the bogus file itself)
  const text = await runWithContext(hosted(), () => guideBlock({ name: 'guide.txt', base64: Buffer.from('Be kind.').toString('base64') }));
  assert.match(text.text, /Be kind/);
});

// ---- the Worker API ------------------------------------------------------------------------------------------
const call = (path, { method = 'POST', body, headers = {} } = {}) => handleApi(new Request(`https://seo.example.net${path}`,
  { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }));

test('worker: robots audit on pasted text runs with no key and no network', async () => {
  globalThis.fetch = async () => { throw new Error('no network expected'); };
  const r = await call('/api/robots/audit', { body: { robotsTxt: 'User-agent: *\nDisallow: /admin/\nSitemap: /sitemap.xml\n' } });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.tool, 'robots');
  assert.ok(body.groups.length > 0);
});

test('worker: security headers, no CORS headers on the API', async () => {
  const r = await call('/api/robots/audit', { body: { robotsTxt: 'User-agent: *\nDisallow:\n' } });
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('worker: routes answer like the local server (404, 415, 400 for bad JSON, cross-site 403)', async () => {
  assert.equal((await call('/api/nope', { body: {} })).status, 404);
  assert.equal((await call('/api/robots/audit', { body: {}, headers: { 'content-type': 'text/plain' } })).status, 415);
  const bad = await handleApi(new Request('https://seo.example.net/api/robots/audit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' }));
  assert.equal(bad.status, 400);
  const cross = await call('/api/robots/audit', { body: {}, headers: { origin: 'https://evil.example.org' } });
  assert.equal(cross.status, 403);
  assert.equal((await call('/api/robots/audit', { body: { robotsTxt: 'User-agent: *\nDisallow:\n' }, headers: { origin: 'https://seo.example.net' } })).status, 200);
  assert.equal((await call('/api/robots/audit', { method: 'OPTIONS' })).status, 405);
});

test('worker: the Host header is not checked (it is for local use only)', async () => {
  const r = await handleApi(new Request('https://anything.example.workers.dev/api/robots/audit', { method: 'POST', headers: { 'content-type': 'application/json', host: 'anything.example.workers.dev' }, body: JSON.stringify({ robotsTxt: 'User-agent: *\nDisallow:\n' }) }));
  assert.equal(r.status, 200);
});

test('worker: a body over the limit gets 413', async () => {
  const r = await call('/api/robots/audit', { body: {}, headers: { 'content-length': String(HOSTED_LIMITS.bodyBytes + 1) } });
  assert.equal(r.status, 413);
  const big = await call('/api/robots/audit', { body: { robotsTxt: 'a'.repeat(HOSTED_LIMITS.bodyBytes + 10) } });
  assert.equal(big.status, 413);
});

test('worker: a malformed key header is refused without being echoed', async () => {
  const r = await call('/api/robots/audit', { body: {}, headers: { 'x-anthropic-key': 'bad key with spaces' } });
  assert.equal(r.status, 400);
  assert.ok(!(await r.text()).includes('bad key with spaces'));
});

test('worker: URL lists are cut to the hosted limit and the result says so', async () => {
  globalThis.fetch = async () => { throw new Error('no network expected'); };   // localhost names are refused before any request
  const urls = Array.from({ length: 25 }, (_, i) => `http://localhost/p${i}`);
  const r = await call('/api/onpage/audit', { body: { urls } });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.summary.pages, HOSTED_LIMITS.urls);
  assert.match(body.summary.checksSkipped.join(' '), /checks at most 20 URLs per request; 5 were not checked\. Run it locally for more/);
});

test('worker: the budget note reaches checksSkipped when a run hits the limit', async () => {
  const urls = Array.from({ length: 20 }, (_, i) => `https://example.com/p${i}`);
  // Every page redirects twice before it answers, so 20 pages need 60 requests: more than the 40 allowed.
  globalThis.fetch = async (u) => (/-b$/.test(String(u)) ? new Response('<html><head><title>x</title></head><body><h1>x</h1></body></html>', { status: 200, headers: { 'content-type': 'text/html' } })
    : new Response('', { status: 301, headers: { location: `${u}-${/-a$/.test(String(u)) ? 'b' : 'a'}`.replace('-a-b', '-b') } }));
  const r = await call('/api/hreflang/audit', { body: { urls, crawl: true } });
  const body = await r.json();
  assert.equal(r.status, 200);
  assert.match(body.summary.checksSkipped.join(' '), /at most 40 page requests and 6 AI requests per run/);
});

test('worker: an AI route with no key says what to do', async () => {
  globalThis.fetch = async () => { throw new Error('no network expected'); };
  const r = await call('/api/overview/run', { body: { site: 'http://localhost/' } });
  const body = await r.json();
  assert.equal(r.status, 200);
  assert.equal(body.written, 'fallback');
  assert.match(body.writerError, /No Claude credentials found\. Enter your Anthropic API key in the box at the top of the page\./);
  assert.ok(Array.isArray(body.audits.robots.summary?.checksSkipped) || body.audits.robots.error);
});

test('worker: a key that Claude rejects is never echoed in the answer', async () => {
  globalThis.fetch = async (u) => (String(u).includes('anthropic') ? new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `invalid ${KEY}` } }), { status: 401, headers: { 'content-type': 'application/json' } })
    : new Response('nope', { status: 500 }));
  const r = await call('/api/overview/run', { body: { site: 'http://localhost/' }, headers: { 'x-anthropic-key': KEY } });
  const text = await r.text();
  assert.equal(r.status, 200);
  assert.ok(!text.includes(KEY));
  assert.match(JSON.parse(text).writerError, /did not accept the API key/);
});

test('worker: a request key reaches the model call of its own request only', async () => {
  const keys = [];
  globalThis.fetch = async (u, init) => {
    if (String(u).includes('anthropic')) { const h = new Headers(init.headers); keys.push((h.get('x-api-key') || h.get('authorization')).replace('Bearer ', '')); return new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } }); }
    return new Response('nope', { status: 500 });
  };
  await Promise.all(['sk-ant-key-for-request-one', 'sk-ant-key-for-request-two'].map((k) =>
    call('/api/overview/run', { body: { site: 'http://localhost/' }, headers: { 'x-anthropic-key': k } })));
  assert.deepEqual(keys.sort(), ['sk-ant-key-for-request-one', 'sk-ant-key-for-request-two']);
});
