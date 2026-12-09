// On-Page Elements: titles, descriptions, headings, images and schema across a set of URLs, plus optional AI rewrites.
import { z } from 'zod';
import { fetchPage, mapLimit } from '../lib/fetch.mjs';
import { pageFacts, textBlocks, wordCount, tags, decodeEntities } from '../lib/html.mjs';
import { askJson } from '../lib/claude.mjs';
import { cap } from '../lib/context.mjs';

const MAX_URLS = 50, MAX_ISSUES = 5000, MAX_REWRITES = 20;
const TITLE_MAX = 60, DESC_MIN = 120, DESC_MAX = 155;

// Fields Google needs for a rich result. 'a|b' means any one of them will do.
const REQUIRED = {
  Organization: ['name', 'url'], BreadcrumbList: ['itemListElement'], Article: ['headline'], NewsArticle: ['headline'],
  BlogPosting: ['headline'], Product: ['name', 'offers|review|aggregateRating'], FAQPage: ['mainEntity'], LocalBusiness: ['name', 'address'],
};

const CHECKS = {
  'page-not-200': ['high', 'Pages that do not return 200', 'A page that errors or redirects away cannot rank, and links to it are wasted.', 'Fix the page, or remove it from the list and from internal links.'],
  'missing-h1': ['high', 'Pages without an H1', 'The H1 tells search engines and visitors what the page is about.', 'Add one H1 that names the page topic.'],
  'empty-h1': ['high', 'Empty H1', 'An empty H1 gives no signal about the topic.', 'Put the page topic in the H1 text.'],
  'multiple-h1': ['medium', 'More than one H1', 'Several H1s dilute the main topic and blur the page outline.', 'Keep one H1 and make the others H2 or lower.'],
  'missing-title': ['high', 'Pages without a title', 'The title is the main ranking and click signal in results.', 'Write a unique title with the main topic first.'],
  'title-too-long': ['low', 'Titles over 60 characters', 'Long titles are cut off in search results.', 'Shorten the title to 60 characters or fewer, main topic first.'],
  'title-too-short': ['medium', 'Titles under 15 characters', 'A very short title wastes space to describe the page.', 'Expand the title with the topic and the brand.'],
  'duplicate-title': ['high', 'Duplicate titles', 'The same title on several URLs makes the pages compete and hides which one matters.', 'Give every page its own title.'],
  'missing-description': ['medium', 'Pages without a meta description', 'Search engines will pick random text, which lowers click-through.', 'Write a 120 to 155 character description with a reason to click.'],
  'description-too-long': ['low', 'Descriptions over 160 characters', 'Long descriptions are cut off in results.', 'Shorten the description to 155 characters or fewer.'],
  'description-too-short': ['low', 'Descriptions under 50 characters', 'A short description leaves room unused in results.', 'Expand it to 120 to 155 characters.'],
  'duplicate-description': ['medium', 'Duplicate descriptions', 'Identical descriptions do not help a searcher choose between the pages.', 'Write a description for each page.'],
  'heading-skip': ['low', 'Skipped heading levels', 'Skipped levels weaken the page outline for screen readers and crawlers.', 'Use the next level down, for example h3 after h2.'],
  'images-missing-alt': ['medium', 'Images without alt text', 'Missing alt text hurts accessibility and image search.', 'Add short descriptive alt text; use alt="" only for decoration.'],
  'schema-invalid-json': ['high', 'Structured data that does not parse', 'Search engines ignore a JSON-LD block they cannot parse.', 'Fix the JSON syntax and test it in the Rich Results Test.'],
  'schema-missing': ['medium', 'Pages without structured data', 'No JSON-LD means no chance of rich results.', 'Add JSON-LD that fits the page type.'],
  'schema-missing-fields': ['medium', 'Structured data missing required fields', 'Without the required fields the markup is not eligible for rich results.', 'Add the missing fields to the JSON-LD.'],
  'missing-viewport': ['medium', 'No viewport meta tag', 'Without it mobile browsers render the page zoomed out.', 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.'],
  'missing-lang': ['low', 'No lang attribute on <html>', 'The language hint helps search engines and screen readers.', 'Add lang to the html element, for example lang="en".'],
  'missing-canonical': ['low', 'No canonical link', 'Without a canonical, duplicate URL variants can split ranking signals.', 'Add a self-referencing canonical link.'],
  'missing-open-graph': ['low', 'Missing Open Graph tags', 'Shared links show without a proper title, description or image.', 'Add og:title, og:description and og:image.'],
  'thin-content': ['low', 'Pages under 150 words', 'Very little text gives search engines little to rank the page for.', 'Add useful content or merge the page into a stronger one.'],
  noindex: ['medium', 'Pages set to noindex', 'These pages are kept out of search results. Check that this is on purpose.', 'Remove noindex from pages that should rank.'],
};
const DUPLICATE = { 'duplicate-title': 'title', 'duplicate-description': 'description' };
const TITLE_DESC_CHECKS = ['missing-title', 'title-too-long', 'title-too-short', 'duplicate-title',
  'missing-description', 'description-too-long', 'description-too-short', 'duplicate-description'];

const textOf = (s) => decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const filled = (v) => v != null && v !== '' && !(Array.isArray(v) && !v.length);
const typeName = (t) => String(t).split(/[/#]/).pop();

/** Schema nodes of one parsed JSON-LD block: the block itself and every item of its @graph. */
function schemaNodes(data) {
  const roots = Array.isArray(data) ? data : [data];
  return roots.flatMap((n) => (n && typeof n === 'object' ? [n, ...(Array.isArray(n['@graph']) ? n['@graph'] : [])] : []))
    .filter((n) => n && typeof n === 'object' && n['@type']);
}

/** Everything the checks need from one HTML page. No network. */
export function readPage(html, url) {
  const facts = pageFacts(html, url);
  const clean = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ');
  const outline = [...clean.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)].map((m) => ({ level: +m[1], text: textOf(m[2]) }));
  const metas = tags(html, 'meta');
  const metaBy = (key, val) => metas.find((m) => (m[key] || '').toLowerCase() === val)?.content?.trim() || '';
  const imgs = tags(html, 'img');
  const src = (i) => { const s = i.src || i['data-src']; try { return s ? new URL(s, url).href : '(no src)'; } catch { return s; } };
  const schemaErrors = [], nodes = [];
  for (const raw of facts.jsonLd) {
    try { nodes.push(...schemaNodes(JSON.parse(raw))); } catch (e) { schemaErrors.push(e.message); }
  }
  const blocks = textBlocks(html);
  const text = blocks.map((b) => b.text).join(' ');
  return {
    url, title: facts.title, description: facts.description, canonical: facts.canonical, robots: facts.robots, lang: facts.lang,
    h1: outline.filter((h) => h.level === 1).map((h) => h.text), outline,
    viewport: metaBy('name', 'viewport'),
    og: { title: metaBy('property', 'og:title'), description: metaBy('property', 'og:description'), image: metaBy('property', 'og:image') },
    images: { count: imgs.length, missingAlt: imgs.filter((i) => !('alt' in i)).map(src), emptyAlt: imgs.filter((i) => i.alt === '').length },
    schema: { blocks: facts.jsonLd.length, types: [...new Set(nodes.flatMap((n) => [].concat(n['@type']).map(typeName)))], errors: schemaErrors, nodes },
    wordCount: wordCount(text), excerpt: text.split(/\s+/).slice(0, 300).join(' '),
  };
}

/** The first heading level jump (h2 to h4) on a page, or null. */
const headingSkips = (outline) => outline.flatMap((h, i) => (i && h.level > outline[i - 1].level + 1 ? [`h${outline[i - 1].level} to h${h.level} ("${h.text.slice(0, 40)}")`] : []));

/** Required fields a node of a common type lacks, written as a list of strings. */
const missingFields = (node) => [].concat(node['@type']).map(typeName).filter((t) => Object.hasOwn(REQUIRED, t)).flatMap((t) => {
  const lacking = REQUIRED[t].filter((req) => !req.split('|').some((k) => filled(node[k]))).map((r) => r.replaceAll('|', ' or '));
  return lacking.length ? [`${t} is missing ${lacking.join(', ')}`] : [];
});

/** All issues for the pages that returned 200 HTML. Pure: no network. */
export function checkPages(pages) {
  const issues = [];
  const add = (check, url, detail) => issues.push({ check, severity: CHECKS[check][0], url, detail });
  for (const p of pages.filter((x) => x.status !== 200 || x.error)) add('page-not-200', p.url, p.error || `The URL returned ${p.status || 'no response'}.`);
  const ok = pages.filter((p) => p.status === 200 && !p.error);
  for (const p of ok) {
    const { title, description: desc, h1, outline, images, schema } = p;
    if (!h1.length) add('missing-h1', p.url, outline.length ? `The top heading is an h${outline[0].level}: change it to an h1.` : 'The page has no headings.');
    if (h1.length && h1.every((t) => !t)) add('empty-h1', p.url, 'The h1 has no text.');
    if (h1.length > 1) add('multiple-h1', p.url, `${h1.length} h1 elements: ${h1.map((t) => `"${t}"`).join(', ')}.`);
    if (!title) add('missing-title', p.url, 'The page has no title.');
    else if (title.length > TITLE_MAX) add('title-too-long', p.url, `${title.length} characters: "${title}".`);
    else if (title.length < 15) add('title-too-short', p.url, `${title.length} characters: "${title}".`);
    if (!desc) add('missing-description', p.url, 'The page has no meta description.');
    else if (desc.length > 160) add('description-too-long', p.url, `${desc.length} characters.`);
    else if (desc.length < 50) add('description-too-short', p.url, `${desc.length} characters: "${desc}".`);
    const skips = headingSkips(outline);
    if (skips.length) add('heading-skip', p.url, `The outline jumps ${skips.slice(0, 3).join('; ')}${skips.length > 3 ? ` and ${skips.length - 3} more` : ''}.`);
    if (images.missingAlt.length) {
      add('images-missing-alt', p.url, `${images.missingAlt.length} of ${images.count} images have no alt attribute (${images.emptyAlt} have alt="" and are fine): ${images.missingAlt.slice(0, 5).join(', ')}${images.missingAlt.length > 5 ? ' ...' : ''}`);
    }
    schema.errors.forEach((e) => add('schema-invalid-json', p.url, `A JSON-LD block does not parse: ${e}`));
    if (!schema.blocks) add('schema-missing', p.url, 'The page has no JSON-LD.');
    schema.nodes.flatMap(missingFields).forEach((d) => add('schema-missing-fields', p.url, d));
    if (!p.viewport) add('missing-viewport', p.url, 'No viewport meta tag.');
    if (!p.lang) add('missing-lang', p.url, 'The html element has no lang attribute.');
    if (!p.canonical) add('missing-canonical', p.url, 'No canonical link.');
    const lackingOg = ['title', 'description', 'image'].filter((k) => !p.og[k]);
    if (lackingOg.length) add('missing-open-graph', p.url, `Missing og:${lackingOg.join(', og:')}.`);
    if (p.wordCount < 150) add('thin-content', p.url, `${p.wordCount} words of main text.`);
    if (/noindex/i.test(p.robots)) add('noindex', p.url, `Meta robots is "${p.robots}".`);
  }
  for (const [check, field] of Object.entries(DUPLICATE)) {
    const byValue = Map.groupBy(ok.filter((p) => p[field]), (p) => p[field].trim().toLowerCase());
    for (const same of byValue.values()) {
      if (same.length < 2) continue;
      for (const p of same) {
        const others = same.filter((o) => o !== p).map((o) => o.url);
        add(check, p.url, `Same ${field} as ${others.slice(0, 3).join(', ')}${others.length > 3 ? ` and ${others.length - 3} more` : ''}: "${p[field]}"`);
      }
    }
  }
  return issues;
}

const REWRITE_SYSTEM = `You write search result titles and descriptions.
- Title: at most ${TITLE_MAX} characters, main topic first.
- Description: ${DESC_MIN} to ${DESC_MAX} characters. Say what the page offers and give a reason to click.
- Use only facts present in the supplied page text. Never invent offers, prices or claims.
- Keep the brand name when the current title has one.
Also give "reason": one sentence on what you changed and why.`;
const RewriteSchema = z.object({ title: z.string(), description: z.string(), reason: z.string() });

/** One Claude call per page that has a title or description issue. Never throws: failures go in `error`. */
async function rewritePages(pages, issues, ask) {
  const issuesOf = (url) => issues.filter((i) => i.url === url && TITLE_DESC_CHECKS.includes(i.check));
  const wanted = pages.filter((p) => p.status === 200 && !p.error && issuesOf(p.url).length);
  const todo = wanted.slice(0, cap('rewrites', MAX_REWRITES));
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const errors = [];
  const rewrites = (await mapLimit(todo, 4, async (p) => {
    const content = JSON.stringify({ currentTitle: p.title, currentDescription: p.description, h1: p.h1[0] || '', pageText: p.excerpt,
      issues: issuesOf(p.url).map((i) => `${i.check}: ${i.detail}`) });
    try {
      const { data, usage: u } = await ask({ system: REWRITE_SYSTEM, content, schema: RewriteSchema, maxTokens: 600 });
      for (const k of Object.keys(usage)) usage[k] += u?.[k] || 0;
      return { url: p.url, currentTitle: p.title, title: data.title, currentDescription: p.description, description: data.description,
        reason: data.reason, overLength: data.title.length > TITLE_MAX || data.description.length > DESC_MAX };
    } catch (e) { errors.push(e.message); return null; }
  })).filter(Boolean);
  return { rewrites, usage, rewritesSkipped: wanted.length - todo.length,
    ...(errors.length && { rewriteError: errors.length === todo.length ? errors[0] : `${errors.length} of ${todo.length} rewrites failed: ${errors[0]}` }) };
}

function buildGroups(issues) {
  const rank = { high: 0, medium: 1, low: 2 };
  return [...Map.groupBy(issues, (i) => i.check)].map(([check, items]) => {
    const [severity, title, why, fix] = CHECKS[check];
    return { check, severity, title, why, fix, count: items.length, examples: items.slice(0, 25) };
  }).sort((a, b) => rank[a.severity] - rank[b.severity] || b.count - a.count);
}

export async function audit({ urls, rewrite }, ask = askJson) {
  const list = [...new Set((urls || []).map((u) => String(u).trim()).filter(Boolean))];
  if (!list.length) throw new Error('Give at least one page URL.');
  const maxUrls = cap('pages', MAX_URLS);
  if (list.length > maxUrls) throw new Error(`Give at most ${maxUrls} URLs (got ${list.length})${maxUrls < MAX_URLS ? '; the hosted version takes fewer, run it locally for more' : ''}.`);
  const pages = (await mapLimit(list, 6, async (url) => {
    const r = await fetchPage(url);
    if (r.skippedByLimit) return null;   // stopped by the hosted limit: left out, not reported as a failed page
    const html = /html/i.test(r.headers['content-type'] || '') || /<html|<body|<head/i.test(r.body.slice(0, 2000));
    if (r.status === 200 && !html) return { url, status: r.status, error: 'The URL returned 200 but the content is not HTML.' };
    return r.status === 200 ? { ...readPage(r.body, r.finalUrl), url, status: 200 } : { url, status: r.status, error: r.error };
  })).filter(Boolean);
  const all = checkPages(pages);
  const issues = all.slice(0, MAX_ISSUES);
  const count = (s) => issues.filter((i) => i.severity === s).length;
  const result = {
    tool: 'onpage', target: list.length === 1 ? list[0] : `${list.length} pages`,
    summary: { pages: pages.length, pagesOk: pages.filter((p) => p.status === 200 && !p.error).length, issues: all.length,
      bySeverity: { high: count('high'), medium: count('medium'), low: count('low') }, checksSkipped: [], capped: all.length > MAX_ISSUES },
    groups: buildGroups(issues), issues,
    pages: pages.map((p) => ({ url: p.url, status: p.status, title: p.title ?? '', titleLength: p.title?.length ?? 0, description: p.description ?? '',
      descriptionLength: p.description?.length ?? 0, h1: p.h1?.[0] ?? '', h1Count: p.h1?.length ?? 0, wordCount: p.wordCount ?? 0,
      schemaTypes: p.schema?.types ?? [], issues: all.filter((i) => i.url === p.url).length })),
  };
  if (rewrite) Object.assign(result, await rewritePages(pages, all, ask));
  return result;
}

export const routes = { 'POST /api/onpage/audit': async (body) => audit(body || {}) };
