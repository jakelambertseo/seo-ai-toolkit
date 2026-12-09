// Technical SEO Overview: runs every audit on a site, then writes the document leadership reads
// (executive summary, priority table, and problems / impact / solutions per area).
import { z } from 'zod';
import { askJson } from '../lib/claude.mjs';
import { fetchPage } from '../lib/fetch.mjs';
import { cap as hostedCap, scoped } from '../lib/context.mjs';
import { audit as robotsAudit } from './robots.mjs';
import { audit as sitemapAudit } from './sitemap.mjs';
import { audit as hreflangAudit } from './hreflang.mjs';
import { audit as linksAudit } from './links.mjs';
import { audit as onpageAudit } from './onpage.mjs';

// The order search engines work in: they crawl, then index, then render and rank.
export const AREAS = {
  robots: { name: 'Robots.txt', bucket: 'Crawling' },
  sitemap: { name: 'XML Sitemap', bucket: 'Crawling' },
  links: { name: 'Links', bucket: 'Indexing' },
  hreflang: { name: 'Hreflang', bucket: 'Indexing' },
  onpage: { name: 'On-Page Elements', bucket: 'Rendering' },
};
const RANK = { high: 0, medium: 1, low: 2 };
const cap = (s) => s[0].toUpperCase() + s.slice(1);

/** The sitemap URL a site declares in robots.txt, else the conventional /sitemap.xml. */
export async function findSitemap(origin) {
  const r = await fetchPage(`${origin}/robots.txt`);
  const declared = r.status === 200 ? r.body.match(/^\s*sitemap:\s*(\S+)/im)?.[1] : '';
  return declared || `${origin}/sitemap.xml`;
}

/** Run the five audits side by side. One failing audit does not stop the others. */
export function runAudits(input, audits) {
  // Hosted: the five audits share one request budget, so each gets a small slice of it.
  return scoped({ pages: 4, children: 2, targets: 8 }, () => runAllAudits(input, audits));
}

async function runAllAudits({ site, sitemapUrl, urls = [] }, audits = { robotsAudit, sitemapAudit, hreflangAudit, linksAudit, onpageAudit }) {
  const origin = new URL(site).origin;
  const pages = urls.length ? urls : [site];
  const sitemap = sitemapUrl || await findSitemap(origin);
  const jobs = {
    robots: () => audits.robotsAudit({ site: origin, importantUrls: pages }),
    sitemap: () => audits.sitemapAudit({ sitemapUrl: sitemap, limit: 60, sample: true }),
    hreflang: () => audits.hreflangAudit({ sitemapUrl: sitemap, crawl: false }),
    links: () => audits.linksAudit({ urls: pages.slice(0, hostedCap('pages', 5)) }),
    onpage: () => audits.onpageAudit({ urls: pages.slice(0, hostedCap('pages', 20)), rewrite: false }),
  };
  const names = Object.keys(jobs);
  const settled = await Promise.allSettled(names.map((n) => jobs[n]()));
  return { sitemap, audits: Object.fromEntries(names.map((n, i) => [n, settled[i].status === 'fulfilled' ? settled[i].value : { error: settled[i].reason.message }])) };
}

/** The findings, cut down to what a writer needs: counts, the reason, the fix, and two examples per group. */
export function digest(audits) {
  return Object.entries(audits).map(([key, a]) => a.error
    ? { area: AREAS[key].name, bucket: AREAS[key].bucket, failed: a.error }
    : { area: AREAS[key].name, bucket: AREAS[key].bucket, summary: a.summary,
        findings: (a.groups || []).map((g) => ({ severity: g.severity, title: g.title, count: g.count, why: g.why, fix: g.fix,
          examples: (g.examples || []).slice(0, 2).map((e) => [e.url, e.target, e.detail].filter(Boolean).join(' | ').slice(0, 240)) })) });
}

const Doc = z.object({
  headline: z.string(),
  summary: z.array(z.string()),
  risks: z.array(z.string()),
  outcomes: z.array(z.string()),
  priorities: z.array(z.object({ priority: z.enum(['High', 'Medium', 'Low']), bucket: z.enum(['Crawling', 'Indexing', 'Rendering']), area: z.string(), reason: z.string() })),
  sections: z.array(z.object({ area: z.string(), intro: z.string(), problems: z.array(z.string()), impact: z.array(z.string()), solutions: z.array(z.string()) })),
});

const SYSTEM = `You write the technical SEO overview that a company's marketing and product leaders read before they fund fixes.
You receive the findings of automated audits for one site, as JSON.
Rules:
- Use only what the findings support. Every number you state must come from the findings. Never invent traffic, revenue or ranking figures.
- Plain business language. Explain a technical term the first time you use it, in a few words.
- headline: one sentence on the overall state of the site's technical SEO.
- summary: 2 or 3 short paragraphs for an executive: what is wrong, why it limits organic search results, what fixing it makes possible.
- risks: what the company faces if nothing is fixed. outcomes: what the fixes are meant to achieve. 3 to 5 items each.
- priorities: one row per area that has findings, ordered by priority. Weigh where the search process starts (crawling comes before indexing, indexing before rendering) together with severity and counts.
- sections: one per area with findings, in priority order. problems: what is wrong, with counts. impact: the effect on search engines, users or cost. solutions: concrete actions, including one that stops the problem from coming back (monitoring, a publishing check, training).
- If an audit failed or a check was skipped, say so in that section. Do not write a section for an area with no findings; name those areas as healthy in the summary.`;

/** The same document built without a model: used when Claude is not available, so the tool still gives a result. */
export function fallbackDocument(site, audits) {
  const areas = Object.entries(audits).filter(([, a]) => !a.error && a.groups?.length)
    .map(([key, a]) => ({ key, groups: a.groups, top: Math.min(...a.groups.map((g) => RANK[g.severity])) }))
    .sort((x, y) => x.top - y.top || Object.keys(AREAS).indexOf(x.key) - Object.keys(AREAS).indexOf(y.key));
  const total = areas.reduce((n, a) => n + a.groups.reduce((m, g) => m + g.count, 0), 0);
  return {
    headline: total ? `${site} has ${total} technical SEO findings across ${areas.length} areas.` : `No technical SEO findings for ${site}.`,
    summary: ['This overview lists the findings of the automated audits in priority order. It was built without the AI writer, so it gives the findings as they are.',
      ...Object.entries(audits).filter(([, x]) => x.error).map(([key, x]) => `The ${AREAS[key].name} audit did not run: ${x.error}`)],
    risks: [], outcomes: [],
    priorities: areas.map((a) => ({ priority: cap(Object.keys(RANK)[a.top]), bucket: AREAS[a.key].bucket, area: AREAS[a.key].name, reason: a.groups[0].title })),
    sections: areas.map((a) => ({ area: AREAS[a.key].name, intro: '',
      problems: a.groups.map((g) => `${g.title} (${g.count})`), impact: [...new Set(a.groups.map((g) => g.why))], solutions: [...new Set(a.groups.map((g) => g.fix))] })),
  };
}

export function toMarkdown(site, doc, date = new Date().toISOString().slice(0, 10)) {
  const list = (items) => items.map((i) => `- ${i}`).join('\n');
  const part = (title, items) => (items.length ? `### ${title}\n${list(items)}\n\n` : '');
  return `# Technical SEO Overview: ${site}\n\n${date}\n\n## Executive summary\n\n**${doc.headline}**\n\n${doc.summary.join('\n\n')}\n\n` +
    part('If nothing changes', doc.risks) + part('What the fixes are meant to achieve', doc.outcomes) +
    (doc.priorities.length ? `## Prioritization\n\n| Priority | Bucket | Area | Why |\n|---|---|---|---|\n${doc.priorities.map((p) => `| ${p.priority} | ${p.bucket} | ${p.area} | ${p.reason.replace(/\|/g, '/')} |`).join('\n')}\n\n` : '') +
    doc.sections.map((s) => `## ${s.area}\n\n${s.intro ? s.intro + '\n\n' : ''}${part('Problems', s.problems)}${part('Impact', s.impact)}${part('Solutions', s.solutions)}`).join('');
}

export async function overview({ site, sitemapUrl, urls }, ask = askJson, audits) {
  let origin;
  try { origin = new URL(String(site).trim()).origin; } catch { throw new Error('Enter the site as a full URL, for example https://www.example.com'); }
  const pages = (urls || []).map((u) => String(u).trim()).filter(Boolean);
  const run = await runAudits({ site: origin, sitemapUrl: sitemapUrl?.trim(), urls: pages }, audits);
  const out = { site: origin, sitemap: run.sitemap, audits: run.audits, written: 'ai' };
  try {
    const r = await ask({ system: SYSTEM, schema: Doc, maxTokens: 8000,
      content: `Site: ${origin}\n\nAudit findings:\n${JSON.stringify(digest(run.audits))}` });
    out.document = r.data;
    out.usage = r.usage;
  } catch (e) {
    out.document = fallbackDocument(origin, run.audits);
    out.written = 'fallback';
    out.writerError = e.message;
  }
  out.markdown = toMarkdown(origin, out.document);
  return out;
}

export const routes = { 'POST /api/overview/run': (body) => overview(body) };
