// XML Sitemap Health: a sitemap should list only final, indexable, canonical 200 pages.
import { fetchPage, mapLimit } from '../lib/fetch.mjs';
import { pageFacts, textBlocks, wordCount, decodeEntities } from '../lib/html.mjs';
import { cap } from '../lib/context.mjs';

const MAX_URLS = 50000, MAX_BYTES = 50 * 1024 * 1024, MAX_CHILDREN = 20, READ_CAP = 52e6, MAX_ISSUES = 5000;

// check id: [severity, title, why, fix]
const CHECKS = {
  'not-xml': ['high', 'Sitemap is not valid XML', 'Crawlers drop or only partly read a sitemap they cannot parse.', 'Serve well-formed XML with a <urlset> or <sitemapindex> root and escape & as &amp;.'],
  'sitemap-unreadable': ['high', 'Sitemap could not be read', 'Every URL in an unreadable sitemap is invisible to this audit and may be to crawlers.', 'Serve the file with a 200 status as plain XML (gzip is not supported here).'],
  'too-large': ['high', 'Sitemap over the size limits', 'Search engines ignore what is beyond 50,000 URLs or 50 MB in one file.', 'Split the file and list the parts in a sitemap index.'],
  'empty-sitemap': ['high', 'Empty sitemap', 'An empty sitemap gives crawlers nothing and often points to a broken generator.', 'Fix the generator or remove the file from the index.'],
  'duplicate-url': ['medium', 'Duplicate URLs', 'Repeated entries waste crawl effort and hint at a faulty generator.', 'List each URL once.'],
  'relative-url': ['high', 'Relative URLs', 'The protocol needs absolute URLs; relative entries are ignored.', 'Write every <loc> as a full https:// URL.'],
  'wrong-protocol': ['high', 'URLs that are not http or https', 'Crawlers only accept http and https URLs.', 'Use https:// URLs.'],
  'other-host': ['high', 'URLs on another host', 'A sitemap may only list URLs on its own host; the rest are ignored.', 'Move those URLs to a sitemap on their own host.'],
  'mixed-protocol': ['medium', 'Mixed http and https URLs', 'The minority protocol points at pages that usually redirect.', 'List only the https versions.'],
  'not-in-robots': ['medium', 'Sitemap not declared in robots.txt', 'Crawlers that do not get it through Search Console only find it through robots.txt.', 'Add a "Sitemap: <url>" line to robots.txt.'],
  lastmod: ['low', 'Untrustworthy lastmod dates', 'Search engines ignore lastmod when it is missing, malformed, in the future or the same everywhere.', 'Set lastmod to the real last change date in W3C format (2026-03-01).'],
  'test-or-low-value-url': ['medium', 'Test, staging or utility URLs', 'These pages are not meant to rank and dilute the sitemap.', 'Remove them from the sitemap (and keep them out of the index).'],
  'redirect-in-sitemap': ['high', 'Redirecting URLs', 'Crawlers must follow a hop to reach the page; the sitemap should name the final URL.', 'Replace each URL with its final destination.'],
  'unverified-in-sitemap': ['low', 'URLs that could not be verified', 'The site refused or did not answer this tool, which often means bot blocking, so the page may be fine.', 'Check these in a browser or a crawler the site allows.'],
  'broken-in-sitemap': ['high', 'Broken URLs (4xx, 5xx, no response)', 'Dead URLs waste crawl budget and lower trust in the whole file.', 'Remove them or fix the pages.'],
  'noindex-in-sitemap': ['high', 'Noindexed URLs', 'The sitemap asks for indexing while the page forbids it.', 'Remove the URLs or the noindex.'],
  'non-canonical-in-sitemap': ['high', 'Non-canonical URLs', 'The page names another URL as canonical, so this entry competes with it.', 'List the canonical URL instead.'],
  'no-canonical': ['low', 'Pages without a canonical tag', 'Without a canonical, duplicates of the page may win instead.', 'Add a self-referencing canonical.'],
  'soft-404': ['medium', 'Possible soft 404s', 'Thin or error-looking pages that return 200 are treated as errors by Google.', 'Return a real 404 or add content.'],
};
const RANK = { high: 0, medium: 1, low: 2 };
const issue = (check, url, detail, target = '') => ({ check, severity: CHECKS[check][0], url, target, detail });

/** Parse a sitemap or sitemap index. Returns { type, urls: [{ loc, lastmod }], sitemaps: [loc], problems, unclosed }. */
export function parseSitemap(xml) {
  const text = String(xml).replace(/^\uFEFF/, '');
  const type = { urlset: 'urlset', sitemapindex: 'index' }[text.match(/<(urlset|sitemapindex)\b/i)?.[1].toLowerCase()];
  if (!type) return { type: null, urls: [], sitemaps: [], problems: ['No <urlset> or <sitemapindex> element: this is not a sitemap.'], unclosed: false };
  const root = type === 'index' ? 'sitemapindex' : 'urlset', entry = type === 'index' ? 'sitemap' : 'url';
  const unclosed = !new RegExp(`</${root}\\s*>`, 'i').test(text);
  const field = (block, name) => {
    const m = block.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i'));
    return m ? decodeEntities(m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim() : '';
  };
  const entries = [...text.matchAll(new RegExp(`<${entry}\\b[^>]*>([\\s\\S]*?)</${entry}>`, 'gi'))].map((m) => ({ loc: field(m[1], 'loc'), lastmod: field(m[1], 'lastmod') }));
  const problems = [];
  if (/&(?!(?:[a-z]+|#\d+|#x[0-9a-f]+);)/i.test(text.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ''))) problems.push('Unescaped "&" found: write it as &amp;.');
  if (entries.some((e) => !e.loc)) problems.push(`${entries.filter((e) => !e.loc).length} <${entry}> entries have no <loc>.`);
  if (unclosed) problems.push(`The closing </${root}> tag is missing.`);
  const locs = entries.filter((e) => e.loc);
  return { type, urls: type === 'urlset' ? locs : [], sitemaps: type === 'index' ? locs.map((e) => e.loc) : [], problems, unclosed };
}

const norm = (u) => { try { const x = new URL(u); x.hash = ''; return x.href; } catch { return String(u); } };
const hostOf = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return ''; } };
const W3C_DATE = /^\d{4}(-\d\d(-\d\d(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d))?)?)?$/;

// [label, pattern] tested on path + query. A path word must be a whole segment start ("/testimonials" is fine).
const seg = (words) => new RegExp(`/(${words})(?=[/.?#]|$)`, 'i');
const LOW_VALUE = [
  ...[['test', 'tests?'], ['tmp'], ['staging'], ['dev'], ['draft', 'drafts?'], ['preview'], ['sample', 'samples?'], ['cart'], ['checkout'], ['login'], ['thank-you']]
    .map(([w, re = w]) => [`/${w}`, seg(re)]),
  ['lorem', /lorem/i], ['copy-of', /copy-of/i], ['/search?', /\/search\/?\?/i],
  ['session or tracking parameter', /[?&;](jsessionid|phpsessid|sessionid|session_id|sid|utm_\w+|gclid|fbclid|msclkid|mc_cid|mc_eid)=/i],
];

/** Checks that need no page fetching. `files` = [{ name, bytes, truncated, ...parseSitemap() }]. Returns issues. */
export function structuralIssues(files, { host, now = Date.now() } = {}) {
  const out = [];
  for (const f of files) {
    f.problems.filter((p) => !(f.truncated && f.unclosed && /closing/.test(p))).forEach((p) => out.push(issue('not-xml', f.name, p)));
    if (f.urls.length > MAX_URLS) out.push(issue('too-large', f.name, `${f.urls.length} URLs; the limit is ${MAX_URLS}.`));
    if (f.bytes > MAX_BYTES) out.push(issue('too-large', f.name, `${Math.round(f.bytes / 1048576)} MB; the limit is 50 MB.`));
    if (f.type && !f.urls.length && !f.sitemaps.length) out.push(issue('empty-sitemap', f.name, 'The sitemap lists no URLs.'));
  }
  const entries = files.flatMap((f) => f.urls.map((u) => ({ ...u, file: f.name })));
  const valid = [];
  for (const e of entries) {
    if (!/^[a-z][a-z0-9+.-]*:/i.test(e.loc)) out.push(issue('relative-url', e.loc, 'Not an absolute URL.'));
    else if (!/^https?:\/\//i.test(e.loc) || !hostOf(e.loc)) out.push(issue('wrong-protocol', e.loc, `Protocol "${e.loc.split(':')[0]}" is not http or https.`));
    else valid.push(e);
  }

  const counts = new Map();
  for (const e of valid) counts.set(e.loc, (counts.get(e.loc) || 0) + 1);
  for (const [loc, n] of counts) if (n > 1) out.push(issue('duplicate-url', loc, `Listed ${n} times.`));

  const hosts = valid.map((e) => hostOf(e.loc));
  const main = host || [...new Set(hosts)].sort((a, b) => hosts.filter((h) => h === b).length - hosts.filter((h) => h === a).length)[0];
  for (const e of valid) if (hostOf(e.loc) !== main) out.push(issue('other-host', e.loc, `Host ${hostOf(e.loc)} differs from ${main}.`));

  const http = valid.filter((e) => /^http:/i.test(e.loc)), https = valid.filter((e) => /^https:/i.test(e.loc));
  if (http.length && https.length) {
    const [minority, major] = http.length > https.length ? [https, 'http'] : [http, 'https'];
    for (const e of minority) out.push(issue('mixed-protocol', e.loc, `${e.loc.split(':')[0]} URL in a sitemap that is mostly ${major}.`));
  }

  const dated = entries.filter((e) => e.lastmod);
  if (entries.length && !dated.length) out.push(issue('lastmod', files[0].name, 'No URL has a lastmod date.'));
  for (const e of dated) {
    const t = Date.parse(e.lastmod), [y, m, d] = e.lastmod.split(/\D/).map(Number);
    const real = !m || !d || new Date(Date.UTC(y, m - 1, d)).getUTCDate() === d;   // Date.parse accepts 2026-02-30
    if (!W3C_DATE.test(e.lastmod) || Number.isNaN(t) || !real) out.push(issue('lastmod', e.loc, `"${e.lastmod}" is not a valid W3C date.`));
    else if (t > now + 864e5) out.push(issue('lastmod', e.loc, `${e.lastmod} is in the future.`));
  }
  if (dated.length > 1 && new Set(dated.map((e) => e.lastmod)).size === 1) out.push(issue('lastmod', files[0].name, `All ${dated.length} URLs have the same lastmod (${dated[0].lastmod}).`));

  for (const e of valid) {
    const u = new URL(e.loc), hit = LOW_VALUE.find(([, re]) => re.test(u.pathname + u.search));
    if (hit) out.push(issue('test-or-low-value-url', e.loc, `Matches ${hit[0]}`));
  }
  return out;
}

/** Fetch checks for one URL. Returns [[check, detail, target?]]. */
async function checkPage(url) {
  const r = await fetchPage(url);
  const hops = r.chain.length - 1, out = [];
  // 401/403/429 and timeouts are often bot blocking: report them as unverified, never as broken.
  if (r.status === 0 && !/ENOTFOUND|does not resolve/i.test(r.error || '')) return [['unverified-in-sitemap', r.error || 'No response.']];
  if (r.status === 0) return [['broken-in-sitemap', r.error]];
  if ([401, 403, 429].includes(r.status)) return [['unverified-in-sitemap', 'HTTP ' + r.status]];
  if (hops) out.push(['redirect-in-sitemap', `${r.chain[0].status} redirect, ${hops} hop${hops > 1 ? 's' : ''}`, r.finalUrl]);
  if (r.status < 200 || r.status >= 300) return [...out, ['broken-in-sitemap', `HTTP ${r.status}${hops ? ' after the redirect' : ''}`]];
  if (hops) return out;   // a redirecting URL is already wrong; its final page is judged when that URL is listed

  const facts = /html/i.test(r.headers['content-type'] || 'text/html') ? pageFacts(r.body, r.finalUrl) : null;
  const header = r.headers['x-robots-tag'] || '';
  if (/\b(noindex|none)\b/i.test(header)) out.push(['noindex-in-sitemap', `X-Robots-Tag: ${header}`]);
  else if (facts && /\b(noindex|none)\b/i.test(facts.robots)) out.push(['noindex-in-sitemap', `meta robots: ${facts.robots}`]);
  if (!facts) return out;
  if (!facts.canonical) out.push(['no-canonical', 'No canonical tag.']);
  else if (norm(facts.canonical) !== norm(r.finalUrl)) out.push(['non-canonical-in-sitemap', 'Canonical points to another URL.', facts.canonical]);
  const words = wordCount(textBlocks(r.body).map((b) => b.text).join(' '));
  if (words < 50 || /\b404\b|not found|^\s*error\b/i.test(facts.title)) out.push(['soft-404', `${words} words, title "${facts.title}"`]);
  return out;
}

/** Fetch one sitemap file. Throws for a non-200 or a gzip file. */
async function readRemote(url) {
  const r = await fetchPage(url, { maxBytes: READ_CAP, timeout: 60000 });
  if (r.status !== 200) throw new Error(r.error || `HTTP ${r.status}`);
  if (/\.gz$/i.test(new URL(r.finalUrl).pathname) || /gzip/i.test(r.headers['content-type'] || '') || r.body.startsWith('\x1f\ufffd')) {
    throw new Error('Gzip sitemaps are not supported. Use the unzipped XML.');
  }
  const bytes = Buffer.byteLength(r.body);
  return { text: r.body, bytes: Math.max(bytes, Number(r.headers['content-length']) || 0), truncated: bytes >= READ_CAP - 4 };
}

async function declaredInRobots(sitemapUrl) {
  const r = await fetchPage(new URL('/robots.txt', sitemapUrl).href);
  if (r.status === 0) return { skipped: `robots.txt could not be fetched (${r.error}), so not-in-robots was not checked.` };
  const listed = r.status === 200 && [...r.body.matchAll(/^\s*sitemap:\s*(\S+)/gim)].some((m) => norm(m[1]) === norm(sitemapUrl));
  return { listed, detail: r.status === 200 ? 'robots.txt has no Sitemap line for this file.' : `robots.txt returned HTTP ${r.status}.` };
}

export async function audit({ sitemapUrl, sitemapXml, limit, sample } = {}) {
  sitemapUrl = String(sitemapUrl || '').trim();
  if (!sitemapUrl && !String(sitemapXml || '').trim()) throw new Error('Give a sitemap URL or upload a sitemap file.');
  const skipped = [], extra = [];
  const open = (name, f) => ({ name, ...f, ...parseSitemap(f.text) });

  const files = [open(sitemapUrl || 'uploaded sitemap', sitemapUrl ? await readRemote(sitemapUrl) : { text: sitemapXml, bytes: Buffer.byteLength(sitemapXml) })];
  const kids = files[0].sitemaps;
  const maxKids = cap('children', MAX_CHILDREN);
  if (kids.length > maxKids) skipped.push(`${kids.length - maxKids} of ${kids.length} child sitemaps were not read (limit ${maxKids}).`);
  const read = await mapLimit(kids.slice(0, maxKids), 4, async (u) => {
    try { return open(u, await readRemote(u)); } catch (e) { extra.push(issue('sitemap-unreadable', u, e.message)); return null; }
  });
  files.push(...read.filter(Boolean));
  if (files.some((f, i) => i && f.type === 'index')) skipped.push('Nested sitemap indexes were not followed.');
  for (const f of files) if (f.truncated) skipped.push(`${f.name}: only the first 52 MB was read, so later URLs were not seen.`);

  const issues = [...extra, ...structuralIssues(files, { host: sitemapUrl ? hostOf(sitemapUrl) : '' })];
  if (sitemapUrl) {
    const robots = await declaredInRobots(sitemapUrl);
    if (robots.skipped) skipped.push(robots.skipped);
    else if (!robots.listed) issues.push(issue('not-in-robots', sitemapUrl, robots.detail));
  } else skipped.push('not-in-robots needs a sitemap URL; it was not checked for an upload.');

  const urls = files.flatMap((f) => f.urls.map((u) => u.loc));
  const candidates = [...new Set(urls.filter((u) => /^https?:\/\//i.test(u) && hostOf(u)))];
  const max = cap('pages', Math.min(1000, Math.max(1, Math.floor(Number(limit)) || 300)));
  const chosen = candidates.length <= max ? candidates
    : sample ? Array.from({ length: max }, (_, i) => candidates[Math.floor((i * candidates.length) / max)]) : candidates.slice(0, max);
  const notChecked = candidates.length - chosen.length;
  if (notChecked) skipped.push(`Page checks ran on ${chosen.length} of ${candidates.length} URLs (${sample ? 'evenly sampled' : 'first ones'}); ${notChecked} were not checked.`);

  const pages = await mapLimit(chosen, 8, checkPage);
  chosen.forEach((url, i) => pages[i].forEach(([check, detail, target]) => issues.push(issue(check, url, detail, target))));

  const flagged = new Set(issues.map((i) => i.url));
  const ok = chosen.filter((u) => !flagged.has(u)).length;
  const bySeverity = { high: 0, medium: 0, low: 0 };
  for (const i of issues) bySeverity[i.severity]++;
  const groups = Object.keys(CHECKS).map((check) => {
    const list = issues.filter((i) => i.check === check);
    const [severity, title, why, fix] = CHECKS[check];
    return { check, severity, title, why, fix, count: list.length, examples: list.slice(0, 25) };
  }).filter((g) => g.count).sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.count - a.count);

  return {
    tool: 'sitemap', target: sitemapUrl || 'uploaded sitemap',
    summary: { urls: urls.length, checked: chosen.length, notChecked, sitemaps: files.length, ok,
      healthPercent: chosen.length ? Math.round((ok / chosen.length) * 100) : 0, bySeverity, checksSkipped: skipped, capped: issues.length > MAX_ISSUES },
    groups, issues: issues.slice(0, MAX_ISSUES),
  };
}

export const routes = { 'POST /api/sitemap/audit': (body) => audit(body) };
