// The hosted API: same /api routes as server.mjs, same tools/*.mjs route tables.
// Kept apart from index.mjs so tests can import handleApi (a Worker module should export only its default handler).
// Differences from server.mjs: no Host check, hosted limits on every run, the visitor's own Anthropic key, no secrets.
import { newContext, runWithContext, keyFromHeader, redact } from '../lib/context.mjs';

// Literal paths so the bundler finds every tool. Each loads on its own: one broken tool must not take the others down.
const TOOLS = {
  'brand-voice': () => import('../tools/brand-voice.mjs'),
  hreflang: () => import('../tools/hreflang.mjs'),
  links: () => import('../tools/links.mjs'),
  'locale-content': () => import('../tools/locale-content.mjs'),
  locations: () => import('../tools/locations.mjs'),
  logs: () => import('../tools/logs.mjs'),
  migration: () => import('../tools/migration.mjs'),
  onpage: () => import('../tools/onpage.mjs'),
  overview: () => import('../tools/overview.mjs'),
  robots: () => import('../tools/robots.mjs'),
  sitemap: () => import('../tools/sitemap.mjs'),
};

let table;   // Promise of { routes, failed }, built once per isolate

function loadRoutes() {
  return (table ??= (async () => {
    const routes = {}, failed = {};
    await Promise.all(Object.entries(TOOLS).map(async ([name, load]) => {
      try { Object.assign(routes, (await load()).routes); } catch (e) { failed[name] = e.message; }
    }));
    return { routes, failed };
  })());
}

const SECURITY = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  // No access-control-* headers: other sites' pages cannot read these answers.
};

function reply(code, body) {
  return new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json; charset=utf-8', ...SECURITY } });
}

const fail = (status, message) => Object.assign(new Error(message), { status });

/** Read the JSON body, refusing more than the limit without buffering the rest. */
async function readJson(request, max) {
  if (Number(request.headers.get('content-length')) > max) throw fail(413, `The upload is too large (${max / 1e6} MB limit in the hosted version).`);
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > max) throw fail(413, `The upload is too large (${max / 1e6} MB limit in the hosted version).`);
    chunks.push(chunk);
  }
  if (!size) return {};
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.length; }
  try { return JSON.parse(new TextDecoder().decode(all)); } catch { throw fail(400, 'The request body is not valid JSON.'); }
}

/** Cut a URL list (array, or text with one URL a line) to `max` entries. Returns [list, number left out]. */
function cutList(value, max) {
  const items = Array.isArray(value) ? value : String(value ?? '').split(/\r?\n/).filter((s) => s.trim());
  if (items.length <= max) return [value, 0];
  const kept = items.slice(0, max);
  return [Array.isArray(value) ? kept : kept.join('\n'), items.length - max];
}

/** The hosted cap on URLs per request. The log analyzer's `urls` is a list to compare with, not to fetch, so it is left alone. */
function clampBody(body, path, ctx) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  const max = ctx.limits.urls, out = { ...body };
  for (const field of path === '/api/logs/analyze' ? ['importantUrls'] : ['urls', 'importantUrls']) {
    if (out[field] == null || out[field] === '') continue;
    const [list, left] = cutList(out[field], max);
    out[field] = list;
    if (left) ctx.notes.add(`The hosted version checks at most ${max} URLs per request; ${left} were not checked. Run it locally for more.`);
  }
  return out;
}

/** Put what the limits cut into the result's checksSkipped, where every page already shows it. */
function addNotes(result, ctx) {
  const notes = [...ctx.notes];
  if (ctx.used.limitHit) notes.push(`The hosted version makes at most ${ctx.limits.fetches} page requests and ${ctx.limits.aiCalls} AI requests per run, and stops after ${ctx.limits.seconds} seconds; some checks were not made. Run it locally for more.`);
  if (!notes.length || !result || typeof result !== 'object') return result;
  const summaries = [result.summary, ...Object.values(result.audits ?? {}).map((a) => a?.summary)].filter((s) => s && typeof s === 'object');
  for (const s of summaries) s.checksSkipped = [...new Set([...(Array.isArray(s.checksSkipped) ? s.checksSkipped : []), ...notes])];
  if (!result.summary || result.audits) result.checksSkipped = notes;
  return result;
}

/** Run one API request. Exported so tests can call it without a network. */
export async function handleApi(request) {
  const url = new URL(request.url);
  const origin = request.headers.get('origin');
  // The API answers only pages of its own site. (No CORS headers either, so a browser would refuse to show the answer anyway.)
  if (origin && origin !== 'null' && new URL(origin).host !== url.host) return reply(403, { error: 'Cross-site requests are not allowed.' });
  const { routes, failed } = await loadRoutes();
  const handler = routes[`${request.method} ${url.pathname}`];
  if (!handler) {
    const tool = url.pathname.split('/')[2];
    if (failed[tool]) return reply(503, { error: `The ${tool} tool is not available in the hosted version: ${failed[tool]}` });
    return reply(request.method === 'GET' || request.method === 'POST' ? 404 : 405, { error: request.method === 'GET' || request.method === 'POST' ? 'Not found.' : 'Method not allowed.' });
  }
  let apiKey = '';
  try {
    apiKey = keyFromHeader(request.headers.get('x-anthropic-key'));
    if (apiKey === null) { apiKey = ''; return reply(400, { error: 'The Anthropic API key you entered does not look valid. Check it and enter it again.' }); }
    // JSON only, as in server.mjs: a form on another site cannot send this content type without a CORS preflight.
    if (request.method !== 'GET' && !String(request.headers.get('content-type')).startsWith('application/json')) return reply(415, { error: 'Send JSON.' });
    const ctx = newContext({ apiKey, hosted: true });
    const raw = request.method === 'GET' ? Object.fromEntries(url.searchParams) : await readJson(request, ctx.limits.bodyBytes);
    const body = clampBody(raw, url.pathname, ctx);
    let timer;
    const stop = new Promise((_, reject) => { timer = setTimeout(() => reject(fail(504, `The run took longer than ${ctx.limits.seconds + 5} seconds. Give it fewer URLs, or run the toolkit locally.`)), (ctx.limits.seconds + 5) * 1000); });
    try {
      const result = await Promise.race([runWithContext(ctx, () => handler(body)), stop]);
      return new Response(redact(JSON.stringify(addNotes(result, ctx)), apiKey), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', ...SECURITY } });
    } finally { clearTimeout(timer); }
  } catch (e) {
    return reply(e.status || 500, { error: redact(e?.message || 'Something went wrong.', apiKey) });
  }
}
