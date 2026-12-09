// Bot Log Analyzer: which bots crawl a site, what they waste crawl budget on, and which listed pages they never reach.
import net from 'node:net';
import { fetchOnce, fetchPage } from '../lib/fetch.mjs';
import { decodeEntities } from '../lib/html.mjs';
import { cap } from '../lib/context.mjs';

const MAX_ISSUES = 5000, MAX_LISTED = 200000, MAX_SITEMAPS = 10, MAX_UA = 512;
const MIN_HITS = 20;                  // below this a bot's shares rest on too small a sample to call waste
const MIN_AI_HITS = 5, OFTEN = 3, SHORT_WINDOW_DAYS = 7;
const SHARE = { redirect: 0.05, e4xx: 0.05, e5xx: 0.01, param: 0.1, nonHtml: 0.4, dup: 0.02, blocked: 0.5 };
const ASSET_BOTS = new Set(['Googlebot-Image', 'Googlebot-Video']);   // these only ever fetch assets

const CHECKS = {
  'crawl-on-redirects': ['medium', 'Crawl spent on redirects', 'A redirect hit is a fetch that returns no page, and it delays the pages that matter.', 'Link to final URLs internally and in the sitemap so bots stop requesting the old ones.'],
  'crawl-on-errors': ['high', 'Crawl spent on 4xx errors', 'Bots keep re-requesting URLs that return errors, and each request is crawl budget that finds nothing.', 'Remove links and sitemap entries that point at dead URLs; return 410 for pages gone for good.'],
  'crawl-on-server-errors': ['high', 'Crawl hitting 5xx errors', 'Googlebot slows its crawl rate when a site returns server errors, which delays indexing everywhere.', 'Find what the failing URLs share (timeouts, one template, one backend) and fix the cause.'],
  'crawl-on-parameters': ['medium', 'Crawl spent on parameter URLs', 'Facet, sort, session and tracking parameters create near-endless URLs that duplicate real pages.', 'Block or canonicalise the parameters named here, and stop linking to them internally.'],
  'crawl-on-non-html': ['low', 'Crawl spent on non-HTML files', 'Files take crawl requests that pages could use. Scripts and styles are normal, because bots need them to render.', 'Check that the images and files crawled are worth crawling; block the rest in robots.txt.'],
  'duplicate-url-variants': ['medium', 'Same page crawled under several URLs', 'Slash, case and index.html variants split crawl and ranking signals across copies of one page.', 'Pick one form, redirect the others to it and link only to that form.'],
  'crawl-concentration': ['low', 'Crawl concentration', 'Information only: when a few URLs take most of the crawl, the rest are visited rarely.', 'Compare the most-crawled URLs with the pages that earn revenue, and strengthen links to the neglected ones.'],
  'never-crawled': ['high', 'Listed URLs never crawled', 'A URL no search bot fetches cannot be indexed, however good the page is.', 'Link to these URLs from crawled pages, and check robots.txt and noindex rules on them.'],
  'crawled-not-listed': ['medium', 'Crawled often but not listed', 'Search bots keep fetching these pages, so they are orphans or missing from the sitemap.', 'Add the ones that should rank to the sitemap; redirect or block the rest.'],
  'stale-priority': ['low', 'Listed URLs crawled only early in the window', 'A page last seen long ago may be losing freshness in the index.', 'Improve internal links to these pages and keep their sitemap lastmod honest.'],
  'ai-blocked-or-failing': ['medium', 'AI answer crawlers blocked or failing', 'These crawlers fetch the pages that AI answers cite. Mostly refused requests mean the site drops out of those answers.', 'Check the firewall, CDN bot rules and rate limits for these user agents if the blocking is not on purpose.'],
  'spoofed-bots': ['medium', 'Fake search bots', 'Requests claim to be a search bot but come from outside its published IP ranges, so they distort crawl statistics.', 'Block them at the firewall by reverse DNS or published ranges; ignore them when reading crawl data.'],
};

// ---- Parsing ---------------------------------------------------------------------------------------------------
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const COMBINED = /^(\S+) \S+ \S+ \[([^\]]+)\] "((?:[^"\\]|\\.)*)" (\d{3}) (\S+)(?: "((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)")?/;
const REQUEST = /^([A-Z]+) (\S+)(?: HTTP\/[\d.]+)?$/;
const ALB = /^(?:https?|h2|grpcs?|wss?) \d{4}-\d\d-\d\dT/;
const unquote = (s) => (s || '').replace(/\\(["\\])/g, '$1');
const dash = (s) => (s === '-' ? '' : s || '');
const target = (t) => t.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '') || '/';     // drop scheme and host of an absolute URL
const getOr = (map, key, make) => map.get(key) ?? map.set(key, make()).get(key);

/** CLF time, epoch seconds or milliseconds, or any ISO string, as a Date. Null when it is none of these. */
function parseTime(v) {
  let d;
  if (typeof v === 'number' || /^\d+(\.\d+)?$/.test(v)) d = new Date(Number(v) < 1e11 ? Number(v) * 1000 : Number(v));
  else {
    const m = /^(\d+)\/(\w{3})\/(\d{4}):(\d+):(\d+):(\d+) ([+-])(\d\d)(\d\d)$/.exec(v);
    d = m ? new Date(Date.UTC(+m[3], MONTHS[m[2].toLowerCase()], +m[1], +m[4], +m[5], +m[6]) - (m[7] === '-' ? -1 : 1) * (m[8] * 60 + +m[9]) * 6e4) : new Date(v);
  }
  return isNaN(d) ? null : d;
}

/** The record every format ends in, or null when a field the analysis needs is missing or invalid. */
function record({ ip, time, method, path, status, bytes, ua, referer }) {
  const t = parseTime(time), code = Number(status);
  if (!ip || !t || !Number.isInteger(code) || code < 100 || code > 599 || !path?.startsWith('/')) return null;
  return { ip: String(ip), time: t, method: method || '', path, status: code, bytes: Number(bytes) || 0, ua: ua || '', referer: referer || '' };
}

function parseCombined(line) {
  const m = COMBINED.exec(line), req = m && REQUEST.exec(unquote(m[3]));
  return req && record({ ip: m[1], time: m[2], method: req[1], path: target(req[2]), status: m[4], bytes: m[5], ua: dash(unquote(m[7])), referer: dash(unquote(m[6])) });
}

// IIS W3C and CloudFront share one layout: a #Fields header names the columns; CloudFront separates with tabs and URL-encodes.
function parseW3c(line, { fields }) {
  const p = line.split(line.includes('\t') ? '\t' : ' ');
  if (!fields || p.length !== fields.length) return null;
  const get = (name) => dash(p[fields.indexOf(name)]);
  const decode = (s) => { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; } };
  const query = get('cs-uri-query');
  return record({ ip: get('c-ip'), time: `${get('date')}T${get('time')}Z`, method: get('cs-method'), path: get('cs-uri-stem') + (query ? `?${query}` : ''),
    status: get('sc-status'), bytes: get('sc-bytes'), ua: decode(get('cs(user-agent)')), referer: decode(get('cs(referer)')) });
}

function parseAlb(line) {
  const t = [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
  const req = t.length >= 14 && REQUEST.exec(t[12]);
  return req && record({ ip: t[3].replace(/:\d+$/, ''), time: t[1], method: req[1], path: target(req[2]), status: t[8], bytes: t[11], ua: dash(t[13]) });
}

const pick = (o, keys) => keys.map((k) => o[k]).find((v) => v != null && v !== '') ?? '';
function parseJson(line) {
  let o;
  try { o = JSON.parse(line); } catch { return null; }
  if (!o || typeof o !== 'object') return null;
  let method = String(pick(o, ['method', 'request_method'])), path = String(pick(o, ['path', 'uri', 'request_uri', 'url', 'request']));
  const req = REQUEST.exec(path);                                   // "request" is often the whole "GET /x HTTP/1.1"
  if (req) { method ||= req[1]; path = req[2]; }
  return record({ ip: pick(o, ['ip', 'remote_addr', 'client_ip']), time: pick(o, ['time', 'timestamp', '@timestamp', 'time_local']), method, path: path && target(path),   // no path field: not a hit on "/"
    status: pick(o, ['status', 'status_code']), bytes: pick(o, ['bytes', 'size', 'body_bytes_sent', 'bytes_sent']),
    ua: dash(String(pick(o, ['user_agent', 'ua', 'http_user_agent']))), referer: dash(String(pick(o, ['referer', 'http_referer', 'referrer']))) });
}

const PARSERS = { combined: parseCombined, w3c: parseW3c, cloudfront: parseW3c, alb: parseAlb, json: parseJson };

/** One log line as { ip, time, method, path, status, bytes, ua, referer }, or null. `format` is what detectFormat returns (or a name). */
export function parseLine(line, format) {
  const f = typeof format === 'string' ? { name: format } : format;
  return PARSERS[f.name](line, f);
}

/** The format of a log from its first lines: { name, fields? }, or null. The name that reads the most lines wins. */
export function detectFormat(lines) {
  const header = lines.find((l) => /^#Fields:/i.test(l));
  if (header) {
    const fields = header.slice(8).trim().split(/\s+/).map((s) => s.toLowerCase());
    return { name: fields.includes('x-edge-location') ? 'cloudfront' : 'w3c', fields };
  }
  const [name, n] = ['combined', 'json', 'alb'].map((k) => [k, lines.filter((l) => parseLine(l, k)).length]).sort((a, b) => b[1] - a[1])[0];
  return n ? { name } : null;
}

function* eachLine(text) {
  for (let i = 0; i < text.length;) {
    const j = text.indexOf('\n', i), end = j < 0 ? text.length : j, line = text.slice(i, end).trim();
    if (line) yield line;
    i = end + 1;
  }
}

/** One pass over the text: calls each(record) for every line that parses and counts the rest. Keeps no array of lines. */
export function readLog(text, each) {
  const head = [];
  for (const l of eachLine(text)) if (head.push(l) === 50) break;
  let format = detectFormat(head);
  if (!format) throw new Error('The log format was not recognised. Supported: Apache or nginx combined and common, IIS or CloudFront W3C, AWS ALB, and JSON lines.');
  const out = { format: format.name, lines: 0, parsed: 0, unparsed: 0, samples: [] };
  for (const l of eachLine(text)) {
    if (l[0] === '#') {
      if (/^#Fields:/i.test(l)) format = detectFormat([l]);
      continue;
    }
    out.lines++;
    const r = parseLine(l, format);
    if (r) { out.parsed++; each(r); } else { out.unparsed++; if (out.samples.length < 3) out.samples.push(l.slice(0, 200)); }
  }
  return out;
}

// ---- Bots ------------------------------------------------------------------------------------------------------
// [pattern, family, category, IP-range source]. The first match wins, so specific tokens come before general ones.
const BOTS = [
  [/Googlebot-Image/i, 'Googlebot-Image', 'search', 'google'], [/Googlebot-Video/i, 'Googlebot-Video', 'search', 'google'],
  [/Googlebot-News/i, 'Googlebot-News', 'search', 'google'], [/AdsBot-Google/i, 'AdsBot-Google', 'search', 'google'],
  [/Storebot-Google/i, 'Storebot-Google', 'search', 'google'], [/Google-InspectionTool/i, 'Google-InspectionTool', 'search', 'google'],
  [/(?:Android|Mobile)[^]*Googlebot\//i, 'Googlebot Smartphone', 'search', 'google'], [/Googlebot\//i, 'Googlebot Desktop', 'search', 'google'],
  [/GoogleOther/i, 'GoogleOther', 'other-bot', 'google'], [/Google-CloudVertexBot/i, 'Google-CloudVertexBot', 'other-bot'],
  [/bingbot/i, 'Bingbot', 'search', 'bing'], [/YandexBot/i, 'YandexBot', 'search'], [/Baiduspider/i, 'Baiduspider', 'search'],
  [/DuckDuckBot/i, 'DuckDuckBot', 'search'], [/Applebot\//i, 'Applebot', 'search'],
  [/PetalBot/i, 'PetalBot', 'search'], [/SeznamBot/i, 'SeznamBot', 'search'], [/Sogou/i, 'Sogou', 'search'], [/YisouSpider/i, 'YisouSpider', 'search'],
  [/GPTBot/i, 'GPTBot', 'ai-training', 'gptbot'], [/ClaudeBot/i, 'ClaudeBot', 'ai-training'], [/CCBot/i, 'CCBot', 'ai-training'],
  [/Bytespider/i, 'Bytespider', 'ai-training'], [/Amazonbot/i, 'Amazonbot', 'ai-training'], [/meta-externalagent/i, 'meta-externalagent', 'ai-training'],
  [/Diffbot/i, 'Diffbot', 'ai-training'], [/anthropic-ai/i, 'anthropic-ai', 'ai-training'], [/cohere-training-data-crawler/i, 'cohere-training-data-crawler', 'ai-training'],
  [/cohere-ai/i, 'cohere-ai', 'ai-training'], [/ImagesiftBot/i, 'ImagesiftBot', 'ai-training'], [/Timpibot/i, 'Timpibot', 'ai-training'],
  [/Omgili/i, 'Omgilibot', 'ai-training'], [/AI2Bot/i, 'AI2Bot', 'ai-training'], [/Kangaroo Bot/i, 'Kangaroo Bot', 'ai-training'], [/PanguBot/i, 'PanguBot', 'ai-training'],
  [/facebookexternalhit/i, 'facebookexternalhit', 'other-bot'], [/FacebookBot/i, 'FacebookBot', 'other-bot'], [/Twitterbot/i, 'Twitterbot', 'other-bot'],
  [/LinkedInBot/i, 'LinkedInBot', 'other-bot'], [/Slackbot/i, 'Slackbot', 'other-bot'],
  [/OAI-SearchBot/i, 'OAI-SearchBot', 'ai-answer', 'oai-searchbot'], [/ChatGPT-User/i, 'ChatGPT-User', 'ai-answer', 'chatgpt-user'],
  [/Claude-SearchBot/i, 'Claude-SearchBot', 'ai-answer'], [/Claude-User/i, 'Claude-User', 'ai-answer'],
  [/PerplexityBot/i, 'PerplexityBot', 'ai-answer', 'perplexity'], [/Perplexity-User/i, 'Perplexity-User', 'ai-answer'],
  [/DuckAssistBot/i, 'DuckAssistBot', 'ai-answer'], [/MistralAI-User/i, 'MistralAI-User', 'ai-answer'],
  [/AhrefsBot/i, 'AhrefsBot', 'seo-tools'], [/SemrushBot/i, 'SemrushBot', 'seo-tools'], [/MJ12bot/i, 'MJ12bot', 'seo-tools'],
  [/DotBot/i, 'DotBot', 'seo-tools'], [/Screaming Frog/i, 'Screaming Frog', 'seo-tools'],
];
const HTTP_CLIENT = /curl|wget|python-requests|python-urllib|aiohttp|go-http-client|okhttp|libwww-perl|java\/|apache-httpclient|node-fetch|axios|httpx/i;
const HUMAN = { family: 'Human', category: 'human' };

/** { family, category, operator? } from a user agent. Anything that is not a known bot, a bot-like token or an HTTP client is human. */
export function classifyBot(ua = '') {
  ua = String(ua).slice(0, MAX_UA);   // the patterns below are not linear on a very long agent
  for (const [re, family, category, operator] of BOTS) if (re.test(ua)) return { family, category, operator };
  const name = ua.match(/[\w.-]*(?:bot|crawler|spider)\b/i)?.[0] || ua.match(HTTP_CLIENT)?.[0];
  if (name) return { family: name, category: 'other-bot' };
  return ua && ua !== '-' ? HUMAN : { family: '(no user agent)', category: 'other-bot' };
}

// ---- Verification ----------------------------------------------------------------------------------------------
const GOOGLE = 'https://developers.google.com/static/search/apis/ipranges/';
const SOURCES = {
  google: [`${GOOGLE}googlebot.json`, `${GOOGLE}special-crawlers.json`, `${GOOGLE}user-triggered-fetchers.json`],
  bing: ['https://www.bing.com/toolbox/bingbot.json'],
  gptbot: ['https://openai.com/gptbot.json'], 'oai-searchbot': ['https://openai.com/searchbot.json'], 'chatgpt-user': ['https://openai.com/chatgpt-user.json'],
  perplexity: ['https://www.perplexity.com/perplexitybot.json'],
};

/** An address as { v: 4 | 6, n: BigInt }. IPv4-mapped IPv6 addresses count as IPv4. Null when it is not an address. */
function parseIp(ip) {
  if (net.isIPv4(ip)) return { v: 4, n: ip.split('.').reduce((a, o) => (a << 8n) | BigInt(o), 0n) };
  if (!net.isIPv6(ip)) return null;
  let s = ip.split('%')[0];
  const v4 = s.match(/\d+\.\d+\.\d+\.\d+$/);
  if (v4) { const [a, b, c, d] = v4[0].split('.').map(Number); s = `${s.slice(0, -v4[0].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`; }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  const n = groups.reduce((a, g) => (a << 16n) | BigInt(`0x${g}`), 0n);
  return n >> 32n === 0xffffn ? { v: 4, n: n & 0xffffffffn } : { v: 6, n };
}

function parseCidr(cidr) {
  const [addr, len] = String(cidr).split('/'), a = parseIp(addr), bits = a?.v === 4 ? 32 : 128;
  const prefix = len === undefined ? bits : Number(len);
  if (!a || !Number.isInteger(prefix) || prefix < 0 || prefix > bits) return null;
  const shift = BigInt(bits - prefix);
  return { v: a.v, shift, net: a.n >> shift };
}

const within = (a, r) => a.v === r.v && a.n >> r.shift === r.net;

/** True when `ip` lies inside `cidr` (IPv4 or IPv6; a bare address means /32 or /128). */
export function inCidr(ip, cidr) {
  const a = parseIp(ip), r = parseCidr(cidr);
  return !!(a && r && within(a, r));
}

/** The CIDR strings of an operator's published range files, or null when any file cannot be read. */
async function fetchRanges(name, urls) {
  const cidrs = [];
  for (const url of urls) {
    const r = await fetchPage(url, { maxBytes: 2e6 });   // the operators move these files; follow the redirect
    try { if (r.status !== 200) return null; cidrs.push(...JSON.parse(r.body).prefixes.map((p) => p.ipv4Prefix || p.ipv6Prefix).filter(Boolean)); } catch { return null; }
  }
  return cidrs;
}

/** Map of source name to compiled ranges, or null when the ranges could not be loaded. `loadRanges(name, urls)` is injectable. */
async function loadAllRanges(loadRanges) {
  return new Map(await Promise.all(Object.entries(SOURCES).map(async ([name, urls]) => {
    const list = (await Promise.resolve().then(() => loadRanges(name, urls)).catch(() => null))?.map(parseCidr).filter(Boolean);
    return [name, list?.length ? list : null];
  })));
}

/** (source, ip) to 'verified' | 'spoofed' | 'unverifiable'. A source with no loaded list cannot verify. */
function makeVerifier(ranges) {
  const cache = new Map();
  return (source, ip) => {
    const list = ranges?.get(source);
    if (!list) return 'unverifiable';
    return getOr(cache, `${source} ${ip}`, () => { const a = parseIp(ip); return a && list.some((r) => within(a, r)) ? 'verified' : 'spoofed'; });
  };
}

// ---- Crawl data ------------------------------------------------------------------------------------------------
const newUrl = () => ({ hits: 0, c: [0, 0, 0, 0, 0, 0], nm: 0, last: 0 });      // c[2] is the 2xx count, nm the 304s inside c[3]
const newFamily = (bot) => ({ ...bot, hits: 0, spoofed: 0, bytes: 0, first: Infinity, last: -Infinity, c: [0, 0, 0, 0, 0, 0], blocked: 0, urls: new Map() });

function tally(urls, path, status, t) {
  const u = getOr(urls, path, newUrl);
  u.hits++; u.c[(status / 100) | 0]++;
  if (status === 304) u.nm++;
  if (t > u.last) u.last = t;
}

/** One map of URL stats from several, with `key` choosing the URL form. */
function merge(maps, key = (p) => p) {
  const out = new Map();
  for (const map of maps) for (const [p, u] of map) {
    const m = getOr(out, key(p), newUrl);
    m.hits += u.hits; m.nm += u.nm; m.last = Math.max(m.last, u.last);
    u.c.forEach((n, i) => { m.c[i] += n; });
  }
  return out;
}

const norm = (u) => { try { const x = new URL(u, 'http://x'); return x.pathname + x.search; } catch { return ''; } };
const fmt = (n) => n.toLocaleString('en-US');
const pct = (x, n) => `${((100 * x) / n).toFixed(1)}%`;
const day = (t) => new Date(t).toISOString().slice(0, 10);
const mix = (c) => ({ '2xx': c[2], '3xx': c[3], '4xx': c[4], '5xx': c[5] });

const ASSET_KINDS = [['scripts and styles', 'js|mjs|css|map'], ['fonts', 'woff2?|ttf|otf|eot'], ['images', 'png|jpe?g|gif|webp|avif|svg|ico|bmp'],
  ['other files', 'json|xml|txt|pdf|zip|gz|csv|mp4|webm|mp3']].map(([k, ext]) => [k, new RegExp(`\\.(?:${ext})$`, 'i')]);
const assetKind = (path) => ASSET_KINDS.find(([, re]) => re.test(path.split('?')[0]))?.[0] ?? '';

const PARAM_KINDS = [['session', /^(sid|sessionid|session_id|session|phpsessid|jsessionid|token)$/], ['tracking', /^(utm_|gclid|fbclid|msclkid|dclid|ref$|referrer|cid$|mc_|campaign)/],
  ['sorting', /^(sort|order|orderby|dir|direction|view|display)/], ['paging', /^(page|p|offset|start)$/],
  ['facet', /^(color|colour|size|brand|filter|price|category|cat|type|material|rating|f_|facet|q_)/]];
const paramKind = (name) => PARAM_KINDS.find(([, re]) => re.test(name))?.[0] ?? 'other';

/** Hits on URLs with a query string, and per parameter name: hits and distinct URLs, most-hit first. */
function paramStats(urls) {
  const by = new Map();
  let hits = 0;
  for (const [p, u] of urls) {
    const q = p.indexOf('?');
    if (q < 0) continue;
    hits += u.hits;
    for (const name of new Set([...new URLSearchParams(p.slice(q + 1)).keys()].map((k) => k.toLowerCase()))) {
      const r = getOr(by, name, () => ({ param: name, kind: paramKind(name), hits: 0, urls: 0 }));
      r.hits += u.hits; r.urls++;
    }
  }
  return { hits, rows: [...by.values()].sort((a, b) => b.hits - a.hits) };
}

/** Crawl waste for one bot: one issue per check that crosses its share threshold. `url` holds the bot name. */
function wasteIssues(f) {
  const n = f.hits, rows = [...f.urls], out = [];
  const add = (check, detail) => out.push({ check, severity: CHECKS[check][0], url: f.family, target: '', detail });
  const sum = (pick) => rows.reduce((a, [, u]) => a + pick(u), 0);
  const worst = (pick) => rows.filter(([, u]) => pick(u)).sort((a, b) => pick(b[1]) - pick(a[1])).slice(0, 5).map(([p, u]) => `${p} (${fmt(pick(u))})`).join(', ');
  const share = (x) => `${fmt(x)} of ${fmt(n)} hits (${pct(x, n)})`;
  const redirects = (u) => u.c[3] - u.nm;                      // a 304 is a cheap revalidation, not a redirect
  for (const [check, pick, min, what] of [['crawl-on-redirects', redirects, SHARE.redirect, 'redirects'], ['crawl-on-errors', (u) => u.c[4], SHARE.e4xx, '4xx errors'],
    ['crawl-on-server-errors', (u) => u.c[5], SHARE.e5xx, '5xx errors']]) {
    const x = sum(pick);
    if (x / n >= min) add(check, `${share(x)} were ${what}. Most hit: ${worst(pick)}.`);
  }
  const q = paramStats(f.urls);
  if (q.hits / n >= SHARE.param) add('crawl-on-parameters', `${share(q.hits)} were URLs with a query string. Top parameters: ${q.rows.slice(0, 5).map((r) => `${r.param} (${fmt(r.hits)}, ${r.kind})`).join(', ')}.`);
  const kinds = {};
  let assets = 0;
  for (const [p, u] of rows) { const k = assetKind(p); if (k) { kinds[k] = (kinds[k] || 0) + u.hits; assets += u.hits; } }
  if (!ASSET_BOTS.has(f.family) && assets / n >= SHARE.nonHtml) {
    add('crawl-on-non-html', `${share(assets)} were not HTML: ${Object.entries(kinds).map(([k, v]) => `${k} ${fmt(v)}`).join(', ')}. A high share of scripts and styles is normal, because bots fetch them to render pages. Question the images and files.`);
  }
  const groups = new Map();                                     // slash, case and index.html variants of one page, counting successful fetches only
  for (const [p, u] of rows) {
    if (!u.c[2]) continue;
    const bare = p.split('?')[0], key = bare.toLowerCase().replace(/\/(?:index|default)\.(?:html?|php|aspx?)$/, '/').replace(/(.)\/$/, '$1');
    const g = getOr(groups, key, () => new Map());
    g.set(bare, (g.get(bare) || 0) + u.c[2]);
  }
  const dups = [...groups.values()].filter((g) => g.size > 1).map((g) => {
    const v = [...g];
    return { paths: v.map(([p]) => p), extra: v.reduce((a, [, h]) => a + h, 0) - Math.max(...v.map(([, h]) => h)) };
  }).sort((a, b) => b.extra - a.extra);
  const extra = dups.reduce((a, d) => a + d.extra, 0);
  if (dups.length && extra / n >= SHARE.dup) add('duplicate-url-variants', `${share(extra)} went to extra variants of ${fmt(dups.length)} pages. Example: ${dups[0].paths.slice(0, 3).join(' and ')}.`);
  if (rows.length >= 100) {
    const k = Math.ceil(rows.length / 100), top = rows.map(([, u]) => u.hits).sort((a, b) => b - a).slice(0, k).reduce((a, b) => a + b, 0);
    add('crawl-concentration', `The top 1% of URLs (${fmt(k)}) took ${pct(top, n)} of ${f.family} hits.`);
  }
  return out;
}

const folders = (p) => p.split('?')[0].split('/').slice(1, -1);     // '/a/b/c.html' gives ['a', 'b']; '/a' gives []

/** Hits by first folder, or the first two when one folder holds over 40% of the hits. `crawled` is a Map keyed like `listed`. */
function sectionTable(all, listed, crawled) {
  const total = [...all.values()].reduce((a, u) => a + u.hits, 0) || 1, first = new Map();
  for (const [p, u] of all) { const k = folders(p)[0] ?? ''; first.set(k, (first.get(k) || 0) + u.hits); }
  const wide = new Set([...first].filter(([name, h]) => name && h / total > 0.4).map(([name]) => name));
  const sectionOf = (p) => { const f = folders(p); return f.length ? `/${f.slice(0, wide.has(f[0]) ? 2 : 1).join('/')}/` : '/'; };
  const rows = new Map(), row = (s) => getOr(rows, s, () => ({ section: s, hits: 0, uniqueUrls: 0, errors: 0, listed: 0, crawled: 0 }));
  for (const [p, u] of all) { const r = row(sectionOf(p)); r.hits += u.hits; r.uniqueUrls++; r.errors += u.c[4] + u.c[5]; }
  for (const p of listed) { const r = row(sectionOf(p)); r.listed++; if (crawled.has(p)) r.crawled++; }
  return [...rows.values()].map(({ errors, ...r }) => ({ ...r, share: r.hits / total, errorRate: r.hits ? errors / r.hits : 0, coverage: r.listed ? r.crawled / r.listed : null }))
    .sort((a, b) => b.hits - a.hits);
}

/** The "pages you want crawled" as normalised paths, from a sitemap (index files followed) and/or a pasted list. */
async function loadListed({ sitemapUrl, urls }, skipped) {
  const listed = new Set();
  const add = (u) => { const p = norm(u); if (p && listed.size < MAX_LISTED) listed.add(p); };
  [].concat(urls || []).flatMap((u) => String(u).split(/\r?\n/)).map((u) => u.trim()).filter(Boolean).forEach(add);
  const queue = sitemapUrl ? [sitemapUrl] : [];
  const maxSitemaps = cap('children', MAX_SITEMAPS);
  for (let files = 0; queue.length && files < maxSitemaps; files++) {
    const r = await fetchOnce(queue.shift(), { maxBytes: 10e6 });
    if (r.status !== 200) { skipped.push(`Could not read the sitemap ${r.url}: ${r.error || `status ${r.status}`}.`); continue; }
    const locs = [...r.body.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)].map((m) => decodeEntities(m[1]));
    if (/<sitemapindex/i.test(r.body)) for (const l of locs) queue.push(l);   // a loop: spreading 150,000 entries overflows the stack
    else locs.forEach(add);
  }
  if (queue.length) skipped.push(`Only the first ${maxSitemaps} sitemap files were read; ${queue.length} more were left out.`);
  if (listed.size >= MAX_LISTED) skipped.push(`Only the first ${fmt(MAX_LISTED)} listed URLs were used.`);
  return [...listed];
}

/** Checks that compare the list with the crawl. `crawled` holds search-bot URL stats keyed by normalised path. */
function listChecks(listed, crawled, { from, to, days }) {
  const out = [], short = days < SHORT_WINDOW_DAYS, win = `${days.toFixed(1)}-day`;
  const add = (check, url, detail, severity = CHECKS[check][0]) => out.push({ check, severity, url, target: '', detail });
  for (const p of listed) {
    const u = crawled.get(p);
    if (!u) add('never-crawled', p, `No search bot fetched this URL in the ${win} log.${short ? ` The log is under ${SHORT_WINDOW_DAYS} days, so this proves little: bots may not have come back yet.` : ''}`, short ? 'low' : 'high');
    else if (!short && u.last < from + 0.2 * (to - from)) add('stale-priority', p, `Last crawled ${day(u.last)}, in the oldest 20% of the ${win} window (${fmt(u.hits)} hits).`);
  }
  const set = new Set(listed);
  const orphans = [...crawled].filter(([p, u]) => u.c[2] >= OFTEN && !p.includes('?') && !assetKind(p) && !set.has(p)).sort((a, b) => b[1].c[2] - a[1].c[2]);
  for (const [p, u] of orphans) add('crawled-not-listed', p, `${fmt(u.c[2])} successful fetches by search bots, last on ${day(u.last)}, but the URL is not in the list: an orphan page or missing from the sitemap.`);
  return out;
}

function buildGroups(issues) {
  const rank = { high: 0, medium: 1, low: 2 };
  return [...Map.groupBy(issues, (i) => i.check)].map(([check, items]) => {
    const [, title, why, fix] = CHECKS[check];
    return { check, severity: items[0].severity, title, why, fix, count: items.length, examples: items.slice(0, 25) };
  }).sort((a, b) => rank[a.severity] - rank[b.severity] || b.count - a.count);
}

/**
 * Analyse an access log. `verify` checks bot IPs against the operators' published ranges.
 * `deps.loadRanges(name, urls)` returns CIDR strings (or null) and is replaced in tests so they never touch the network.
 */
export async function analyze({ log, sitemapUrl, urls, verify } = {}, { loadRanges = fetchRanges } = {}) {
  if (typeof log !== 'string' || !log.trim()) throw new Error('Give the text of an access log.');
  const skipped = [];
  const maxChars = cap('logChars', Infinity);
  if (log.length > maxChars) {   // the hosted version reads the first part of a big log, on whole lines
    log = log.slice(0, Math.max(log.lastIndexOf('\n', maxChars), 0) || maxChars);
    skipped.push(`The hosted version reads the first ${maxChars / 1e6} MB of a log; the rest was not analysed. Run it locally for the whole file.`);
  }
  const ranges = verify ? await loadAllRanges(loadRanges) : null, verdict = makeVerifier(ranges);
  const fams = new Map(), spoofIps = new Map(), uaCache = new Map();
  let first = Infinity, last = -Infinity;
  const info = readLog(log, (r) => {
    const t = +r.time;
    if (t < first) first = t;
    if (t > last) last = t;
    let bot = uaCache.get(r.ua);
    if (!bot) { if (uaCache.size > 5e4) uaCache.clear(); uaCache.set(r.ua, bot = classifyBot(r.ua)); }
    if (bot.category === 'human') return;
    const f = getOr(fams, bot.family, () => newFamily(bot));
    if (ranges && verdict(bot.operator, r.ip) === 'spoofed') {
      f.spoofed++;
      const ips = getOr(spoofIps, f.family, () => new Map());
      ips.set(r.ip, (ips.get(r.ip) || 0) + 1);
      return;
    }
    f.hits++; f.bytes += r.bytes; f.c[(r.status / 100) | 0]++;
    if (t < f.first) f.first = t;
    if (t > f.last) f.last = t;
    if (r.status === 403 || r.status === 429 || r.status >= 500) f.blocked++;
    tally(f.urls, r.path, r.status, t);
  });
  if (!info.parsed) throw new Error(`No line could be read as ${info.format}. First unreadable lines: ${info.samples.join(' | ')}`);

  const days = (last - first) / 864e5, perDay = Math.max(days, 1);
  const all = [...fams.values()], counted = all.filter((f) => f.hits), hasList = (f) => !!ranges?.get(f.operator);
  const total = counted.reduce((a, f) => a + f.hits, 0), botHits = total + all.reduce((a, f) => a + f.spoofed, 0);
  const listed = sitemapUrl || urls?.length ? await loadListed({ sitemapUrl, urls }, skipped) : [];
  const allUrls = merge(counted.map((f) => f.urls)), search = counted.filter((f) => f.category === 'search');
  const crawled = merge(search.map((f) => f.urls), norm);

  const issues = [];
  const judged = counted.filter((f) => f.category !== 'other-bot');
  for (const f of judged.filter((x) => x.hits >= MIN_HITS)) issues.push(...wasteIssues(f));
  const tiny = judged.filter((f) => f.hits < MIN_HITS).map((f) => f.family);
  if (tiny.length) skipped.push(`Waste checks need at least ${MIN_HITS} hits per bot, so these were skipped: ${tiny.join(', ')}.`);
  if (counted.some((f) => f.category === 'other-bot')) skipped.push('Waste checks cover search, AI and SEO-tool bots. Other bots appear in the bots table only.');
  for (const f of counted.filter((x) => x.category === 'ai-answer' && x.hits >= MIN_AI_HITS && x.blocked / x.hits > SHARE.blocked)) {
    issues.push({ check: 'ai-blocked-or-failing', severity: CHECKS['ai-blocked-or-failing'][0], url: f.family, target: '',
      detail: `${fmt(f.blocked)} of ${fmt(f.hits)} requests (${pct(f.blocked, f.hits)}) got 403, 429 or 5xx. ${f.family} fetches pages to cite in AI answers.` });
  }
  const spoofed = [...spoofIps].flatMap(([family, ips]) => [...ips].map(([ip, hits]) => ({ family, ip, hits }))).sort((a, b) => b.hits - a.hits);
  for (const f of all.filter((x) => x.spoofed)) {
    const top = spoofed.filter((s) => s.family === f.family).slice(0, 5).map((s) => `${s.ip} (${fmt(s.hits)})`).join(', ');
    issues.push({ check: 'spoofed-bots', severity: CHECKS['spoofed-bots'][0], url: f.family, target: '',
      detail: `${fmt(f.spoofed)} hits claim to be ${f.family} but come from outside its published IP ranges (${pct(f.spoofed, f.spoofed + f.hits)} of its claimed traffic). Top IPs: ${top}.` });
  }
  if (!verify) skipped.push('Bot IP verification is off: bots are identified by user agent only, so fake bots are counted as real.');
  else {
    for (const [name, list] of ranges) if (!list && counted.some((f) => f.operator === name)) skipped.push(`Could not load the published IP ranges for ${name}: those bots are identified by user agent only.`);
    const noList = counted.filter((f) => f.category !== 'seo-tools' && f.category !== 'other-bot' && !f.operator).map((f) => f.family);
    if (noList.length) skipped.push(`No published IP list is used for ${noList.join(', ')}: identified by user agent only.`);
  }
  if (listed.length) {
    if (!search.length) skipped.push('The log has no search bot hits, so the checks that compare the list with the crawl were skipped.');
    else {
      issues.push(...listChecks(listed, crawled, { from: first, to: last, days }));
      if (days < SHORT_WINDOW_DAYS) skipped.push(`Stale-priority needs at least ${SHORT_WINDOW_DAYS} days of log; this one covers ${days.toFixed(1)}.`);
    }
  }

  const capped = issues.slice(0, MAX_ISSUES), count = (s) => capped.filter((i) => i.severity === s).length;
  const share = Object.fromEntries(['search', 'ai-training', 'ai-answer', 'seo-tools', 'other-bot'].map((c) => [c, total ? counted.filter((f) => f.category === c).reduce((a, f) => a + f.hits, 0) / total : 0]));
  return {
    tool: 'logs', target: `Access log, ${day(first)} to ${day(last)}`,
    summary: { lines: info.lines, parsed: info.parsed, unparsed: info.unparsed, unparsedSamples: info.samples, format: info.format, from: new Date(first).toISOString(), to: new Date(last).toISOString(),
      days: Math.round(days * 10) / 10, botShare: botHits / info.parsed, verified: !!verify, hits: total, uniqueUrls: allUrls.size, hitsPerDay: Math.round(total / perDay), crawlShare: share,
      listed: listed.length, spoofedIps: spoofed.length, issues: issues.length, bySeverity: { high: count('high'), medium: count('medium'), low: count('low') }, checksSkipped: skipped, capped: issues.length > MAX_ISSUES },
    groups: buildGroups(issues), issues: capped,
    bots: all.map((f) => ({ family: f.family, category: f.category, verification: hasList(f) ? 'verified' : 'user agent only', hits: f.hits, spoofed: f.spoofed, uniqueUrls: f.urls.size, bytes: f.bytes,
      first: f.hits ? new Date(f.first).toISOString() : null, last: f.hits ? new Date(f.last).toISOString() : null, perDay: Math.round((f.hits / perDay) * 10) / 10, status: mix(f.c) })).sort((a, b) => b.hits - a.hits),
    sections: sectionTable(allUrls, listed, crawled),
    parameters: paramStats(allUrls).rows.map((r) => ({ ...r, share: r.hits / total })),
    aiTop: counted.filter((f) => f.category.startsWith('ai-')).map((f) => ({ family: f.family, category: f.category, hits: f.hits, status: mix(f.c),
      top: [...f.urls].sort((a, b) => b[1].hits - a[1].hits).slice(0, 20).map(([path, u]) => ({ path, hits: u.hits, status: mix(u.c) })) })).sort((a, b) => b.hits - a.hits),
    spoofed: spoofed.slice(0, 100),
  };
}

export const routes = { 'POST /api/logs/analyze': async (body) => analyze(body || {}) };
