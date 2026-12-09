// Hreflang Checker. Builds a map of page -> hreflang annotations (from a sitemap, or from fetched pages),
// then runs the checks over the map. The map and the checks are pure; only audit() touches the network.
import { fetchPage, mapLimit } from '../lib/fetch.mjs';
import { pageFacts, tags, attrs, decodeEntities } from '../lib/html.mjs';
import { cap as hostedCap } from '../lib/context.mjs';

// ISO 639-1 languages and ISO 3166-1 alpha-2 regions.
const words = (s) => new Set(s.trim().split(/\s+/));
const LANGUAGES = words(`aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz
  ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv
  ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no
  nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti
  tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu`);
const REGIONS = words(`ad ae af ag ai al am ao aq ar as at au aw ax az ba bb bd be bf bg bh bi bj bl bm bn bo bq br bs bt bv bw by
  bz ca cc cd cf cg ch ci ck cl cm cn co cr cu cv cw cx cy cz de dj dk dm do dz ec ee eg eh er es et fi fj fk fm fo fr ga gb gd
  ge gf gg gh gi gl gm gn gp gq gr gs gt gu gw gy hk hm hn hr ht hu id ie il im in io iq ir is it je jm jo jp ke kg kh ki km kn
  kp kr kw ky kz la lb lc li lk lr ls lt lu lv ly ma mc md me mf mg mh mk ml mm mn mo mp mq mr ms mt mu mv mw mx my mz na nc ne
  nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pl pm pn pr ps pt pw py qa re ro rs ru rw sa sb sc sd se sg sh si sj sk sl sm
  sn so sr ss st sv sx sy sz tc td tf tg th tj tk tl tm tn to tr tt tv tw tz ua ug um us uy uz va vc ve vg vi vn vu wf ws ye yt
  za zm zw`);

const CHECKS = {
  'invalid-code': ['high', 'Invalid hreflang codes', 'Search engines ignore an annotation whose code is not valid, so that page version is never matched to its audience.',
    'Use a two-letter ISO 639-1 language, an optional script, and an optional ISO 3166-1 region, joined by hyphens (en-GB, zh-Hant-TW).'],
  'missing-self': ['high', 'Pages that do not reference themselves', 'Each page must list itself in its own set, or the set is not treated as complete.',
    'Add an annotation on every page that points to its own URL with its own language code.'],
  'no-return': ['high', 'Missing return tags', 'Hreflang only works when both pages confirm each other; one-way annotations are ignored.',
    'Make the target page list the source page with the right code.'],
  'duplicate-code': ['high', 'One code pointing to several URLs', 'Conflicting targets for the same code make search engines drop or guess.',
    'Keep one URL per hreflang value on each page.'],
  'target-not-200': ['high', 'Targets that do not return 200', 'Annotations that point to broken pages are discarded and can drop the whole set.',
    'Point the annotation to a live 200 page, or remove it.'],
  'canonical-conflict': ['high', 'Canonical points away from the page', 'A page that canonicals to another URL cannot be the hreflang target, so its annotations are ignored.',
    'Make each localised page self-canonical, or list the canonical URL in the set.'],
  'noindex-in-cluster': ['high', 'Noindexed pages in a language set', 'A noindexed page leaves the index and breaks the set for its siblings.',
    'Remove the noindex, or remove the page from every set that lists it.'],
  'duplicate-target': ['medium', 'Several codes pointing to one URL', 'Two language codes on one URL usually mean a template or mapping mistake.',
    'Give each code its own localised URL, or drop the extra code.'],
  'missing-x-default': ['medium', 'Language sets without x-default', 'Visitors outside every listed locale get no designated fallback page.',
    'Add an x-default annotation (a selector page or the global version) to every page in the set.'],
  'target-redirects': ['medium', 'Targets that redirect', 'Search engines may not follow redirected annotations, and the final URL is not the one declared.',
    'Annotate the final URL.'],
  'relative-or-bad-url': ['medium', 'Relative or malformed URLs', 'Hreflang URLs must be absolute; relative ones are unreliable.',
    'Use a fully qualified http(s) URL.'],
  'trailing-slash-mismatch': ['low', 'Trailing slash mismatches', 'The return tag exists but names a different URL, so the pair does not match.',
    'Use the exact same URL form, with or without the slash, in both places.'],
  'mixed-protocol': ['low', 'http and https in one set', 'Mixed protocols suggest an outdated URL list and can split the set.',
    'Use https for every URL in the set.'],
  'lang-mismatch': ['low', 'html lang differs from hreflang', 'Conflicting language signals on one page make language detection less certain.',
    'Align the html lang attribute with the self-referencing hreflang code.'],
};
const CRAWL_ONLY = ['target-not-200', 'target-redirects', 'canonical-conflict', 'noindex-in-cluster', 'lang-mismatch'];
const RANK = { high: 0, medium: 1, low: 2 };
const MAX_ISSUES = 5000;
const MAX_TARGETS = 500;

// ---- pure parts -----------------------------------------------------------------------------------------------

/** '' when the hreflang value is valid, otherwise a message that says what to change. */
export function validateHreflang(code) {
  const c = String(code ?? '').trim();
  const parts = c.toLowerCase().split('-');
  if (!c) return 'The hreflang value is empty.';
  if (parts.join('-') === 'x-default') return '';
  if (c.includes('_')) return `"${c}" uses an underscore; write "${c.replace(/_/g, '-')}" with a hyphen.`;
  if (!LANGUAGES.has(parts[0])) {
    if (REGIONS.has(parts[0]) && !parts[1]) return `"${c}" is a region on its own; hreflang needs a language first (for example en-${c.toUpperCase()}).`;
    if (LANGUAGES.has(parts[1]) && REGIONS.has(parts[0])) return `"${c}" has the region first; write the language first ("${parts[1]}-${parts[0].toUpperCase()}").`;
    return `"${parts[0]}" is not an ISO 639-1 two-letter language code.`;
  }
  const rest = parts.slice(1);
  if (rest.length && /^[a-z]{4}$/.test(rest[0])) rest.shift();   // script
  const region = rest.shift();
  if (region === 'uk') return `"${c}": UK is not a region code; use GB ("${parts[0]}-GB").`;
  if (region && !(REGIONS.has(region) || region === '419')) return `"${region}" in "${c}" is not an ISO 3166-1 region code (or 419).`;
  if (rest.length) return `"${c}" has extra parts; the form is language[-Script][-REGION].`;
  return '';
}

/** Absolute http(s) URL with lowercase scheme and host, default port and fragment dropped. null when not absolute. */
export function normalizeUrl(raw) {
  try {
    const u = new URL(String(raw).trim());
    if (!/^https?:$/.test(u.protocol)) return null;
    u.hash = '';
    return u.href;
  } catch { return null; }
}
const slashless = (u) => u.replace(/\/(?=\?|$)/, '');
const key = normalizeUrl;
const code = (a) => a.hreflang.trim().toLowerCase();

/** Reads a sitemap or a sitemap index. Returns { entries: [{ url, alternates: [{ hreflang, href }] }], children: [loc] }. */
export function parseSitemap(xml) {
  const text = (s) => decodeEntities(s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim();
  const loc = (s) => { const m = s.match(/<loc>([\s\S]*?)<\/loc>/i); return m ? text(m[1]) : ''; };
  const entries = [...xml.matchAll(/<url>([\s\S]*?)<\/url>/gi)].map((m) => ({
    url: loc(m[1]),
    alternates: tags(m[1], 'xhtml:link').filter((l) => /\balternate\b/i.test(l.rel || '') && l.hreflang && l.href)
      .map((l) => ({ hreflang: l.hreflang.trim(), href: l.href.trim() })),
  })).filter((e) => e.url);
  const children = [...xml.matchAll(/<sitemap>([\s\S]*?)<\/sitemap>/gi)].map((m) => loc(m[1])).filter(Boolean);
  return { entries, children };
}

/** Annotations in an HTTP Link header: `<url>; rel="alternate"; hreflang="x"`, comma separated. */
export function parseLinkHeader(header) {
  const out = [];
  for (const part of String(header || '').split(/,\s*(?=<)/)) {
    const m = part.match(/^\s*<([^>]*)>(.*)$/s);
    if (!m) continue;
    const p = attrs(`<x ${m[2].replace(/;/g, ' ')}>`);
    if (/\balternate\b/i.test(p.rel || '') && p.hreflang) out.push({ hreflang: p.hreflang.trim(), href: m[1].trim() });
  }
  return out;
}

/** Annotations in the HTML <link> tags, with the href as written (relative stays relative). */
export function parseHtmlHreflang(html) {
  return tags(html, 'link').filter((l) => /\balternate\b/i.test(l.rel || '') && l.hreflang && l.href)
    .map((l) => ({ hreflang: l.hreflang.trim(), href: l.href.trim() }));
}

/** Connected sets of URLs linked by annotations: an array of URL arrays (normalised URLs). */
export function findClusters(map) {
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  for (const [url, list] of map) {
    for (const a of list) {
      const to = key(a.href);
      if (!to) continue;
      for (const x of [url, to]) if (!parent.has(x)) parent.set(x, x);
      parent.set(find(url), find(to));
    }
  }
  const groups = new Map();
  for (const x of parent.keys()) { const r = find(x); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(x); }
  return [...groups.values()];
}

/**
 * Every check. `map`: normalised page URL -> [{ hreflang, href }].
 * `info` (crawl only): normalised URL -> { status, finalUrl, chain, error, canonical, robots, xRobots, lang }.
 */
export function runChecks(map, info = new Map()) {
  const out = [];
  const add = (check, url, detail, extra = {}) => out.push({ check, severity: CHECKS[check][0], url, ...extra, detail });
  const links = new Map([...map].map(([u, list]) => [u, new Set(list.map((a) => key(a.href)))]));
  const clusters = findClusters(map);
  const members = new Set(clusters.flat());

  for (const [url, list] of map) {
    const ok = list.filter((a) => key(a.href));
    for (const a of list) {
      const bad = validateHreflang(a.hreflang);
      if (bad) add('invalid-code', url, bad, { hreflang: a.hreflang, target: a.href });
      if (!key(a.href)) add('relative-or-bad-url', url, `"${a.href}" is not an absolute http(s) URL.`, { hreflang: a.hreflang, target: a.href });
    }
    if (ok.length && !links.get(url).has(url)) {
      const slash = [...links.get(url)].some((t) => slashless(t) === slashless(url));
      add('missing-self', url, slash ? 'It lists itself with a different trailing slash.' : 'None of its annotations points to itself.');
    }
    const byCode = Map.groupBy(ok, code);
    for (const [c, group] of byCode) {
      const hrefs = [...new Set(group.map((a) => key(a.href)))];
      if (hrefs.length > 1) add('duplicate-code', url, `"${c}" points to ${hrefs.length} URLs: ${hrefs.join(', ')}`, { hreflang: c });
    }
    for (const [href, group] of Map.groupBy(ok.filter((a) => code(a) !== 'x-default'), (a) => key(a.href))) {
      const codes = [...new Set(group.map(code))];
      if (codes.length > 1) add('duplicate-target', url, `Codes ${codes.join(', ')} all point to this URL.`, { hreflang: codes.join(' '), target: href });
    }
    for (const a of ok) {
      const to = key(a.href);
      const theirs = links.get(to);
      if (to === url || !theirs || theirs.has(url)) continue;
      const slash = [...theirs].some((t) => slashless(t) === slashless(url));
      add(slash ? 'trailing-slash-mismatch' : 'no-return', url,
        slash ? 'The target lists this page with a different trailing slash.' : 'The target does not list this page back.', { hreflang: a.hreflang, target: to });
    }
  }

  for (const c of clusters) {
    const sources = c.filter((u) => map.has(u));
    if (!sources.some((u) => map.get(u).some((a) => code(a) === 'x-default'))) {
      add('missing-x-default', sources[0], `No x-default among ${c.length} URL(s) in this set.`);
    }
    const http = c.filter((u) => u.startsWith('http:'));
    if (http.length && http.length < c.length) add('mixed-protocol', sources[0], `${http.length} of ${c.length} URLs in this set use http: ${http[0]}`, { target: http[0] });
  }

  // Checks that need fetched pages.
  const listedBy = new Map();
  for (const [url, list] of map) for (const a of list) {
    const to = key(a.href);
    if (to && to !== url) { const e = listedBy.get(to) ?? { from: url, hreflang: a.hreflang, n: new Set() }; e.n.add(url); listedBy.set(to, e); }
  }
  for (const [to, e] of listedBy) {
    const r = info.get(to);
    if (!r) continue;
    const by = `listed by ${e.n.size} page(s)`;
    const where = { hreflang: e.hreflang, target: to };
    if (r.status !== 200) add('target-not-200', e.from, `${r.status ? `Returns HTTP ${r.status}` : `Could not be fetched (${r.error})`}${r.chain.length > 1 ? ` after a redirect to ${r.finalUrl}` : ''}; ${by}.`, where);
    else if (r.chain.length > 1) add('target-redirects', e.from, `HTTP ${r.chain[0].status} to ${r.finalUrl}; ${by}.`, where);
  }
  for (const [url, r] of info) {
    if (!members.has(url) || r.status !== 200) continue;
    const canon = r.canonical && key(r.canonical);
    if (canon && canon !== url && canon !== key(r.finalUrl)) add('canonical-conflict', url, `Canonical is ${r.canonical}.`, { target: r.canonical });
    if (/\b(noindex|none)\b/i.test(`${r.robots} ${r.xRobots}`)) add('noindex-in-cluster', url, `Robots: ${(r.robots || r.xRobots).trim()}`);
    const self = (map.get(url) || []).find((a) => key(a.href) === url && code(a) !== 'x-default');
    const lang = (s) => s.toLowerCase().split(/[-_]/)[0];
    if (self && r.lang && lang(self.hreflang) !== lang(r.lang)) add('lang-mismatch', url, `html lang is "${r.lang}" but its hreflang is "${self.hreflang}".`, { hreflang: self.hreflang });
  }
  return out;
}

// ---- network part ---------------------------------------------------------------------------------------------

const isGzip = (url, body) => /\.gz($|\?)/i.test(url) || /^[\u001f�]/.test(body);
const SITEMAP_FETCH = { maxBytes: 52e6, timeout: 60000 };   // a sitemap may be 50 MB
const cut = (body) => Buffer.byteLength(body) >= SITEMAP_FETCH.maxBytes - 4;
const CUT_MSG = (u) => 'Only the first 52 MB of ' + u + ' was read, so later URLs were not seen.';
const GZIP_MSG = 'Gzip sitemaps are not supported; unpack the file and upload the XML.';

async function readPage(url) {
  const r = await fetchPage(url);
  const ok = r.status === 200;
  const f = ok ? pageFacts(r.body, r.finalUrl) : {};
  const seen = new Set();
  const annotations = ok ? [...parseHtmlHreflang(r.body), ...parseLinkHeader(r.headers.link)]
    .filter((a) => { const k = `${code(a)} ${a.href}`; return !seen.has(k) && seen.add(k); }) : [];
  return { annotations, skippedByLimit: !!r.skippedByLimit, info: { status: r.status, finalUrl: r.finalUrl, chain: r.chain, error: r.error, canonical: f.canonical || '',
    robots: f.robots || '', xRobots: r.headers['x-robots-tag'] || '', lang: f.lang || '' } };
}

async function readSitemaps({ sitemapXml, sitemapUrl }, skipped) {
  let xml = sitemapXml;
  if (!xml) {
    const r = await fetchPage(sitemapUrl, SITEMAP_FETCH);
    if (r.status !== 200) throw new Error(`Could not fetch the sitemap: ${r.error || `HTTP ${r.status}`}`);
    xml = r.body;
    if (cut(xml)) skipped.push(CUT_MSG(sitemapUrl));
  }
  if (isGzip(sitemapUrl || '', xml)) throw new Error(GZIP_MSG);
  const top = parseSitemap(xml);
  if (!top.children.length) return top.entries;
  if (!sitemapUrl) { skipped.push('This is a sitemap index. Its child sitemaps were not read; upload the child sitemaps themselves.'); return []; }
  const maxKids = hostedCap('children', 10);
  if (top.children.length > maxKids) skipped.push(`Only the first ${maxKids} of ${top.children.length} child sitemaps were read.`);
  const kids = await mapLimit(top.children.slice(0, maxKids), 4, async (u) => ({ u, r: await fetchPage(u, SITEMAP_FETCH) }));
  return kids.flatMap(({ u, r }) => {
    if (r.status !== 200) { skipped.push(`Child sitemap ${u} could not be read (${r.error || `HTTP ${r.status}`}).`); return []; }
    if (isGzip(u, r.body)) { skipped.push(`Child sitemap ${u} is gzip, which is not supported.`); return []; }
    if (cut(r.body)) skipped.push(CUT_MSG(u));
    return parseSitemap(r.body).entries;
  });
}

export async function audit({ sitemapXml, sitemapUrl, urls, crawl, limit } = {}) {
  const cap = hostedCap('pages', Math.min(Math.max(parseInt(limit, 10) || 200, 1), 500));
  const maxTargets = hostedCap('targets', MAX_TARGETS);
  const list = [].concat(urls || []).map(String).filter(Boolean);
  if (!sitemapXml && !sitemapUrl && !list.length) throw new Error('Give a sitemap (file or URL) or a list of page URLs.');
  const skipped = [];
  const map = new Map();
  let pages = list;
  if (sitemapXml || sitemapUrl) {
    const entries = await readSitemaps({ sitemapXml, sitemapUrl }, skipped);
    pages = entries.map((e) => e.url);
    for (const e of entries) { const k = key(e.url); if (k && e.alternates.length) map.set(k, [...(map.get(k) || []), ...e.alternates]); }
  }
  const doCrawl = Boolean(crawl) || (!sitemapXml && !sitemapUrl);
  const info = new Map();
  let skippedByLimit = 0;
  if (doCrawl) {
    const fetchSet = async (urlList) => {
      await mapLimit(urlList, 6, async (u) => {
        const { annotations, info: i, skippedByLimit: notRead } = await readPage(u);
        if (notRead) return;   // not fetched because of the hosted limit: say nothing about the page
        info.set(key(u), i);
        if (i.status === 200 && i.chain.length === 1 && !map.has(key(u))) map.set(key(u), annotations);
      });
    };
    const sources = [...new Set(pages.map(key).filter(Boolean))];
    skippedByLimit = Math.max(0, sources.length - cap);
    await fetchSet(sources.slice(0, cap));
    const targets = [...new Set([...map.values()].flat().map((a) => key(a.href)).filter((t) => t && !info.has(t)))];
    await fetchSet(targets.slice(0, maxTargets));
    if (targets.length > maxTargets) skipped.push(`${targets.length - maxTargets} annotation targets were beyond the ${maxTargets}-target cap and were not fetched.`);
    if (skippedByLimit) skipped.push(`${skippedByLimit} listed URL(s) were beyond the page limit of ${cap} and were not fetched.`);
    const unreadable = sources.slice(0, cap).filter((u) => info.has(u) && info.get(u).status !== 200).length;
    if (unreadable) skipped.push(`${unreadable} listed page(s) could not be read (not HTTP 200), so their own annotations were not checked.`);
  } else {
    skipped.push(...CRAWL_ONLY.map((c) => `${c}: needs the pages fetched (turn on "Fetch pages too").`));
  }
  const issues = runChecks(map, info).sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const groups = Object.entries(CHECKS).map(([check, [severity, title, why, fix]]) => {
    const found = issues.filter((i) => i.check === check);
    return { check, severity, title, why, fix, count: found.length, examples: found.slice(0, 25) };
  }).filter((g) => g.count).sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.count - a.count);
  const bySeverity = { high: 0, medium: 0, low: 0 };
  for (const i of issues) bySeverity[i.severity]++;
  return {
    tool: 'hreflang',
    target: sitemapUrl || (sitemapXml ? 'uploaded sitemap' : `${list.length} listed URL(s)`),
    summary: { pages: [...map.values()].filter((l) => l.length).length, clusters: findClusters(map).length, annotations: [...map.values()].reduce((n, l) => n + l.length, 0),
      fetched: info.size, skippedByLimit, bySeverity, checksSkipped: skipped, capped: issues.length > MAX_ISSUES },
    groups,
    issues: issues.slice(0, MAX_ISSUES),
  };
}

export const routes = { 'POST /api/hreflang/audit': (body) => audit(body) };
