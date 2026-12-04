// Language model adapter (port: LanguageModel in core/georgio/conversation.js).
// Talks to any OpenAI-compatible chat-completions API with plain fetch (no SDK).
// Default: GroqCloud free tier, model openai/gpt-oss-20b (strict JSON-schema
// output; verified in Groq's docs on 04/12/2026). Replace the provider or model
// with environment variables only.
//
//   GEORGIO_LLM_API_KEY  (or GROQ_API_KEY)  backend only; never sent to the browser or logged
//   GEORGIO_LLM_BASE_URL  default https://api.groq.com/openai/v1
//   GEORGIO_LLM_MODEL     default openai/gpt-oss-20b
//   GEORGIO_LLM_DAILY_LIMIT / GEORGIO_LLM_MINUTE_LIMIT  local caps below the free tier
//
// Errors are LanguageModelError with a reason ('not-configured', 'quota',
// 'rate-limited', 'timeout', 'unavailable', 'bad-response'); the message never
// contains the key or the prompt.

import { LanguageModelError } from '../../core/georgio/conversation.js';

export function readChatModelConfig(env) {
  const apiKey = (env.GEORGIO_LLM_API_KEY ?? env.GROQ_API_KEY ?? '').trim();
  const number = (value, fallback) => {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : fallback;
  };
  return {
    apiKey: apiKey || null,
    baseUrl: (env.GEORGIO_LLM_BASE_URL ?? 'https://api.groq.com/openai/v1').trim().replace(/\/+$/, ''),
    model: (env.GEORGIO_LLM_MODEL ?? 'openai/gpt-oss-20b').trim(),
    dailyLimit: number(env.GEORGIO_LLM_DAILY_LIMIT, 800),
    minuteLimit: number(env.GEORGIO_LLM_MINUTE_LIMIT, 20),
  };
}

export function createChatModel(config, { fetchFn = fetch, now = Date.now, timeoutMs = 20_000 } = {}) {
  const calls = [];
  let day = null;
  let dayCount = 0;

  /** Local caps, so a busy day cannot run past the provider's free tier. */
  function reserve() {
    const t = now();
    const today = new Date(t).toISOString().slice(0, 10);
    if (today !== day) { day = today; dayCount = 0; }
    while (calls.length && t - calls[0] > 60_000) calls.shift();
    if (dayCount >= config.dailyLimit || calls.length >= config.minuteLimit) throw new LanguageModelError('quota');
    dayCount += 1;
    calls.push(t);
  }

  return {
    available: Boolean(config.apiKey),
    name: config.model,
    /**
     * One chat completion whose answer must be JSON matching `schema` (strict).
     * @param {{ system: string, messages: { role: 'user'|'assistant', content: string }[], schemaName: string, schema: object, maxTokens?: number, signal?: AbortSignal }} request
     */
    async completeJson({ system, messages, schemaName, schema, maxTokens = 900, signal }) {
      if (!config.apiKey) throw new LanguageModelError('not-configured');
      reserve();
      let response;
      try {
        response = await fetchFn(`${config.baseUrl}/chat/completions`, {
          method: 'POST',
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
          headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: config.model,
            messages: [{ role: 'system', content: system }, ...messages],
            response_format: { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema } },
            temperature: 0.2,
            max_completion_tokens: maxTokens,
            reasoning_effort: 'low',
          }),
        });
      } catch (error) {
        throw new LanguageModelError(error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'unavailable');
      }
      if (response.status === 429) {
        const retryAfter = Number(response.headers?.get?.('retry-after'));
        throw new LanguageModelError('rate-limited', Number.isFinite(retryAfter) ? retryAfter : null);
      }
      if (!response.ok) throw new LanguageModelError('unavailable', null, response.status);
      try {
        const body = await response.json();
        const content = body?.choices?.[0]?.message?.content;
        return JSON.parse(content);
      } catch {
        throw new LanguageModelError('bad-response');
      }
    },
  };
}
