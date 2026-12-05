// 007 Georgio conversations: understanding, context, clarification, tool use,
// language-model failures, the adapter and the HTTP/SSE endpoint. Offline:
// the language model is a scripted fake (no live API is called).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { parseImslpWorkPage } from '../src/adapters/imslp/imslpWorkPage.js';
import { createChatModel, readChatModelConfig } from '../src/adapters/llm/chatModel.js';
import {
  INTENT_SCHEMA, LanguageModelError, applyIntent, emptyConstraints, interpretWithRules, planSearch,
  runConversationTurn, sanitizeState, validateIntent,
} from '../src/core/georgio/conversation.js';
import { matchKey } from '../src/core/search/searchCatalogues.js';
import { loadContract } from '../src/web/contract.js';
import { createApp } from '../src/web/createApp.js';
import { createIdempotencyStore } from '../src/web/idempotency.js';

const BAJAZET = 'Bajazet/Il Tamerlano, RV 703 (Vivaldi, Antonio)';
const MEROPE = 'Merope (Giacomelli, Geminiano)';
const PAGES = {
  [BAJAZET]: `===Full Scores===
====Aria (Irene): Sposa son disprezzata====
{{#fte:imslpfile
|File Name 1=a.pdf
|Editor={{LinkEd|Andrey|Sharapov||}}
}}
===Arrangements and Transcriptions===
====Aria (Irene): Sposa Son Disprezzata====
=====For Cello and Piano (Cellofun.eu)=====
{{#fte:imslpfile
|File Name 1=b.pdf
|Arranger={{LinkArr|Cellofun.eu||1959|}}
}}
|Attribution=
|Language=Italian
|Piece Style=Baroque
|Tags=operas ; vv orch ; it ; pasticcios`,
  [MEROPE]: `====Selections====
{{#fte:imslpfile
|File Name 1=c.pdf
|File Description 1=Aria: Sposa, non mi conosci
|Misc. Notes=Antonio Vivaldi used this aria in his opera "Bajazet", with some changes to the text ("Sposa son disprezzata").
}}
|Language=Italian
|Piece Style=Baroque
|Tags=opera seria ; vv ch orch ; it`,
};
const urlOf = (t) => parseImslpWorkPage('', { pageTitle: t }).pageUrl;
const item = (t) => {
  const [title, composer] = /^(.*) \((.*)\)$/.exec(t).slice(1);
  return { title, composer, pageUrl: urlOf(t), licence: null, attribution: 'IMSLP', files: [], filesListed: false };
};

function searchDeps(answers) {
  const calls = [];
  return {
    calls,
    listLocalWorks: async () => ({ data: [], page: { offset: 0, total: 0 } }),
    externalSources: [{ code: 'imslp', name: 'IMSLP', search: async ({ q }) => { calls.push(`search:${matchKey(q)}`); return { items: (answers[matchKey(q)] ?? []).map(item), hasMore: false }; } }],
    workDetails: {
      imslp: {
        getWork: async ({ pageUrl }) => {
          calls.push(`page:${pageUrl}`);
          const t = Object.keys(PAGES).find((k) => urlOf(k) === pageUrl);
          return t ? parseImslpWorkPage(PAGES[t], { pageTitle: t }) : null;
        },
      },
    },
    logger: { error() {} },
  };
}
const answers = { aria: [BAJAZET, MEROPE], 'sposa son disprezzata': [MEROPE, BAJAZET] };

/** A scripted language model: returns the next answer for each schema, records prompts. */
function fakeModel(script) {
  const prompts = [];
  return {
    prompts, available: true, name: 'fake-model',
    async completeJson({ schemaName, messages }) {
      prompts.push({ schemaName, last: messages.at(-1).content });
      const next = script[schemaName]?.shift();
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next() : next;
    },
  };
}
const intent = (over = {}) => ({
  action: 'search', set: Object.fromEntries(Object.keys(INTENT_SCHEMA.properties.set.properties).map((k) => [k, null])),
  clear: [], resultRef: null, clarifyingQuestion: null, clarificationOptions: [], clarificationBlocking: false, reply: null, ...over,
});

// ---------- understanding ----------

test('rules: the brief\'s example becomes structured constraints and a search plan', () => {
  const state = sanitizeState({});
  const i = interpretWithRules("I'm looking for a dramatic Italian Baroque aria for lyric soprano. I would prefer something moderately difficult, with free sheet music available.", state);
  const { constraints } = applyIntent(state.constraints, i);
  assert.deepEqual(
    [constraints.genres, constraints.voices, constraints.periods, constraints.language, constraints.character, constraints.difficulty, constraints.freeScoresOnly, constraints.title],
    [['aria'], ['soprano', 'lyric-soprano'], ['baroque'], 'Italian', ['dramatic'], 'moderate', true, null],
  );
  assert.deepEqual(planSearch(constraints), { q: 'Aria', filters: { genre: 'aria', voice: 'soprano', period: 'baroque', language: 'Italian' } });
});

test('rules: a bare title is a title; "by" names the composer', () => {
  const s = sanitizeState({});
  assert.equal(applyIntent(s.constraints, interpretWithRules('Sposa son disprezzata', s)).constraints.title, 'Sposa son disprezzata');
  const v = applyIntent(s.constraints, interpretWithRules('Find soprano arias by Vivaldi', s)).constraints;
  assert.deepEqual([v.composer, v.genres, v.title], ['Vivaldi', ['aria'], null]);
  assert.equal(planSearch(v).q, 'Aria by Vivaldi');
});

test('model output is validated: unknown ids, URLs and out-of-range references are dropped', () => {
  const raw = intent({ set: { ...intent().set, voices: ['soprano', 'alien'], language: 'Klingon', title: 'Sposa son disprezzata' }, resultRef: 9, reply: 'see https://evil.example now', clear: ['periods', 'nope'] });
  const v = validateIntent(raw, [{ ref: 1 }]);
  assert.equal(v.resultRef, null);
  assert.equal(v.reply, 'see now');
  assert.deepEqual(v.clear, ['periods']);
  const { constraints } = applyIntent(emptyConstraints(), v);
  assert.deepEqual([constraints.voices, constraints.language, constraints.title], [['soprano'], null, 'Sposa son disprezzata']);
  assert.throws(() => validateIntent({ action: 'rm -rf' }, []), LanguageModelError);
});

test('client state is bounded and re-validated (no trust in the browser)', () => {
  const s = sanitizeState({
    constraints: { voices: ['soprano', '<script>'], difficulty: 'impossible' },
    lastResults: Array.from({ length: 20 }, (_, i) => ({ title: `T${i}`, source: 'evil', pageUrl: i === 0 ? 'javascript:alert(1)' : 'https://imslp.org/wiki/X' })),
    history: Array.from({ length: 30 }, () => ({ role: 'system', text: 'x' })).concat([{ role: 'user', text: 'y'.repeat(5000) }]),
  });
  assert.deepEqual(s.constraints.voices, ['soprano']);
  assert.equal(s.constraints.difficulty, null);
  assert.equal(s.lastResults.length, 6);
  assert.equal(s.lastResults[0].pageUrl, null);
  assert.equal(s.lastResults[0].source, 'imslp');
  assert.deepEqual(s.history.map((h) => [h.role, h.text.length]), [['user', 600]]);
});

// ---------- conversation context ----------

test('context: follow-ups keep earlier requirements and change only what is new', async () => {
  const deps = searchDeps(answers);
  const t1 = await runConversationTurn(deps, { message: 'Find a Baroque aria for soprano.' });
  assert.equal(t1.understoodBy, 'rules');
  assert.equal(t1.languageModel.status, 'not-configured');
  assert.deepEqual([t1.constraints.genres, t1.constraints.voices, t1.constraints.periods], [['aria'], ['soprano'], ['baroque']]);
  assert.ok(t1.results.length > 0 && t1.agent.steps[0].tool === 'search_scores');

  const t2 = await runConversationTurn(deps, { message: 'Something more dramatic.', state: t1.state });
  assert.deepEqual(t2.changes, ['character']);
  assert.deepEqual([t2.constraints.genres, t2.constraints.voices, t2.constraints.periods, t2.constraints.character], [['aria'], ['soprano'], ['baroque'], ['dramatic']]);
  assert.match(t2.notes.join(' '), /do not document musical character/);
  assert.match(t1.clarification.question, /composer or a work in mind/, 'generic search: optional question once');
  assert.equal(t1.clarification.blocking, false);
  assert.equal(t2.clarification, null, 'not asked again');
  assert.match(t1.notes.join(' '), /results are broad/);

  const t3 = await runConversationTurn(deps, { message: 'Preferably in Italian.', state: t2.state });
  assert.deepEqual(t3.changes, ['language']);
  assert.equal(t3.constraints.language, 'Italian');
  assert.deepEqual(t3.constraints.character, ['dramatic']);
  assert.ok(t3.results.every((r) => r.criteria.find((c) => c.criterion === 'language: Italian')?.status === 'match'));
  assert.equal(t3.state.history.length, 6);
});

test('"the original score": asks which result when ambiguous, then reads its editions', async () => {
  const deps = searchDeps(answers);
  const t1 = await runConversationTurn(deps, { message: 'Sposa son disprezzata' });
  assert.equal(t1.state.lastResults.length, 2);

  const ask = await runConversationTurn(deps, { message: 'Can you find the original score?', state: t1.state });
  assert.equal(ask.clarification.blocking, true);
  assert.deepEqual(ask.clarification.options, ['1. Bajazet/Il Tamerlano, RV 703', '2. Merope']);
  assert.equal(ask.results.length, 0);

  assert.equal(ask.state.pending, 'choose-result');
  // The reply to the question is understood as the choice, not as a new search.
  const chosen = await runConversationTurn(deps, { message: 'The first one', state: ask.state });
  assert.deepEqual(chosen.agent.steps.map((s) => s.tool), ['get_work_metadata']);
  assert.match(chosen.reply, /Bajazet/);
  assert.equal(chosen.state.pending, null);
  assert.equal(chosen.constraints.title, 'Sposa son disprezzata', 'the choice does not become a new title');
  const byOption = await runConversationTurn(deps, { message: '2. Merope', state: ask.state });
  assert.match(byOption.reply, /^For "Merope"/);

  const answer = await runConversationTurn(deps, { message: 'The original score of the first one', state: ask.state });
  assert.deepEqual(answer.agent.steps.map((s) => s.tool), ['get_work_metadata']);
  assert.match(answer.reply, /Bajazet\/Il Tamerlano, RV 703.*1 score or edition of the work itself and 1 arrangement \(kept separate\)/);
  assert.equal(answer.results[0].details.versions.find((v) => v.kind === 'arrangement').contributors[0].role, 'arranger');
});

// ---------- language model path ----------

test('model path: intent from the model, explanation only from verified results', async () => {
  const model = fakeModel({
    georgio_intent: [intent({ set: { ...intent().set, title: 'Sposa son disprezzata' } })],
    georgio_explanation: [{ message: 'Result 1 is the opera containing the aria; see https://made.up/link. Result 2 is the original.', highlights: [{ ref: 1, why: 'contains the aria' }, { ref: 7, why: 'invented' }] }],
  });
  const t = await runConversationTurn({ ...searchDeps(answers), languageModel: model }, { message: 'Who wrote Sposa son disprezzata originally?' });
  assert.equal(t.understoodBy, 'language-model');
  assert.deepEqual(t.languageModel, { model: 'fake-model', status: 'used' });
  assert.deepEqual(t.results.map((r) => r.title), ['Bajazet/Il Tamerlano, RV 703', 'Merope']);
  assert.doesNotMatch(t.reply, /https?:/);
  assert.deepEqual(t.highlights, [{ ref: 1, why: 'contains the aria' }]);
  // The model saw only compact verified facts, never raw pages.
  const facts = JSON.parse(model.prompts[1].last).results;
  assert.equal(facts[0].containsRequestedPiece[0], 'aria: Sposa son disprezzata (Irene)');
});

test('model failures fall back to rules; the search still works', async () => {
  for (const failure of [new LanguageModelError('rate-limited', 30), new LanguageModelError('timeout'), { action: 'nonsense' }]) {
    const model = fakeModel({ georgio_intent: [failure] });
    const t = await runConversationTurn({ ...searchDeps(answers), languageModel: model }, { message: 'Sposa son disprezzata' });
    assert.equal(t.understoodBy, 'rules');
    assert.ok(['rate-limited', 'timeout', 'bad-response'].includes(t.languageModel.status));
    assert.equal(t.results.length, 2, 'results from the sources, without the model');
    assert.match(t.reply, /I found 2 results/);
  }
});

test('clarification: optional when a search is possible, blocking only when nothing can be searched, never repeated', async () => {
  const q = 'Do you prefer an orchestral score or a piano-vocal reduction?';
  const model = fakeModel({
    georgio_intent: [
      intent({ set: { ...intent().set, genres: ['aria'], periods: ['baroque'] }, clarifyingQuestion: q, clarificationOptions: ['Orchestral', 'Piano-vocal'], clarificationBlocking: true }),
      intent({ clarifyingQuestion: q, clarificationBlocking: true }),
    ],
    georgio_explanation: [{ message: 'Found some arias.', highlights: [] }],
  });
  const deps = { ...searchDeps(answers), languageModel: model };
  const t1 = await runConversationTurn(deps, { message: 'A Baroque aria please' });
  assert.equal(t1.clarification.blocking, false, 'searchable, so the question is optional');
  assert.ok(t1.results.length > 0);
  const t2 = await runConversationTurn(deps, { message: 'ok', state: t1.state });
  assert.equal(t2.clarification, null, 'the same question is not asked again');

  const empty = await runConversationTurn(searchDeps(answers), { message: 'hello there' });
  assert.equal(empty.results.length, 0);
});

test('bounded: the agent loop limits still apply inside a conversation', async () => {
  const t = await runConversationTurn(searchDeps({}), { message: 'Sposa son disprezzata' }, { agentOptions: { limits: { maxSteps: 1 } } });
  assert.deepEqual([t.agent.steps.length, t.agent.stopReason], [1, 'step-limit']);
});

// ---------- adapter ----------

test('chat model adapter: strict JSON-schema request, server-side key, errors without secrets', async () => {
  const config = readChatModelConfig({ GROQ_API_KEY: 'gsk_secret_value', GEORGIO_LLM_MINUTE_LIMIT: '2' });
  assert.deepEqual([config.baseUrl, config.model], ['https://api.groq.com/openai/v1', 'openai/gpt-oss-20b']);
  const sent = [];
  const ok = createChatModel(config, { fetchFn: async (url, init) => { sent.push({ url, init }); return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"a":1}' } }] }) }; } });
  assert.deepEqual(await ok.completeJson({ system: 's', messages: [{ role: 'user', content: 'm' }], schemaName: 'x', schema: { type: 'object' } }), { a: 1 });
  const body = JSON.parse(sent[0].init.body);
  assert.equal(sent[0].url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(sent[0].init.headers.Authorization, 'Bearer gsk_secret_value');
  assert.deepEqual([body.model, body.response_format.type, body.response_format.json_schema.strict], ['openai/gpt-oss-20b', 'json_schema', true]);
  await ok.completeJson({ system: 's', messages: [], schemaName: 'x', schema: {} });
  await assert.rejects(ok.completeJson({ system: 's', messages: [], schemaName: 'x', schema: {} }), { reason: 'quota' }, 'local per-minute cap');

  const limited = createChatModel(config, { fetchFn: async () => ({ ok: false, status: 429, headers: new Headers({ 'retry-after': '17' }) }) });
  await assert.rejects(limited.completeJson({ system: 's', messages: [], schemaName: 'x', schema: {} }), (e) => e.reason === 'rate-limited' && e.retryAfter === 17 && !e.message.includes('gsk_'));
  const garbage = createChatModel(config, { fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'not json' } }] }) }) });
  await assert.rejects(garbage.completeJson({ system: 's', messages: [], schemaName: 'x', schema: {} }), { reason: 'bad-response' });
  const none = createChatModel(readChatModelConfig({}));
  assert.equal(none.available, false);
  await assert.rejects(none.completeJson({}), { reason: 'not-configured' });
});

// ---------- HTTP endpoint ----------

let server;
let base;
let origin;
let contract;

before(async () => {
  contract = await loadContract(new URL('../openapi.yaml', import.meta.url));
  const config = { writesEnabled: false, allowedOrigins: [], chatRateLimit: { limit: 6, windowMs: 60_000 } };
  const app = createApp({
    useCases: {
      listWorks: async () => ({ data: [], page: { total: 0, limit: 20, offset: 0 } }),
      getWork: async () => null, createWork: async () => null, listSources: async () => [],
      georgioChat: (body, options) => runConversationTurn(searchDeps(answers), { message: body.message, state: body.state, sources: body.sources }, options),
    },
    contract, idempotency: createIdempotencyStore(), config, logger: { error() {} },
  });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${server.address().port}`;
  config.allowedOrigins.push(origin);
  base = `${origin}/api/v1/georgio/chat`;
});

after(async () => {
  await new Promise((resolve) => server?.close(resolve));
});

const post = (body, headers = {}) => fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...headers }, body: JSON.stringify(body) });

test('POST /georgio/chat (JSON): a contract-valid answer; the returned state is accepted back', async () => {
  const r1 = await post({ message: 'Sposa son disprezzata' });
  assert.equal(r1.status, 200);
  const b1 = await r1.json();
  assert.deepEqual(contract.validateResponse('GeorgioChatResponse', b1), []);
  assert.equal(b1.results[0].matchType, 'part');
  const r2 = await post({ message: 'Preferably in Italian.', state: b1.state });
  assert.equal(r2.status, 200);
  assert.equal((await r2.json()).constraints.title, 'Sposa son disprezzata');
});

test('POST /georgio/chat (SSE): real progress events, then the result', async () => {
  const response = await post({ message: 'Sposa son disprezzata' }, { Accept: 'text/event-stream' });
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const events = (await response.text()).trim().split('\n\n').map((block) => ({ event: /^event: (.+)$/m.exec(block)[1], data: JSON.parse(/^data: (.+)$/m.exec(block)[1]) }));
  assert.deepEqual(events.map((e) => e.event === 'progress' ? e.data.stage : e.event), ['understanding', 'searching', 'comparing', 'preparing', 'result']);
  assert.equal(events.at(-1).data.results.length, 2);
});

test('POST /georgio/chat rejects other origins, invalid bodies, and too many requests', async () => {
  assert.equal((await post({ message: 'x' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(base, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'text/plain' }, body: 'hi' })).status, 415);
  assert.equal((await post({ message: '' })).status, 422);
  assert.equal((await post({ message: 'x', state: { constraints: {}, extra: 1 } })).status, 422);
  assert.equal((await post({ message: 'x'.repeat(1001) })).status, 422);
  let last;
  for (let i = 0; i < 4; i += 1) last = await post({ message: 'hello' });
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get('retry-after')) > 0);
});

// ---------- regression: an exact work request returned "everything by Mozart" (05/12/2026) ----------

test('regression: rules keep the work title when a composer is named ("Mozart\'s ...", "... by Mozart", "Schubert\'s ...")', async () => {
  const cases = [
    ["Find the vocal score of Mozart's Le nozze di Figaro.", { composer: 'Mozart', title: 'Le nozze di Figaro', versionKind: 'vocal-score' }, '"Le nozze di Figaro" vocal score by Mozart'],
    ['Le nozze di Figaro by Mozart', { composer: 'Mozart', title: 'Le nozze di Figaro' }, '"Le nozze di Figaro" by Mozart'],
    ["Schubert's Winterreise, please", { composer: 'Schubert', title: 'Winterreise' }, '"Winterreise" by Schubert'],
    ["Find the score of Bach's St Matthew Passion", { composer: 'Bach', title: 'St Matthew Passion' }, '"St Matthew Passion" by Bach'],
  ];
  for (const [message, expected, q] of cases) {
    const intent = interpretWithRules(message, sanitizeState({}));
    assert.equal(intent.action, 'search', message);
    for (const [k, v] of Object.entries(expected)) assert.equal(intent.set[k], v, `${message}: ${k}`);
    assert.equal(planSearch(applyIntent(sanitizeState({}).constraints, intent).constraints).q, q);
  }
  // Unchanged: genre requests, follow-ups and the whole-message title.
  assert.equal(interpretWithRules("I need Mozart's Requiem", sanitizeState({})).set.title, undefined);
  assert.equal(interpretWithRules('The original score of the first one', sanitizeState({})).action, 'score_for_result');
  assert.equal(interpretWithRules('Sposa son disprezzata', sanitizeState({})).set.title, 'Sposa son disprezzata');

  // Through Georgio (rules path): the exact request finds the opera, not an assortment of Mozart works.
  const queries = [];
  const imslp = { code: 'imslp', name: 'IMSLP', search: async ({ q }) => {
    queries.push(q);
    return /nozze/i.test(q)
      ? { items: [{ title: 'Le nozze di Figaro, K.492', composer: 'Mozart, Wolfgang Amadeus', pageUrl: 'https://imslp.org/wiki/Le_nozze_di_Figaro,_K.492_(Mozart,_Wolfgang_Amadeus)', files: [] }], hasMore: false }
      : { items: [{ title: '5 Country Dances, K.609', composer: 'Mozart, Wolfgang Amadeus', pageUrl: 'https://imslp.org/wiki/5_Country_Dances,_K.609_(Mozart,_Wolfgang_Amadeus)', files: [] }], hasMore: false };
  } };
  const turn = await runConversationTurn({ listLocalWorks: async () => ({ data: [], page: { offset: 0, total: 0 } }), externalSources: [imslp], workDetails: {}, logger: { error() {} } },
    { message: "Find the vocal score of Mozart's Le nozze di Figaro.", sources: ['imslp'] });
  assert.ok(queries.every((q) => /nozze di Figaro/i.test(q) && /Mozart/.test(q)), JSON.stringify(queries));
  assert.deepEqual(turn.results.map((r) => r.title), ['Le nozze di Figaro, K.492']);
  assert.doesNotMatch(turn.reply, /Country Dances/);
});
