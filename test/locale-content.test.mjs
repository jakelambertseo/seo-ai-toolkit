process.env.SEO_TOOLKIT_ALLOW_LOCAL = '1';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { audit, detectLanguage, findPrices, localeHints, primary, readPage, checkCluster, shingles, similarity, routes } from '../tools/locale-content.mjs';

const dir = new URL('./fixtures/locale-content/', import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, dir), 'utf8');
const P = JSON.parse(read('paragraphs.json'));
const BASE = 'http://127.0.0.1:4813';

// A page for checkCluster: the hreflang code it is declared with, and its html.
const doc = ({ lang = 'en', title = '', description = '', h1 = '', body = [] } = {}) =>
  `<!doctype html><html lang="${lang}"><head><title>${title}</title><meta name="description" content="${description}"></head><body><nav>Menu</nav>` +
  `${h1 ? `<h1>${h1}</h1>` : ''}${body.map((t) => `<p>${t}</p>`).join('')}</body></html>`;
let n = 0;
const page = (code, html, extra = {}) => { const url = `https://example.com/${code}/${n++}`; return { code, url, status: 200, ok: true, ...readPage(html, url), ...extra }; };
const checks = (pages) => checkCluster(pages).map((i) => i.check);
const DE2 = 'Unser Standardversand liefert innerhalb von drei Werktagen. Der Expressversand liefert am nächsten Werktag, wenn Sie vor Mittag buchen, und jedes Paket ist versichert.';
const EN2 = 'Our standard service delivers within three working days. Express service delivers the next working day when you book before noon, and every parcel is insured.';

test('detectLanguage names the language of a real paragraph, for every supported language', () => {
  assert.equal(Object.keys(P).length, 29);
  for (const [lang, text] of Object.entries(P)) {
    const d = detectLanguage(text);
    assert.equal(d.lang, lang, `${lang} was detected as ${d.lang}`);
    assert.ok(d.confidence >= 0.5, `${lang} confidence ${d.confidence}`);
  }
});

test('detectLanguage: scripts', () => {
  assert.equal(detectLanguage(P.zh).lang, 'zh');   // Han, no kana
  assert.equal(detectLanguage(P.ja).lang, 'ja');   // kana
  assert.equal(detectLanguage('این یک متن فارسی است که برای آزمایش نوشته شده است و چند جمله دارد. پیگیری بسته شما بسیار ساده است و نیازی به ثبت نام ندارد، چون ما همه چیز را برای شما انجام می‌دهیم و شما فقط شماره را وارد می‌کنید.').lang, 'fa');
  assert.equal(detectLanguage('12345 !!!').lang, null);
});

test('detectLanguage: low confidence for short and mixed text, and no guess', () => {
  const words = (s, k) => s.split(' ').slice(0, k).join(' ');
  assert.ok(detectLanguage(words(P.en, 10)).confidence < 0.5);
  assert.ok(detectLanguage(words(P.de, 10)).confidence < 0.5);
  assert.ok(detectLanguage('Northwind Parcel Express Tracking').confidence < 0.5);   // names, no stopwords
  for (const [a, b] of [['en', 'de'], ['en', 'fr'], ['es', 'pt']]) {
    assert.ok(detectLanguage(`${words(P[a], 35)} ${words(P[b], 35)}`).confidence < 0.5, `${a}+${b}`);
  }
});

test('primary language: no/nb/nn are one, zh variants are one', () => {
  assert.equal(primary('nb-NO'), 'no');
  assert.equal(primary('nn'), 'no');
  assert.equal(primary('zh-Hant-TW'), 'zh');
  assert.equal(primary('EN_gb'), 'en');
});

test('shingles and similarity', () => {
  const a = shingles('one two three four five six seven'), b = shingles('one two three four five six eight');
  assert.equal(similarity(a, a), 1);
  assert.ok(similarity(a, b) > 0.3 && similarity(a, b) < 0.7);
  assert.equal(similarity(a, shingles('')), 0);
});

test('findPrices: 40,000 digits finish in well under 200 ms and a price after them is still found', () => {
  for (const text of ['1'.repeat(40000), `${'1'.repeat(40000)} and 5 EUR`, '1 '.repeat(20000), '1,000'.repeat(8000)]) {
    const t = performance.now();
    findPrices(text);
    assert.ok(performance.now() - t < 200, `${performance.now() - t} ms`);
  }
  assert.deepEqual(findPrices(`${'1'.repeat(40000)} and 5 EUR`).codes, ['EUR']);
});

test('findPrices: symbols and codes need a number, $ is ambiguous', () => {
  assert.deepEqual(findPrices('Only 24.90 USD or €22,90, or £19.99'), { codes: ['EUR', 'GBP', 'USD'], ambiguous: [] });
  assert.deepEqual(findPrices('From $24.90 and 1,299 kr'), { codes: [], ambiguous: ['$', 'kr'] });
  assert.deepEqual(findPrices('R$ 49,90 and C$12 and 3 500 Kč'), { codes: ['BRL', 'CAD', 'CZK'], ambiguous: [] });
  assert.deepEqual(findPrices('We accept USD and euro. Order 2026 now.'), { codes: [], ambiguous: [] });
});

// [check, a cluster with the problem]. Each negative case is in `clean` below.
const german = (extra = {}) => page('de-DE', doc({ lang: 'de', title: 'Paket online verfolgen bei Northwind Parcel', body: [P.de, DE2], ...extra }));
const POSITIVE = [
  ['language-mismatch', () => [page('de-DE', doc({ lang: 'de', body: [P.en, EN2] }))]],
  ['partial-translation', () => [german({ title: 'Track your parcel online with Northwind Parcel' })]],
  ['partial-translation', () => [german({ description: 'Follow every shipment from the depot to your door with us' })]],
  ['partial-translation', () => [page('de-DE', doc({ lang: 'de', body: [P.de, P.en, DE2, DE2.replace('Unser', 'Das'), P.en.slice(10), P.de.slice(8)] }))]],
  ['html-lang-mismatch', () => [german({ lang: 'en' })]],
  ['same-language-duplicate', () => ['en-US', 'en-GB'].map((c) => page(c, doc({ body: [P.en, EN2] })))],
  ['cross-language-duplicate', () => [page('en-US', doc({ body: [P.en, EN2] })), page('de-DE', doc({ lang: 'de', body: [P.en, EN2] }))]],
  ['currency-mismatch', () => [page('es-MX', doc({ lang: 'es-MX', body: [P.es, 'Envío exprés desde USD 24.90 por paquete.'] }))]],
  ['currency-mismatch', () => [page('en-CA', doc({ lang: 'en-CA', body: [P.en, 'Express from €24.90 per parcel.'] }))]],
  ['locale-format-hint', () => [page('en-GB', doc({ lang: 'en-GB', body: [P.en, 'Delivered on 12/31/2026.'] }))]],
  ['locale-format-hint', () => [page('de-DE', doc({ lang: 'de', body: [P.de, 'Hotline: +1 (555) 010-2030.'] }))]],
  ['locale-format-hint', () => [page('fr-FR', doc({ lang: 'fr', body: [P.fr, 'Colis jusqu’à 20 lbs.'] }))]],
  ['x-default-language', () => [page('', doc({ body: [P.en] }), { xDefault: true })]],
  ['alternate-not-200', () => [{ code: 'it-IT', url: 'https://example.com/it', status: 404, error: 'Returned 404' }]],
  ['alternate-redirects', () => [{ code: 'it-IT', url: 'https://example.com/it', status: 301, finalUrl: 'https://example.com/it/', finalStatus: 200 }]],
];
for (const [check, make] of POSITIVE) test(`${check}: fires on a page that has the problem`, () => assert.ok(checks(make()).includes(check), check));

test('negative cases: clean pages raise none of the checks', () => {
  const us = () => page('en-US', doc({ body: [P.en, EN2, 'From $24.90 per parcel.'] }));
  const clusters = {
    german: [german(), page('en-US', doc({ body: [P.en, EN2] }))],
    'same text, localised': [us(), page('en-GB', doc({ lang: 'en-GB', body: [P.en.replace('Track', 'Follow'), 'Our courier brings it to the nearest post office if nobody is home. Collection points are open every day of the week and accept a printout or a phone screen. Bring photo identification.'] }))],
    'ambiguous $ on a CA page': [page('en-CA', doc({ lang: 'en-CA', body: [P.en, 'From $49.99 or EUR 40 per parcel.'] }))],
    'no prices on a page': [page('es-MX', doc({ lang: 'es-MX', body: [P.es] }))],
    'explicit expected currency': [page('es-MX', doc({ lang: 'es-MX', body: [P.es, 'Envío desde MXN 450 por paquete.'] }))],
    'US formats on a US page': [page('en-US', doc({ body: [P.en, 'Delivered on 12/31/2026 or call +1 555 010 2030, up to 20 lbs.'] }))],
    'metric on a metric page': [page('de-DE', doc({ lang: 'de', body: [P.de, 'Pakete bis 20 kg.'] }))],
    'too little text to detect': [page('de-DE', doc({ lang: 'de', title: 'Paket', body: ['Track your parcel today.'] }))],
    'language the detector does not cover': [page('sr-RS', doc({ lang: 'sr', body: [P.ru] }))],
  };
  for (const [name, pages] of Object.entries(clusters)) assert.deepEqual(checks(pages), [], name);
});

test('same-language-duplicate: the detail says what differs, and why it matters is stated honestly', () => {
  const [a, b] = ['en-US', 'en-GB'].map((c) => page(c, doc({ body: [P.en, EN2] })));
  const [issue] = checkCluster([a, { ...b, title: 'Track your parcel in the UK with Northwind Parcel', prices: { codes: ['GBP'], ambiguous: [] } }]);
  assert.equal(issue.check, 'same-language-duplicate');
  assert.match(issue.detail, /What differs: title, currency\./);
  assert.equal(issue.target, a.url);
});

test('language-mismatch detail: declared, detected, confidence and the first 12 words', () => {
  const [issue] = checkCluster([page('de-DE', doc({ lang: 'de', body: [P.en] }))]);
  assert.match(issue.detail, /Declared de \(de-DE\), detected en \(confidence 1\)/);
  assert.ok(issue.detail.includes('Starts: "Track your parcel online with Northwind Parcel. Enter the tracking number from'));
});

test('readPage: the main text drops the nav, and annotations come from the HTML and the Link header', () => {
  const html = `<html lang="de"><head><link rel="alternate" hreflang="fr" href="/fr/"></head><body><nav>Accueil Contact Panier</nav><p>${P.de}</p></body></html>`;
  const p = readPage(html, 'https://example.com/de/', '<https://example.com/en/>; rel="alternate"; hreflang="en"');
  assert.ok(!p.text.includes('Accueil'));
  assert.equal(p.detected.lang, 'de');
  assert.deepEqual(p.annotations, [{ hreflang: 'fr', href: 'https://example.com/fr/' }, { hreflang: 'en', href: 'https://example.com/en/' }]);
});

test('localeHints: a hint names the format and stays quiet on its own region', () => {
  assert.deepEqual(localeHints('Call +1 212 555 0100', 'DE'), ['+1 phone number "+1 212 555 0100"']);
  assert.deepEqual(localeHints('Call +1 212 555 0100', 'CA'), []);
  assert.deepEqual(localeHints('It weighs 5 pounds', 'GB'), []);
  assert.deepEqual(localeHints('It weighs 5 pounds', ''), []);
});

// ---- audit end to end ----------------------------------------------------------------------------------------------
const cluster = (names) => `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">` +
  names.map((u) => `<url><loc>${BASE}/${u[0]}</loc>${u.map((x, i) => `<xhtml:link rel="alternate" hreflang="${i ? 'de' : 'en'}" href="${BASE}/${x}"/>`).join('')}</url>`).join('') + '</urlset>';
const FILES = { 'us.html': 'us.html', 'gb.html': 'gb.html', 'de.html': 'de.html', 'fr.html': 'fr.html', 'mx.html': 'mx.html' };
const server = http.createServer((req, res) => {
  const path = req.url.slice(1);
  if (FILES[path]) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(read(FILES[path]).replaceAll('{{BASE}}', BASE)); }
  if (path === 'moved.html') { res.writeHead(301, { location: `${BASE}/de.html` }); return res.end(); }
  if (path === 'big.html') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(`<html lang="en"><head>${Array.from({ length: 70 }, (_, i) => `<link rel="alternate" hreflang="en-${i}" href="${BASE}/alt/${i}">`).join('')}</head><body><p>${P.en}</p></body></html>`);
  }
  if (path.startsWith('alt/')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(`<html lang="en"><body><p>${P.en} ${path}</p></body></html>`); }
  if (path === 'plain.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(`<html lang="en"><body><p>${P.en}</p></body></html>`); }
  if (path === 'sitemap.xml') { res.writeHead(200, { 'content-type': 'application/xml' }); return res.end(cluster([['us.html', 'de.html'], ['alt/1', 'alt/2'], ['alt/3', 'alt/4']])); }
  res.writeHead(404); res.end('missing');
});
test.before(() => new Promise((ok) => server.listen(4813, '127.0.0.1', ok)));
test.after(() => server.close());

test('audit: the Northwind Parcel cluster', async () => {
  const r = await audit({ urls: [`${BASE}/us.html`] });
  assert.equal(r.tool, 'locale-content');
  assert.deepEqual([r.summary.clusters, r.summary.alternates, r.summary.fetched, r.summary.notFetched], [1, 7, 7, 0]);
  const by = (check) => r.issues.filter((i) => i.check === check);
  assert.deepEqual(by('language-mismatch').map((i) => i.url), [`${BASE}/fr.html`]);   // English body behind a French tag, French nav and title
  assert.deepEqual(by('same-language-duplicate').map((i) => [i.url, i.target]), [[`${BASE}/gb.html`, `${BASE}/us.html`]]);
  assert.deepEqual(by('cross-language-duplicate').map((i) => i.url).sort(), [`${BASE}/fr.html`, `${BASE}/fr.html`]);
  assert.deepEqual(by('currency-mismatch').map((i) => i.url), [`${BASE}/mx.html`]);   // explicit USD on an es-MX page
  assert.deepEqual(by('alternate-not-200').map((i) => i.url), [`${BASE}/it-missing.html`]);
  assert.deepEqual(by('alternate-redirects').map((i) => i.url), [`${BASE}/moved.html`]);
  assert.match(by('x-default-language')[0].detail, /serves en content/);
  assert.deepEqual(r.issues.map((i) => i.check).filter((c) => ['partial-translation', 'html-lang-mismatch', 'locale-format-hint'].includes(c)), []);
  assert.deepEqual(r.summary.bySeverity, { high: 4, medium: 3, low: 1 });
  assert.equal(r.groups[0].severity, 'high');
  assert.ok(r.groups.every((g) => g.why && g.fix && g.count === g.examples.length));
  const rows = Object.fromEntries(r.clusters[0].alternates.map((a) => [a.hreflang, a]));
  assert.equal(rows['en-US'].similarityToEntry, 1);
  assert.equal(rows['en-GB'].similarityToEntry, 1);
  assert.ok(rows['de-DE'].similarityToEntry < 0.1);
  assert.deepEqual([rows['de-DE'].verdict, rows['fr-FR'].verdict, rows['fr-FR'].detected], ['match', 'mismatch', 'en']);
  assert.deepEqual(rows['es-MX'].currencies, ['USD']);
  assert.deepEqual([rows['it-IT'].status, rows['pt-BR'].status, rows['it-IT'].detected], [404, 301, null]);
});

test('audit: caps are applied and reported', async () => {
  const r = await audit({ urls: [`${BASE}/big.html`] });
  assert.deepEqual([r.summary.alternates, r.summary.fetched, r.summary.notFetched], [71, 61, 10]);
  assert.ok(r.summary.checksSkipped.some((s) => /10 alternate\(s\) were not fetched/.test(s)));
  assert.equal(r.clusters[0].alternates.filter((a) => a.notFetched).length, 10);
});

test('audit: a page without annotations is reported, a sitemap is sampled', async () => {
  const plain = await audit({ urls: [`${BASE}/plain.html`] });
  assert.ok(plain.summary.checksSkipped.some((s) => /no hreflang annotations/.test(s)));
  const r = await audit({ sitemapUrl: `${BASE}/sitemap.xml`, clusters: 2 });
  assert.equal(r.summary.clusters, 2);
  assert.ok(r.summary.checksSkipped.some((s) => /3 clusters; 2 evenly spaced/.test(s)));
});

test('audit: input errors and the route', async () => {
  await assert.rejects(audit({}), /at least one page URL/);
  await assert.rejects(audit({ urls: ['not a url'] }), /Not a valid URL/);
  await assert.rejects(audit({ urls: Array.from({ length: 26 }, (_, i) => `${BASE}/alt/${i}`) }), /at most 25/);
  const r = await routes['POST /api/locale-content/audit']({ urls: [`${BASE}/plain.html`] });
  assert.equal(r.tool, 'locale-content');
});
