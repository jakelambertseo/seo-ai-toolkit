// Per-request context, shared by lib/claude.mjs and lib/fetch.mjs without a global that concurrent requests would share.
// It carries the visitor's API key and, in the hosted (Cloudflare Worker) version, the limits and counters of one run.
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage();

/** True when this code runs inside a Cloudflare Worker. */
export const IS_WORKER = globalThis.navigator?.userAgent === 'Cloudflare-Workers';

/** What the hosted version allows for one request. The Workers free plan allows 50 subrequests, and Claude calls count. */
export const HOSTED_LIMITS = Object.freeze({
  fetches: 40,          // page and file requests, redirect hops included
  aiCalls: 6,           // Claude requests (the client does not retry in hosted mode)
  seconds: 25,          // run time of one request
  bodyBytes: 8e6,       // request body
  fetchBytes: 3e6,      // one fetched file
  urls: 20,             // URLs typed or pasted into one request
  // Caps that tools apply to their own work (see cap()):
  pages: 20, children: 3, targets: 25, hubs: 3, clusters: 3, alternates: 6, alternateFetches: 30,
  mapUrls: 300, mapFetch: 10, aiItems: 30, rewrites: 6, guideBytes: 5e6, logChars: 3e6,
});

export const LIMIT_NOTE = (n = HOSTED_LIMITS.fetches) =>
  `The hosted version checks at most ${n} URLs per run (a redirect counts as one more); run it locally for more.`;

/** A fresh context for one request. `hosted` switches on the limits. */
export function newContext({ apiKey = '', hosted = false, limits = HOSTED_LIMITS } = {}) {
  // `used` and `notes` are shared by reference, so a scoped() copy of the context counts against the same budget.
  return { apiKey, hosted, limits, deadline: hosted ? Date.now() + limits.seconds * 1000 : Infinity,
    used: { fetches: 0, aiCalls: 0, limitHit: false }, notes: new Set() };
}

/** Run `fn` with `ctx` as the current context. */
export const runWithContext = (ctx, fn) => store.run(ctx, fn);

/** The current context, or undefined outside a request. */
export const current = () => store.getStore();

/** Run `fn` with some limits tightened for its part of the work (the counters stay shared). */
export function scoped(overrides, fn) {
  const ctx = current();
  if (!ctx?.hosted) return fn();
  return store.run({ ...ctx, limits: { ...ctx.limits, ...overrides } }, fn);
}

export const isHosted = () => IS_WORKER || !!current()?.hosted;

/** A tool's own cap: `normal` locally, the smaller of `normal` and the hosted limit `key` when hosted. */
export function cap(key, normal) {
  const ctx = current();
  const hosted = ctx?.hosted ? ctx.limits[key] : undefined;
  return hosted === undefined ? normal : Math.min(normal, hosted);
}

/** Remember a message for the result's checksSkipped. */
export function note(text) {
  const ctx = current();
  if (ctx) ctx.notes.add(text);
}

/** The key from an `x-anthropic-key` header value: '' when absent, null when malformed. Never include it in a message. */
export function keyFromHeader(value) {
  if (value == null || value === '') return '';
  const v = String(value).trim();
  return /^[\x21-\x7e]{8,300}$/.test(v) ? v : null;
}

/** Remove the visitor's key from text that is about to leave the server. */
export function redact(text, key = current()?.apiKey) {
  const s = String(text ?? '');
  return key ? s.split(key).join('[your key]') : s;
}
