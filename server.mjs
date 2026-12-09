// SEO AI Toolkit server. Serves public/ and loads every tools/*.mjs.
//   npm start      then open http://127.0.0.1:4790
// A tool module exports `routes`: { 'POST /api/<tool>/<action>': async (body) => result }.
// A handler returns a plain object (sent as JSON) or throws an Error (sent as { error }).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { newContext, runWithContext, keyFromHeader, redact } from './lib/context.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 4790;
const MAX_BODY = 45e6;   // a 32 MB PDF as base64
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.json': 'application/json', '.txt': 'text/plain', '.xml': 'application/xml', '.pdf': 'application/pdf' };

const routes = {};
for (const file of fs.readdirSync(path.join(ROOT, 'tools')).filter((f) => f.endsWith('.mjs')).sort()) {
  // One broken tool must not take the others down.
  try { Object.assign(routes, (await import(pathToFileURL(path.join(ROOT, 'tools', file)))).routes); }
  catch (e) { console.error(`Tool ${file} failed to load: ${e.message}`); }
}

const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('The upload is too large (45 MB limit).'), { status: 413 })); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(Object.assign(new Error('The request body is not valid JSON.'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  // Only answer to a local name: stops a web page that points its own domain at 127.0.0.1 (DNS rebinding).
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')) return send(res, 403, { error: 'Bad host.' });
  // A key the visitor typed into the page (header only, never a URL) beats ANTHROPIC_API_KEY for this request.
  const apiKey = keyFromHeader(req.headers['x-anthropic-key']) || '';
  try {
    const handler = routes[`${req.method} ${url.pathname}`];
    if (handler) {
      // JSON only: a form on another site cannot send this content type without a CORS preflight.
      if (req.method !== 'GET' && !String(req.headers['content-type']).startsWith('application/json')) {
        return send(res, 415, { error: 'Send JSON.' });
      }
      const body = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readJson(req);
      return send(res, 200, await runWithContext(newContext({ apiKey }), () => handler(body)));
    }
    if (req.method === 'GET') {
      const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
      const file = path.join(PUBLIC, rel);
      if (file.startsWith(PUBLIC + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        return send(res, 200, fs.readFileSync(file), TYPES[path.extname(file)] || 'application/octet-stream');
      }
    }
    send(res, 404, { error: 'Not found.' });
  } catch (e) {
    send(res, e.status || 500, { error: redact(e.message, apiKey) });
  }
}).listen(PORT, '127.0.0.1', () => console.log(`SEO AI Toolkit: http://127.0.0.1:${PORT}  (${Object.keys(routes).length} routes)`));
