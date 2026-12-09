# SEO AI Toolkit

Eleven working tools for enterprise SEO teams. Four are built for problems that only show at scale.
Four use a small Claude model (Haiku) for the parts that need judgment; every tool still runs without it.

| Tool | Type | What it does |
|---|---|---|
| Migration Redirect Mapper | AI workflow | Old and new URL lists in, a redirect map out: exact matches, inferred folder and locale rules, content similarity, AI for the unclear rows, Apache and nginx exports |
| Location Page Auditor | Audit | For thousands of store pages: address and phone on the page against the schema, and how much of each page is template |
| Locale Content Audit | Audit | Detects the language each hreflang alternate really serves, untranslated fallbacks, duplicates and wrong currencies |
| Bot Log Analyzer | Audit | Verifies search and AI crawlers against published IP ranges, and shows crawl waste and pages never reached |
| Technical SEO Overview | AI workflow | Runs every audit on a site, then writes the leadership document: executive summary, priority table, and problems, impact and solutions per area |
| Brand Voice Alignment | AI workflow | Upload a brand guide (PDF, Word, text) and list URLs. Marks each phrase on the page that breaks the guide, names the rule, writes the fix |
| On-Page Elements | AI workflow | Missing and duplicate H1s, titles, descriptions, alt text and schema gaps. Writes better titles and descriptions |
| Hreflang Checker | Audit | Sitemap file, sitemap URL or URL list. Invalid codes, missing return tags, broken targets, x-default gaps |
| Robots.txt Auditor | Audit | Catch-all rules, sensitive paths the file gives away, conflicts, and which AI crawlers are let in |
| XML Sitemap Health | Audit | Redirected, broken, noindexed, non-canonical and test pages in the sitemap |
| Link Auditor | Audit | Redirect chains, broken links and links to non-canonical pages, batched so one template fix clears the most pages |

## Run it

```
npm install
npm start          # http://127.0.0.1:4790
npm test
```

The audits need no account. The AI parts need Claude credentials: set `ANTHROPIC_API_KEY` before `npm start`.
Without them the audits still run, and the Overview falls back to a plain list of the findings.

## How it is built

- Node 24, no framework. Dependencies: `@anthropic-ai/sdk`, `zod`, `mammoth`.
- Each tool is one module in `tools/`, one page in `public/` and one test file in `test/`. See `docs/tool-contract.md`.
- Every audit returns the same result shape, so the Overview can read any of them.
- Model answers are checked in code before they are shown: quotes must exist on the page, lengths are measured,
  structured output is validated against a schema.
- A cap or a skipped check is always reported in the result. Nothing is cut off silently.
- The fetcher refuses private network addresses.

Sample data uses an invented company, Northwind Parcel.
