// Georgio's language model (GroqCloud, OpenAI-compatible): error classification, safe
// diagnostics, Georgio's use of the model and its fallback. Offline: Groq is faked with the
// documented response shapes ({"error": {"message", "type", "code"}}; verified live for 401
// on 05/12/2026: {"error":{"message":"Invalid API Key","type":"invalid_request_error","code":"invalid_api_key"}}).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { categoryForStatus, createChatModel, readChatModelConfig } from '../src/adapters/llm/chatModel.js';
import { EXPLAIN_SCHEMA, EXPLAIN_SYSTEM, INTENT_SCHEMA, LanguageModelError, MODEL_TOKENS, UNDERSTAND_SYSTEM, languageModelLogLine, runConversationTurn } from '../src/core/georgio/conversation.js';
import { callTool } from '../tools/dev-assistant/tools.js';
import { runDevAssistant } from '../tools/dev-assistant/agent.js';

const KEY = 'gsk_test_0123456789abcdefSECRET';
const config = readChatModelConfig({ GEORGIO_LLM_API_KEY: KEY });
const PROMPT = 'Mozart: Le nozze di Figaro (a private user message)';

/** A fake Groq response. */
function reply(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, headers: new Headers(headers), text: async () => text, json: async () => JSON.parse(text) };
}
const completion = (content, finish = 'stop') => reply(200, { choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content) } }] });
const groqError = (status, code, type = 'invalid_request_error') => reply(status, { error: { message: `upstream message that may quote the prompt: ${PROMPT}`, type, code } });
const nullSet = () => Object.fromEntries(Object.keys(INTENT_SCHEMA.properties.set.properties).map((k) => [k, null]));
const validIntent = (over = {}) => ({ action: 'search', set: { ...nullSet(), composer: 'Mozart', workTitle: 'Le nozze di Figaro' }, clear: [], resultRef: null, clarifyingQuestion: null, clarificationOptions: [], clarificationBlocking: false, reply: null, ...over });

function modelWith(answer, options = {}) {
  const sent = [];
  const fetchFn = async (url, init) => { sent.push({ url, init }); if (answer instanceof Error) throw answer; return typeof answer === 'function' ? answer(url, init) : answer; };
  return Object.assign(createChatModel(config, { fetchFn, ...options }), { sent });
}
const ask = (model, schema = INTENT_SCHEMA, schemaName = 'georgio_intent') => model.completeJson({ system: 's', messages: [{ role: 'user', content: PROMPT }], schemaName, schema });

// ---------- adapter: successful requests ----------

test('valid basic completion and valid structured output; the documented request shape', async () => {
  const model = modelWith(completion({ message: 'Result 1 is the opera.', highlights: [{ ref: 1, why: 'the work itself' }] }));
  assert.deepEqual(await ask(model, EXPLAIN_SCHEMA, 'georgio_explanation'), { message: 'Result 1 is the opera.', highlights: [{ ref: 1, why: 'the work itself' }] });
  const { url, init } = model.sent[0];
  assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions');
  const body = JSON.parse(init.body);
  assert.deepEqual(
    [body.model, body.response_format.type, body.response_format.json_schema.name, body.response_format.json_schema.strict, body.reasoning_effort, body.temperature, typeof body.max_completion_tokens],
    ['openai/gpt-oss-20b', 'json_schema', 'georgio_explanation', true, 'low', 0.2, 'number'],
  );
  assert.equal(model.provider, 'api.groq.com');
  assert.deepEqual(await ask(modelWith(completion(validIntent()))), validIntent());
});

// ---------- adapter: every failure has its own category ----------

test('HTTP failures are classified (status and provider code kept), never "unavailable" by default', async () => {
  const cases = [
    [groqError(400, 'invalid_request_error'), 'bad-request', 400],
    [groqError(400, 'json_validate_failed'), 'schema-mismatch', 400],
    [groqError(401, 'invalid_api_key'), 'auth', 401],
    [groqError(403, 'permission_denied', 'permissions_error'), 'forbidden', 403],
    [groqError(404, 'model_not_found'), 'model-not-found', 404],
    [groqError(408, 'timeout'), 'timeout', 408],
    [groqError(413, 'request_too_large'), 'bad-request', 413],
    [groqError(422, 'unprocessable'), 'bad-request', 422],
    [groqError(429, 'rate_limit_exceeded', 'tokens'), 'rate-limited', 429],
    [groqError(500, 'internal_server_error', 'server_error'), 'provider-error', 500],
    [groqError(503, 'service_unavailable', 'server_error'), 'provider-error', 503],
  ];
  for (const [answer, category, status] of cases) {
    await assert.rejects(ask(modelWith(answer)), (e) => {
      assert.ok(e instanceof LanguageModelError);
      assert.deepEqual([e.reason, e.status], [category, status], `HTTP ${status}`);
      assert.match(e.code ?? '', /^[A-Za-z0-9_.-]+$/);
      assert.ok(!e.message.includes(KEY) && !e.message.includes(PROMPT), 'no key and no prompt in the error');
      return true;
    });
  }
  await assert.rejects(ask(modelWith(reply(429, '', { 'retry-after': '17' }))), (e) => e.reason === 'rate-limited' && e.retryAfter === 17);
  assert.equal(categoryForStatus(418), 'unavailable', 'only truly unexpected statuses stay "unavailable"');
});

test('timeout, network failure, malformed JSON, truncation and schema-invalid output', async () => {
  const slow = createChatModel(config, { timeoutMs: 20, fetchFn: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))) });
  await assert.rejects(ask(slow), { reason: 'timeout' });
  await assert.rejects(ask(modelWith(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }))), { reason: 'network' });
  await assert.rejects(ask(modelWith(reply(200, '<html>gateway</html>'))), (e) => e.reason === 'bad-response' && e.code === 'invalid_json');
  await assert.rejects(ask(modelWith(completion('not json at all'))), (e) => e.reason === 'bad-response' && e.code === 'content_not_json');
  await assert.rejects(ask(modelWith(reply(200, { choices: [{ finish_reason: 'stop', message: { content: null } }] }))), (e) => e.reason === 'bad-response' && e.code === 'no_content');
  await assert.rejects(ask(modelWith(completion('{"action":"sea', 'length'))), { reason: 'truncated' }, 'reasoning used up max_completion_tokens');
  await assert.rejects(ask(modelWith(completion({ action: 'search' }))), { reason: 'schema-mismatch' }, 'valid JSON, wrong shape');
  await assert.rejects(ask(modelWith(completion(validIntent({ action: 'dance' })))), { reason: 'schema-mismatch' }, 'enum violated');
});

test('secret redaction: no key, Authorization header, prompt or response body in errors or logs', async () => {
  const logged = [];
  const model = modelWith(groqError(401, 'invalid_api_key'));
  const deps = { listLocalWorks: async () => ({ data: [], page: { offset: 0, total: 0 } }), externalSources: [], workDetails: {}, languageModel: model, logger: { error: (m) => logged.push(m) } };
  const turn = await runConversationTurn(deps, { message: PROMPT });
  assert.equal(model.sent[0].init.headers.Authorization, `Bearer ${KEY}`, 'the key is sent to the provider only');
  // Logs: nothing but safe facts. The response to the user's own browser: no key and no provider text
  // (it legitimately echoes the user's own message in the conversation state).
  for (const secret of [KEY, 'Bearer', 'upstream message', 'private user message']) assert.ok(!logged.join(' ').includes(secret), secret);
  for (const secret of [KEY, 'Bearer', 'upstream message']) assert.ok(!JSON.stringify(turn).includes(secret), secret);
  assert.deepEqual(logged, ['Georgio language model failed: stage=intent provider=api.groq.com model=openai/gpt-oss-20b category=auth status=401 code=invalid_api_key fallback=built-in rules']);
  assert.deepEqual(turn.languageModel, { model: 'openai/gpt-oss-20b', status: 'auth' });
  assert.equal(languageModelLogLine(null, 'intent', new Error('raw text with gsk_x'), 'built-in rules'), 'Georgio language model failed: stage=intent provider=unknown model=unknown category=bad-response fallback=built-in rules');
});

// ---------- Georgio uses the model ----------

const figaro = { title: 'Le nozze di Figaro, K.492', composer: 'Mozart, Wolfgang Amadeus', pageUrl: 'https://imslp.org/wiki/Le_nozze_di_Figaro,_K.492_(Mozart,_Wolfgang_Amadeus)', files: [], filesListed: false };
const searchDeps = (model, logged = []) => ({
  listLocalWorks: async () => ({ data: [], page: { offset: 0, total: 0 } }),
  externalSources: [{ code: 'imslp', name: 'IMSLP', search: async () => ({ items: [figaro], hasMore: false }) }],
  workDetails: {},
  languageModel: model,
  logger: { error: (m) => logged.push(m) },
});

test('Georgio: intent and explanation come from the model; the model sees only verified results', async () => {
  const prompts = [];
  const model = modelWith((url, init) => {
    const body = JSON.parse(init.body);
    prompts.push(body);
    return body.response_format.json_schema.name === 'georgio_intent'
      ? completion(validIntent())
      : completion({ message: 'Result 1 is the IMSLP page of Le nozze di Figaro, K.492. See https://invented.example/score.pdf', highlights: [{ ref: 1, why: 'the opera itself' }, { ref: 9, why: 'invented' }] });
  });
  const turn = await runConversationTurn(searchDeps(model), { message: 'I want the Marriage of Figaro by Mozart' });
  assert.equal(turn.understoodBy, 'language-model');
  assert.deepEqual(turn.languageModel, { model: 'openai/gpt-oss-20b', status: 'used' });
  assert.deepEqual([turn.constraints.composer, turn.constraints.workTitle], ['Mozart', 'Le nozze di Figaro']);
  assert.match(turn.reply, /^Result 1 is the IMSLP page of Le nozze di Figaro, K\.492\. See\s*$/, 'the model wrote the explanation; its invented link is removed');
  assert.deepEqual(turn.highlights, [{ ref: 1, why: 'the opera itself' }], 'invented references dropped');
  const explanationInput = JSON.parse(prompts[1].messages.at(-1).content);
  assert.deepEqual(explanationInput.results.map((r) => r.title), ['Le nozze di Figaro, K.492']);

  // Follow-up about an earlier result: the model receives the earlier results and the history.
  const follow = await runConversationTurn(searchDeps(model), { message: 'Tell me more about the first one', state: turn.state });
  const lastIntent = prompts.filter((p) => p.response_format.json_schema.name === 'georgio_intent').at(-1);
  assert.ok(lastIntent.messages.length > 2, 'conversation history is sent');
  assert.match(lastIntent.messages.at(-1).content, /earlierResults.*Le nozze di Figaro, K\.492/);
  assert.equal(follow.understoodBy, 'language-model');
});

test('deterministic fallback: a failing model never breaks Georgio, and the reason is reported', async () => {
  for (const [answer, status] of [[groqError(400, 'invalid_request_error'), 'bad-request'], [groqError(404, 'model_not_found'), 'model-not-found'], [groqError(503, 'x', 'server_error'), 'provider-error']]) {
    const logged = [];
    const turn = await runConversationTurn(searchDeps(modelWith(answer), logged), { message: 'Mozart — Le nozze di Figaro' });
    assert.equal(turn.understoodBy, 'rules');
    assert.equal(turn.languageModel.status, status);
    assert.deepEqual([turn.constraints.composer, turn.constraints.title], ['Mozart', 'Le nozze di Figaro'], 'rules still understand it');
    assert.equal(turn.results[0].title, 'Le nozze di Figaro, K.492');
    assert.match(logged[0], new RegExp(`category=${status}.*fallback=built-in rules`));
  }
  // The intent works but the explanation fails: logged, and the template explains instead.
  const logged = [];
  let n = 0;
  const half = modelWith(() => (n++ === 0 ? completion(validIntent()) : groqError(500, 'x', 'server_error')));
  const turn = await runConversationTurn(searchDeps(half, logged), { message: 'Mozart — Le nozze di Figaro' });
  assert.equal(turn.understoodBy, 'language-model');
  assert.match(turn.reply, /^I found 1 result/);
  assert.match(logged[0], /stage=explanation .*category=provider-error status=500 .*fallback=template explanation/);
  // Not configured: no request at all.
  const none = createChatModel(readChatModelConfig({}));
  const off = await runConversationTurn(searchDeps(none), { message: 'Mozart — Le nozze di Figaro' });
  assert.deepEqual([off.understoodBy, off.languageModel.status], ['rules', 'not-configured']);
});

// ---------- Development Assistant ----------

const devCtx = (env, extra = {}) => ({ env, run: async () => ({ exitCode: 0, stdout: '', stderr: '' }), fetch: async () => { throw new Error('no network in tests'); }, ...extra });

test('Development Assistant: language model not configured, configured but not authorized, healthy, failing', async () => {
  const off = await callTool('check_language_model', {}, devCtx({}));
  assert.deepEqual([off.status, off.data.notConfigured], ['skipped', true]);
  assert.match(off.summary, /not configured.*built-in rules/);

  // Configured, but no explicit authorization: no request is sent (no quota used).
  let calls = 0;
  const counting = { createLanguageModel: () => ({ completeJson: async () => { calls += 1; return {}; } }) };
  const asked = await callTool('check_language_model', {}, devCtx({ GEORGIO_LLM_API_KEY: KEY }, counting));
  assert.deepEqual([asked.status, asked.data.needsAuthorization, calls], ['skipped', true, 0]);
  assert.match(asked.summary, /--allow-llm-call/);

  // Authorized: the app's own adapter sends one tiny request per Georgio schema.
  const answers = [completion(validIntent()), completion({ message: 'ok', highlights: [] })];
  const healthy = await callTool('check_language_model', {}, devCtx({ GEORGIO_LLM_API_KEY: KEY }, { allowLlmCall: true, fetch: async () => answers.shift() }));
  assert.equal(healthy.status, 'pass', healthy.summary);
  assert.match(healthy.evidence.join(' '), /intent: valid structured output.*explanation: valid structured output/);

  for (const [answer, category, text] of [
    [groqError(401, 'invalid_api_key'), 'auth', /rejects the API key/],
    [groqError(404, 'model_not_found'), 'model-not-found', /does not offer this model/],
    [groqError(429, 'rate_limit_exceeded'), 'rate-limited', /rate limit/],
    [groqError(400, 'invalid_request_error'), 'bad-request', /structured-output schema is not accepted/],
  ]) {
    const failed = await callTool('check_language_model', {}, devCtx({ GEORGIO_LLM_API_KEY: KEY }, { allowLlmCall: true, fetch: async () => answer }));
    assert.deepEqual([failed.status, failed.data.category], ['fail', category]);
    assert.match(failed.summary, text);
    assert.ok(!JSON.stringify(failed).includes(KEY) && !JSON.stringify(failed).includes('upstream message'));
  }
  const network = await callTool('check_language_model', {}, devCtx({ GEORGIO_LLM_API_KEY: KEY }, { allowLlmCall: true, fetch: async () => { throw new TypeError('fetch failed'); } }));
  assert.equal(network.data.category, 'network');
});

test('Development Assistant: the integrations task includes the language model and recommends the authorized check', async () => {
  const ctx = {
    ...devCtx({ GEORGIO_LLM_API_KEY: KEY }),
    fetch: async () => reply(200, { response: { docs: [] } }),
    createSource: () => ({ search: async ({ q }) => ({ items: /test scores/.test(q) ? [] : [{ title: 'T', composer: 'C', pageUrl: 'https://imslp.org/wiki/T', files: [] }] }) }),
    openDb: async () => ({ query: async () => ({ rows: [{ n: 0 }] }), end: async () => {} }),
  };
  const report = await runDevAssistant(ctx, { task: 'integrations' });
  const step = report.steps.find((s) => s.tool === 'check_language_model');
  assert.equal(step.result.data.needsAuthorization, true);
  assert.match(report.recommendations.map((r) => r.text).join(' '), /--allow-llm-call/);
  assert.ok(!JSON.stringify(report).includes(KEY));
});

// ---------- regression: production HTTP 400 json_validate_failed (05/12/2026) ----------

test('regression: Groq 400 json_validate_failed for clarificationOptions = null is diagnosed, logged safely and falls back', async () => {
  // The exact production answer; failed_generation would hold the model output.
  const production = reply(400, { error: {
    message: "Generated JSON does not match the expected schema. Please adjust your prompt. See 'failed_generation' for more details. Error: jsonschema: '/clarificationOptions' does not validate with /properties/clarificationOptions/type: expected array, but got null",
    type: 'invalid_request_error', code: 'json_validate_failed', failed_generation: JSON.stringify(validIntent({ clarificationOptions: null })),
  } });
  await assert.rejects(ask(modelWith(production)), (e) => e.reason === 'schema-mismatch' && e.status === 400 && e.code === 'json_validate_failed' && !e.message.includes('clarificationOptions'));
  const logged = [];
  const turn = await runConversationTurn(searchDeps(modelWith(production), logged), { message: 'Mozart — Le nozze di Figaro' });
  assert.deepEqual([turn.understoodBy, turn.languageModel.status], ['rules', 'schema-mismatch']);
  assert.equal(turn.results[0].title, 'Le nozze di Figaro, K.492', 'the search still works');
  assert.deepEqual(logged, ['Georgio language model failed: stage=intent provider=api.groq.com model=openai/gpt-oss-20b category=schema-mismatch status=400 code=json_validate_failed fallback=built-in rules']);
  assert.ok(!logged.join(' ').includes('failed_generation') && !logged.join(' ').includes('Figaro'), 'no model output or user text in the log');
});

test('regression: the schema stays strict (null arrays are still rejected locally too)', async () => {
  assert.deepEqual(INTENT_SCHEMA.properties.clarificationOptions, { type: 'array', items: { type: 'string' } }, 'not weakened to ["array","null"]');
  assert.ok(INTENT_SCHEMA.required.includes('clarificationOptions'));
  await assert.rejects(ask(modelWith(completion(validIntent({ clarificationOptions: null })))), (e) => e.reason === 'schema-mismatch' && e.code === 'output_schema_mismatch');
  await assert.rejects(ask(modelWith(completion(validIntent({ clear: null })))), { reason: 'schema-mismatch' });
  await assert.rejects(ask(modelWith(completion({ message: 'x', highlights: null })), EXPLAIN_SCHEMA, 'georgio_explanation'), { reason: 'schema-mismatch' });
  assert.deepEqual(await ask(modelWith(completion(validIntent({ clarificationOptions: [] })))), validIntent({ clarificationOptions: [] }));
});

test('regression: every required, non-nullable array field is spelled out as "ARRAY ... Never null" in its prompt', () => {
  const arrays = (schema) => Object.entries(schema.properties).filter(([name, p]) => schema.required.includes(name) && p.type === 'array').map(([name]) => name);
  assert.deepEqual(arrays(INTENT_SCHEMA), ['clear', 'clarificationOptions']);
  assert.deepEqual(arrays(EXPLAIN_SCHEMA), ['highlights']);
  for (const [prompt, schema] of [[UNDERSTAND_SYSTEM, INTENT_SCHEMA], [EXPLAIN_SYSTEM, EXPLAIN_SCHEMA]]) {
    for (const name of arrays(schema)) {
      const line = prompt.split('\n').findIndex((l) => l.includes(name) && /ARRAY/.test(l));
      assert.ok(line >= 0, `${name} is described as an ARRAY`);
      assert.match(prompt.split('\n').slice(line, line + 2).join(' '), /\[\].*Never null/, `${name}: [] when empty, never null`);
    }
  }
  // Booleans must not be null either.
  assert.match(UNDERSTAND_SYSTEM, /clarificationBlocking: .*false \(never null\)/);
});

test('output_parse errors and truncation: classified, the code kept; budgets cover reasoning plus JSON', async () => {
  await assert.rejects(ask(modelWith(groqError(400, 'output_parse_failed'))), (e) => e.reason === 'bad-response' && e.code === 'output_parse_failed');
  await assert.rejects(ask(modelWith(completion('{"action":"search","set":{', 'length'))), (e) => e.reason === 'truncated' && e.code === 'finish_reason_length');
  assert.ok(MODEL_TOKENS.intent >= 1500 && MODEL_TOKENS.explanation >= 1000, 'room for reasoning tokens');
  const model = modelWith(completion(validIntent()));
  const deps = searchDeps(model);
  await runConversationTurn(deps, { message: 'Mozart — Le nozze di Figaro' });
  assert.equal(JSON.parse(model.sent[0].init.body).max_completion_tokens, MODEL_TOKENS.intent);
});
