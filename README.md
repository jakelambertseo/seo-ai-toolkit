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

You can also type a key into "Your Anthropic API key" at the top of any page. It then beats `ANTHROPIC_API_KEY` for your requests.

## Hosted version

**Live at https://tools.jake.direct** (no account; the AI parts need your own Anthropic key).

The same tools run as a public Cloudflare Worker (`worker/`, `wrangler.jsonc`): static pages from `public/`, the `/api/*` routes
from the same `tools/*.mjs`. It has no secrets, bindings or storage.

```
npx wrangler dev --port 4823 --ip 127.0.0.1    # try it locally
npx wrangler deploy                            # publish
```

- Bring your own key. The hosted version has no Anthropic key. Enter yours under "Your Anthropic API key" in the page header.
  It stays in that browser tab (`sessionStorage`), goes out only in an `x-anthropic-key` header (never a URL), and is never
  logged or sent back in an answer or an error. The audits need no key; only the AI parts do (Redirect Mapper AI matching,
  Brand Voice, On-Page rewrites, the Overview writer). Without a key they say so and the rest of the result still comes back.
- Limits per request: 20 URLs, 40 page requests (a redirect counts as one more), 6 AI requests, 25 seconds, 8 MB body,
  3 MB per fetched file. Tools cap their own work further (for example 20 sitemap pages, 3 child sitemaps, 10 old and 10 new
  URLs fetched by the Redirect Mapper, 300 URLs in each Redirect Mapper list). Anything cut is listed in the result's
  `checksSkipped`: "The hosted version checks at most N URLs per run; run it locally for more." The Workers free plan allows
  50 subrequests per request, which is why the limits sit below it.
- Outbound requests: only http(s), ports 80, 443, 8080 and 8443, no private, loopback or link-local addresses, no local names,
  and redirects are checked hop by hop, never followed blindly. The Node server keeps its DNS-based check.
- Not available in the hosted version: Word (.docx) brand guides (upload a PDF or text file), gzip sitemaps (as locally).
  The bot log analyzer reads the first 3 MB of a log.
- The Worker does not use the local Host check, sends no CORS headers, and refuses cross-site requests. Static pages get
  security headers from `public/_headers`.

## How it is built

- Node 24, no framework. Dependencies: `@anthropic-ai/sdk`, `zod`, `mammoth`.
- Each tool is one module in `tools/`, one page in `public/` and one test file in `test/`. See `docs/tool-contract.md`.
- Every audit returns the same result shape, so the Overview can read any of them.
- Model answers are checked in code before they are shown: quotes must exist on the page, lengths are measured,
  structured output is validated against a schema.
- A cap or a skipped check is always reported in the result. Nothing is cut off silently.
- The fetcher refuses private network addresses.
- `lib/context.mjs` carries the per-request key and the hosted limits (AsyncLocalStorage, no shared global).

Sample data uses an invented company, Northwind Parcel.
