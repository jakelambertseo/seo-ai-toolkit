// One place for every Claude call. The tools run on a small, low-cost model by default.
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { current, isHosted, redact } from './context.mjs';

export const MODEL = process.env.SEO_TOOLKIT_MODEL || 'claude-haiku-5-5';

let client;

const NO_KEY = 'No Claude credentials found. Enter your Anthropic API key in the box at the top of the page';
const noKey = (hosted) => new Error(hosted ? `${NO_KEY}.`
  : `${NO_KEY}, or set ANTHROPIC_API_KEY (or sign in with \`ant auth login\`) and restart the server.`);

/**
 * The client for this request. A key from the request context (the visitor's own, sent in a header) wins over the
 * environment. The hosted version has no key of its own, and it must not retry: every retry is one more subrequest.
 */
export function getClient() {
  const ctx = current();
  const hosted = isHosted();
  if (ctx?.apiKey) return new Anthropic({ apiKey: ctx.apiKey, ...(hosted && { maxRetries: 0 }) });
  if (hosted) throw noKey(true);
  return (client ??= new Anthropic());
}

/** Count one Claude request against the hosted limit. */
function spend() {
  const ctx = current();
  if (!ctx?.hosted) return;
  if (ctx.used.aiCalls >= ctx.limits.aiCalls) {
    ctx.used.limitHit = true;
    throw new Error(`The hosted version makes at most ${ctx.limits.aiCalls} AI requests per run; run it locally for more.`);
  }
  ctx.used.aiCalls++;
}

function explain(e) {
  if (e instanceof Anthropic.AuthenticationError) {
    return current()?.apiKey ? new Error('Claude did not accept the API key you entered. Check it and try again.') : noKey(isHosted());
  }
  if (/api[_ ]?key|auth/i.test(e.message) && !(e instanceof Anthropic.APIError)) return noKey(isHosted());
  // An error text must never carry the visitor's key.
  if (e instanceof Anthropic.RateLimitError) return new Error('Claude rate limit reached. Wait a minute and run it again.');
  if (e instanceof Anthropic.BadRequestError) return new Error(redact(`Claude rejected the request: ${e.message}`));
  if (e instanceof Anthropic.APIConnectionError) return new Error('Could not reach the Claude API. Check the network connection.');
  if (e instanceof Anthropic.APIError) return new Error(redact(`Claude API error ${e.status}: ${e.message}`));
  return e;
}

const usageOf = (r) => ({ input: r.usage.input_tokens, output: r.usage.output_tokens,
  cacheRead: r.usage.cache_read_input_tokens || 0, cacheWrite: r.usage.cache_creation_input_tokens || 0 });

/**
 * Ask for a JSON answer that matches a zod schema.
 * `content` is a string or an array of content blocks (text, document).
 * Returns { data, usage }. Throws a readable Error on refusal, truncation or API failure.
 */
export async function askJson({ system, content, schema, maxTokens = 16000 }) {
  let r;
  const claude = getClient();
  spend();
  try {
    r = await claude.messages.parse({
      model: MODEL, max_tokens: maxTokens, system,
      messages: [{ role: 'user', content }],
      output_config: { format: zodOutputFormat(schema) },
    });
  } catch (e) { throw explain(e); }
  if (r.stop_reason === 'refusal') throw new Error('Claude declined this request.');
  if (r.stop_reason === 'max_tokens') throw new Error('The answer was cut off. Send less content in one run.');
  if (!r.parsed_output) throw new Error('Claude returned an answer that did not match the expected format.');
  return { data: r.parsed_output, usage: usageOf(r) };
}

/** Ask for a plain text answer. Returns { text, usage }. */
export async function askText({ system, content, maxTokens = 4000 }) {
  let r;
  const claude = getClient();
  spend();
  try {
    r = await claude.messages.create({ model: MODEL, max_tokens: maxTokens, system, messages: [{ role: 'user', content }] });
  } catch (e) { throw explain(e); }
  if (r.stop_reason === 'refusal') throw new Error('Claude declined this request.');
  return { text: r.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim(), usage: usageOf(r) };
}
