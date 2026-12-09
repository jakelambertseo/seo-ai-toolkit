// Brand Voice Alignment: check page copy against an uploaded brand guide.
import { z } from 'zod';
import { askJson } from '../lib/claude.mjs';
import { cap, isHosted } from '../lib/context.mjs';
import { fetchPage, mapLimit } from '../lib/fetch.mjs';
import { pageFacts, textBlocks } from '../lib/html.mjs';

const MAX_GUIDE_BYTES = 30e6;
const MAX_BLOCKS = 400;
const MAX_URLS = 5;
const cached = { cache_control: { type: 'ephemeral' } };

const Finding = z.object({
  block: z.number().int(),
  quote: z.string().describe('EXACT text copied from that block, 1 to 40 words'),
  issue: z.enum(['tone', 'terminology', 'banned_word', 'capitalization', 'claim', 'inclusive_language', 'reference', 'formatting', 'other']),
  rule: z.string().describe('The guideline it breaks, with the section when known'),
  suggestion: z.string().describe('The rewritten text'),
  severity: z.enum(['high', 'medium', 'low']),
});
export const Schema = z.object({ score: z.number().int().min(0).max(100), summary: z.string(), findings: z.array(Finding) });

const SYSTEM = `You are a brand editor. Judge the page copy ONLY against the supplied brand guide, never against general taste.
Where the guide is silent, do not flag. Copy each quote exactly from its block, 1 to 40 words, and give the block number.
The suggestion is the rewritten text. Score 0-100 for how well the page follows the guide. An empty findings list is a valid answer.`;

/** The text of a .docx file. mammoth is loaded only when needed: the hosted version cannot run it, and says so. */
async function docxText(buffer) {
  if (isHosted()) throw new Error('Word (.docx) guides cannot be read in the hosted version. Save the guide as a PDF or a text file and upload that.');
  const mammoth = (await import('mammoth')).default;
  return (await mammoth.extractRawText({ buffer })).value;
}

/** The guide as a Claude content block. A PDF is sent whole; DOCX is extracted; TXT and MD are read as UTF-8. */
export async function guideBlock({ name = '', type = '', base64 = '' } = {}) {
  const ext = (/\.([a-z0-9]+)$/i.exec(name)?.[1] || '').toLowerCase();
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length) throw new Error('The brand guide is empty.');
  const maxBytes = cap('guideBytes', MAX_GUIDE_BYTES);
  if (buffer.length > maxBytes) throw new Error(`The brand guide is over ${maxBytes / 1e6} MB. Upload a smaller file.`);
  if (ext === 'pdf' || type === 'application/pdf') {
    return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 }, ...cached };
  }
  let text;
  if (ext === 'docx') text = await docxText(buffer);
  else if (['txt', 'md', 'markdown'].includes(ext)) text = buffer.toString('utf8');
  else throw new Error('Unsupported guide file. Upload a PDF, DOCX, TXT or MD file.');
  if (!text.trim()) throw new Error('No text could be read from the brand guide.');
  return { type: 'text', text: `BRAND GUIDE\n\n${text}`, ...cached };
}

/** Numbered copy for the prompt: "[12] (h2) text". */
export const numberBlocks = (blocks) => blocks.map((b, i) => `[${i}] (${b.tag}) ${b.text}`).join('\n');

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Where `quote` sits in `text`: exact, then case-insensitive, then whitespace-normalised. */
function locate(text, quote) {
  const q = quote.trim();
  if (!q) return null;
  let at = text.indexOf(q);
  if (at < 0) at = text.toLowerCase().indexOf(q.toLowerCase());
  if (at >= 0) return { start: at, end: at + q.length };
  const m = new RegExp(q.split(/\s+/).map(escapeRe).join('\\s+'), 'i').exec(text);
  return m && { start: m.index, end: m.index + m[0].length };
}

/**
 * Keep only findings whose quote really occurs in the page. A quote found in another block gets its block
 * index repaired; a quote found nowhere is dropped. Each kept finding gets its quote as written on the page
 * plus start/end offsets in that block. Returns { findings, dropped }.
 */
export function verifyFindings(findings, blocks) {
  const kept = [];
  for (const f of findings) {
    const order = [f.block, ...blocks.keys()].filter((b, i, all) => blocks[b] && all.indexOf(b) === i);
    for (const b of order) {
      const hit = locate(blocks[b].text, f.quote);
      if (hit) { kept.push({ ...f, block: b, ...hit, quote: blocks[b].text.slice(hit.start, hit.end) }); break; }
    }
  }
  return { findings: kept, dropped: findings.length - kept.length };
}

async function checkPage(url, guide, ask) {
  const page = { url, finalUrl: url, title: '', ok: false, capped: false, score: null, summary: '', blocks: [], findings: [], dropped: 0 };
  const r = await fetchPage(url);
  page.finalUrl = r.finalUrl;
  if (r.status !== 200) return { ...page, error: r.error || `The page answered with status ${r.status}.` };
  page.title = pageFacts(r.body, r.finalUrl).title || '';
  const all = textBlocks(r.body);
  if (!all.length) return { ...page, error: 'No readable copy found on the page.' };
  page.capped = all.length > MAX_BLOCKS;
  page.blocks = all.slice(0, MAX_BLOCKS);
  const { data, usage } = await ask({
    system: SYSTEM, schema: Schema,
    content: [guide, { type: 'text', text: `PAGE: ${r.finalUrl}\n\n${numberBlocks(page.blocks)}` }],
  });
  const checked = verifyFindings(data.findings, page.blocks);
  return { ...page, ok: true, score: data.score, summary: data.summary, ...checked, usage };
}

/** Check up to 5 pages against one guide. `ask` is injectable so tests need no API. */
export async function checkBrandVoice({ guide, urls }, ask = askJson) {
  if (!guide?.base64) throw new Error('Upload a brand guide first.');
  const list = [...new Set((urls || []).map((u) => String(u).trim()).filter(Boolean))];
  if (!list.length) throw new Error('Enter at least one page URL.');
  if (list.length > MAX_URLS) throw new Error(`Enter at most ${MAX_URLS} URLs.`);
  const block = await guideBlock(guide);
  const pages = await mapLimit(list, 2, (url) =>
    checkPage(url, block, ask).catch((e) => ({ url, finalUrl: url, title: '', ok: false, error: e.message, capped: false, blocks: [], findings: [], dropped: 0 })));
  return { guideName: guide.name, pages };
}

export const routes = { 'POST /api/brand-voice/check': (body) => checkBrandVoice(body) };
