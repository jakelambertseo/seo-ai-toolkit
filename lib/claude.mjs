// One place for every Claude call. The tools run on a small, low-cost model by default.
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';

export const MODEL = process.env.SEO_TOOLKIT_MODEL || 'claude-haiku-5-5';

let client;
const getClient = () => (client ??= new Anthropic());

function explain(e) {
  if (e instanceof Anthropic.AuthenticationError || /api[_ ]?key|auth/i.test(e.message) && !(e instanceof Anthropic.APIError)) {
    return new Error('No Claude credentials found. Set ANTHROPIC_API_KEY (or sign in with `ant auth login`), then restart the server.');
  }
  if (e instanceof Anthropic.RateLimitError) return new Error('Claude rate limit reached. Wait a minute and run it again.');
  if (e instanceof Anthropic.BadRequestError) return new Error(`Claude rejected the request: ${e.message}`);
  if (e instanceof Anthropic.APIConnectionError) return new Error('Could not reach the Claude API. Check the network connection.');
  if (e instanceof Anthropic.APIError) return new Error(`Claude API error ${e.status}: ${e.message}`);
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
  try {
    r = await getClient().messages.parse({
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
  try {
    r = await getClient().messages.create({ model: MODEL, max_tokens: maxTokens, system, messages: [{ role: 'user', content }] });
  } catch (e) { throw explain(e); }
  if (r.stop_reason === 'refusal') throw new Error('Claude declined this request.');
  return { text: r.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim(), usage: usageOf(r) };
}
