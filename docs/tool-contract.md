# Tool contract

Every tool is two files plus a test: `tools/<name>.mjs`, `public/<name>.html`, `test/<name>.test.mjs`
(fixtures in `test/fixtures/<name>/`). Node 24, ES modules, no framework, no new dependencies.

## Shared files (read them; do not edit them)
- `server.mjs`: loads every `tools/*.mjs`. A tool exports
  `routes = { 'POST /api/<name>/<action>': async (body) => resultObject }`. Throw an `Error` for a failure.
- `lib/fetch.mjs`: `fetchPage` (follows redirects, returns the chain), `fetchOnce`, `mapLimit`, `checkUrl`.
  Local addresses are refused unless `process.env.SEO_TOOLKIT_ALLOW_LOCAL === '1'` (tests set it before importing).
- `lib/html.mjs`: `pageFacts` (title, description, canonical, robots, lang, hreflang, jsonLd, h1), `textBlocks`,
  `wordCount`, `attrs`, `tags`, `decodeEntities`.
- `lib/claude.mjs`: `askJson({ system, content, schema, maxTokens })` with a zod schema, and `askText`.
  No Claude credentials exist on the build machine: never call the real API in a test. Take the ask function as a
  parameter that defaults to `askJson`, and pass a fake in tests.
- `public/app.css` classes: card, row, btn, btn ghost, actions, status, error, stats, stat, pill high|medium|low|ok,
  score good|fair|poor, mark, note, muted, hidden, mono, tag.
- `public/common.js`: `esc`, `$`, `postJson`, `readFileBase64`, `downloadCsv`, `downloadText`, `lines`. It draws the nav.
- `public/index.html`: the page shell to copy (header.top, main, `<script src="/common.js">`).

## Audit result shape (every audit tool returns this, so the Overview tool can read any of them)
```
{
  tool: '<name>', target: '<site or url audited>',
  summary: { ...counts, bySeverity: { high, medium, low }, checksSkipped: [string], capped: boolean },
  groups: [{ check, severity: 'high'|'medium'|'low', title, why, fix, count, examples: [issue] }],   // high first, then by count
  issues: [{ check, severity, url, target?, detail }],        // all issues, capped at 5000 (say so in summary.capped)
}
```
`why` is one sentence on the effect on search or users. `fix` is one sentence on what to do. `examples` holds the first 25.

## Rules
- Pure logic (parsing, checks) lives in exported functions that need no network, so tests can call them.
- Be honest in the result: when a cap or a skipped check hides something, say so. Never truncate silently.
- Page: inputs, a Run button with a status line, stat tiles, one card per group in priority order (severity pill, why,
  fix, count, table of examples), and "Download CSV" for all issues. Escape every value with `esc()`.
- Plain, professional look. No emoji. No external scripts, fonts or CDNs.
- No real company's private data in fixtures or copy. Use invented domains (example.com style) and "Northwind Parcel".
- Short and readable. Comments only where the reason is not obvious.
- Tests use `node:test`. Local fixture pages come from an `http` server inside the test.
- Before you report: run your test file until it passes; start the server on your own port, check that your page
  returns 200 and your route answers; stop the server; extract the page's inline script and run `node --check` on it.
- Touch only your own files. Other tools are being built in the same folders at the same time.
- Report: files with line counts, test summary, what you could not verify, any change you need in a shared file.
