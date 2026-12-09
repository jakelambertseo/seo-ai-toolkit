// Fetching web pages for the tools. One place for the timeout, the size cap and the address checks.
import dns from 'node:dns/promises';
import net from 'node:net';

const UA = 'Mozilla/5.0 (compatible; seo-ai-toolkit/1.0)';
const MAX_BYTES = 3e6;

function isPrivate(ip) {
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || /^fe[89a-f]/.test(v) || v.startsWith('::ffff:');
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

/** Throws unless `raw` is a public http(s) URL. Returns the URL object. */
export async function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { throw new Error(`Not a valid URL: ${raw}`); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`Only http and https URLs are allowed: ${raw}`);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map((r) => r.address);
  if (!ips.length) throw new Error(`The host does not resolve: ${u.hostname}`);
  // Tests set SEO_TOOLKIT_ALLOW_LOCAL=1 to read fixtures from a local server.
  if (process.env.SEO_TOOLKIT_ALLOW_LOCAL !== '1' && ips.some(isPrivate)) throw new Error(`Private and local addresses are not allowed: ${u.hostname}`);
  return u;
}

/**
 * GET one URL without following redirects.
 * Returns { url, status, location, headers, body } or { url, status: 0, error } on a network failure.
 * `location` is the absolute redirect target for a 3xx, else ''. `body` is text, capped at `maxBytes` (default 3 MB).
 */
export async function fetchOnce(raw, { timeout = 15000, method = 'GET', maxBytes = MAX_BYTES } = {}) {
  let u;
  try { u = await checkUrl(raw); } catch (e) { return { url: String(raw), status: 0, error: e.message, location: '', headers: {}, body: '' }; }
  try {
    const r = await fetch(u, { method, redirect: 'manual', signal: AbortSignal.timeout(timeout),
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } });
    const headers = Object.fromEntries(r.headers);
    const loc = r.status >= 300 && r.status < 400 && headers.location ? new URL(headers.location, u).href : '';
    let body = '';
    if (method === 'GET' && !loc) {
      // Read the stream and stop at the cap, so a huge response cannot fill memory.
      const chunks = [];
      let size = 0;
      for await (const chunk of r.body ?? []) { chunks.push(chunk); size += chunk.length; if (size >= maxBytes) break; }
      body = Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
    }
    return { url: u.href, status: r.status, location: loc, headers, body };
  } catch (e) {
    return { url: u.href, status: 0, error: e.name === 'TimeoutError' ? 'Timed out.' : (e.cause?.code || e.message), location: '', headers: {}, body: '' };
  }
}

/**
 * GET a URL and follow up to 5 redirects (each hop is address-checked).
 * Returns { url, finalUrl, status, chain: [{url, status}], headers, body, error? }.
 */
export async function fetchPage(raw, opts = {}) {
  const chain = [];
  let next = String(raw);
  for (let hop = 0; hop < 6; hop++) {
    const r = await fetchOnce(next, opts);
    chain.push({ url: r.url, status: r.status });
    if (!r.location) return { url: String(raw), finalUrl: r.url, status: r.status, chain, headers: r.headers, body: r.body, error: r.error };
    next = r.location;
  }
  return { url: String(raw), finalUrl: next, status: 0, chain, headers: {}, body: '', error: 'Too many redirects.' };
}

/** Run `fn` over `items` with at most `limit` running at once. Keeps the input order. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const at = i++; out[at] = await fn(items[at], at); }
  }));
  return out;
}
