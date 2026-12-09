// Link Auditor: finds links that break, redirect or point at non-canonical pages, batched so the worst fix comes first.
import { fetchPage, mapLimit } from '../lib/fetch.mjs';
import { attrs, tags, pageFacts, decodeEntities } from '../lib/html.mjs';
import { cap } from '../lib/context.mjs';

const MAX_LIST = 25, MAX_LIMIT = 100, MAX_TARGETS = 2000, MAX_ISSUES = 5000;
const ASSET = /\.(pdf|jpe?g|png|gif|webp|svg|zip|css|js|xml|mp[34]|docx?|xlsx?|pptx?)$/i;
const NO_TEXT = '(no text)';
const RANK = { high: 0, medium: 1, low: 2 };

// check: [severity, title, why, fix]
const CHECKS = {
  'internal-broken': ['high', 'Internal links to broken pages',
    'Visitors and crawlers hit an error page, and the link passes no authority.', 'Remove the link or point it at a live page.'],
  'internal-redirect-chain': ['high', 'Internal links through redirect chains',
    'Each extra hop wastes crawl budget and dilutes the authority the link passes.', 'Link straight to the final URL.'],
  'internal-redirect': ['medium', 'Internal links that redirect',
    'The link costs a redirect on every crawl and visit.', 'Link straight to the final URL.'],
  'internal-to-non-canonical': ['medium', 'Internal links to non-canonical pages',
    'Link authority goes to a URL that tells search engines to prefer another.', 'Link to the canonical URL.'],
  'internal-to-noindex': ['medium', 'Internal links to noindex pages',
    'The link spends crawl budget and authority on a page that is kept out of the index.', 'Remove the link or the noindex.'],
  'http-link-on-https-page': ['medium', 'http links on https pages',
    'The link redirects or triggers mixed-content signals.', 'Change the link to https.'],
  'external-broken': ['medium', 'Broken external links',
    'Users reach a dead page, which reads as a neglected site.', 'Remove the link or replace it with a working source.'],
  'external-redirect': ['low', 'External links that redirect',
    'The destination has moved, so the link may break later.', 'Update the link to the final URL.'],
  'empty-anchor': ['low', 'Internal links with no anchor text',
    'Search engines and screen readers get no description of the target.', 'Add anchor text or an image alt.'],
};

const site = (url) => new URL(url).hostname.replace(/^www\./, '');   // www and non-www are one site
/** Scheme and host case, default ports and #fragment removed. */
const norm = (url) => { try { const u = new URL(url); u.hash = ''; return u.href; } catch { return url; } };
const strip = (s) => decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/**
 * Every http(s) link in the page: [{ href, text, nofollow, nav }].
 * `nav` is true when the link sits inside <nav>, <header> or <footer>.
 */
export function extractLinks(html, pageUrl) {
  const s = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>/gi, ' ');
  let base = pageUrl;
  const baseHref = tags(s, 'base')[0]?.href;
  if (baseHref) try { base = new URL(baseHref, pageUrl).href; } catch { /* keep the page URL */ }
  const chrome = [...s.matchAll(/<(nav|header|footer)\b[\s\S]*?<\/\1>/gi)].map((m) => [m.index, m.index + m[0].length]);
  const out = [];
  for (const m of s.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const a = attrs(`<a${m[1]}>`);
    const href = (a.href || '').trim();
    if (!href || href.startsWith('#')) continue;
    let u;
    try { u = new URL(href, base); } catch { continue; }
    if (!/^https?:$/.test(u.protocol)) continue;   // mailto:, tel:, javascript: and the rest
    u.hash = '';
    if (href.includes('#') && u.href === norm(pageUrl)) continue;   // a jump inside this page
    const alt = tags(m[2], 'img').map((i) => (i.alt || '').trim()).find(Boolean);
    out.push({
      href: u.href, text: strip(m[2]) || alt || NO_TEXT, nofollow: /\bnofollow\b/i.test(a.rel || ''),
      nav: chrome.some(([from, to]) => m.index >= from && m.index < to),
    });
  }
  return out;
}

// An external target that is really gone. Other 4xx/5xx and timeouts are often bot blocking, so they stay unverified.
const isDead = (r) => r.status === 404 || r.status === 410 || /ENOTFOUND|does not resolve/i.test(r.error || '');

/** What one link needs, given its target's check result `r` (null when unchecked): [{ check, detail, to }]. */
export function classify(link, r) {
  const found = [];
  const add = (check, detail, to = '') => found.push({ check, detail, to });
  const label = `"${link.text}"`;
  if (link.internal && link.https && link.href.startsWith('http:')) add('http-link-on-https-page', `${label} links to http`, link.href.replace('http:', 'https:'));
  if (link.internal && link.text === NO_TEXT) add('empty-anchor', 'No anchor text and no image alt');
  if (!r) return found;
  const failed = r.status === 0 || r.status >= 400;
  if (link.internal) {
    if (failed) add('internal-broken', `${label}: ${r.status ? `HTTP ${r.status}` : r.error}`);
    else if (r.hops >= 2) add('internal-redirect-chain', `${label}: ${r.hops} hops, ends at ${r.final}`, r.final);
    else if (r.hops === 1) add('internal-redirect', `${label}: 1 hop, ends at ${r.final}`, r.final);
    if (r.canonical && r.canonical !== norm(r.final)) add('internal-to-non-canonical', `${label}: canonical is ${r.canonical}`, r.canonical);
    if (r.noindex) add('internal-to-noindex', `${label}: the target is noindex`);
  } else if (isDead(r)) {
    add('external-broken', `${label}: ${r.status ? `HTTP ${r.status}` : 'the host does not resolve'}`);
  } else if (!failed && r.hops > 0) {
    add('external-redirect', `${label}: ${r.hops} hop${r.hops > 1 ? 's' : ''}, ends at ${r.final}`, r.final);
  }
  return found;
}

/** Fetch one target. Internal 200 pages also give their canonical and noindex state. */
async function checkTarget({ url, internal }, known) {
  const r = known.get(url) ?? await fetchPage(url);
  if (r.skippedByLimit) return null;   // the hosted limit stopped the check: the link stays unchecked, not "broken"
  const out ={ status: r.status, error: r.error, hops: r.chain.length - 1, final: r.finalUrl };
  if (internal && r.status === 200) {
    const f = pageFacts(r.body, r.finalUrl);
    out.canonical = f.canonical ? norm(f.canonical) : '';
    out.noindex = /\b(noindex|none)\b/i.test(f.robots) || /noindex/i.test(r.headers['x-robots-tag'] || '');
  }
  return out;
}

/** Issues grouped by target, the most pages affected first, template (sitewide) links ahead of the rest. */
function batchesOf(list, fix) {
  const by = new Map();
  for (const i of list) {
    const b = by.get(i.target) ?? { target: i.target, pages: 0, sitewide: false, priority: false, sources: [],
      fix: i.to ? `Change the link to ${i.to}` : fix };
    b.pages++; b.sitewide ||= i.sitewide; b.priority ||= i.priority; b.sources.push(i.url);
    by.set(i.target, b);
  }
  return [...by.values()].sort((a, b) => b.priority - a.priority || b.sitewide - a.sitewide || b.pages - a.pages);
}

export async function audit({ urls = [], followInternal = false, limit = 25, priorityPatterns = [] } = {}) {
  urls = [...new Set([].concat(urls).map((u) => String(u).trim()).filter(Boolean))];
  if (!urls.length) throw new Error('Give at least one page URL.');
  if (followInternal && urls.length !== 1) throw new Error('To audit the pages a page links to, give exactly one start URL.');
  const maxList = cap('pages', MAX_LIST);
  if (!followInternal && urls.length > maxList) throw new Error(`Give at most ${maxList} URLs${maxList < MAX_LIST ? ' (hosted version; run it locally for more)' : ''}.`);
  limit = cap('pages', Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(limit)) || 25)));

  const load = (list) => mapLimit(list, 4, (u) => fetchPage(u).then((r) => ({ ...r, want: norm(u) })));
  let pages = await load(urls);
  if (followInternal && pages[0].status === 200) {
    const start = pages[0], from = site(start.finalUrl);
    const more = [...new Set(extractLinks(start.body, start.finalUrl)
      .filter((l) => site(l.href) === from && !ASSET.test(new URL(l.href).pathname)).map((l) => l.href))]
      .filter((h) => h !== norm(start.finalUrl) && h !== start.want).slice(0, limit - 1);
    pages = pages.concat(await load(more));
  }
  const loaded = pages.filter((p) => p.status === 200 && !p.error);
  const failedSources = pages.filter((p) => !loaded.includes(p)).map((p) => ({ url: p.want, reason: p.error || `HTTP ${p.status}` }));
  if (!loaded.length) throw new Error(`No page could be loaded: ${failedSources[0].reason}`);

  const links = loaded.flatMap((p) => extractLinks(p.body, p.finalUrl).map((l) => ({
    ...l, source: p.finalUrl, internal: site(l.href) === site(p.finalUrl), https: p.finalUrl.startsWith('https:'),
  })));
  const targets = new Map();   // url -> { url, internal }; internal if any source treats it so
  for (const l of links) targets.set(l.href, { url: l.href, internal: l.internal || !!targets.get(l.href)?.internal });
  const maxTargets = cap('targets', MAX_TARGETS);
  const toCheck = [...targets.values()].slice(0, maxTargets);
  const known = new Map(loaded.map((p) => [p.want, p]));
  const results = new Map();
  await mapLimit(toCheck, 8, async (t) => results.set(t.url, await checkTarget(t, known)));

  const navTargets = new Set(links.filter((l) => l.nav).map((l) => l.href));
  const matches = [].concat(priorityPatterns || []).map((p) => String(p).trim()).filter(Boolean);
  const seen = new Set(), skipped = new Set(), issues = [];
  for (const l of links) {
    const r = results.get(l.href) ?? null;
    if (r && !l.internal && (r.status === 0 || r.status >= 400) && !isDead(r)) skipped.add(l.href);
    for (const f of classify(l, r)) {
      const key = `${f.check}|${l.source}|${l.href}`;
      if (seen.has(key)) continue;
      seen.add(key);
      issues.push({ check: f.check, severity: CHECKS[f.check][0], url: l.source, target: l.href, detail: f.detail, to: f.to,
        sitewide: navTargets.has(l.href), priority: matches.some((p) => l.source.includes(p)) });
    }
  }
  issues.sort((a, b) => b.priority - a.priority || RANK[a.severity] - RANK[b.severity] || b.sitewide - a.sitewide);

  const groups = Object.entries(CHECKS).flatMap(([check, [severity, title, why, fix]]) => {
    const list = issues.filter((i) => i.check === check);
    return list.length ? [{ check, severity, title, why, fix, count: list.length, examples: list.slice(0, 25), batches: batchesOf(list, fix) }] : [];
  }).sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.count - a.count);

  const bySeverity = { high: 0, medium: 0, low: 0 };
  for (const i of issues) bySeverity[i.severity]++;
  const notChecked = targets.size - toCheck.length;
  const checksSkipped = [
    failedSources.length && `${failedSources.length} source page(s) could not be loaded: ${failedSources.map((f) => `${f.url} (${f.reason})`).join('; ')}`,
    skipped.size && `${skipped.size} external URL(s) could not be verified (blocked, rate limited, server error or timeout), so they are not reported as broken`,
    notChecked && `${notChecked} distinct link target(s) were not checked (limit ${maxTargets})`,
  ].filter(Boolean);
  return {
    tool: 'links', target: new URL(loaded[0].finalUrl).origin,
    summary: { sourcePages: loaded.length, linksFound: links.length, distinctTargets: targets.size,
      internalLinks: links.filter((l) => l.internal).length, externalLinks: links.filter((l) => !l.internal).length,
      notChecked, issues: issues.length, bySeverity, checksSkipped, failedSources, capped: issues.length > MAX_ISSUES },
    groups,
    issues: issues.slice(0, MAX_ISSUES),
  };
}

export const routes = {
  'POST /api/links/audit': (b) => audit({ urls: b.urls, followInternal: !!b.followInternal, limit: b.limit, priorityPatterns: b.priorityPatterns }),
};
