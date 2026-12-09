// Location Page Auditor: the problems a normal audit misses on a brand with thousands of store pages.
// Schema and NAP (name, address, phone) quality, data that disagrees, duplicate listings, template sameness, orphans.
import { fetchPage, mapLimit } from '../lib/fetch.mjs';
import { pageFacts, textBlocks, wordCount, decodeEntities, tags } from '../lib/html.mjs';
import { cap } from '../lib/context.mjs';

const DEFAULT_LIMIT = 150, MAX_LIMIT = 500, MAX_ISSUES = 5000;
const HASHES = 64, SHINGLE = 5, SIMILAR = 0.85, RARE = 0.1, THIN_UNIQUE = 50, SHARED_PHONE = 0.2;
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const SHORT = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'];
const NORTH_AMERICA = /^(us|usa|united states|ca|canada)$/i;

// schema.org LocalBusiness and its subtypes. There is no "ShippingService" type, so a parcel store is a Store.
const LOCAL_TYPES = new Set(`LocalBusiness AnimalShelter AutomotiveBusiness AutoDealer AutoRental AutoRepair AutoWash GasStation
  MotorcycleDealer ChildCare Dentist DryCleaningOrLaundry EmergencyService FireStation PoliceStation EmploymentAgency
  EntertainmentBusiness FinancialService AccountingService BankOrCreditUnion InsuranceAgency FoodEstablishment Bakery BarOrPub
  Restaurant CafeOrCoffeeShop FastFoodRestaurant Hotel Motel GovernmentOffice PostOffice HealthAndBeautyBusiness BeautySalon DaySpa
  HairSalon HealthClub NailSalon TattooParlor HomeAndConstructionBusiness Electrician Plumber HVACBusiness Locksmith MovingCompany
  RoofingContractor InternetCafe LegalService Attorney Notary Library LodgingBusiness MedicalBusiness Pharmacy Physician
  MedicalClinic Hospital Optician ProfessionalService RealEstateAgent RecreationCenter SelfStorage ShoppingCenter
  SportsActivityLocation Store BookStore ClothingStore ConvenienceStore DepartmentStore ElectronicsStore Florist FurnitureStore
  GroceryStore HardwareStore HobbyShop HomeGoodsStore JewelryStore LiquorStore MobilePhoneStore OfficeEquipmentStore PetStore
  ShoeStore SportingGoodsStore TireShop ToyStore WholesaleStore TouristInformationCenter TravelAgency`.split(/\s+/));

const CHECKS = {
  'no-localbusiness-schema': ['high', 'No LocalBusiness structured data', 'Without LocalBusiness markup search engines must guess the store details from the page text.', 'Add JSON-LD of the most specific LocalBusiness subtype to every location page.'],
  'missing-required': ['high', 'Schema missing name or address', 'A LocalBusiness without a name and a street address cannot be matched to a place.', 'Add name and a full PostalAddress (street, city, region, postal code).'],
  'missing-recommended': ['medium', 'Schema missing recommended fields', 'Phone, coordinates, hours, url and image are what local results and rich panels show.', 'Add the missing properties from the store database.'],
  'generic-type': ['low', 'Plain LocalBusiness type', 'A specific subtype tells search engines what kind of place this is.', 'Use the subtype that fits, for example Store, Pharmacy or Restaurant.'],
  'invalid-geo': ['high', 'Invalid coordinates', 'Wrong or low precision coordinates put the store pin in the wrong place.', 'Use real latitude and longitude with at least 4 decimals, in that order.'],
  'invalid-hours': ['medium', 'Invalid opening hours', 'Hours that do not parse are ignored, and wrong hours send customers to a closed store.', 'Use day names, HH:MM times, closes after opens, and an entry for every day.'],
  'invalid-phone': ['medium', 'Invalid phone number', 'A number that is not dialable breaks click-to-call and weakens the listing.', 'Use the full 10 digit number with a valid area code.'],
  'address-not-structured': ['medium', 'Address is one text string', 'Search engines read street, city and postal code from separate fields, not from a free text string.', 'Use a PostalAddress object with its own fields.'],
  'nap-mismatch-schema-vs-page': ['high', 'Schema and page show different phone or address', 'Disagreeing store data lowers trust in the listing and can show customers the wrong details.', 'Generate the schema and the visible address from the same record.'],
  'truth-mismatch': ['high', 'Page differs from the source of truth', 'The page shows data that the store database does not have.', 'Fix the page template or the data feed so it uses the source of truth.'],
  'duplicate-nap': ['high', 'Same address or phone on several pages', 'Two pages for one store are a duplicate listing: they compete and split the local signals.', 'Merge the pages, or correct the wrong address or phone.'],
  'shared-phone': ['low', 'One phone number on many pages', 'A shared call center number is fine, but it gives local searchers no local number.', 'Use a tracked local number per store where you can.'],
  'duplicate-title': ['medium', 'Duplicate titles', 'Identical titles make the store pages compete and do not name the place.', 'Put the city or neighbourhood in each title.'],
  'duplicate-description': ['medium', 'Duplicate descriptions', 'Identical descriptions do not help a searcher choose a store.', 'Write a description with the place and one local detail.'],
  'title-missing-locality': ['medium', 'Title without city or store name', 'A title with no place name does not match "near me" or town searches.', 'Add the city or the store name to the title.'],
  'near-duplicate-content': ['medium', 'Near-identical page text', 'Search engines fold near-identical location pages together and show only one of them, so the others never rank for their own town.', 'Add content that is true only for that store: services, staff, parking, directions, local reviews.'],
  'thin-unique-content': ['medium', 'Almost no unique content', 'A page that is a template plus a name and address gives search engines no reason to keep it apart from the others, and they fold such pages together.', 'Add 50 or more words of content that only this store can say.'],
  'location-noindex': ['high', 'Location page set to noindex', 'The page is kept out of search results, so the store cannot be found.', 'Remove noindex from location pages.'],
  'canonical-elsewhere': ['high', 'Canonical points to another URL', 'The page asks search engines to rank a different URL instead of itself.', 'Make each location page canonical to itself.'],
  'page-not-200': ['high', 'Page does not return 200', 'A page that errors or redirects cannot rank, and links to it are wasted.', 'Fix the page, or list the final URL.'],
  'orphan-location': ['medium', 'Orphan location pages', 'No page links to the location, so crawlers rarely find it and it gets no link equity.', 'Link every store from its city or state hub page.'],
};

const str = (v) => (v == null ? '' : typeof v === 'object' ? str(v.name) : String(v).trim());
const asList = (v) => (v == null ? [] : [].concat(v));
const typeName = (t) => String(t).split(/[/#]/).pop();
const textOf = (s) => decodeEntities(String(s).replace(/<br\s*\/?>/gi, ', ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').replace(/\s+,/g, ',').trim();
const lc = (s) => String(s ?? '').trim().toLowerCase();
const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return !s.length ? 0 : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const urlKey = (u) => { try { const x = new URL(u); return (x.origin + x.pathname.replace(/\/+$/, '') + x.search).toLowerCase(); } catch { return lc(u); } };

// ---- Normalising -----------------------------------------------------------------------------------------------

/** Digits only, without a leading US/Canada country code. */
export const normPhone = (p) => { const d = String(p ?? '').replace(/\D/g, ''); return d.length === 11 && d[0] === '1' ? d.slice(1) : d; };

// Long and short forms map to the short form, so "Street" and "St." compare equal.
const ABBREV = { street: 'st', avenue: 'ave', av: 'ave', road: 'rd', boulevard: 'blvd', drive: 'dr', lane: 'ln', court: 'ct', place: 'pl',
  parkway: 'pkwy', highway: 'hwy', suite: 'ste', apartment: 'apt', floor: 'fl', north: 'n', south: 's', east: 'e', west: 'w',
  northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw' };

/** Lowercase, no punctuation, abbreviations collapsed. "123 N. Main Street, Suite #4" -> "123 n main st ste 4". */
export function normAddress(a) {
  const words = lc(a).replace(/#/g, ' ste ').replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean).map((w) => ABBREV[w] ?? w);
  return words.filter((w, i) => w !== words[i - 1]).join(' ');
}
const has = (hay, needle) => !!needle && ` ${hay} `.includes(` ${needle} `);

// ---- Reading a page --------------------------------------------------------------------------------------------

const graph = (data) => asList(data).flatMap((n) => (n && typeof n === 'object' ? [n, ...asList(n['@graph'])] : [])).filter((n) => n && typeof n === 'object');

function readNode(n) {
  const a = n.address;
  return {
    type: asList(n['@type']).map(typeName),
    name: str(n.name),
    address: typeof a === 'string' ? { raw: a.trim() } : a && typeof a === 'object'
      ? { street: str(a.streetAddress), city: str(a.addressLocality), region: str(a.addressRegion), postal: str(a.postalCode), country: str(a.addressCountry) } : null,
    telephone: str(n.telephone),
    geo: n.geo && typeof n.geo === 'object' ? { lat: n.geo.latitude, lng: n.geo.longitude } : null,
    hoursSpec: asList(n.openingHoursSpecification).filter((s) => s && typeof s === 'object'),
    openingHours: asList(n.openingHours),
    url: str(n.url), image: !!n.image, sameAs: asList(n.sameAs), branchCode: str(n.branchCode), parentOrganization: str(n.parentOrganization),
  };
}

/** The address as a visitor sees it: <address>, itemprop markup, or the text line that holds the postal code. */
function visibleAddress(clean, blocks, postal) {
  const el = textOf(clean.match(/<address\b[^>]*>([\s\S]*?)<\/address>/i)?.[1] ?? '');
  if (el) return el;
  const prop = (n) => textOf(clean.match(new RegExp(`itemprop\\s*=\\s*["']${n}["'][^>]*>([\\s\\S]*?)<`, 'i'))?.[1] ?? '');
  const parts = ['streetAddress', 'addressLocality', 'addressRegion', 'postalCode'].map(prop).filter(Boolean);
  if (parts.length > 1) return parts.join(', ');
  const address = /\d{1,6} [^\n]{1,120}?,\s{0,3}[A-Z]{2}\s{1,3}\d{5}/;   // bounded, and run on the first 500 characters of a block only
  return blocks.find((b) => (postal ? b.text.includes(postal) : address.test(b.text.slice(0, 500))))?.text ?? '';
}

/** Everything the checks need from one location page. No network. */
export function readLocation(html, url) {
  const facts = pageFacts(html, url);
  const nodes = facts.jsonLd.flatMap((raw) => { try { return graph(JSON.parse(raw)); } catch { return []; } });
  const node = nodes.find((n) => asList(n['@type']).some((t) => LOCAL_TYPES.has(typeName(t))));
  const schema = node ? readNode(node) : null;
  const clean = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ');
  const blocks = textBlocks(html);
  const text = blocks.map((b) => b.text).join(' ');
  const tel = [...clean.matchAll(/href\s*=\s*["']tel:([^"']+)/gi)].map((m) => m[1].replace(/%[0-9a-f]{2}/gi, ' ').trim());
  const phones = [...new Map([...tel, ...(text.match(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/g) ?? [])].map((p) => [normPhone(p), p])).values()];
  const links = tags(clean, 'a').map((a) => { try { return new URL(a.href, url).href; } catch { return ''; } }).filter((l) => /^https?:/.test(l));
  return { url, title: facts.title, description: facts.description, h1: facts.h1[0] ?? '', canonical: facts.canonical, robots: facts.robots,
    wordCount: wordCount(text), text, schema, phones, address: visibleAddress(clean, blocks, schema?.address?.postal), links };
}

// ---- Schema checks ---------------------------------------------------------------------------------------------

/** Problems with a phone number as text, or ''. US and Canada numbers must be a valid 10 digit number. */
export function phoneProblem(phone, country = '') {
  const digits = String(phone).replace(/\D/g, '');
  const bare = digits.length === 10 && !/^\s*(\+|00)/.test(phone);   // ten digits and no country code: a North American number
  if (/^\+?\s*1\b/.test(String(phone).trim()) || NORTH_AMERICA.test(country) || bare) {
    return /^[2-9]\d\d[2-9]\d{6}$/.test(normPhone(phone)) ? '' : `"${phone}" is not a valid US or Canada number (10 digits, area code and exchange start with 2 to 9)`;
  }
  return digits.length >= 8 && digits.length <= 15 ? '' : `"${phone}" does not look like a phone number`;
}

export function geoProblems(geo, country = '') {
  const lat = Number(geo.lat), lng = Number(geo.lng), out = [];
  if (geo.lat === '' || geo.lng === '' || !Number.isFinite(lat) || !Number.isFinite(lng)) return ['latitude or longitude is not a number'];
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) out.push(`out of range (${lat}, ${lng})`);
  if (lat === 0 && lng === 0) out.push('0,0 is a placeholder, not a place');
  else if (Math.min(...[geo.lat, geo.lng].map((v) => String(v).split('.')[1]?.length ?? 0)) < 4) out.push('fewer than 4 decimals, which is too coarse for a store pin');
  if (NORTH_AMERICA.test(country) && lat < 0 && lng > 0) out.push(`latitude and longitude look swapped for ${country}`);
  return out;
}

const dayRange = (spec) => spec.split(',').flatMap((part) => {   // "Mo-Fr,Su" -> day names; unknown text is kept so it gets reported
  const [a, b = a] = part.trim().toLowerCase().split(/\s*-\s*/);
  const i = SHORT.indexOf(a.slice(0, 2)), j = SHORT.indexOf(b.slice(0, 2));
  return i < 0 || j < 0 ? [part.trim()] : Array.from({ length: ((j - i + 7) % 7) + 1 }, (_, k) => DAYS[(i + k) % 7]);
});

/** Problems in openingHoursSpecification or openingHours. Closing at 00:00 means midnight. An overnight span must be split in two. */
export function hoursProblems(s) {
  const out = [], entries = s.hoursSpec.map((x) => ({ days: asList(x.dayOfWeek).map(typeName), opens: x.opens, closes: x.closes }));
  for (const line of s.openingHours) {
    const m = String(line).match(/^\s*([A-Za-z,\s-]+?)\s+(\S+)\s*$/), ranges = m?.[2].split(',').map((r) => r.match(/^([^-]+)-([^-]+)$/));   // "Mo-Fr 09:00-12:00,13:00-17:00"
    if (m && ranges.every(Boolean)) ranges.forEach(([, opens, closes]) => entries.push({ days: dayRange(m[1]), opens, closes }));
    else out.push(`"${line}" is not in the form "Mo-Fr 09:00-17:00"`);
  }
  const time = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
  for (const e of entries) {
    for (const d of e.days.filter((x) => !DAYS.includes(x))) out.push(`"${d}" is not a day name`);
    for (const t of [e.opens, e.closes].filter((x) => !time.test(String(x ?? '')))) out.push(`"${t ?? ''}" is not a time in HH:MM`);
    if (time.test(e.opens) && time.test(e.closes) && e.closes.slice(0, 5) < e.opens.slice(0, 5) && e.closes.slice(0, 5) !== '00:00') {
      out.push(`closes at ${e.closes} before it opens at ${e.opens}; split an overnight span into two entries`);
    }
  }
  const missing = DAYS.filter((d) => !entries.some((e) => e.days.includes(d)));
  if (entries.length && missing.length) out.push(`no entry for ${missing.join(', ')} (use opens and closes 00:00 for a closed day)`);
  return out;
}

/** [check, detail] pairs for a schema block. */
function schemaIssues(s) {
  const a = s.address, out = [], hours = s.hoursSpec.length || s.openingHours.length;
  const lacking = [!s.name && 'name', !(a?.raw || (a?.street && a?.city)) && 'address with street and city'].filter(Boolean);
  if (lacking.length) out.push(['missing-required', `Missing ${lacking.join(' and ')}.`]);
  const rec = [['telephone', s.telephone], ['geo', s.geo], ['openingHours', hours], ['url', s.url], ['image', s.image]].filter(([, v]) => !v).map(([k]) => k);
  if (rec.length) out.push(['missing-recommended', `Missing ${rec.join(', ')}.`]);
  if (s.type.length === 1 && s.type[0] === 'LocalBusiness') out.push(['generic-type', 'The type is plain LocalBusiness; use a subtype such as Store.']);
  if (s.geo) { const p = geoProblems(s.geo, a?.country); if (p.length) out.push(['invalid-geo', `${p.join('; ')}.`]); }
  const h = hoursProblems(s);
  if (h.length) out.push(['invalid-hours', `${h.join('; ')}.`]);
  const ph = s.telephone && phoneProblem(s.telephone, a?.country);
  if (ph) out.push(['invalid-phone', `${ph}.`]);
  if (a?.raw) out.push(['address-not-structured', `The address is one string: "${a.raw}".`]);
  return out;
}

// ---- Consistency -----------------------------------------------------------------------------------------------

/** What differs between the schema and the visible phone and address. [] when they agree or there is nothing to compare. */
export function napMismatch(loc) {
  const s = loc.schema, a = s?.address, out = [];
  if (s?.telephone && loc.phones.length && !loc.phones.some((p) => normPhone(p) === normPhone(s.telephone))) {
    out.push(`phone: schema has ${s.telephone}, page shows ${loc.phones.join(' / ')}`);
  }
  const seen = normAddress(loc.address);
  if (a && seen) {
    const wholeOk = a.raw && (has(seen, normAddress(a.raw)) || has(normAddress(a.raw), seen));
    const parts = a.raw ? [] : [['street', a.street], ['city', a.city], ['postal code', a.postal]].filter(([, v]) => v && !has(seen, normAddress(v)));
    if (a.raw && !wholeOk) out.push(`address: schema has "${a.raw}", page shows "${loc.address}"`);
    parts.forEach(([k, v]) => out.push(`${k}: schema has "${v}", page shows "${loc.address}"`));
  }
  return out;
}

export function parseCsv(text) {
  const rows = [[]];
  for (let i = 0, q = false, cell = ''; i <= text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; continue; }
    if (c === '"') q = true;
    else if (c === ',' || c === '\n' || c === undefined) { rows.at(-1).push(cell.trim()); cell = ''; if (c !== ',') rows.push([]); }
    else if (c !== '\r') cell += c;
  }
  return rows.filter((r) => r.some(Boolean));
}

const TRUTH_COLUMNS = { url: /^(url|page|pageurl)$/, name: /name/, street: /street|address/, city: /city|town|locality/, region: /region|state|province/,
  postal: /postal|zip|postcode/, phone: /phone|tel/ };

/** Source-of-truth CSV text -> Map of urlKey -> { name, street, city, region, postal, phone }. */
export function parseTruth(csv) {
  const [head, ...rows] = parseCsv(String(csv ?? ''));
  if (!head) return new Map();
  const at = Object.fromEntries(Object.entries(TRUTH_COLUMNS).map(([k, re]) => [k, head.findIndex((h) => re.test(lc(h).replace(/[^a-z]/g, '')))]));
  if (at.url < 0) throw new Error('The source-of-truth CSV needs a url column.');
  return new Map(rows.filter((r) => r[at.url]).map((r) => [urlKey(r[at.url]), Object.fromEntries(Object.keys(at).map((k) => [k, at[k] < 0 ? '' : r[at[k]] ?? '']))]));
}

/** Fields where the schema or the visible page disagrees with one source-of-truth row. */
export function truthDiffs(loc, row) {
  const s = loc.schema, a = s?.address ?? {}, seen = normAddress(loc.address), out = [];
  const say = (field, who, got) => out.push(`${field}: ${who} ${got}, source has "${row[field]}"`);
  if (row.name) {
    if (s?.name && lc(s.name) !== lc(row.name)) say('name', 'schema has', `"${s.name}"`);
    if (!`${lc(loc.h1)} ${lc(loc.title)}`.includes(lc(row.name))) say('name', 'the title and H1 show', `"${loc.title}"`);
  }
  for (const f of ['street', 'city', 'region', 'postal']) {
    if (!row[f]) continue;
    if (a[f] && normAddress(a[f]) !== normAddress(row[f])) say(f, 'schema has', `"${a[f]}"`);
    if (seen && !has(seen, normAddress(row[f]))) say(f, 'the page address is', `"${loc.address}"`);
  }
  if (row.phone) {
    if (s?.telephone && normPhone(s.telephone) !== normPhone(row.phone)) say('phone', 'schema has', s.telephone);
    if (loc.phones.length && !loc.phones.some((p) => normPhone(p) === normPhone(row.phone))) say('phone', 'the page shows', loc.phones.join(' / '));
  }
  return out;
}

// ---- Template sameness -----------------------------------------------------------------------------------------

const NOISE = new Set([...DAYS.map((d) => lc(d)), ...DAYS.map((d) => lc(d).slice(0, 3)), ...SHORT, 'am', 'pm', 'noon', 'closed']);
export const tokenize = (s) => (lc(s).match(/[\p{L}\p{N}'’-]+/gu) ?? []).filter((w) => !/\d/.test(w));

/** The page's words without its own name, street, city, region, numbers, days and times: what is left is content or template. */
export function contentTokens(loc) {
  const a = loc.schema?.address ?? {};
  // Two-letter words are state codes (WA, OR) when written in capitals; dropping them as words would also drop "or".
  const own = new Set([...tokenize([loc.schema?.name, a.street, a.city, a.region, a.raw, loc.address].join(' ')).filter((w) => w.length > 2), ...NOISE]);
  return tokenize(loc.text.replace(/\b[A-Z]{2}\b/g, ' ')).filter((w) => !own.has(w));
}

const SEEDS = Array.from({ length: HASHES }, (_, i) => Math.imul(i + 1, 0x9e3779b1) >>> 0);
const fnv = (s) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193); return h >>> 0; };
const mix = (x) => { x = Math.imul(x ^ (x >>> 16), 0x85ebca6b); x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35); return (x ^ (x >>> 16)) >>> 0; };

/** MinHash signature of the word 5-shingles of a token list; null for no words. Compare two with `similarity`. */
export function minhash(tokens) {
  if (!tokens.length) return null;
  const sig = new Uint32Array(HASHES).fill(0xffffffff);
  for (let i = 0; i < Math.max(1, tokens.length - SHINGLE + 1); i++) {
    const h = fnv(tokens.slice(i, i + SHINGLE).join(' '));
    for (let k = 0; k < HASHES; k++) sig[k] = Math.min(sig[k], mix(h ^ SEEDS[k]));
  }
  return sig;
}
/** Estimated share of shingles two pages have in common, 0 to 1. */
export const similarity = (a, b) => (a && b ? a.reduce((n, v, k) => n + (v === b[k]), 0) / HASHES : 0);

/** Per page: how many of its words appear on fewer than 10% of the pages (or on no other page). */
export function uniqueWordCounts(tokenLists) {
  const df = new Map();
  for (const t of tokenLists) for (const w of new Set(t)) df.set(w, (df.get(w) ?? 0) + 1);
  return tokenLists.map((t) => t.filter((w) => df.get(w) === 1 || df.get(w) / tokenLists.length < RARE).length);
}

/** `pages` need `tokens`. Returns { unique, max, pairs: [i, j, similarity], clusters: [{ pages: [index], templatePercent }] }. */
export function templateAnalysis(pages) {
  const sigs = pages.map((p) => minhash(p.tokens)), max = pages.map(() => 0), pairs = [];
  const root = pages.map((_, i) => i), find = (i) => (root[i] === i ? i : (root[i] = find(root[i])));
  for (let i = 0; i < pages.length; i++) {
    for (let j = i + 1; j < pages.length; j++) {
      const s = similarity(sigs[i], sigs[j]);
      max[i] = Math.max(max[i], s); max[j] = Math.max(max[j], s);
      if (s >= SIMILAR) { pairs.push([i, j, s]); root[find(i)] = find(j); }
    }
  }
  const clusters = [...Map.groupBy(pairs.flatMap(([i, j]) => [i, j]), find).values()].map((m) => [...new Set(m)]).map((members) => {
    const common = members.map((i) => new Set(pages[i].tokens)).reduce((a, b) => new Set([...a].filter((w) => b.has(w))));
    const shares = members.map((i) => pages[i].tokens.filter((w) => common.has(w)).length / pages[i].tokens.length);
    return { pages: members, templatePercent: Math.round((100 * shares.reduce((a, b) => a + b)) / shares.length) };
  }).sort((a, b) => b.pages.length - a.pages.length);
  return { unique: uniqueWordCounts(pages.map((p) => p.tokens)), max, pairs, clusters };
}

// ---- All checks ------------------------------------------------------------------------------------------------

const more = (list, n = 3) => `${list.slice(0, n).join(', ')}${list.length > n ? ` and ${list.length - n} more` : ''}`;

/** Issues for the fetched pages. `truth` is a Map from parseTruth, `analysis` from templateAnalysis (or null). Pure: no network. */
export function checkLocations(pages, { truth = new Map(), analysis = null } = {}) {
  const issues = [], add = (check, url, detail) => issues.push({ check, severity: CHECKS[check][0], url, detail });
  const ok = pages.filter((p) => p.status === 200);
  for (const p of pages.filter((x) => x.status !== 200)) add('page-not-200', p.url, p.error || `The URL returned ${p.status || 'no response'}.`);
  for (const p of ok) {
    const s = p.schema, city = s?.address?.city;
    if (urlKey(p.finalUrl ?? p.url) !== urlKey(p.url)) add('page-not-200', p.url, `The URL redirects to ${p.finalUrl}.`);
    if (/noindex/i.test(p.robots)) add('location-noindex', p.url, `Robots directive is "${p.robots.trim()}".`);
    if (p.canonical && ![p.url, p.finalUrl].some((u) => u && urlKey(u) === urlKey(p.canonical))) add('canonical-elsewhere', p.url, `Canonical is ${p.canonical}.`);
    if (!s) { add('no-localbusiness-schema', p.url, 'No JSON-LD of type LocalBusiness or a subtype.'); } else {
      schemaIssues(s).forEach(([check, detail]) => add(check, p.url, detail));
      const diffs = napMismatch(p);
      if (diffs.length) add('nap-mismatch-schema-vs-page', p.url, `${diffs.join('; ')}.`);
    }
    const row = truth.get(urlKey(p.url)), diffs = row ? truthDiffs(p, row) : [];
    if (diffs.length) add('truth-mismatch', p.url, `${diffs.join('; ')}.`);
    if (p.title && (city || s?.name) && ![city, s?.name].filter(Boolean).some((v) => lc(p.title).includes(lc(v)))) {
      add('title-missing-locality', p.url, `Title "${p.title}" has neither the city (${city || 'unknown'}) nor the store name (${s?.name || 'unknown'}).`);
    }
  }
  for (const [check, field] of [['duplicate-title', 'title'], ['duplicate-description', 'description']]) {
    for (const same of Map.groupBy(ok.filter((p) => p[field]), (p) => lc(p[field])).values()) {
      if (same.length > 1) same.forEach((p) => add(check, p.url, `Same ${field} as ${more(same.filter((o) => o !== p).map((o) => o.url))}: "${p[field]}"`));
    }
  }
  const phoneOf = (p) => normPhone(p.schema?.telephone || p.phones[0]);
  const addressOf = (p) => (p.schema?.address?.street && p.schema.address.postal ? `${normAddress(p.schema.address.street)} ${normAddress(p.schema.address.postal)}` : '');
  const groups = (keyOf) => [...Map.groupBy(ok.filter((p) => keyOf(p)), keyOf)].filter(([, g]) => g.length > 1);
  const shared = new Set();
  for (const [phone, g] of groups(phoneOf)) {
    if (g.length >= 3 && g.length / ok.length > SHARED_PHONE) {
      shared.add(phone);
      add('shared-phone', '(whole set)', `${phone} is on ${g.length} of ${ok.length} pages (${Math.round((100 * g.length) / ok.length)}%).`);
    }
  }
  for (const [keyOf, what] of [[addressOf, 'address'], [phoneOf, 'phone']]) {
    for (const [key, g] of groups(keyOf)) {
      if (!shared.has(key)) g.forEach((p) => add('duplicate-nap', p.url, `Same ${what} as ${more(g.filter((o) => o !== p).map((o) => o.url))}.`));
    }
  }
  if (analysis) {
    const partners = ok.map(() => []), pct = (s) => Math.round(s * 100);
    for (const [i, j, s] of analysis.pairs) { partners[i].push([ok[j].url, s]); partners[j].push([ok[i].url, s]); }
    partners.forEach((list, i) => list.length && add('near-duplicate-content', ok[i].url,
      `${pct(Math.max(...list.map(([, s]) => s)))}% the same as ${more(list.map(([u, s]) => `${u} (${pct(s)}%)`))}, after removing name, address, hours and place names.`));
    ok.forEach((p, i) => analysis.unique[i] < THIN_UNIQUE && add('thin-unique-content', p.url, `${analysis.unique[i]} words of its own content (words on fewer than 10% of the pages); the rest is template.`));
  }
  return issues;
}

/** Location pages that no other fetched page links to. */
export function orphans(pages, hubs) {
  const linked = new Set();
  for (const p of [...pages, ...hubs]) for (const l of p.links ?? []) if (urlKey(l) !== urlKey(p.url)) linked.add(urlKey(l));
  return pages.filter((p) => !linked.has(urlKey(p.url)));
}

// ---- Input and audit -------------------------------------------------------------------------------------------

/** A substring, or a regular expression when it starts with "re:". */
export function matcher(pattern) {
  if (!pattern) return () => true;
  if (!pattern.startsWith('re:')) return (u) => u.includes(pattern);
  try { const re = new RegExp(pattern.slice(3)); return (u) => re.test(u); } catch (e) { throw new Error(`The pattern is not a valid regular expression: ${e.message}`); }
}

const MAX_CHILD_SITEMAPS = 50;

/** URLs of a sitemap or sitemap index. `lost` collects what could not be read: { cut: child sitemaps not read, failed: [url] }. */
async function sitemapUrls(url, lost, depth = 0) {
  const r = await fetchPage(url);
  if (r.status !== 200) throw new Error(`Could not read the sitemap ${url} (${r.error || r.status}).`);
  const locs = [...r.body.matchAll(/<loc>\s*([\s\S]*?)\s*<\/loc>/gi)].map((m) => decodeEntities(m[1].replace(/<!\[CDATA\[|\]\]>/g, '')).trim());
  if (!/<sitemapindex/i.test(r.body) || depth) return locs;
  const maxKids = cap('children', MAX_CHILD_SITEMAPS);
  lost.cut += Math.max(0, locs.length - maxKids);
  return (await mapLimit(locs.slice(0, maxKids), 4, (u) => sitemapUrls(u, lost, 1).catch(() => { lost.failed.push(u); return []; }))).flat();
}

function buildGroups(issues) {
  const rank = { high: 0, medium: 1, low: 2 };
  return [...Map.groupBy(issues, (i) => i.check)].map(([check, items]) => {
    const [, title, why, fix] = CHECKS[check];
    return { check, severity: items[0].severity, title, why, fix, count: items.length, examples: items.slice(0, 25) };   // an issue can be lowered below its check's severity
  }).sort((a, b) => rank[a.severity] - rank[b.severity] || b.count - a.count);
}

export async function audit({ urls, sitemapUrl, pattern, limit, truth } = {}) {
  let list = [...new Set((urls ?? []).map((u) => String(u).trim()).filter(Boolean))], hubUrls = [];
  const lost = { cut: 0, failed: [] };
  if (sitemapUrl) {
    const all = await sitemapUrls(String(sitemapUrl).trim(), lost);
    if (!all.length) throw new Error('The sitemap lists no URLs (gzip sitemaps are not read).');
    const match = matcher(String(pattern ?? '').trim());
    list = all.filter(match);
    // Hubs: the shallowest sitemap URLs that are not location pages. They are fetched for their links only.
    hubUrls = all.filter((u) => !match(u)).sort((a, b) => a.split('/').length - b.split('/').length).slice(0, cap('hubs', 20));
  }
  if (!list.length) throw new Error('Give location page URLs, or a sitemap URL and a pattern that matches them.');
  const wanted = Math.floor(Number(limit)), max = cap('pages', Number.isNaN(wanted) ? DEFAULT_LIMIT : Math.min(MAX_LIMIT, Math.max(1, wanted)));
  const sample = list.length > max ? Array.from({ length: max }, (_, i) => list[Math.floor((i * list.length) / max)]) : list;
  const truthRows = parseTruth(truth);

  const fetched = (await mapLimit([...sample.map((url) => ({ url })), ...hubUrls.map((url) => ({ url, hub: true }))], 6, async ({ url, hub }) => {
    const r = await fetchPage(url);
    if (r.skippedByLimit) return null;   // stopped by the hosted limit: left out, not reported as unreachable
    if (r.status !== 200) return { url, status: r.status, error: r.error, hub };
    const loc = readLocation(r.body, r.finalUrl);
    return { ...loc, url, finalUrl: r.finalUrl, status: 200, hub, robots: `${loc.robots} ${r.headers['x-robots-tag'] ?? ''}`.trim() };
  })).filter(Boolean);
  // Only pages the user did not list and the pattern does not match can be hubs. Every listed or matching URL is audited as a location.
  const hubs = fetched.filter((p) => p.hub && p.status === 200), pages = fetched.filter((p) => !p.hub);
  const ok = pages.filter((p) => p.status === 200);
  ok.forEach((p) => { p.tokens = contentTokens(p); });

  const checksSkipped = [];
  const analysis = ok.length >= 3 ? templateAnalysis(ok) : null;
  if (!analysis) checksSkipped.push('near-duplicate-content, thin-unique-content: at least 3 readable pages are needed to compare templates.');
  const issues = checkLocations(pages, { truth: truthRows, analysis });
  const sampled = sample.length < list.length;   // links from pages outside the sample are unknown, so an orphan here may be linked from them
  if (hubs.length) {
    orphans(ok, hubs).forEach((p) => issues.push({ check: 'orphan-location', severity: sampled ? 'low' : 'medium', url: p.url,
      detail: `None of the other ${ok.length + hubs.length - 1} fetched pages links to it${sampled ? ' in the sample' : ''}.` }));
    if (sampled) checksSkipped.push(`orphan-location: only ${sample.length} of ${list.length} pages were fetched, so these issues are low severity and mean "not linked in the sample"; pages outside it were not checked.`);
  } else checksSkipped.push('orphan-location: no hub page was fetched. Give a sitemap URL whose pattern leaves the hub pages out.');
  if (lost.cut) checksSkipped.push(`sitemap index: ${lost.cut} child sitemaps beyond the first ${cap('children', MAX_CHILD_SITEMAPS)} were not read.`);
  if (lost.failed.length) checksSkipped.push(`sitemap index: ${lost.failed.length} child sitemaps could not be read (${more(lost.failed)}).`);
  if (truthRows.size) {
    const matched = ok.filter((p) => truthRows.has(urlKey(p.url))).length;
    if (matched < ok.length) checksSkipped.push(`truth-mismatch: ${ok.length - matched} of ${ok.length} readable pages have no row in the CSV and were not compared.`);
  }

  const order = { high: 0, medium: 1, low: 2 };
  const all = issues.sort((a, b) => order[a.severity] - order[b.severity]), kept = all.slice(0, MAX_ISSUES);
  const count = (s) => kept.filter((i) => i.severity === s).length;
  ok.forEach((p, i) => { p.uniqueWords = analysis?.unique[i] ?? null; p.similarityMax = analysis ? Math.round(analysis.max[i] * 100) / 100 : null; });
  const withWords = ok.filter((p) => p.tokens.length);
  return {
    tool: 'locations', target: sitemapUrl ? String(sitemapUrl).trim() : `${pages.length} location pages`,
    summary: { pages: list.length, checked: pages.length, notChecked: list.length - sample.length, pagesOk: ok.length, hubPages: hubs.length,
      medianUniqueWords: analysis ? median(ok.map((p) => p.uniqueWords)) : null,
      templateSharePercent: analysis ? Math.round(median(withWords.map((p) => 100 * (1 - p.uniqueWords / p.tokens.length)))) : null,
      issues: all.length, bySeverity: { high: count('high'), medium: count('medium'), low: count('low') }, checksSkipped, capped: all.length > MAX_ISSUES },
    groups: buildGroups(kept), issues: kept,
    pages: pages.map((p) => ({ url: p.url, status: p.status, name: p.schema?.name ?? '', city: p.schema?.address?.city ?? '', region: p.schema?.address?.region ?? '',
      phone: p.schema?.telephone || p.phones?.[0] || '', schemaType: p.schema?.type.join(', ') ?? '', uniqueWords: p.uniqueWords ?? null,
      similarityMax: p.similarityMax ?? null, issues: all.filter((i) => i.url === p.url).length })),
    clusters: (analysis?.clusters ?? []).map((c) => ({ size: c.pages.length, templatePercent: c.templatePercent, urls: c.pages.map((i) => ok[i].url) })),
  };
}

export const routes = { 'POST /api/locations/audit': async (body) => audit(body || {}) };
