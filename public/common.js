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

/** POST JSON and return the parsed answer. Throws an Error with the server's message on failure. */
async function postJson(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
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

document.addEventListener('DOMContentLoaded', drawNav);
