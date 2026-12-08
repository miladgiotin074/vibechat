/**
 * The language model behind the AI profiles, spoken over plain HTTPS — no SDK.
 *
 * Two wire formats, one signature. `LLM_PROVIDER` picks:
 *
 *   ollama (default)   POST <base>/api/chat
 *                      { model, messages, stream: false, think: false,
 *                        options: { temperature, top_p, num_predict } }
 *                      → { message: { role: 'assistant', content: '…' } }
 *
 *   openai             POST <base>/chat/completions
 *                      { model, messages, stream: false, temperature, max_tokens }
 *                      → { choices: [{ message: { content: '…' } }] }
 *
 * The default is Ollama's hosted API (https://ollama.com, key from ollama.com/settings/keys); the
 * same wire format is what a local `ollama serve` speaks, so pointing LLM_BASE_URL at
 * http://localhost:11434 needs no code change. The key lives only in the server's env
 * (LLM_API_KEY); a local server ignores it. Model ids come from the provider, never from our code.
 */
import { env } from '../config.js';

export class LlmError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatOptions {
  model: string;
  temperature?: number;
  topP?: number;
  /** Cap on the answer's length in tokens. Persian runs ~1 token per 1.5 characters. */
  maxTokens?: number;
  timeoutMs?: number;
}

export const hasLlmKey = () => !!env.LLM_API_KEY;
/** Where requests go, for the panel to show (no key in it). */
export const llmBase = () => env.LLM_BASE_URL.replace(/\/+$/, '');
export const llmProvider = () => env.LLM_PROVIDER;
const isOllama = () => env.LLM_PROVIDER === 'ollama';

async function call(path: string, init: RequestInit & { timeoutMs?: number } = {}) {
  // A local Ollama needs no key; a hosted one does, and so does every gateway.
  if (!env.LLM_API_KEY && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(llmBase())) {
    throw new LlmError('LLM_API_KEY is not set', 0);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? 60_000);
  try {
    const res = await fetch(`${llmBase()}${path}`, {
      ...init,
      signal: ctrl.signal,
      headers: {
        ...(env.LLM_API_KEY ? { authorization: `Bearer ${env.LLM_API_KEY}` } : {}),
        'content-type': 'application/json',
        ...init.headers,
      },
    });
    const text = await res.text();
    if (!res.ok) {
      // the body usually explains it (unknown model, no credit, rate limit); keep it short for the log
      throw new LlmError(`llm ${res.status}: ${text.slice(0, 300)}`, res.status);
    }
    return text ? (JSON.parse(text) as unknown) : {};
  } catch (e) {
    if (e instanceof LlmError) throw e;
    if (e instanceof Error && e.name === 'AbortError') throw new LlmError('llm request timed out', 504);
    throw new LlmError(e instanceof Error ? e.message : 'llm request failed', 0);
  } finally {
    clearTimeout(timer);
  }
}

/** One non-streaming chat turn. Returns the assistant's text, trimmed. */
export async function chat(messages: ChatMessage[], opts: ChatOptions = { model: '' }): Promise<string> {
  if (!opts.model) throw new LlmError('no model chosen (set one in the panel)', 0);
  const temperature = opts.temperature ?? 0.8;
  const maxTokens = opts.maxTokens ?? 160;

  if (isOllama()) {
    const body = {
      model: opts.model,
      messages,
      stream: false,
      // A reasoning model otherwise spends the whole budget thinking and leaves `content` empty.
      think: false,
      options: { temperature, top_p: opts.topP ?? 0.95, num_predict: maxTokens },
    };
    const data = (await call('/api/chat', { method: 'POST', body: JSON.stringify(body), timeoutMs: opts.timeoutMs })) as {
      message?: { content?: string; thinking?: string };
      error?: string;
    };
    if (data.error) throw new LlmError(`llm: ${String(data.error).slice(0, 300)}`, 502);
    const reply = (data.message?.content ?? '').trim();
    if (!reply) {
      // a thinking model that ignored `think: false`: say so, instead of «empty reply»
      if (data.message?.thinking) throw new LlmError('the model answered with reasoning only — pick a non-thinking model', 502);
      throw new LlmError('the model returned an empty reply', 502);
    }
    return reply;
  }

  const body = { model: opts.model, messages, stream: false, temperature, top_p: opts.topP ?? 0.95, max_tokens: maxTokens };
  const data = (await call('/chat/completions', { method: 'POST', body: JSON.stringify(body), timeoutMs: opts.timeoutMs })) as {
    choices?: { message?: { content?: string } }[];
    error?: { message?: string };
  };
  if (data.error?.message) throw new LlmError(`llm: ${data.error.message.slice(0, 300)}`, 502);
  const reply = (data.choices?.[0]?.message?.content ?? '').trim();
  if (!reply) throw new LlmError('the model returned an empty reply', 502);
  return reply;
}

/**
 * The model ids this key may use, for the panel's list. Ollama's `/api/tags` lists what a server
 * has pulled, which on the hosted API can be empty or absent — an empty list is an answer, not a
 * failure, and the panel keeps the model name as free text either way.
 */
export async function listModels(): Promise<string[]> {
  const path = isOllama() ? '/api/tags' : '/models';
  let data: unknown;
  try {
    data = await call(path, { method: 'GET', timeoutMs: 20_000 });
  } catch (e) {
    if (isOllama() && e instanceof LlmError && (e.status === 404 || e.status === 501)) return [];
    throw e;
  }
  const rows = Array.isArray(data)
    ? (data as { id?: string; name?: string; model?: string }[])
    : (((data as { data?: unknown; models?: unknown }).models ?? (data as { data?: unknown }).data ?? []) as {
        id?: string;
        name?: string;
        model?: string;
      }[]);
  const ids = rows.map((m) => m.id ?? m.name ?? m.model ?? '').filter(Boolean);
  return [...new Set(ids)].sort();
}
