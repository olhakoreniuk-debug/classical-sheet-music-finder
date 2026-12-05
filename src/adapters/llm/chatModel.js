// Language model adapter (port: LanguageModel in core/georgio/conversation.js).
// Talks to any OpenAI-compatible chat-completions API with plain fetch (no SDK).
// Default: GroqCloud, model openai/gpt-oss-20b, strict JSON-schema output.
// Groq docs re-checked 05/12/2026: endpoint POST https://api.groq.com/openai/v1/chat/completions;
// gpt-oss-20b is a production model with strict mode ("All fields must be required",
// "additionalProperties: false"), reasoning_effort low|medium|high, temperature 0-2 and
// max_completion_tokens (reasoning tokens count towards it). Errors use
// {"error": {"message", "type", "code"}}; authentication is checked before anything else.
//
//   GEORGIO_LLM_API_KEY  (or GROQ_API_KEY)  backend only; never sent to the browser or logged
//   GEORGIO_LLM_BASE_URL  default https://api.groq.com/openai/v1
//   GEORGIO_LLM_MODEL     default openai/gpt-oss-20b
//   GEORGIO_LLM_DAILY_LIMIT / GEORGIO_LLM_MINUTE_LIMIT  local caps below the free tier
//
// Every failure is a LanguageModelError with a safe category, the HTTP status and the
// provider's error code (an identifier such as "invalid_api_key", nothing else). Never
// stored or logged: the key, the Authorization header, prompts, conversations, response bodies.

import Ajv2020 from 'ajv/dist/2020.js';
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

/** HTTP status -> safe category (see LanguageModelError). */
export function categoryForStatus(status, code = null) {
  // Groq validates the generated JSON and answers HTTP 400 json_validate_failed when it does not match
  // (seen in production, 05/12/2026: clarificationOptions was null). output_parse*: the model's output
  // could not be parsed at all ("bad-response"). Running out of max_completion_tokens is one possible
  // cause (reasoning counts towards it), not a proven one; the code is kept in the log line to tell.
  if (code === 'json_validate_failed') return 'schema-mismatch';
  if (typeof code === 'string' && /^output_parse/.test(code)) return 'bad-response';
  if (code === 'model_not_found' || code === 'model_decommissioned') return 'model-not-found';
  if (status === 400 || status === 413 || status === 422) return 'bad-request';
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'model-not-found';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate-limited';
  if (status >= 500 && status <= 599) return 'provider-error';
  return 'unavailable';
}

/**
 * From an error body, only: the provider's error code (a plain identifier), the schema field that
 * failed validation and the expected/actual JSON types (e.g. "/clarificationOptions: expected array,
 * got null"), and failed_generation (the model's own attempt, kept in memory for repair, never logged).
 */
async function readError(response) {
  try {
    if (typeof response.text !== 'function') return {};
    const error = JSON.parse((await response.text()).slice(0, 20_000))?.error ?? {};
    const raw = error.code ?? error.type;
    const code = typeof raw === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(raw) ? raw : null;
    const message = typeof error.message === 'string' ? error.message : '';
    const field = /jsonschema: '(\/[A-Za-z0-9_/]{0,120})'/.exec(message)?.[1];
    const types = /expected ([a-z]{3,10}), but got ([a-z]{3,10})/.exec(message);
    // "missing properties: 'workTitle', 'genres', ..." -> only how many (names stay out of logs).
    const missing = /missing properties: ((?:'[A-Za-z0-9_]{1,40}'(?:, )?){1,50})/.exec(message);
    const count = missing ? missing[1].split(',').length : 0;
    const what = types ? `: expected ${types[1]}, got ${types[2]}` : count ? `: missing ${count} required ${count === 1 ? 'property' : 'properties'}` : '';
    const detail = field != null ? `${field || '/'}${what}` : null;
    return { code, detail, failedGeneration: typeof error.failed_generation === 'string' ? error.failed_generation : null };
  } catch {
    return {};
  }
}

/**
 * A deliberately narrow, deterministic normalization, so a benign slip does not cost the whole
 * answer. Exactly two rules, both meaning-preserving for Georgio:
 *  1. A TOP-LEVEL, REQUIRED field whose schema type is exactly "array" or "boolean" (not nullable)
 *     and whose value is exactly null: null list -> [], null flag -> false (validateIntent already
 *     reads them that way).
 *  2. Inside a TOP-LEVEL, REQUIRED object (Georgio's "set"), a key that is MISSING and whose schema
 *     allows null: added as null. applyIntent treats a missing key and null identically ("unchanged"),
 *     so the search constraints cannot change (seen in production 05/12/2026: the model left out the
 *     keys it did not change).
 * Never: a value the model wrote is changed (inside "set" values are copied as they are), a missing
 * top-level field, a non-nullable missing key, a wrong type, an enum value or an extra property.
 * The result must still pass the unchanged strict schema, or the answer is rejected as before.
 * Returns { value, fields } (the JSON paths changed), or null when nothing may be repaired.
 */
export function repairToSchema(schema, value) {
  if (schema?.type !== 'object' || !value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fields = [];
  const out = { ...value };
  for (const name of schema.required ?? []) {
    const property = schema.properties?.[name];
    const type = property?.type;
    if (out[name] === null && type === 'array') { out[name] = []; fields.push(`/${name}`); }
    else if (out[name] === null && type === 'boolean') { out[name] = false; fields.push(`/${name}`); }
    else if (type === 'object' && out[name] && typeof out[name] === 'object' && !Array.isArray(out[name])) {
      const inner = { ...out[name] };
      for (const key of property.required ?? []) {
        if (Object.hasOwn(inner, key)) continue;
        if (![].concat(property.properties?.[key]?.type ?? []).includes('null')) continue;
        inner[key] = null;
        fields.push(`/${name}/${key}`);
      }
      out[name] = inner;
    }
  }
  return fields.length ? { value: out, fields } : null;
}

export function createChatModel(config, { fetchFn = fetch, now = Date.now, timeoutMs = 20_000, logger = null } = {}) {
  const calls = [];
  let day = null;
  let dayCount = 0;
  const ajv = new Ajv2020({ strict: false, allErrors: false });
  const validators = new Map();
  let provider = null;
  try { provider = new URL(config.baseUrl).hostname; } catch { /* reported as null */ }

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

  function validatorFor(schemaName, schema) {
    const key = `${schemaName}:${JSON.stringify(schema)}`;
    if (!validators.has(key)) validators.set(key, ajv.compile(schema));
    return validators.get(key);
  }

  /** The repaired value if it now passes the strict schema, else null. Logs field paths only. */
  function repaired(schemaName, schema, value, origin) {
    const fix = repairToSchema(schema, value);
    if (!fix || !fix.fields.length || !validatorFor(schemaName, schema)(fix.value)) return null;
    logger?.info?.(`Georgio language model output repaired: provider=${provider ?? 'unknown'} model=${config.model} schema=${schemaName} origin=${origin} fields=${fix.fields.join(',')}`);
    return fix.value;
  }

  const fail = (reason, status, code, detail = null) => Object.assign(new LanguageModelError(reason, null, status, code), { detail });

  return {
    available: Boolean(config.apiKey),
    name: config.model,
    provider,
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
        // DNS, refused connection, TLS: "network"; our deadline or the caller's abort: "timeout".
        throw new LanguageModelError(error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network');
      }
      if (!response.ok) {
        const { code = null, detail = null, failedGeneration = null } = await readError(response);
        const category = categoryForStatus(response.status, code);
        // Groq rejected the model's JSON (e.g. null for a list): its own attempt comes back in
        // failed_generation; a benign slip is repaired and re-checked against the strict schema.
        if (category === 'schema-mismatch' && failedGeneration) {
          let attempt = null;
          try { attempt = JSON.parse(failedGeneration); } catch { /* not repairable */ }
          const value = attempt ? repaired(schemaName, schema, attempt, 'failed_generation') : null;
          if (value) return value;
        }
        const retryAfter = Number(response.headers?.get?.('retry-after'));
        throw Object.assign(new LanguageModelError(category, response.status === 429 && Number.isFinite(retryAfter) ? retryAfter : null, response.status, code), { detail: detail && /^\/[A-Za-z0-9_/]*(: expected [a-z]+, got [a-z]+|: missing \d+ required propert(y|ies))?$/.test(detail) ? detail : null });
      }
      let choice;
      try {
        choice = (await response.json())?.choices?.[0];
      } catch {
        throw new LanguageModelError('bad-response', null, response.status, 'invalid_json');
      }
      // Reasoning tokens count towards max_completion_tokens: a cut-off answer is not a bad model.
      if (choice?.finish_reason === 'length') throw new LanguageModelError('truncated', null, response.status, 'finish_reason_length');
      const content = choice?.message?.content;
      if (typeof content !== 'string') throw new LanguageModelError('bad-response', null, response.status, 'no_content'); // JSON.parse(null) would "succeed"
      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch {
        throw new LanguageModelError('bad-response', null, response.status, 'content_not_json');
      }
      const validate = validatorFor(schemaName, schema);
      if (validate(parsed)) return parsed;
      const value = repaired(schemaName, schema, parsed, 'response');
      if (value) return value;
      const first = validate.errors?.[0];
      throw fail('schema-mismatch', response.status, 'output_schema_mismatch', first ? `${first.instancePath || '/'}: ${first.keyword}` : null);
    },
  };
}
