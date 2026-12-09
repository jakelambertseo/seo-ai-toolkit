// Robots.txt auditor: an RFC 9309 parser with Google's matching rules, plus the checks a technical SEO runs by hand.
import { fetchPage, mapLimit } from '../lib/fetch.mjs';
import { cap } from '../lib/context.mjs';

const LIMIT = 512000;   // Google reads only the first 500 KiB
const NO_STAR = new Set(['adsbot-google']);   // ignores the * group unless named
const CRAWLERS = [
  ['Googlebot', 'search'], ['Bingbot', 'search'], ['Googlebot-Image', 'search'], ['AdsBot-Google', 'search'],
  ['GPTBot', 'AI training'], ['OAI-SearchBot', 'AI answer'], ['ChatGPT-User', 'AI answer'],
  ['ClaudeBot', 'AI training'], ['Claude-SearchBot', 'AI answer'], ['Claude-User', 'AI answer'],
  ['PerplexityBot', 'AI answer'], ['Perplexity-User', 'AI answer'], ['Google-Extended', 'AI training'],
  ['Applebot-Extended', 'AI training'], ['CCBot', 'AI training'], ['Bytespider', 'AI training'],
  ['Amazonbot', 'AI answer'], ['meta-externalagent', 'AI training'],
];
const ASSET_SAMPLES = ['/css/site.css', '/js/app.js', '/assets/main.js', '/static/app.css', '/scripts/app.js',
  '/styles/main.css', '/wp-content/themes/x/style.css', '/wp-includes/js/jquery.js', '/_next/static/chunks/main.js'];
const SENSITIVE = /(?:^|[/_.\-*])(?:admin|login|signin|internal|intranet|staging|backups?|private|confidential|secret|config)(?=[/?*$]|$)|\.(?:sql|bak|zip|env|tar|gz|git)(?![a-z])/i;
const SHORT_WORDS = ['about', 'account', 'apps', 'articles', 'blog', 'contact', 'news', 'products', 'services', 'shop', 'support'];
const BROAD = {
  '/*?': 'every URL with a query string: pagination, filters, search results and tracking-parameter variants',
  '/*.': 'every URL that contains a dot: .css and .js files, images, PDFs and .html pages',
  '*': 'every URL',
};

// check: [severity, title, why, fix]
const CHECKS = {
  'fetch-error': ['high', 'robots.txt cannot be used', 'A server error, an HTML page, a cross-host redirect or an oversized file makes crawlers ignore or distrust the rules.', 'Serve robots.txt as plain text with a 200 on the same host, under 500 KiB.'],
  'blocks-everything': ['high', 'The whole site is blocked', 'A crawler that cannot crawl any page cannot index or refresh any page.', 'Remove Disallow: / for this crawler, or confirm that the site is meant to be private.'],
  'important-url-blocked': ['high', 'Important URLs are blocked for Googlebot', 'Googlebot cannot fetch these pages, so they cannot rank on their content.', 'Allow the URL with a longer Allow rule, or narrow the Disallow rule.'],
  'blocks-rendering-resources': ['high', 'CSS, JavaScript or asset folders are blocked', 'Googlebot renders pages like a browser; blocked resources can make it see a broken or empty page.', 'Remove the rule, or add Allow rules for the CSS and JS paths.'],
  'broad-wildcard': ['medium', 'Rules that match more than they seem to', 'A catch-all pattern blocks real content that nobody meant to block.', 'Write the narrowest pattern that does the job, with a leading slash and a trailing slash or $ where it fits.'],
  'sensitive-path-exposed': ['medium', 'The file advertises private paths', 'robots.txt is public, so each listed path tells everyone where private areas are, and Disallow does not protect them.', 'Put private areas behind authentication or noindex, and remove them from robots.txt.'],
  'conflicting-rules': ['medium', 'Conflicting or dead rules', 'Allow and Disallow rules that cancel out leave the intent unclear and one of them never applies.', 'Delete the rule that never decides, or make the two paths different.'],
  syntax: ['medium', 'Syntax problems', 'Crawlers skip lines they cannot parse, so the rule you wrote may not apply.', 'Fix each line: one directive per line, "Name: value", paths starting with / or *.'],
  'noindex-directive': ['medium', 'Noindex lines in robots.txt', 'Google stopped supporting Noindex in robots.txt in 2019, so these lines do nothing.', 'Use a noindex robots meta tag or X-Robots-Tag header on the page instead.'],
  'crawl-delay': ['low', 'Crawl-delay is set', 'Google ignores Crawl-delay, and other crawlers read it differently.', 'Control Googlebot with server capacity and Search Console; keep Crawl-delay only for crawlers that honour it.'],
  'no-sitemap': ['medium', 'No Sitemap line', 'Crawlers that read robots.txt find your sitemap there; without it they depend on other signals.', 'Add an absolute Sitemap: URL.'],
  'sitemap-relative-or-unreachable': ['medium', 'Sitemap URLs that cannot be used', 'A relative or broken Sitemap URL gives crawlers nothing to read.', 'List absolute URLs that return 200.'],
  'duplicate-groups': ['low', 'The same crawler has several groups', 'Google merges them, but other crawlers may read only one.', 'Merge the groups into one per user-agent.'],
  'ai-crawlers': ['low', 'AI crawler access (information)', 'Which AI crawlers can read the site affects training use and AI answers that cite you.', 'Decide per crawler, and make the rules match that decision.'],
  'robots-missing': ['low', 'No robots.txt file', 'Crawlers treat a missing file as permission to crawl everything.', 'Add a robots.txt with at least a Sitemap line if you want to control crawling.'],
};

const toRegex = (pat) => {
  const end = pat.endsWith('$');
  const core = end ? pat.slice(0, -1) : pat;
  return new RegExp('^' + core.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + (end ? '$' : ''));
};

/** Parse robots.txt text. Rules keep their line number; problems with the file go in `syntax`. */
export function parseRobots(text) {
  const p = { groups: [], sitemaps: [], crawlDelays: [], noindex: [], syntax: [], sizeBytes: Buffer.byteLength(text) };
  let group = null, open = false;   // open: the last directive was a user-agent, so the next one joins the group
  text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/).forEach((raw, i) => {
    const line = i + 1, body = raw.split('#')[0].trim();
    const bad = (kind, detail) => p.syntax.push({ kind, line, detail });
    if (!body) return;
    if (raw.includes('\uFEFF')) bad('bom', 'A byte order mark in the middle of the file can corrupt the directive that follows it.');
    const colon = body.indexOf(':');
    if (colon < 0) return bad('missing-colon', `"${body}" has no colon, so crawlers skip the line.`);
    const name = body.slice(0, colon).trim().toLowerCase(), value = body.slice(colon + 1).trim();
    if (name === 'sitemap') return p.sitemaps.push({ url: value, line });
    if (name === 'user-agent') {
      if (!open) { group = { agents: [], rules: [] }; p.groups.push(group); }
      open = true;
      return group.agents.push({ name: value.toLowerCase().split('/')[0], line });
    }
    open = false;
    if (name === 'allow' || name === 'disallow') {
      if (!group) return bad('rule-before-agent', `"${body}" comes before any User-agent line, so it applies to no crawler.`);
      if (!value) return;   // an empty rule allows everything
      if (!/^[/*]/.test(value)) return bad('no-leading-slash', `"${value}" must start with / or *. Google ignores it; other crawlers may match it anywhere in a URL.`);
      if (/[^\x00-\x7f]/.test(value)) bad('non-ascii', `"${value}" has non-ASCII characters; write them percent-encoded.`);
      group.rules.push({ type: name, path: value, line, re: toRegex(value), label: `${name === 'allow' ? 'Allow' : 'Disallow'}: ${value}` });
    } else if (name === 'crawl-delay') p.crawlDelays.push({ agents: group ? group.agents.map((a) => a.name) : [], value, line });
    else if (name === 'noindex') p.noindex.push({ value, line });
    else bad('unknown-directive', `"${name}" is not a robots.txt directive that Google supports, so it is ignored.`);
  });
  return p;
}

/** The group a crawler obeys: the longest user-agent name that matches its product token, else `*`. */
function applicable(p, ua) {
  const token = ua.toLowerCase().split('/')[0];
  const names = p.groups.flatMap((g) => g.agents.map((a) => a.name));
  let best = '';
  for (const n of names) if (n !== '*' && (n === token || token.startsWith(n + '-')) && n.length > best.length) best = n;
  if (!best && names.includes('*') && !NO_STAR.has(token)) best = '*';
  const rules = best ? p.groups.filter((g) => g.agents.some((a) => a.name === best)).flatMap((g) => g.rules) : [];
  return { agent: best, rules };
}

/** Longest matching rule wins; Allow wins a tie. */
function decide(p, ua, urlPath) {
  const path = urlPath.startsWith('/') ? urlPath : '/' + urlPath;
  const { agent, rules } = applicable(p, ua);
  let hit = null;
  for (const r of rules) {
    if (!r.re.test(path)) continue;
    if (!hit || r.path.length > hit.path.length || (r.path.length === hit.path.length && r.type === 'allow')) hit = r;
  }
  return { allowed: !hit || hit.type === 'allow', hit, agent, rules };
}

export function isAllowed(parsed, userAgent, urlPath) {
  const d = decide(parsed, userAgent, urlPath);
  return { allowed: d.allowed, rule: d.hit?.label ?? null, line: d.hit?.line ?? null };
}

async function fetchRobots(url, add) {
  const r = await fetchPage(url);
  if (!r.status) throw new Error(`Could not fetch ${url}: ${r.error}`);
  const host = (u) => new URL(u).hostname;
  if (host(r.finalUrl) !== host(url)) add('fetch-error', `robots.txt redirects to another host (${r.finalUrl}). Google follows it, but the rules then come from a different host than the one you audited.`);
  if (r.status >= 500 || r.status === 429) { add('fetch-error', `robots.txt returns ${r.status}. Search engines treat the whole site as blocked until it recovers.`); return null; }
  if (r.status >= 400) { add('robots-missing', `robots.txt returns ${r.status}, so everything is allowed.`); return ''; }
  if (/html/i.test(r.headers['content-type'] || '') || /^\s*<(!doctype|html)/i.test(r.body)) { add('fetch-error', 'robots.txt is an HTML page, not a text file. Crawlers cannot read rules from it.'); return null; }
  const size = Buffer.byteLength(r.body);
  if (size > LIMIT) add('fetch-error', `robots.txt is ${size} bytes. Google reads only the first 500 KiB (${LIMIT} bytes) and ignores the rest.`);
  return r.body;
}

export async function audit({ site, robotsTxt, importantUrls = [] }) {
  const pasted = Boolean(robotsTxt?.trim());
  let origin = '';
  if (site?.trim()) {
    try { origin = new URL(/^https?:\/\//i.test(site.trim()) ? site.trim() : `https://${site.trim()}`).origin; }
    catch { throw new Error(`Not a valid site URL: ${site}`); }
  }
  if (!pasted && !origin) throw new Error('Give a site URL or paste a robots.txt.');
  const robotsUrl = origin ? `${origin}/robots.txt` : 'pasted robots.txt';
  const issues = [], skipped = [];
  const add = (check, detail, target = '', url = robotsUrl) => issues.push({ check, severity: CHECKS[check][0], url, target, detail });

  const text = pasted ? robotsTxt : await fetchRobots(robotsUrl, add);
  let parsed = null;
  if (text === null) skipped.push('All rule checks: robots.txt could not be read.');
  else {
    const size = Buffer.byteLength(text);
    parsed = parseRobots(size > LIMIT ? Buffer.from(text).subarray(0, LIMIT).toString() : text);
    parsed.sizeBytes = size;
    await runChecks(parsed, { importantUrls, origin, add, skipped });
  }
  return finish(origin || robotsUrl, parsed, issues, skipped, importantUrls, origin);
}

async function runChecks(p, { importantUrls, origin, add, skipped }) {
  const line = (n, s) => `Line ${n}: ${s}`;
  const rules = p.groups.flatMap((g) => g.rules);
  const disallows = rules.filter((r) => r.type === 'disallow');

  for (const ua of ['*', 'Googlebot']) {
    const { hit } = decide(p, ua, '/');
    if (hit?.type === 'disallow' && /^\/\*?$/.test(hit.path)) add('blocks-everything', line(hit.line, `${hit.label} blocks ${ua === '*' ? 'every crawler without its own group' : 'Googlebot'} from the whole site.`), hit.label);
  }
  for (const u of importantUrls) {
    const { hit, allowed } = decide(p, 'Googlebot', pathOf(u, origin));
    if (!allowed) add('important-url-blocked', line(hit.line, `Googlebot is blocked from ${u} by ${hit.label}.`), hit.label, u);
  }
  const seen = new Set();
  for (const path of ASSET_SAMPLES) {
    const { hit } = decide(p, 'Googlebot', path);
    if (hit?.type !== 'disallow' || /^\/\*?$/.test(hit.path) || seen.has(hit)) continue;
    seen.add(hit);
    add('blocks-rendering-resources', line(hit.line, `${hit.label} blocks files such as ${path} that Googlebot needs to render pages.`), hit.label);
  }
  for (const r of disallows) {
    const core = r.path.replace(/(?<=.)\*+$/, '');
    let what = BROAD[core];
    if (!what && /^\/?\*+[^*$/]{1,2}$/.test(core)) what = `every URL that contains "${core.replace(/^\/?\*+/, '')}" anywhere`;
    if (!what && /^\/[a-z0-9]{1,2}$/i.test(r.path)) {
      const eg = SHORT_WORDS.filter((w) => w.startsWith(r.path.slice(1).toLowerCase())).slice(0, 3).map((w) => `/${w}`);
      what = `every path that starts with "${r.path}"${eg.length ? `, such as ${eg.join(', ')}` : ''}`;
    }
    if (what) add('broad-wildcard', line(r.line, `${r.label} also matches ${what}.`), r.label);
    if (SENSITIVE.test(r.path) && !r.path.startsWith('/wp-admin')) add('sensitive-path-exposed', line(r.line, `${r.label} tells anyone who reads robots.txt where a private area is. Disallow does not protect it.`), r.label);
  }
  const dup = new Set();
  for (const name of new Set(p.groups.flatMap((g) => g.agents.map((a) => a.name)))) {
    const rs = p.groups.filter((g) => g.agents.some((a) => a.name === name)).flatMap((g) => g.rules);
    for (const a of rs.filter((r) => r.type === 'allow')) for (const d of rs.filter((r) => r.type === 'disallow')) {
      const key = `${a.line}-${d.line}`;
      if (dup.has(key)) continue;
      const [short, long] = a.path.length <= d.path.length ? [a, d] : [d, a];
      if (a.path === d.path) add('conflicting-rules', line(Math.max(a.line, d.line), `${a.label} (line ${a.line}) and ${d.label} (line ${d.line}) have the same length; Allow wins the tie.`), d.label);
      else if (long.path.length > short.path.length && !/[*$]/.test(short.path) && long.re.test(short.path) && long.re.test(short.path + 'x')) add('conflicting-rules', line(short.line, `${short.label} never applies: ${long.label} (line ${long.line}) is longer, opposite, and covers every URL it matches.`), short.label);
      else continue;
      dup.add(key);
    }
  }
  for (const s of p.syntax) add('syntax', line(s.line, s.detail), s.kind);
  for (const n of p.noindex) add('noindex-directive', line(n.line, `"Noindex: ${n.value}" is ignored by Google.`), 'Noindex');
  for (const c of p.crawlDelays) add('crawl-delay', line(c.line, `Crawl-delay: ${c.value}${c.agents.length ? ` for ${c.agents.join(', ')}` : ''} is ignored by Google.`), 'Crawl-delay');
  if (!p.sitemaps.length) add('no-sitemap', 'No Sitemap line in robots.txt.');
  const maxSitemaps = cap('children', 10);
  if (p.sitemaps.length > maxSitemaps) skipped.push(`Sitemap fetch: only the first ${maxSitemaps} of ${p.sitemaps.length} Sitemap lines were requested.`);
  const problems = await mapLimit(p.sitemaps.slice(0, maxSitemaps), 5, async (s) => {
    if (!/^https?:\/\//i.test(s.url)) return line(s.line, `"${s.url}" is not an absolute URL.`);
    const r = await fetchPage(s.url);
    return r.status === 200 || r.skippedByLimit ? null : line(s.line, `${s.url} returns ${r.status || r.error}, not 200.`);
  });
  problems.forEach((d, i) => d && add('sitemap-relative-or-unreachable', d, p.sitemaps[i].url));
  for (const [name, agents] of Object.entries(Object.groupBy(p.groups.flatMap((g, i) => g.agents.map((a) => ({ ...a, i }))), (a) => a.name))) {
    const ids = [...new Set(agents.map((a) => a.i))];
    if (ids.length > 1) add('duplicate-groups', `"${name}" appears in ${ids.length} groups (lines ${agents.map((a) => a.line).join(', ')}).`, name);
  }
}

const pathOf = (u, origin) => { try { const x = new URL(u, origin || 'https://example.invalid'); return x.pathname + x.search; } catch { return u; } };

function finish(target, p, issues, skipped, importantUrls, origin) {
  let crawlers = [], tested = [];
  if (p) {
    crawlers = CRAWLERS.map(([name, kind]) => {
      const d = decide(p, name, '/');
      return { name, kind, group: d.agent || 'none', allowed: d.allowed, rule: d.hit?.label ?? null, line: d.hit?.line ?? null, disallowRules: d.rules.filter((r) => r.type === 'disallow').length };
    });
    for (const c of crawlers.filter((c) => c.kind !== 'search')) {
      issues.push({ check: 'ai-crawlers', severity: 'low', url: target, target: c.name,
        detail: `${c.name} (${c.kind}) is ${c.allowed ? 'allowed' : 'blocked'} on the home page${c.rule ? ` by ${c.rule} (line ${c.line})` : ' (no rule applies)'}.` });
    }
    tested = importantUrls.map((url) => ({ url, results: Object.fromEntries(['Googlebot', 'GPTBot', 'ClaudeBot'].map((ua) => {
      const { allowed, hit } = decide(p, ua, pathOf(url, origin));
      return [ua, { allowed, rule: hit?.label ?? null, line: hit?.line ?? null }];
    })) }));
  }
  const rank = { high: 0, medium: 1, low: 2 };
  const byCheck = Object.groupBy(issues, (i) => i.check);
  const groups = Object.entries(byCheck).map(([check, list]) => {
    const [severity, title, why, fix] = CHECKS[check];
    return { check, severity, title, why, fix, count: list.length, examples: list.slice(0, 25) };
  }).sort((a, b) => rank[a.severity] - rank[b.severity] || b.count - a.count);
  const bySeverity = { high: 0, medium: 0, low: 0 };
  for (const i of issues) bySeverity[i.severity]++;
  return {
    tool: 'robots', target,
    summary: { groups: p?.groups.length ?? 0, rules: p ? p.groups.reduce((n, g) => n + g.rules.length, 0) : 0, sitemaps: p?.sitemaps.length ?? 0,
      sizeBytes: p?.sizeBytes ?? 0, bySeverity, checksSkipped: skipped, capped: issues.length > 5000 },
    groups, issues: issues.slice(0, 5000), crawlers, tested,
  };
}

export const routes = { 'POST /api/robots/audit': (body) => audit(body) };
