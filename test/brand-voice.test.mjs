import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

process.env.SEO_TOOLKIT_ALLOW_LOCAL = '1';
const { guideBlock, numberBlocks, verifyFindings, checkBrandVoice } = await import('../tools/brand-voice.mjs');

const fixture = (f) => fs.readFileSync(new URL(`./fixtures/brand-voice/${f}`, import.meta.url));
const b64 = (s) => Buffer.from(s).toString('base64');
const blocks = [{ tag: 'h1', text: 'Our  Parcel   service' }, { tag: 'p', text: 'We Leverage world-class tools.' }];

async function docx(text) {
  const z = new JSZip();
  z.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  z.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  z.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
  return z.generateAsync({ type: 'nodebuffer' });
}

test('guide block: pdf goes as a cached document', async () => {
  const b = await guideBlock({ name: 'g.pdf', type: 'application/pdf', base64: b64('%PDF-1.4') });
  assert.deepEqual(b, { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64('%PDF-1.4') }, cache_control: { type: 'ephemeral' } });
});

test('guide block: md is a cached text block', async () => {
  const b = await guideBlock({ name: 'guide.md', type: 'text/markdown', base64: fixture('guide.md').toString('base64') });
  assert.equal(b.type, 'text');
  assert.match(b.text, /Never use: "cheap"/);
  assert.deepEqual(b.cache_control, { type: 'ephemeral' });
});

test('guide block: docx text is extracted', async () => {
  const buf = await docx('Say parcel, never package.');
  const b = await guideBlock({ name: 'guide.docx', type: '', base64: buf.toString('base64') });
  assert.match(b.text, /Say parcel, never package\./);
});

test('guide block: rejects other types, empty files and oversize files', async () => {
  await assert.rejects(guideBlock({ name: 'g.png', base64: b64('x') }), /Unsupported guide file/);
  await assert.rejects(guideBlock({ name: 'g.md', base64: '' }), /empty/);
  await assert.rejects(guideBlock({ name: 'g.md', base64: Buffer.alloc(30e6 + 1).toString('base64') }), /over 30 MB/);
});

test('numberBlocks prints index, tag and text', () => {
  assert.equal(numberBlocks(blocks), '[0] (h1) Our  Parcel   service\n[1] (p) We Leverage world-class tools.');
});

test('verifyFindings: exact, case, whitespace, repaired block, dropped', () => {
  const f = (block, quote) => ({ block, quote, issue: 'other', rule: 'r', suggestion: 's', severity: 'low' });
  const { findings, dropped } = verifyFindings([
    f(1, 'world-class'), f(1, 'we leverage'), f(0, 'Our Parcel service'), f(0, 'world-class tools'), f(1, 'invented words'),
  ], blocks);
  assert.equal(dropped, 1);
  assert.deepEqual(findings.map((x) => [x.block, x.quote]), [[1, 'world-class'], [1, 'We Leverage'], [0, 'Our  Parcel   service'], [1, 'world-class tools']]);
  assert.equal(blocks[1].text.slice(findings[0].start, findings[0].end), 'world-class');
});

test('checkBrandVoice end to end with a fake ask', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/page') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(fixture('page.html')); }
    else if (req.url === '/empty') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><body></body></html>'); }
    else { res.writeHead(404); res.end('no'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const calls = [];
  const ask = async (args) => {
    calls.push(args);
    return { usage: { input: 1, output: 1 }, data: { score: 42, summary: 'Off brand.', findings: [
      { block: 0, quote: 'Revolutionary', issue: 'banned_word', rule: '3. Banned words', suggestion: 'Better', severity: 'high' },
      { block: 3, quote: 'the ETA', issue: 'terminology', rule: '2. Terminology', suggestion: 'the delivery window', severity: 'medium' },  // wrong block
      { block: 1, quote: 'never said this', issue: 'tone', rule: '1. Tone', suggestion: 'x', severity: 'low' },
    ] } };
  };
  const guide = { name: 'guide.md', type: 'text/markdown', base64: fixture('guide.md').toString('base64') };
  const out = await checkBrandVoice({ guide, urls: [`${base}/page`, `${base}/missing`, `${base}/empty`] }, ask);

  assert.equal(out.guideName, 'guide.md');
  const [ok, missing, empty] = out.pages;
  assert.equal(ok.ok, true);
  assert.equal(ok.title, 'Fast Shipping | Northwind Parcel');
  assert.equal(ok.score, 42);
  assert.equal(ok.dropped, 1);
  assert.equal(ok.findings.length, 2);
  assert.equal(ok.blocks[ok.findings[1].block].text.includes('the ETA'), true);
  assert.equal(ok.capped, false);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /404/);
  assert.match(empty.error, /No readable copy/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].content[0].type, 'text');                 // guide first, cached
  assert.match(calls[0].content[1].text, /\[0\] \(h1\) Revolutionary Shipping/);
});

test('POST /api/brand-voice/check returns a readable error without credentials', async (t) => {
  const PORT = 4801;
  const env = { ...process.env, PORT: String(PORT), ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '' };
  const server = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await once(server.stdout, 'data');
  const page = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end(fixture('page.html')); });
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  t.after(() => { page.close(); server.kill(); });
  const url = `http://127.0.0.1:${page.address().port}/`;
  const r = await fetch(`http://127.0.0.1:${PORT}/api/brand-voice/check`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ guide: { name: 'g.md', type: 'text/markdown', base64: b64('# Tiny guide\nSay parcel.') }, urls: [url] }),
  });
  const body = await r.json();
  assert.equal(r.status, 200);
  assert.match(body.pages[0].error, /No Claude credentials/);
});
