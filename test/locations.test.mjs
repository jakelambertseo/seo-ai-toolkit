process.env.SEO_TOOLKIT_ALLOW_LOCAL = '1';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { audit, routes, readLocation, checkLocations, orphans, normPhone, normAddress, phoneProblem, geoProblems, hoursProblems,
  napMismatch, parseTruth, parseCsv, truthDiffs, minhash, similarity, tokenize, contentTokens, uniqueWordCounts, templateAnalysis, matcher } from '../tools/locations.mjs';

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/locations/${name}`, import.meta.url), 'utf8');

// ---- Pages generated from one template: invented Northwind Parcel stores with 555 phone numbers ----------------------

const CITIES = ['Seattle', 'Tacoma', 'Bellevue', 'Spokane', 'Portland', 'Boise', 'Olympia', 'Salem', 'Everett', 'Yakima', 'Eugene', 'Bend'];
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const TEMPLATE = `Northwind Parcel helps you ship and collect parcels close to home. Bring your package with the label printed or let our
  team print it for you at the counter. We pack fragile items, weigh every box, and offer tracked and insured services with
  clear prices before you pay. Pick up held deliveries with a photo id and the tracking number from your email. Business
  customers can open an account for daily collection, bulk mailing, and prepaid return labels that save time every week.`;

const store = (i, base = 'https://www.example.com') => ({ i, slug: CITIES[i].toLowerCase(), city: CITIES[i], region: i % 2 ? 'OR' : 'WA',
  street: `${100 + i * 7} Pine Street`, postal: String(98000 + i), phone: `(206) 555-01${String(i).padStart(2, '0')}`, url: `${base}/stores/${CITIES[i].toLowerCase()}` });
const letters = (n) => String.fromCharCode(97 + Math.floor(n / 26), 97 + (n % 26));
const uniqueText = (s) => Array.from({ length: 60 }, (_, n) => `${s.slug}${letters(n)}`).join(' ');

const ldOf = (s) => ({ '@context': 'https://schema.org', '@type': 'Store', name: `Northwind Parcel ${s.city}`, url: s.url, image: `${s.url}.jpg`, telephone: s.phone,
  address: { '@type': 'PostalAddress', streetAddress: s.street, addressLocality: s.city, addressRegion: s.region, postalCode: s.postal, addressCountry: 'US' },
  geo: { '@type': 'GeoCoordinates', latitude: Number((47.61013 + s.i * 0.01111).toFixed(5)), longitude: -122.33207 },
  openingHoursSpecification: [{ '@type': 'OpeningHoursSpecification', dayOfWeek: DAYS, opens: '09:00', closes: '18:00' }] });

/** One page. `o` changes one thing at a time: ld, title, description, robots, canonical, address, phone, unique. */
const page = (s, o = {}) => {
  const ld = 'ld' in o ? o.ld : ldOf(s);
  return `<!doctype html><html lang="en"><head><title>${o.title ?? `Northwind Parcel ${s.city} - shipping and mailing`}</title>
<meta name="description" content="${o.description ?? `Ship and collect parcels at Northwind Parcel in ${s.city}.`}">
<link rel="canonical" href="${o.canonical ?? s.url}">${o.robots ? `<meta name="robots" content="${o.robots}">` : ''}
${ld ? `<script type="application/ld+json">${JSON.stringify(ld)}</script>` : ''}</head>
<body><nav><a href="/">Home</a></nav><main><h1>Northwind Parcel ${s.city}</h1>
<address>${o.address ?? `${s.street}, ${s.city}, ${s.region} ${s.postal}`}</address>
<p>Call <a href="tel:${(o.phone ?? s.phone).replace(/\D/g, '')}">${o.phone ?? s.phone}</a></p><p>Open Monday to Friday 9:00 to 18:00.</p>
<p>${TEMPLATE}</p>${o.unique === false ? '' : `<p>${uniqueText(s)}</p>`}</main></body></html>`;
};

const read = (s, o) => ({ ...readLocation(page(s, o), s.url), url: s.url, status: 200 });
const S = store(0);
const checks = (pages, opts) => [...new Set(checkLocations(pages, opts).map((i) => i.check))].sort();

// ---- Reading ---------------------------------------------------------------------------------------------------

test('readLocation: @graph, a subtype and visible phone and address', () => {
  const p = readLocation(fixture('graph.html'), 'https://www.example.com/stores/tacoma');
  assert.deepEqual(p.schema.type, ['Pharmacy', 'Store']);
  assert.equal(p.schema.name, 'Northwind Parcel Tacoma');
  assert.deepEqual(p.schema.address, { street: '12 Pacific Avenue', city: 'Tacoma', region: 'WA', postal: '98402', country: 'US' });
  assert.deepEqual(p.schema.geo, { lat: 47.2529, lng: -122.4443 });
  assert.equal(p.schema.hoursSpec.length, 3);
  assert.equal(p.schema.branchCode, 'TAC-12');
  assert.equal(p.schema.parentOrganization, 'Northwind Parcel');
  assert.deepEqual(p.schema.sameAs, ['https://maps.example.com/tacoma']);
  assert.equal(p.address, '12 Pacific Ave, Tacoma, WA 98402');
  assert.deepEqual(p.phones.map(normPhone), ['2535550142']);   // the tel: link and the text are one number
  assert.equal(p.h1, 'Northwind Parcel Tacoma');
  assert.equal(p.canonical, 'https://www.example.com/stores/tacoma');
  assert.deepEqual(p.links, ['https://www.example.com/', 'https://www.example.com/stores/', 'https://www.example.com/stores/olympia']);
  assert.deepEqual(napMismatch(p), []);   // "Avenue" and "Ave", "+1 253-555-0142" and "(253) 555-0142" agree
});

test('readLocation: address as one string, plain LocalBusiness, no tel link', () => {
  const p = readLocation(fixture('string-address.html'), 'https://www.example.com/stores/bellevue');
  assert.deepEqual(p.schema.address, { raw: '800 Bellevue Way NE, Bellevue, WA 98004' });
  assert.deepEqual(p.schema.type, ['LocalBusiness']);
  assert.match(p.address, /800 Bellevue Way NE, Bellevue, WA 98004/);   // found by its postal code
  assert.deepEqual(p.phones, []);
  assert.deepEqual(checks([{ ...p, status: 200 }]), ['address-not-structured', 'generic-type', 'missing-recommended']);
});

test('readLocation: no LocalBusiness node, itemprop address', () => {
  const html = `<html><head><script type="application/ld+json">{"@type":"Organization","name":"Northwind Parcel"}</script></head><body><main>
    <span itemprop="streetAddress">5 Elm St</span>, <span itemprop="addressLocality">Everett</span>, <span itemprop="postalCode">98201</span></main></body></html>`;
  const p = readLocation(html, 'https://www.example.com/x');
  assert.equal(p.schema, null);
  assert.equal(p.address, '5 Elm St, Everett, 98201');
});

// ---- Normalising ------------------------------------------------------------------------------------------------

test('normPhone', () => {
  for (const [input, want] of [['(206) 555-0101', '2065550101'], ['+1 206.555.0101', '2065550101'], ['1-206-555-0101', '2065550101'], ['tel:2065550101', '2065550101'], ['555-0101', '5550101'], ['', '']]) {
    assert.equal(normPhone(input), want, input);
  }
});

test('normAddress: abbreviations match both ways, punctuation is dropped', () => {
  const same = [['123 N. Main Street, Suite #4', '123 North Main St, Ste 4'], ['9 Oak Avenue', '9 oak ave.'], ['40 Lake Rd', '40 Lake Road'],
    ['1 Sunset Boulevard', '1 sunset blvd'], ['7 Hill Dr', '7 Hill Drive'], ['2 W Pine Hwy', '2 West Pine Highway'], ['10 Elm St Suite 5', '10 Elm Street #5']];
  for (const [a, b] of same) assert.equal(normAddress(a), normAddress(b), `${a} / ${b}`);
  assert.equal(normAddress('123 N. Main Street, Suite #4'), '123 n main st ste 4');
  assert.notEqual(normAddress('12 Main St'), normAddress('21 Main St'));
});

// ---- Schema checks ---------------------------------------------------------------------------------------------

test('phoneProblem, geoProblems, hoursProblems', () => {
  assert.equal(phoneProblem('(206) 555-0101', 'US'), '');
  assert.equal(phoneProblem('+1 604 555 0101'), '');
  assert.match(phoneProblem('555-0101', 'US'), /not a valid/);
  assert.match(phoneProblem('(106) 555-0101', 'US'), /not a valid/);   // area code cannot start with 1
  assert.equal(phoneProblem('+44 20 7946 0958'), '');
  assert.match(phoneProblem('12345'), /does not look/);

  assert.deepEqual(geoProblems({ lat: 47.6101, lng: -122.3321 }, 'US'), []);
  assert.match(geoProblems({ lat: 91, lng: -122.3321 })[0], /out of range/);
  assert.match(geoProblems({ lat: 0, lng: 0 })[0], /0,0/);
  assert.match(geoProblems({ lat: 47.61, lng: -122.33 }).join(), /fewer than 4 decimals/);
  assert.match(geoProblems({ lat: -122.3321, lng: 47.6101 }, 'US').join(), /swapped/);
  assert.deepEqual(geoProblems({ lat: -33.8688, lng: 151.2093 }, 'AU'), []);   // southern hemisphere is fine outside North America
  assert.match(geoProblems({ lat: 'x', lng: 1 })[0], /not a number/);

  const spec = (days, opens, closes) => ({ hoursSpec: [{ dayOfWeek: days, opens, closes }], openingHours: [] });
  assert.deepEqual(hoursProblems(spec(DAYS, '09:00', '18:00')), []);
  assert.deepEqual(hoursProblems(spec(DAYS, '18:00', '00:00')), []);   // closes at midnight
  assert.match(hoursProblems(spec([...DAYS.slice(0, 6), 'Funday'], '09:00', '18:00')).join(), /"Funday" is not a day/);
  assert.match(hoursProblems(spec(DAYS, '9am', '18:00')).join(), /"9am" is not a time/);
  assert.match(hoursProblems(spec(DAYS, '22:00', '02:00')).join(), /closes at 02:00 before it opens/);
  assert.match(hoursProblems(spec(DAYS.slice(0, 5), '09:00', '18:00')).join(), /no entry for Saturday, Sunday/);
  assert.deepEqual(hoursProblems({ hoursSpec: [], openingHours: ['Mo-Fr 09:00-18:00', 'Sa,Su 10:00-16:00'] }), []);
  assert.match(hoursProblems({ hoursSpec: [], openingHours: ['weekdays nine to five'] }).join(), /not in the form/);
});

// [check, options for page(S, ...)]. Each starts from a good page, so each case changes one thing.
const POSITIVE = [
  ['no-localbusiness-schema', { ld: null }],
  ['missing-required', { ld: { ...ldOf(S), name: '' } }],
  ['missing-required', { ld: { ...ldOf(S), address: { streetAddress: '1 Pine Street' } } }],
  ['missing-recommended', { ld: { ...ldOf(S), telephone: undefined } }],
  ['generic-type', { ld: { ...ldOf(S), '@type': 'LocalBusiness' } }],
  ['invalid-geo', { ld: { ...ldOf(S), geo: { latitude: 0, longitude: 0 } } }],
  ['invalid-hours', { ld: { ...ldOf(S), openingHoursSpecification: [{ dayOfWeek: 'Monday', opens: '9am', closes: '18:00' }] } }],
  ['invalid-phone', { ld: { ...ldOf(S), telephone: '555-0100' }, phone: '555-0100' }],
  ['address-not-structured', { ld: { ...ldOf(S), address: '100 Pine Street, Seattle, WA 98000' } }],
  ['nap-mismatch-schema-vs-page', { phone: '(206) 555-9999' }],
  ['nap-mismatch-schema-vs-page', { address: '100 Pine Street, Seattle, WA 98999' }],
  ['title-missing-locality', { title: 'Parcel shipping and mailing' }],
  ['location-noindex', { robots: 'noindex, follow' }],
  ['canonical-elsewhere', { canonical: 'https://www.example.com/stores/' }],
];
const NEGATIVE = [   // look wrong, are fine
  ['title with only the store name', { title: 'Northwind Parcel Seattle' }],
  ['address with other abbreviations', { address: '100 Pine St., Seattle, Washington WA 98000' }],
  ['phone written with a country code', { phone: '+1 206 555 0100' }],
  ['robots nofollow only', { robots: 'nofollow' }],
];

test('each page check fires on its case and is quiet on a good page', () => {
  assert.deepEqual(checks([read(S)]), []);
  for (const [check, o] of POSITIVE) assert.ok(checks([read(S, o)]).includes(check), check);
  for (const [name, o] of NEGATIVE) assert.deepEqual(checks([read(S, o)]), [], name);
  assert.deepEqual(checks([{ url: S.url, status: 404, error: '' }]), ['page-not-200']);
  assert.deepEqual(checks([{ ...read(S), finalUrl: 'https://www.example.com/new' }]), ['page-not-200']);   // redirected away
});

test('nap-mismatch says what differs', () => {
  const [d] = napMismatch(read(S, { phone: '(206) 555-9999' }));
  assert.match(d, /phone: schema has \(206\) 555-0100, page shows \(206\) 555-9999/);
  assert.match(napMismatch(read(S, { address: '100 Pine Street, Seattle, WA 98999' })).join(), /postal code: schema has "98000"/);
});

// ---- Source of truth -------------------------------------------------------------------------------------------

test('parseCsv and parseTruth', () => {
  assert.deepEqual(parseCsv('a,b\r\n"x, y","say ""hi"""\n'), [['a', 'b'], ['x, y', 'say "hi"']]);
  const truth = parseTruth(fixture('truth.csv'));
  assert.equal(truth.size, 2);
  assert.deepEqual(truth.get('https://www.example.com/stores/bellevue'),
    { url: 'https://www.example.com/stores/bellevue', name: 'Northwind Parcel, Bellevue', street: '800 Bellevue Way NE', city: 'Bellevue', region: 'WA', postal: '98004', phone: '425-555-0199' });
  assert.throws(() => parseTruth('name,phone\nx,1'), /url column/);
});

test('truth-mismatch: per field, page and schema', () => {
  const tacoma = readLocation(fixture('graph.html'), 'https://www.example.com/stores/tacoma');
  const truth = parseTruth(fixture('truth.csv'));
  assert.deepEqual(truthDiffs(tacoma, truth.get('https://www.example.com/stores/tacoma')), []);
  const bellevue = readLocation(fixture('string-address.html'), 'https://www.example.com/stores/bellevue');
  const diffs = truthDiffs(bellevue, truth.get('https://www.example.com/stores/bellevue'));
  assert.deepEqual(diffs.map((d) => d.split(':')[0]), ['name', 'name', 'phone']);   // the source name has a comma: schema and page both differ
  assert.match(diffs[2], /schema has 425-555-0188, source has "425-555-0199"/);
  const found = checkLocations([{ ...bellevue, status: 200 }], { truth });
  assert.equal(found.filter((i) => i.check === 'truth-mismatch').length, 1);
  assert.equal(checkLocations([{ ...tacoma, status: 200 }], { truth }).filter((i) => i.check === 'truth-mismatch').length, 0);
});

// ---- Duplicates across the set ---------------------------------------------------------------------------------

const many = (n, o = () => ({})) => Array.from({ length: n }, (_, i) => read(store(i), o(store(i), i)));

test('duplicate-nap on the same address or phone; distinct stores are quiet', () => {
  assert.deepEqual(checks(many(4)), []);
  const sameAddress = many(3, (s, i) => (i === 1 ? { ld: { ...ldOf(s), address: { ...ldOf(S).address } } } : {}));
  assert.deepEqual(checkLocations(sameAddress).filter((i) => i.check === 'duplicate-nap').map((i) => i.url).sort(), [store(0).url, store(1).url]);
  const samePhone = many(3, (s, i) => (i === 2 ? { ld: { ...ldOf(s), telephone: S.phone } } : {}));
  assert.deepEqual(checks(samePhone), ['duplicate-nap', 'nap-mismatch-schema-vs-page']);   // the page still shows its own phone
});

test('shared-phone is reported once, instead of duplicate-nap', () => {
  const shared = (n, of) => many(n, (s, i) => (i < of ? { ld: { ...ldOf(s), telephone: '(800) 555-0100' }, phone: '(800) 555-0100' } : {}));
  const call = checkLocations(shared(10, 5));   // 50% of the pages share a call center number
  assert.equal(call.filter((i) => i.check === 'shared-phone').length, 1);
  assert.equal(call.filter((i) => i.check === 'duplicate-nap').length, 0);
  const two = checkLocations(shared(10, 2));   // 20% is not more than 20%: a possible duplicate listing
  assert.equal(two.filter((i) => i.check === 'shared-phone').length, 0);
  assert.equal(two.filter((i) => i.check === 'duplicate-nap').length, 2);
});

test('duplicate-title and duplicate-description', () => {
  const dup = many(3, (s, i) => (i < 2 ? { title: 'Northwind Parcel Seattle', description: 'Ship parcels in Seattle.' } : {}));
  const found = checkLocations(dup);
  for (const check of ['duplicate-title', 'duplicate-description']) assert.equal(found.filter((i) => i.check === check).length, 2);
  assert.equal(checkLocations(many(3)).filter((i) => /duplicate-(title|description)/.test(i.check)).length, 0);
});

// ---- Template sameness -----------------------------------------------------------------------------------------

const words = (seed, n) => Array.from({ length: n }, (_, i) => `${seed}${letters(i)}`);

test('minhash similarity: identical, near-identical, unrelated', () => {
  const a = words('alpha', 200);
  assert.equal(similarity(minhash(a), minhash([...a])), 1);
  const edited = [...a]; edited[100] = 'changed';
  const near = similarity(minhash(a), minhash(edited));   // one word touches 5 of 196 shingles
  assert.ok(near > 0.85 && near < 1, String(near));
  assert.ok(similarity(minhash(a), minhash(words('omega', 200))) < 0.1);
  assert.equal(minhash([]), null);
  assert.equal(similarity(null, minhash(a)), 0);
});

test('two pages that differ only by city, street and phone are identical after the place words go', () => {
  const [a, b] = [read(store(0), { unique: false }), read(store(1), { unique: false })];
  assert.deepEqual(contentTokens(a), contentTokens(b));
  assert.equal(similarity(minhash(contentTokens(a)), minhash(contentTokens(b))), 1);
  assert.ok(!contentTokens(a).includes('seattle') && !contentTokens(a).includes('pine'));
});

test('uniqueWordCounts: words on one page, or on fewer than 10% of pages', () => {
  const lists = Array.from({ length: 25 }, () => ['ship', 'parcel']);
  lists[0] = ['ship', 'only', 'rare', 'mid'];
  lists[1] = ['ship', 'rare', 'mid'];
  lists[2] = ['ship', 'mid'];
  lists[3] = ['ship', 'mid'];                       // mid is on 4 of 25 pages (16%): template
  const counts = uniqueWordCounts(lists);
  assert.deepEqual(counts.slice(0, 5), [2, 1, 0, 0, 0]);   // "only" is on one page; "rare" is on 2 of 25 pages (8%)
  assert.deepEqual(uniqueWordCounts([['a', 'b'], ['a', 'c']]), [1, 1]);
});

test('near-duplicate-content and thin-unique-content on template-only pages', () => {
  const pages = many(8, (s, i) => (i >= 6 ? { unique: false } : {})).map((p) => ({ ...p, tokens: contentTokens(p) }));
  const analysis = templateAnalysis(pages);
  const found = checkLocations(pages, { analysis });
  assert.deepEqual(found.filter((i) => i.check === 'near-duplicate-content').map((i) => i.url), [store(6).url, store(7).url]);
  assert.deepEqual(found.filter((i) => i.check === 'thin-unique-content').map((i) => i.url), [store(6).url, store(7).url]);
  assert.match(found.find((i) => i.check === 'near-duplicate-content').detail, /100% the same as/);
  assert.deepEqual(analysis.unique.slice(0, 6), Array(6).fill(60));
});

test('orphans and matcher', () => {
  const [a, b, c] = many(3);
  const hub = { url: 'https://www.example.com/stores/', links: [a.url, b.url] };
  assert.deepEqual(orphans([a, b, c], [hub]).map((p) => p.url), [c.url]);
  assert.deepEqual(orphans([a, b, c], [{ ...hub, links: [a.url, b.url, c.url] }]), []);
  assert.ok(matcher('/stores/')('https://x.com/stores/a'));
  assert.ok(!matcher('/stores/')('https://x.com/about'));
  assert.ok(matcher('re:/stores/[a-z]+$')('https://x.com/stores/abc'));
  assert.ok(!matcher('re:/stores/[a-z]+$')('https://x.com/stores/'));
  assert.throws(() => matcher('re:('), /regular expression/);
  assert.deepEqual(tokenize('Open 9:00 am, Mon-Fri at 5th St'), ['open', 'am', 'mon-fri', 'at', 'st']);
});

// ---- audit() end to end ----------------------------------------------------------------------------------------

let server, base;
test.before(async () => {
  server = http.createServer((req, res) => {
    const send = (code, type, body) => { res.writeHead(code, { 'content-type': type }); res.end(body); };
    const slug = req.url.match(/^\/stores\/([a-z]+)$/)?.[1];
    const s = CITIES.slice(0, 8).map((_, i) => store(i, base)).find((x) => x.slug === slug);
    const odd = { bellevue: { phone: '(425) 555-0100' }, spokane: { robots: 'noindex' }, portland: { canonical: `${base}/stores/` },
      boise: { title: 'Parcel shipping and mailing' }, olympia: { unique: false }, salem: { unique: false } };
    if (s) return send(200, 'text/html', page(s, odd[s.slug]));
    // The hub links to every store except Boise, which makes Boise an orphan.
    if (req.url === '/stores/') return send(200, 'text/html', `<html><head><title>All stores</title></head><body><main><h1>Stores</h1><ul>${
      CITIES.slice(0, 8).filter((c) => c !== 'Boise').map((c) => `<li><a href="/stores/${c.toLowerCase()}">${c}</a></li>`).join('')}</ul></main></body></html>`);
    if (req.url === '/about') return send(200, 'text/html', '<html><head><title>About</title></head><body><main><h1>About</h1></main></body></html>');
    if (req.url === '/sitemap.xml') return send(200, 'application/xml', `<urlset>${['/stores/', '/about', ...CITIES.slice(0, 8).map((c) => `/stores/${c.toLowerCase()}`)]
      .map((p) => `<url><loc>${base}${p}</loc></url>`).join('')}</urlset>`);
    send(404, 'text/plain', 'not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const slugsOf = (r, check) => r.issues.filter((i) => i.check === check).map((i) => i.url.split('/').pop()).sort();

test('audit: a list of URLs with a missing page', async () => {
  const urls = [...CITIES.slice(0, 8).map((c) => `${base}/stores/${c.toLowerCase()}`), `${base}/stores/gone`];
  const r = await audit({ urls });
  assert.equal(r.tool, 'locations');
  assert.equal(r.summary.pages, 9);
  assert.equal(r.summary.checked, 9);
  assert.equal(r.summary.notChecked, 0);
  assert.equal(r.summary.pagesOk, 8);
  assert.equal(r.summary.hubPages, 0);
  assert.deepEqual([...new Set(r.issues.map((i) => i.check))].sort(), ['canonical-elsewhere', 'location-noindex', 'nap-mismatch-schema-vs-page',
    'near-duplicate-content', 'page-not-200', 'thin-unique-content', 'title-missing-locality']);
  assert.deepEqual(slugsOf(r, 'near-duplicate-content'), ['olympia', 'salem']);
  assert.deepEqual(slugsOf(r, 'thin-unique-content'), ['olympia', 'salem']);
  assert.deepEqual(slugsOf(r, 'location-noindex'), ['spokane']);
  assert.deepEqual(slugsOf(r, 'canonical-elsewhere'), ['portland']);
  assert.deepEqual(slugsOf(r, 'nap-mismatch-schema-vs-page'), ['bellevue']);
  assert.deepEqual(slugsOf(r, 'title-missing-locality'), ['boise']);
  assert.deepEqual(slugsOf(r, 'page-not-200'), ['gone']);
  assert.equal(r.summary.medianUniqueWords, 60);
  assert.ok(r.summary.templateSharePercent > 30 && r.summary.templateSharePercent < 90, String(r.summary.templateSharePercent));
  assert.equal(r.summary.bySeverity.high + r.summary.bySeverity.medium + r.summary.bySeverity.low, r.issues.length);
  assert.equal(r.groups[0].severity, 'high');
  assert.match(r.groups.find((g) => g.check === 'near-duplicate-content').why, /fold near-identical/);
  assert.equal(r.clusters.length, 1);
  assert.deepEqual(r.clusters[0].urls.map((u) => u.split('/').pop()), ['olympia', 'salem']);
  assert.equal(r.clusters[0].templatePercent, 100);
  const row = Object.fromEntries(r.pages.map((p) => [p.url.split('/').pop(), p]));
  assert.deepEqual(row.seattle, { url: `${base}/stores/seattle`, status: 200, name: 'Northwind Parcel Seattle', city: 'Seattle', region: 'WA', phone: '(206) 555-0100',
    schemaType: 'Store', uniqueWords: 60, similarityMax: row.seattle.similarityMax, issues: 0 });
  assert.ok(row.seattle.similarityMax < 0.85);
  assert.equal(row.olympia.uniqueWords, 0);
  assert.equal(row.olympia.similarityMax, 1);
  assert.equal(row.gone.status, 404);
  assert.equal(r.pages.length, 9);
});

test('audit: sitemap with a pattern, sampled to a limit; hubs found from the other sitemap URLs', async () => {
  const r = await audit({ sitemapUrl: `${base}/sitemap.xml`, pattern: 're:/stores/[a-z]+$', limit: 5 });
  assert.equal(r.summary.pages, 8);
  assert.equal(r.summary.checked, 5);
  assert.equal(r.summary.notChecked, 3);
  assert.equal(r.summary.hubPages, 2);
  assert.equal(new Set(r.pages.map((p) => p.url)).size, 5);
  assert.match(r.summary.checksSkipped.join('\n'), /orphan-location: only 5 of 8 pages were fetched/);   // a sample cannot prove an orphan
  assert.ok(r.issues.filter((i) => i.check === 'orphan-location').every((i) => i.severity === 'low' && /in the sample/.test(i.detail)));
  const substring = await audit({ sitemapUrl: `${base}/sitemap.xml`, pattern: '/stores/', limit: 2 });
  assert.equal(substring.summary.pages, 9);   // the substring also matches the hub URL
});

test('audit: truth CSV compares the page, says how many rows it could not use, skips orphans without a hub', async () => {
  const urls = ['seattle', 'tacoma', 'bellevue'].map((c) => `${base}/stores/${c}`);
  const r = await audit({ urls, truth: `url,phone\n${urls[1]},(253) 555-9999\n${urls[0]},(206) 555-0100` });
  assert.deepEqual(slugsOf(r, 'truth-mismatch'), ['tacoma']);
  assert.match(r.summary.checksSkipped.join('\n'), /truth-mismatch: 1 of 3/);
  assert.match(r.summary.checksSkipped.join('\n'), /orphan-location: no hub page/);
});

test('audit: input errors, few pages, the route', async () => {
  await assert.rejects(audit({}), /location page URLs/);
  await assert.rejects(audit({ urls: [`${base}/stores/seattle`], truth: 'name,phone\nx,1' }), /url column/);
  const r = await audit({ urls: [`${base}/stores/seattle`] });
  assert.equal(r.summary.medianUniqueWords, null);
  assert.match(r.summary.checksSkipped[0], /at least 3/);
  assert.equal(r.clusters.length, 0);
  assert.equal((await routes['POST /api/locations/audit']({ urls: [`${base}/stores/seattle`] })).tool, 'locations');
});

test('audit: a listed page is audited as a location even if it has no schema and links to many listed pages', async () => {
  const names = ['seattle', 'tacoma', 'bellevue', 'spokane'];
  const r = await audit({ urls: [`${base}/stores/`, ...names.map((n) => `${base}/stores/${n}`)] });
  assert.equal(r.summary.hubPages, 0);
  assert.equal(r.summary.checked, 5);
  assert.deepEqual(slugsOf(r, 'no-localbusiness-schema'), ['']);   // the /stores/ page
});

test('audit: a sitemap pattern match is audited even when it looks like a hub; only other URLs are hubs', async () => {
  const r = await audit({ sitemapUrl: `${base}/sitemap.xml`, pattern: '/stores/' });
  assert.equal(r.summary.hubPages, 1);   // /about
  assert.ok(r.issues.some((i) => i.check === 'no-localbusiness-schema' && i.url === `${base}/stores/`));
});

test('audit: a full sitemap run judges orphans at normal severity', async () => {
  const r = await audit({ sitemapUrl: `${base}/sitemap.xml`, pattern: 're:/stores/[a-z]+$' });
  const orphan = r.issues.filter((i) => i.check === 'orphan-location');
  assert.deepEqual(orphan.map((i) => [i.url.split('/').pop(), i.severity]), [['boise', 'medium']]);
  assert.ok(!/in the sample/.test(orphan[0].detail));
  assert.ok(!r.summary.checksSkipped.some((s) => /orphan-location/.test(s)));
});

test('audit: limit is clamped to 1..500', async () => {
  const urls = ['seattle', 'tacoma', 'bellevue'].map((n) => `${base}/stores/${n}`);
  for (const limit of [-5, 0, '-1']) {
    const r = await audit({ urls, limit });
    assert.deepEqual([r.summary.checked, r.summary.notChecked], [1, 2], String(limit));
  }
  assert.equal((await audit({ urls, limit: 'abc' })).summary.checked, 3);
  assert.equal((await audit({ urls, limit: 2.9 })).summary.checked, 2);
});

test('audit: a sitemap index says how many child sitemaps it cut and which ones failed', async () => {
  let b;
  const srv = http.createServer((req, res) => {
    const child = req.url.match(/^\/c(\d+)\.xml$/)?.[1];
    if (req.url === '/index.xml') { res.writeHead(200); res.end(`<sitemapindex>${Array.from({ length: 52 }, (_, i) => `<sitemap><loc>${b}/c${i}.xml</loc></sitemap>`).join('')}</sitemapindex>`); }
    else if (child === '1') { res.writeHead(500); res.end('no'); }
    else if (child) { res.writeHead(200); res.end(`<urlset><loc>${b}/stores/p${child}</loc></urlset>`); }
    else { res.writeHead(404); res.end('no'); }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  b = `http://127.0.0.1:${srv.address().port}`;
  try {
    const r = await audit({ sitemapUrl: `${b}/index.xml`, pattern: '/stores/', limit: 3 });
    assert.equal(r.summary.pages, 49);
    const skipped = r.summary.checksSkipped.join('\n');
    assert.match(skipped, /2 child sitemaps beyond the first 50 were not read/);
    assert.match(skipped, /1 child sitemaps could not be read \(.*c1\.xml\)/);
  } finally { srv.close(); }
});

test('phoneProblem: the North American rule also applies to a bare 10 digit number', () => {
  assert.match(phoneProblem('(123) 456-7890'), /not a valid/);
  assert.match(phoneProblem('206-155-0101'), /not a valid/);   // exchange starts with 1
  assert.equal(phoneProblem('(206) 555-0101'), '');
  assert.equal(phoneProblem('+44 20 7946 0958'), '');
  assert.equal(phoneProblem('020 7946 0958'), '');   // 11 digits: not a North American number
  assert.equal(phoneProblem('+33 1 23 45 67 89'), '');
});

test('hoursProblems: split shifts in the schema.org text format are valid', () => {
  const open = (...lines) => hoursProblems({ hoursSpec: [], openingHours: lines });
  assert.deepEqual(open('Mo-Fr 09:00-12:00,13:00-17:00', 'Sa,Su 10:00-16:00'), []);
  assert.match(open('Mo-Fr 09:00-12:00,13:00-17:99', 'Sa,Su 10:00-16:00').join(), /"17:99" is not a time/);
  assert.match(open('Mo-Fr 09:00-12:00,13:00', 'Sa,Su 10:00-16:00').join(), /not in the form/);
});

test('slow inputs finish quickly: a 40 KB paragraph of "1 " in a page', () => {
  const html = `<html><body><main><h1>Store</h1><p>${'1 '.repeat(20000)}</p></main></body></html>`;
  const t = performance.now();
  readLocation(html, 'https://www.example.com/x');
  assert.ok(performance.now() - t < 200, `${performance.now() - t} ms`);
});
