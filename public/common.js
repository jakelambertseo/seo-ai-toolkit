// Shared page helpers. Load with <script src="/common.js"></script> before the page script.

const TOOLS = [
  ['/migration.html', 'Redirect Mapper'],
  ['/locations.html', 'Locations'],
  ['/locale-content.html', 'Locale Content'],
  ['/logs.html', 'Bot Logs'],
  ['/overview.html', 'Overview'],
  ['/brand-voice.html', 'Brand Voice'],
  ['/onpage.html', 'On-Page'],
  ['/hreflang.html', 'Hreflang'],
  ['/robots.html', 'Robots.txt'],
  ['/sitemap.html', 'Sitemap'],
  ['/links.html', 'Links'],
];

/** Escape text for innerHTML. Use on every value that comes from a page, a file or the model. */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (sel) => document.querySelector(sel);

/** Draw the top navigation into <header class="top"></header>. */
function drawNav() {
  const here = location.pathname;
  document.querySelector('header.top').innerHTML = `<a class="brand" href="/">SEO AI Toolkit</a>` +
    TOOLS.map(([href, name]) => `<a href="${href}" class="${href === here ? 'on' : ''}">${name}</a>`).join('');
}

// The visitor's own Anthropic API key. It lives in sessionStorage (this browser tab only) and goes out in one
// request header, never in a URL. It is never written into the page, a message or a log.
const KEY_STORE = 'seo-toolkit-anthropic-key';
const KEY_SHAPE = /^[\x21-\x7e]{8,300}$/;
function getApiKey() { try { return sessionStorage.getItem(KEY_STORE) || ''; } catch { return ''; } }
function setApiKey(key) { try { if (key) sessionStorage.setItem(KEY_STORE, key); else sessionStorage.removeItem(KEY_STORE); } catch { /* storage blocked: the key lasts until the next request only */ } }

/** The "Your Anthropic API key" control in the page header, with its panel below it. */
function drawKeyControl() {
  const header = document.querySelector('header.top');
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'keybtn';
  const panel = document.createElement('div');
  panel.className = 'keypanel hidden';
  panel.innerHTML = `<label>Your Anthropic API key
      <input type="password" id="apiKeyInput" autocomplete="off" spellcheck="false" placeholder="sk-ant-..."></label>
    <div class="actions"><button type="button" class="btn" id="apiKeySave">Use this key</button>
      <button type="button" class="btn ghost" id="apiKeyClear">Remove it</button><span class="status" id="apiKeyMsg"></span></div>
    <p class="note">AI features need your own Anthropic API key. It stays in this browser tab and is sent only with your requests.
      Get one at <a href="https://console.anthropic.com/" target="_blank" rel="noopener">console.anthropic.com</a>. The audits need no key.</p>`;
  const show = () => { btn.textContent = `Your Anthropic API key: ${getApiKey() ? 'set' : 'not set'}`; btn.classList.toggle('set', !!getApiKey()); };
  const msg = (t) => { panel.querySelector('#apiKeyMsg').textContent = t; };
  btn.addEventListener('click', () => panel.classList.toggle('hidden'));
  panel.querySelector('#apiKeySave').addEventListener('click', () => {
    const input = panel.querySelector('#apiKeyInput');
    const key = input.value.trim();
    if (!KEY_SHAPE.test(key)) return msg('That does not look like an API key.');
    setApiKey(key); input.value = ''; msg('Saved for this tab.'); show();
  });
  panel.querySelector('#apiKeyClear').addEventListener('click', () => { setApiKey(''); panel.querySelector('#apiKeyInput').value = ''; msg('Removed.'); show(); });
  show();
  header.append(btn);
  header.after(panel);
}

/** POST JSON and return the parsed answer. Throws an Error with the server's message on failure. */
async function postJson(url, body) {
  const headers = { 'content-type': 'application/json' };
  const key = getApiKey();
  if (key) headers['x-anthropic-key'] = key;
  const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({ error: `The server returned ${r.status}.` }));
  if (!r.ok || data.error) throw new Error(data.error || `The server returned ${r.status}.`);
  return data;
}

/** Read a File as { name, type, base64 }. */
function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve({ name: file.name, type: file.type, base64: String(fr.result).split(',')[1] || '' });
    fr.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    fr.readAsDataURL(file);
  });
}

/** Download rows (array of arrays; first row is the header) as a CSV file. */
function downloadCsv(filename, rows) {
  // A leading = + - @ would run as a formula in a spreadsheet, so such a cell gets a leading apostrophe.
  const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  downloadText(filename, rows.map((r) => r.map(cell).join(',')).join('\r\n'), 'text/csv');
}

function downloadText(filename, text, type = 'text/plain') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + text], { type }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Lines of a textarea, trimmed, blanks removed. */
const lines = (text) => String(text).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

document.addEventListener('DOMContentLoaded', () => { drawNav(); drawKeyControl(); });
