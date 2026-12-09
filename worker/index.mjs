// SEO AI Toolkit as a public Cloudflare Worker (see wrangler.jsonc). Static pages come from public/;
// only /api/* reaches this file, and worker/api.mjs answers it with the same route tables as server.mjs.
import { handleApi } from './api.mjs';

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/')) return handleApi(request);
    if (pathname === '/') return Response.redirect(new URL('/index.html', request.url), 302);   // html_handling is "none", so the root has no file of its own
    // Static files never reach the Worker (run_worker_first lists only /api/*).
    return new Response(JSON.stringify({ error: 'Not found.' }), { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' } });
  },
};
