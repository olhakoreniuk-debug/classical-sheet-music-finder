// 007 Georgio agent loop: decisions, repeated steps and termination. Offline.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseImslpWorkPage } from '../src/adapters/imslp/imslpWorkPage.js';
import { AGENT_LIMITS, reformulate, runGeorgioAgent } from '../src/core/georgio/agentLoop.js';
import { interpretQuery } from '../src/core/music/interpretQuery.js';
import { SourceBusyError, matchKey } from '../src/core/search/searchCatalogues.js';

const BAJAZET_TITLE = 'Bajazet/Il Tamerlano, RV 703 (Vivaldi, Antonio)';
const MEROPE_TITLE = 'Merope (Giacomelli, Geminiano)';
const PAGES = {
  [BAJAZET_TITLE]: `===Full Scores===
====Aria (Irene): Sposa son disprezzata====
{{#fte:imslpfile
|File Name 1=a.pdf
}}
|Extra Information=A 'pasticcio' which includes items borrowed from the following
# {{LinkWork|Merope||Giacomelli|Geminiano|1}}
|Piece Style=Baroque
|Tags=operas ; vv orch ; it ; pasticcios`,
  [MEROPE_TITLE]: `====Selections====
{{#fte:imslpfile
|File Name 1=b.pdf
|File Description 1=Aria: Sposa, non mi conosci
|Misc. Notes=Antonio Vivaldi used this aria in his opera "Bajazet", with some changes to the text ("Sposa son disprezzata").
}}
|Piece Style=Baroque
|Tags=opera seria ; vv ch orch ; it`,
};
const record = (pageTitle) => parseImslpWorkPage(PAGES[pageTitle], { pageTitle });
const urlOf = (pageTitle) => record(pageTitle).pageUrl;
const item = (pageTitle) => {
  const [title, composer] = /^(.*) \((.*)\)$/.exec(pageTitle).slice(1);
  return { title, composer, pageUrl: urlOf(pageTitle), licence: null, attribution: 'IMSLP', files: [], filesListed: false };
};

/** IMSLP fake answering by query text; records every call. */
function deps({ answers, detailsPerSource = 3, busyPages = [] }) {
  const calls = [];
  return {
    calls,
    listLocalWorks: async () => ({ data: [], page: { offset: 0, total: 0 } }),
    externalSources: [{
      code: 'imslp', name: 'IMSLP',
      search: async ({ q }) => { calls.push(`search:${matchKey(q)}`); return { items: (answers[matchKey(q)] ?? []).map(item), hasMore: false }; },
    }],
    workDetails: {
      imslp: {
        getWork: async ({ pageUrl }) => {
          calls.push(`page:${pageUrl}`);
          if (busyPages.includes(pageUrl)) throw new SourceBusyError();
          const title = Object.keys(PAGES).find((t) => urlOf(t) === pageUrl);
          return title ? record(title) : null;
        },
      },
    },
    options: { detailsPerSource },
    logger: { error() {} },
  };
}

const run = (d, q, extra = {}) => runGeorgioAgent(d, { q, sources: ['imslp'] }, extra);
const tools = (r) => r.agent.steps.map((s) => s.tool);

test('reformulate offers the keywords, then composer + genre, never a query already tried', () => {
  const i = interpretQuery('Find soprano arias by Vivaldi');
  assert.equal(reformulate(i, new Set()), 'Vivaldi aria');
  assert.equal(reformulate(i, new Set(['vivaldi aria'])), null);
  assert.equal(reformulate(interpretQuery('"Sposa son disprezzata"'), new Set()), 'Sposa son disprezzata');
});

test('ACCEPTANCE: one search finds the opera and the original; the loop stops with success', async () => {
  const d = deps({ answers: { 'sposa son disprezzata': [MEROPE_TITLE, BAJAZET_TITLE] } });
  const r = await run(d, 'Sposa son disprezzata');
  assert.deepEqual(tools(r), ['search_scores']);
  assert.equal(r.agent.stopReason, 'success');
  assert.deepEqual(r.results.map((x) => [x.title, x.matchType]), [['Bajazet/Il Tamerlano, RV 703', 'part'], ['Merope', 'mention']]);
  assert.equal(r.agent.steps[0].reason, 'Start with the request as asked.');
  assert.match(r.agent.steps[0].observation, /2 result\(s\)/);
});

test('follows a stated "reused in" link when only the original was found, then stops', async () => {
  const d = deps({ answers: { 'sposa son disprezzata': [MEROPE_TITLE], bajazet: [BAJAZET_TITLE] } });
  const r = await run(d, 'Sposa son disprezzata');
  assert.deepEqual(r.agent.steps.map((s) => [s.tool, s.input.query]), [['search_scores', 'Sposa son disprezzata'], ['search_scores', 'Bajazet']]);
  assert.match(r.agent.steps[1].reason, /"Merope" is reused in "Bajazet" according to the source/);
  assert.equal(r.agent.stopReason, 'success');
  const bajazet = r.results.find((x) => x.title.startsWith('Bajazet'));
  assert.equal(bajazet.matchType, 'part', 're-located against the original request');
  assert.equal(r.results.find((x) => x.title === 'Merope').details.relatedWorks[0].foundInResults.title, 'Bajazet/Il Tamerlano, RV 703');
});

test('reformulates once after an empty search, and stops if that also finds nothing', async () => {
  // First search sends "Sposa son disprezzata Vivaldi" (nothing); the rephrasing drops the composer.
  const found = await run(deps({ answers: { 'sposa son disprezzata': [BAJAZET_TITLE] } }), '"Sposa son disprezzata" by Vivaldi');
  assert.deepEqual(found.agent.steps.map((s) => s.input.query), ['"Sposa son disprezzata" by Vivaldi', 'Sposa son disprezzata']);
  assert.equal(found.agent.stopReason, 'success');
  assert.match(found.agent.steps[1].reason, /trying once with different wording/);

  const nothing = await run(deps({ answers: {} }), '"Sposa son disprezzata" by Vivaldi');
  assert.equal(nothing.agent.steps.length, 2, 'exactly one reformulation');
  assert.equal(nothing.agent.stopReason, 'no-more-actions');
});

test('inspects promising results whose details were not read (at most maxInspections)', async () => {
  const d = deps({ answers: { 'sposa son disprezzata': [MEROPE_TITLE, BAJAZET_TITLE] }, detailsPerSource: 0 });
  const r = await run(d, 'Sposa son disprezzata');
  assert.deepEqual(tools(r), ['search_scores', 'get_work_metadata', 'get_work_metadata']);
  assert.equal(r.agent.stopReason, 'success');
  assert.equal(r.results.find((x) => x.title.startsWith('Bajazet')).matchType, 'part');
});

test('a busy source is recorded and never retried; no call is repeated', async () => {
  const d = deps({ answers: { 'sposa son disprezzata': [BAJAZET_TITLE] }, detailsPerSource: 0, busyPages: [urlOf(BAJAZET_TITLE)] });
  const r = await run(d, 'Sposa son disprezzata');
  assert.equal(r.agent.steps[1].observation, 'source busy (rate limit); not retried');
  assert.equal(d.calls.filter((c) => c.startsWith('page:')).length, 1);
  const keys = r.agent.steps.map((s) => `${s.tool}|${JSON.stringify(s.input)}`);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(r.agent.stopReason, 'no-more-actions');
});

test('termination: step limit and time budget', async () => {
  const d = deps({ answers: { 'sposa son disprezzata': [MEROPE_TITLE, BAJAZET_TITLE] }, detailsPerSource: 0 });
  const limited = await run(d, 'Sposa son disprezzata', { limits: { maxSteps: 1 } });
  assert.deepEqual([limited.agent.steps.length, limited.agent.stopReason], [1, 'step-limit']);

  let t = 0;
  const timed = await run(d, 'Sposa son disprezzata', { now: () => (t += 30_000), limits: { timeBudgetMs: 45_000 } });
  assert.equal(timed.agent.stopReason, 'time-budget');
  assert.ok(timed.agent.steps.length < AGENT_LIMITS.maxSteps);
});

test('needs input when nothing specific was asked; the trace holds only safe inputs', async () => {
  const r = await run(deps({ answers: {} }), 'Find this composition in D minor.');
  assert.deepEqual([r.agent.stopReason, r.agent.steps.length], ['needs-input', 0]);
  const ok = await run(deps({ answers: { 'sposa son disprezzata': [BAJAZET_TITLE] } }), 'Sposa son disprezzata');
  for (const step of ok.agent.steps) assert.deepEqual(Object.keys(step.input).sort(), ['filters', 'query', 'sources']);
});
