// Locale Content Audit. Hreflang tags can be valid while the pages behind them are in the wrong language, untranslated,
// duplicated across locales or priced in the wrong currency. This tool fetches every alternate of a cluster and compares them.
import { fetchPage, mapLimit } from '../lib/fetch.mjs';
import { pageFacts, textBlocks, wordCount } from '../lib/html.mjs';
import { normalizeUrl, parseSitemap, parseLinkHeader, findClusters } from './hreflang.mjs';
import { cap } from '../lib/context.mjs';

const MAX_ALTERNATES = 60, MAX_FETCHES = 600, MAX_CLUSTERS = 25, MAX_ISSUES = 5000, MAX_TEXT = 50000;
const MIN_WORDS = 30, CONFIDENT = 0.5, MIN_SHINGLES = 20, SAME_LANG_DUP = 0.95, CROSS_LANG_DUP = 0.9;

// ---- language detection ----------------------------------------------------------------------------------------
// Very common words per language. Cyrillic languages share the same table; script tells the two groups apart.
const STOP = Object.fromEntries(Object.entries({
  en: 'the and of to in is you that it for on with as are this be at or from by your not we can have will all an but if our they was has more their which about what',
  es: 'el la de que y en los del las un por con para una su al lo como más pero sus le ya o este sí porque esta entre cuando muy sin sobre también me hasta hay donde quien desde todo nos',
  pt: 'de a o que e do da em um para é com não uma os no se na por mais as dos como mas foi ao ele das tem à seu sua ou ser quando muito há nos já está eu também só pelo pela até isso',
  fr: 'le la les de des du un une et est en que qui dans pour pas sur au avec ce il elle nous vous ne se sont plus par ou mais son sa ses cette être ont fait comme aux leur tout très',
  de: 'der die das und ist in den von zu mit sich des auf für nicht ein eine dem im es als auch an werden aus er hat dass sie nach wird bei einer um am sind noch wie einem über so zum war haben nur oder aber vor zur',
  it: 'il lo la i gli le di che e un una in per con non su da è sono del della dei delle al alla più come ma anche se ha o nel nella questo questa suo loro tra fra ci si',
  nl: 'de het een en van in is dat op te zijn voor met niet aan er maar om ook als dan bij of uit door naar nog wel zich hebben wordt deze dit worden over meer kan ze hij je',
  sv: 'och att det som en på är av för med till den har de inte om ett men jag sig så var han vi kan man från eller när skulle hade också här nu vara än där mycket vid bli ska sin',
  da: 'og i jeg det at en den til er som på de med han af for ikke der var mig sig men et har om vi min havde ham hun nu over da fra du ud sin dem os op man hans hvor eller hvad skal selv her alle vil blev kunne ind når være noget nogle hvis mig dig efter hvornår blive meget mere mod sådan',
  no: 'og i jeg det at en et den til er som på de med han av for ikke der så var meg seg men har om vi min hadde hun nå over da ved fra du ut sin dem oss opp man kan hans hvor eller hva skal selv her alle vil bli ble kunne inn når være noen noe bare å deg etter hvordan bli mye mer mot slik',
  fi: 'ja on ei että oli se hän mutta kun niin ovat jos tai kuin olla myös vain joka tämä sen nyt jo hänen minä sinä me te he mitä mukaan sekä kanssa ole voi',
  pl: 'i w nie na z do się że to jest jak ale po co tak za od przez dla czy ma był być są ich jego jej już tylko też lub oraz przy tym który która może jeszcze bardzo',
  cs: 'a v se na je že s z do to o i k ve pro jako ale po by si které který tak jsou byl být má jeho její co nebo jen už také při od před když ještě velmi',
  tr: 've bir bu da de için ile çok ama daha en gibi olarak var ne ki mi o ben sen biz siz ya değil kadar sonra olan her şey ise hem veya çünkü tüm bütün',
  ro: 'și în de la a cu pe un o că este se nu care din pentru mai sau ca dar au fi sunt lui ei ce să prin al cel acest această fost foarte dacă între',
  hu: 'a az és hogy nem is egy de van meg el ez ki be már volt csak mint még vagy ha én te ő mi ti ők nagyon után között által lesz kell minden',
  id: 'yang dan di dengan untuk dari ini itu pada adalah dalam tidak akan ke juga atau oleh ada kami anda saya mereka sudah lebih karena bisa dapat telah sebagai setiap semua',
  vi: 'và của là có trong cho một các những được không với này để đến như khi người tôi bạn chúng theo từ cũng đã sẽ rất nhiều ở trên',
  ru: 'и в не на что с это как по для из но от к за он она они был быть так же все его мы вы или если при уже',
  uk: 'і в не на що з це як по для із але від до за він вона вони був бути так же всі його ми ви або якщо при вже та є',
  bg: 'и в не на че с това като по за от но да се са е ще към той тя те беше бъде още също всички му ние вие или ако при вече със които',
}).map(([lang, list]) => [lang, new Set(list.split(' '))]));
// A word listed for several languages counts for less (1/n), so the words that tell close languages apart decide.
const SHARED = new Map();
for (const set of Object.values(STOP)) for (const w of set) SHARED.set(w, (SHARED.get(w) || 0) + 1);
// Letters that mark a language (a tie-breaker between close languages). Each occurrence counts as one stopword hit.
const CHARS = { es: /ñ/g, pt: /[ãõ]/g, de: /ß/g, pl: /[ąćęłńśźż]/g, cs: /[ěřůťďň]/g, tr: /[ğış]/g, hu: /[őű]/g, ro: /[ășț]/g,
  vi: /[đơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/g, uk: /[іїєґ]/g, ru: /[ыэё]/g, bg: /ъ/g };
const CYRILLIC = ['ru', 'uk', 'bg'];
const LATIN = Object.keys(STOP).filter((l) => !CYRILLIC.includes(l));
const SCRIPTS = { latin: /\p{Script=Latin}/gu, cjk: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu, hangul: /\p{Script=Hangul}/gu,
  cyrillic: /\p{Script=Cyrillic}/gu, arabic: /\p{Script=Arabic}/gu, hebrew: /\p{Script=Hebrew}/gu, thai: /\p{Script=Thai}/gu,
  greek: /\p{Script=Greek}/gu, devanagari: /\p{Script=Devanagari}/gu };
const SCRIPT_LANG = { hangul: 'ko', arabic: 'ar', hebrew: 'he', thai: 'th', greek: 'el', devanagari: 'hi' };
const SUPPORTED = new Set([...Object.keys(STOP), 'ja', 'zh', 'ko', 'ar', 'fa', 'he', 'th', 'el', 'hi']);
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const count = (s, re) => (s.match(re) || []).length;

/** Primary language subtag, with no/nb/nn as one language. zh-Hant, zh-TW and zh are all 'zh'. */
export const primary = (code) => ({ nb: 'no', nn: 'no', iw: 'he', in: 'id' }[String(code).toLowerCase().split(/[-_]/)[0]] || String(code).toLowerCase().split(/[-_]/)[0]);

/** [[language, share of words that are its stopwords or marker letters], ...], best first. */
function rank(text, langs) {
  const low = text.toLowerCase(), tokens = low.match(/\p{L}+/gu) || [];
  return langs.map((l) => [l, (tokens.reduce((n, t) => n + (STOP[l].has(t) ? 1 / SHARED.get(t) : 0), 0) + (CHARS[l] ? count(low, CHARS[l]) : 0)) / (tokens.length || 1)])
    .sort((a, b) => b[1] - a[1]);
}

/**
 * Language of a text: { lang, confidence 0..1, scores }. Confidence is low (under 0.5) for short text, mixed text,
 * and when the two best languages score close together, so callers can say "could not detect" instead of guessing.
 * `minWords` is the length at which length stops lowering confidence (30 for a page, less for a title).
 */
export function detectLanguage(text, minWords = MIN_WORDS) {
  const s = String(text);
  const n = Object.fromEntries(Object.entries(SCRIPTS).map(([k, re]) => [k, count(s, re)]));
  const total = Object.values(n).reduce((a, b) => a + b, 0);
  if (!total) return { lang: null, confidence: 0, scores: {} };
  const script = Object.keys(n).reduce((a, b) => (n[b] > n[a] ? b : a));
  const share = n[script] / total;
  const size = script === 'cjk' || script === 'thai' ? n[script] / 2 : wordCount(s);   // no spaces: about 2 characters a word
  const sure = Math.min(1, (share - 0.4) * 2.5) * Math.min(1, size / minWords);
  if (script !== 'latin' && script !== 'cyrillic') {
    const kana = count(s, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
    const lang = script === 'cjk' ? (kana / n.cjk > 0.05 ? 'ja' : 'zh')
      : script === 'arabic' && /[پچژگیک]/.test(s) ? 'fa' : SCRIPT_LANG[script];
    return { lang, confidence: round(sure), scores: { [lang]: round(share) } };
  }
  const langs = script === 'latin' ? LATIN : CYRILLIC;
  const [[lang, top], [, second]] = rank(s, langs);
  // Mixed text: when the first and second half name different languages, do not trust either.
  const halves = [s.slice(0, s.length >> 1), s.slice(s.length >> 1)].map((h) => rank(h, langs)[0]);
  const mixed = halves[0][1] && halves[1][1] && halves[0][0] !== halves[1][0];
  const confidence = top ? Math.min(sure * Math.min(1, (1 - second / top) / 0.3) * Math.min(1, top / 0.12), mixed ? 0.3 : 1) : 0;
  return { lang, confidence: round(confidence), scores: Object.fromEntries(rank(s, langs).map(([l, v]) => [l, round(v, 3)])) };
}

// ---- prices and locale formats ---------------------------------------------------------------------------------
const EXPECTED = Object.fromEntries(`US:USD CA:CAD MX:MXN BR:BRL AR:ARS CL:CLP CO:COP PE:PEN GB:GBP IE:EUR DE:EUR FR:EUR ES:EUR IT:EUR NL:EUR
  BE:EUR AT:EUR PT:EUR FI:EUR GR:EUR LU:EUR BG:EUR CH:CHF SE:SEK NO:NOK DK:DKK PL:PLN CZ:CZK HU:HUF RO:RON TR:TRY RU:RUB UA:UAH IL:ILS
  AE:AED SA:SAR EG:EGP ZA:ZAR IN:INR JP:JPY CN:CNY KR:KRW TW:TWD HK:HKD SG:SGD TH:THB VN:VND ID:IDR MY:MYR PH:PHP AU:AUD NZ:NZD`
  .split(/\s+/).map((p) => p.split(':')));
const SYMBOLS = { 'US$': 'USD', 'A$': 'AUD', 'AU$': 'AUD', 'C$': 'CAD', 'CA$': 'CAD', 'NZ$': 'NZD', 'HK$': 'HKD', 'S$': 'SGD', 'NT$': 'TWD', 'MX$': 'MXN',
  'R$': 'BRL', '€': 'EUR', '£': 'GBP', '₹': 'INR', '₩': 'KRW', '₺': 'TRY', '₽': 'RUB', '₴': 'UAH', '₫': 'VND', '₪': 'ILS', '฿': 'THB', '₱': 'PHP',
  'zł': 'PLN', 'Kč': 'CZK', 'Ft': 'HUF', lei: 'RON', Rp: 'IDR', RM: 'MYR', 円: 'JPY', 元: 'CNY', RMB: 'CNY' };
// Symbols that stand for several currencies: they never prove a currency, and never count against one.
const AMBIGUOUS = { $: 'USD CAD AUD NZD SGD MXN HKD ARS CLP COP TWD', '¥': 'JPY CNY', kr: 'SEK NOK DKK ISK' };
const CODES = new Set([...Object.values(EXPECTED), ...Object.values(SYMBOLS), 'USD']);
const TOKENS = [...Object.keys(SYMBOLS), ...Object.keys(AMBIGUOUS), ...CODES].sort((a, b) => b.length - a.length)
  .map((t) => t.replace(/[$.*+?^{}()|[\]\\]/g, '\\$&')).join('|');
const NUM = '\\d{1,12}(?:[.,\\u00a0 ]\\d{3}){0,6}(?:[.,]\\d{1,2})?';   // bounded: a run of 40,000 digits must not cost seconds
const PRICE = new RegExp(`(?<![A-Za-z\\d])(${TOKENS})\\s?${NUM}|(?<![\\d.,])${NUM}\\s?(${TOKENS})(?![A-Za-z])`, 'gu');

/** Currencies a text shows prices in: { codes: explicit ISO codes, ambiguous: symbols such as $ }. A symbol or code needs a number next to it. */
export function findPrices(text) {
  const codes = new Set(), ambiguous = new Set();
  for (const m of String(text).slice(0, MAX_TEXT).matchAll(PRICE)) {
    const token = m[1] || m[2];
    if (AMBIGUOUS[token]) ambiguous.add(token); else codes.add(SYMBOLS[token] || token);
  }
  return { codes: [...codes].sort(), ambiguous: [...ambiguous].sort() };
}

const US_DATE = /\b(?:0?[1-9]|1[0-2])\/(?:1[3-9]|2\d|3[01])\/\d{4}\b|\b(?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}\b/;
const PHONE_US = /(?<!\d)\+1[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/;
const IMPERIAL = /\b\d+(?:[.,]\d+)?\s?(?:miles?|lbs?|pounds|ounces|inch(?:es)?|feet|°F)(?![A-Za-z])/i;
const [US_DATE_REGIONS, NANP_REGIONS, IMPERIAL_REGIONS] = ['US PH', 'US CA PR JM DO BS BB TT GU', 'US GB CA LR MM PR'].map((s) => new Set(s.split(' ')));

/** Conservative format hints for a page of one region: a US date, a +1 phone number, or imperial units where metric is the norm. */
export function localeHints(text, region) {
  if (!region) return [];
  const hit = (re, skip) => (skip.has(region) ? null : text.match(re)?.[0]);
  return [['US-style date', hit(US_DATE, US_DATE_REGIONS)], ['+1 phone number', hit(PHONE_US, NANP_REGIONS)], ['imperial unit', hit(IMPERIAL, IMPERIAL_REGIONS)]]
    .filter(([, found]) => found).map(([what, found]) => `${what} "${found}"`);
}

// ---- reading pages -----------------------------------------------------------------------------------------------
const tokens = (s) => s.toLowerCase().match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]|[\p{L}\p{N}]+/gu) || [];

/** Sets of three consecutive words (or characters, for scripts without spaces). */
export function shingles(text, size = 3) {
  const t = tokens(text);
  return new Set(Array.from({ length: Math.max(0, t.length - size + 1) }, (_, i) => t.slice(i, i + size).join(' ')));
}

/** Share of shingles two texts have in common, 0..1 (Jaccard). */
export function similarity(a, b) {
  if (!a.size || !b.size) return 0;
  let both = 0;
  for (const x of a) if (b.has(x)) both++;
  return both / (a.size + b.size - both);
}

const fail = (message) => { throw new Error(message); };
const absolute = (href, base) => { try { return new URL(href, base).href; } catch { return null; } };
const regionOf = (code) => (code?.split('-').slice(1).find((p) => /^[a-z]{2}$/i.test(p)) || '').toUpperCase();

/** Everything the checks need from one HTML page. No network. `linkHeader` is the HTTP Link header, if any. */
export function readPage(html, url, linkHeader = '') {
  const facts = pageFacts(html, url);
  const blocks = textBlocks(html).filter((b) => !/\bsrc(?:set)?=/i.test(b.text));   // markup that leaked out of <picture> tags
  const text = blocks.map((b) => b.text).join(' ').slice(0, MAX_TEXT);
  const blockLangs = {};   // language -> number of long text blocks in it
  for (const b of blocks) {
    const d = wordCount(b.text) >= 12 ? detectLanguage(b.text, 12) : null;
    if (d?.confidence >= CONFIDENT) blockLangs[d.lang] = (blockLangs[d.lang] || 0) + 1;
  }
  const annotations = [...facts.hreflang, ...parseLinkHeader(linkHeader)].map((a) => ({ hreflang: a.hreflang, href: absolute(a.href, url) })).filter((a) => a.href);
  return { lang: facts.lang, title: facts.title, description: facts.description, h1: facts.h1[0] || '', text, words: wordCount(text),
    detected: detectLanguage(text), blockLangs, shingles: shingles(text), prices: findPrices(text), annotations };
}

/** 'match', 'mismatch', 'undetected' (too little text to decide), or null when the declared language is not one we can detect. */
export function verdict(page) {
  const declared = page.code ? primary(page.code) : null;
  if (!declared || !SUPPORTED.has(declared) || !page.detected) return null;
  if (page.detected.confidence < CONFIDENT) return 'undetected';
  return page.detected.lang === declared ? 'match' : 'mismatch';
}

// ---- checks ------------------------------------------------------------------------------------------------------
const CHECKS = {
  'language-mismatch': ['high', 'Pages in a different language than their hreflang code', 'A page tagged for one language that serves another sends searchers to copy they cannot read, and search engines may ignore the annotation.', 'Serve the translated copy on this URL, or correct the hreflang code to the language the page really uses.'],
  'cross-language-duplicate': ['high', 'Alternates for different languages with the same text', 'One of the two pages is untranslated, so a searcher in that language lands on copy in the other.', 'Translate the untranslated page, or remove its hreflang annotation until it is ready.'],
  'alternate-not-200': ['high', 'Alternates that could not be read', 'A broken alternate cannot be judged for content, and the annotation pointing to it is discarded.', 'Fix the page, or remove the annotation.'],
  'partial-translation': ['medium', 'Partly translated pages', 'Mixed-language pages read as unfinished and rank well for neither language.', 'Translate the title, description, heading or text blocks that are still in another language.'],
  'same-language-duplicate': ['medium', 'Regional pages with the same text', 'This is legitimate only while the hreflang cluster is complete and reciprocal; without localisation the pages compete for the same queries and search engines may fold one into the other.', 'Localise what differs by market (spelling, currency, shipping, contact details), or keep one version and drop the duplicate alternate.'],
  'currency-mismatch': ['medium', 'Prices in the wrong currency for the region', 'Shoppers who see prices in another currency lose trust and convert less, and the page may not match the region it targets.', 'Show prices in the currency of the region, or mark the currency clearly.'],
  'alternate-redirects': ['medium', 'Alternates that redirect', 'A redirected alternate cannot be judged for content, and the declared URL is not the page that is served.', 'Annotate the final URL.'],
  'html-lang-mismatch': ['low', 'html lang differs from the hreflang language', 'Conflicting language signals on one page make language detection less certain.', 'Set the html lang attribute to the hreflang language.'],
  'locale-format-hint': ['low', 'Formats from another region (hint)', 'US dates, +1 phone numbers and imperial units on a page for another region suggest copy that was not localised.', 'Check the page and use the formats of its region.'],
  'x-default-language': ['low', 'Language served by x-default', 'Information only: x-default is the fallback for visitors outside every listed locale, and should serve a language they can use.', 'Check that this language suits your fallback audience.'],
};
const RANK = { high: 0, medium: 1, low: 2 };
const snippet = (s, n = 12) => s.split(/\s+/).slice(0, n).join(' ');
const list = (a) => a.join(', ');

/** All issues for one cluster. `pages`: [{ code, xDefault, url, status, ok, ...readPage() }], the entry first. Pure: no network. */
export function checkCluster(pages) {
  const issues = [];
  const add = (check, page, detail, target) => issues.push({ check, severity: CHECKS[check][0], url: page.url, ...(target && { target: target.url }), detail });
  const ok = pages.filter((p) => p.ok);
  for (const p of pages.filter((x) => !x.ok && !x.notFetched)) {
    if (p.status >= 300 && p.status < 400) add('alternate-redirects', p, `Redirects (${p.status}) to ${p.finalUrl}, which ends in ${p.finalStatus}. Content not judged.`);
    else add('alternate-not-200', p, `${p.error || `Returned ${p.status}`}. Content not judged.`);
  }
  for (const p of ok) {
    const declared = p.code && primary(p.code), v = verdict(p), region = regionOf(p.code), d = p.detected;
    if (v === 'mismatch') add('language-mismatch', p, `Declared ${declared} (${p.code}), detected ${d.lang} (confidence ${d.confidence}). Starts: "${snippet(p.text)}"`);
    const blocks = Object.values(p.blockLangs).reduce((a, b) => a + b, 0), own = p.blockLangs[declared] || 0;
    if (v === 'match' || (v === 'undetected' && own > blocks / 2)) {   // the body is mostly in the declared language
      const parts = [['title', p.title], ['meta description', p.description], ['h1', p.h1]].flatMap(([name, text]) => {
        const e = wordCount(text) >= 4 ? detectLanguage(text, 4) : null;
        return e?.confidence >= CONFIDENT && e.lang !== declared ? [`the ${name} reads as ${e.lang} ("${snippet(text, 8)}")`] : [];
      });
      if (blocks >= 3 && own / blocks < 0.7) parts.push(`${Math.round((1 - own / blocks) * 100)}% of the ${blocks} text blocks are not in ${declared}`);
      if (parts.length) add('partial-translation', p, `The body is ${declared}, but ${parts.join('; ')}.`);
    }
    if (declared && p.lang && primary(p.lang) !== declared) add('html-lang-mismatch', p, `<html lang="${p.lang}"> but the hreflang code is ${p.code}.`);
    if (p.xDefault) add('x-default-language', p, d.confidence >= CONFIDENT ? `x-default serves ${d.lang} content.` : 'x-default serves text whose language could not be detected.');
    const expected = EXPECTED[region], { codes, ambiguous } = p.prices;
    if (expected && codes.length && !codes.includes(expected) && !ambiguous.some((s) => AMBIGUOUS[s].split(' ').includes(expected))) {
      add('currency-mismatch', p, `Region ${region} expects ${expected}; the prices on the page are only in ${list(codes)}.`);
    }
    const hints = localeHints(p.text, region);
    if (hints.length) add('locale-format-hint', p, `Hint: ${list(hints)} on a ${region} page.`);
  }
  const judged = ok.filter((p) => p.code && p.shingles.size >= MIN_SHINGLES);
  judged.forEach((a, i) => judged.slice(i + 1).forEach((b) => {
    const sim = similarity(a.shingles, b.shingles), la = primary(a.code), lb = primary(b.code), pct = Math.round(sim * 100);
    if (la !== lb && sim >= CROSS_LANG_DUP) {
      add('cross-language-duplicate', b, `${pct}% identical to ${a.url} (${a.code} against ${b.code}); one of them is untranslated. They read as ${a.detected.lang} and ${b.detected.lang}.`, a);
    } else if (la === lb && a.code.toLowerCase() !== b.code.toLowerCase() && sim >= SAME_LANG_DUP) {
      const differs = [['title', a.title !== b.title], ['meta description', a.description !== b.description], ['h1', a.h1 !== b.h1],
        ['currency', list(a.prices.codes) !== list(b.prices.codes)]].filter(([, x]) => x).map(([k]) => k);
      add('same-language-duplicate', b, `${pct}% identical to ${a.url} (${a.code} against ${b.code}). ${differs.length ? `What differs: ${list(differs)}.` : 'Title, description, h1 and currency are identical too.'}`, a);
    }
  }));
  return issues;
}

// ---- fetching ----------------------------------------------------------------------------------------------------
async function readUrl(url) {
  const r = await fetchPage(url);
  if (r.skippedByLimit) return { url, notFetched: true };   // the hosted limit stopped it: counted with the pages the caps left out
  const status = r.chain[0]?.status || 0;
  const base = { url, status, finalStatus: r.status, finalUrl: r.finalUrl, error: r.error };
  if (status !== 200 || r.chain.length > 1) return base;
  if (!/html/i.test(r.headers['content-type'] || '') && !/<html|<body/i.test(r.body.slice(0, 2000))) return { ...base, error: 'Returned 200 but the content is not HTML' };
  return { ...base, ok: true, ...readPage(r.body, url, r.headers.link) };
}

/** The pages of one cluster from its annotations: entry first, one object per URL, with the code and whether it is also x-default. */
function members(entry, annotations) {
  const byUrl = new Map([[entry, { code: '', url: entry }]]);
  for (const a of annotations) {
    const url = normalizeUrl(a.href);
    if (!url) continue;
    const m = byUrl.get(url) || { code: '', url };
    if (a.hreflang.trim().toLowerCase() === 'x-default') m.xDefault = true; else if (!m.code) m.code = a.hreflang.trim();
    byUrl.set(url, m);
  }
  return [...byUrl.values()];
}

const rowOf = (p, entry) => ({ hreflang: p.code || (p.xDefault ? 'x-default' : ''), url: p.url, declared: p.code ? primary(p.code) : null, status: p.notFetched ? null : p.status,
  detected: p.ok && p.detected.confidence >= CONFIDENT ? p.detected.lang : null, confidence: p.ok ? p.detected.confidence : null, verdict: p.ok ? verdict(p) : null,
  words: p.ok ? p.words : null, similarityToEntry: p.ok && entry.ok ? round(p === entry ? 1 : similarity(p.shingles, entry.shingles)) : null,
  currencies: p.ok ? [...p.prices.codes, ...p.prices.ambiguous] : [], ...(p.notFetched && { notFetched: true }) });

export async function audit({ urls, sitemapUrl, clusters } = {}) {
  const entries = [].concat(urls || []).map((u) => String(u).trim()).filter(Boolean);
  if (!entries.length && !sitemapUrl) throw new Error('Give at least one page URL, or a sitemap URL.');
  const maxClusters = cap('clusters', MAX_CLUSTERS);
  if (entries.length > maxClusters) throw new Error(`Give at most ${maxClusters} page URLs (got ${entries.length})${maxClusters < MAX_CLUSTERS ? '; the hosted version takes fewer, run it locally for more' : ''}.`);
  const skipped = [], cache = new Map();
  const load = (url) => { if (!cache.has(url)) cache.set(url, readUrl(url)); return cache.get(url); };

  // 1. The entry of each cluster, with the annotations that list its alternates.
  let plan = [];   // [{ entry, annotations }]
  if (sitemapUrl) {
    let r = await fetchPage(String(sitemapUrl).trim());
    let sitemap = r.status === 200 ? parseSitemap(r.body) : null;
    if (sitemap && !sitemap.entries.length && sitemap.children.length) {
      skipped.push(`${sitemapUrl} is a sitemap index: only its first child sitemap was read.`);
      r = await fetchPage(sitemap.children[0]);
      sitemap = r.status === 200 ? parseSitemap(r.body) : null;
    }
    if (!sitemap) throw new Error(`The sitemap could not be read (${r.error || `HTTP ${r.status}`}).`);
    const map = new Map(sitemap.entries.flatMap((e) => (normalizeUrl(e.url) && e.alternates.length ? [[normalizeUrl(e.url), e.alternates]] : [])));
    const all = findClusters(map).map((c) => { const entry = c.find((u) => map.has(u)) || c[0]; return { entry, annotations: [entry, ...c.filter((u) => u !== entry)].flatMap((u) => map.get(u) || []) }; });
    if (!all.length) throw new Error('The sitemap has no xhtml:link hreflang annotations.');
    const want = Math.min(Math.max(parseInt(clusters, 10) || 5, 1), maxClusters);
    plan = all.length <= want ? all : Array.from({ length: want }, (_, i) => all[Math.floor((i * all.length) / want)]);
    if (all.length > plan.length) skipped.push(`The sitemap has ${all.length} clusters; ${plan.length} evenly spaced ones were sampled.`);
  } else {
    const unique = [...new Set(entries.map((u) => normalizeUrl(u) ?? fail(`Not a valid URL: ${u}`)))];
    await mapLimit(unique, 6, load);
    plan = await Promise.all(unique.map(async (entry) => ({ entry, annotations: (await load(entry)).annotations || [] })));
  }

  // 2. Fetch the alternates within the caps, then build the clusters.
  const seen = new Set(), built = [];
  for (const { entry, annotations } of plan) {
    if (seen.has(entry)) { skipped.push(`${entry} is already part of an earlier cluster and was not listed again.`); continue; }
    const pages = members(entry, annotations);
    pages.forEach((p) => seen.add(p.url));
    built.push(pages);
    if (pages.length === 1 && !sitemapUrl) skipped.push(`${entry} has no hreflang annotations that could be read, so there is nothing to compare.`);
  }
  const wanted = new Set();
  const maxAlternates = cap('alternates', MAX_ALTERNATES), maxFetches = cap('alternateFetches', MAX_FETCHES);
  for (const pages of built) {
    if (pages[0].url) wanted.add(pages[0].url);
    for (const p of pages.slice(1, 1 + maxAlternates)) if (!cache.has(p.url) && cache.size + wanted.size < maxFetches) wanted.add(p.url);
  }
  await mapLimit([...wanted], 6, load);
  const resolved = await Promise.all(built.map((pages) => Promise.all(pages.map(async (m) => (cache.has(m.url) ? { ...m, ...(await cache.get(m.url)) } : { ...m, notFetched: true })))));

  // 3. Checks and the result.
  const all = resolved.flatMap((pages) => checkCluster(pages)).sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const issues = all.slice(0, MAX_ISSUES);
  const pages = resolved.flat();
  const notFetched = pages.filter((p) => p.notFetched).length;
  const undetected = pages.filter((p) => p.ok && p.detected.confidence < CONFIDENT).length;
  const unsupported = [...new Set(pages.filter((p) => p.ok && p.code && !SUPPORTED.has(primary(p.code))).map((p) => primary(p.code)))];
  if (notFetched) skipped.push(`${notFetched} alternate(s) were not fetched because of the caps (${maxAlternates} alternates per cluster, ${maxFetches} fetches in total).`);
  if (undetected) skipped.push(`${undetected} page(s) had too little text or mixed text, so their language could not be detected; they are not reported as mismatches.`);
  if (unsupported.length) skipped.push(`The detector does not cover ${list(unsupported)}, so language checks were not run for those alternates.`);
  const bySeverity = { high: 0, medium: 0, low: 0 };
  all.forEach((i) => bySeverity[i.severity]++);
  const groups = Object.entries(CHECKS).map(([check, [severity, title, why, fix]]) => {
    const found = issues.filter((i) => i.check === check);
    return { check, severity, title, why, fix, count: found.length, examples: found.slice(0, 25) };
  }).filter((g) => g.count).sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.count - a.count);
  return {
    tool: 'locale-content', target: sitemapUrl || (entries.length === 1 ? entries[0] : `${entries.length} pages`),
    summary: { clusters: resolved.length, alternates: pages.length, fetched: cache.size, notFetched, undetected, bySeverity, checksSkipped: skipped, capped: all.length > MAX_ISSUES },
    groups, issues,
    clusters: resolved.map((cluster) => ({ entry: cluster[0].url, alternates: cluster.map((p) => rowOf(p, cluster[0])) })),
  };
}

export const routes = { 'POST /api/locale-content/audit': async (body) => audit(body || {}) };
