// Small HTML readers. Regex based on purpose: no DOM, no dependency, good enough for audits.

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘',
  rdquo: '”', ldquo: '“', hellip: '…', copy: '©', reg: '®', trade: '™' };

export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

/** Attributes of one tag string, lower-cased names: attrs('<link rel="x" href=y>') -> { rel: 'x', href: 'y' } */
export function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

/** Every `<name ...>` opening tag in the html, as attribute maps. */
export function tags(html, name) {
  return [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'gi'))].map((m) => attrs(m[0]));
}

const stripTags = (s) => decodeEntities(s.replace(/<\/?(a|abbr|b|code|em|i|mark|small|span|strong|sub|sup|u)\b[^>]*>/gi, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/**
 * Head and markup facts of a page. `baseUrl` makes hrefs absolute.
 * Returns { title, description, canonical, robots, lang, hreflang: [{ hreflang, href }], jsonLd: [string], h1: [string] }.
 */
export function pageFacts(html, baseUrl) {
  html = html.replace(/<!--[\s\S]*?-->/g, '');   // a tag inside a comment is not on the page
  const abs = (href) => { try { return new URL(href, baseUrl).href; } catch { return href; } };
  const metas = tags(html, 'meta');
  const links = tags(html, 'link');
  const meta = (name) => metas.find((m) => (m.name || '').toLowerCase() === name)?.content?.trim() || '';
  const relHas = (l, word) => (l.rel || '').toLowerCase().split(/\s+/).includes(word);
  return {
    title: stripTags(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || ''),
    description: meta('description'),
    canonical: (() => { const l = links.find((x) => relHas(x, 'canonical') && x.href); return l ? abs(l.href) : ''; })(),
    robots: meta('robots'),
    lang: attrs(html.match(/<html\b[^>]*>/i)?.[0] || '').lang || '',
    hreflang: links.filter((l) => relHas(l, 'alternate') && l.hreflang && l.href).map((l) => ({ hreflang: l.hreflang.trim(), href: abs(l.href.trim()) })),
    jsonLd: [...html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1].trim()),
    h1: [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => stripTags(m[1])).filter(Boolean),
  };
}

/**
 * The readable text of a page as ordered blocks: [{ tag, text }].
 * tag is h1..h6, p, li, blockquote, td, th, figcaption, dt, dd, or 'text' for loose text.
 * Uses <main> or <article> when the page has one; drops scripts, styles, nav, header and footer.
 */
export function textBlocks(html) {
  let s = html.replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|head)\b[\s\S]*?<\/\1>/gi, ' ');
  const main = s.match(/<main\b[^>]*>([\s\S]*)<\/main>/i)?.[1] || s.match(/<article\b[^>]*>([\s\S]*)<\/article>/i)?.[1];
  s = main || s.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)?.[1] || s;
  if (!main) s = s.replace(/<(nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<(h[1-6]|p|li|blockquote|td|th|figcaption|dt|dd)\b[^>]*>/gi, (m, t) => `\n\u0001${t.toLowerCase()}\u0002`)
    .replace(/<\/(h[1-6]|p|li|blockquote|td|th|figcaption|dt|dd|div|section|article|ul|ol|table|tr)>|<br\s*\/?>|<(div|section|article|ul|ol|table|tr|hr)\b[^>]*>/gi, '\n');
  const blocks = [];
  for (const line of s.split('\n')) {
    const m = line.match(/^\u0001([a-z0-9]+)\u0002([\s\S]*)$/);
    const text = stripTags((m ? m[2] : line).replace(/[\u0001\u0002]/g, ' '));
    if (text) blocks.push({ tag: m ? m[1] : 'text', text });
  }
  return blocks;
}

/** Word count of a string. */
export const wordCount = (s) => (String(s).match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).length;
