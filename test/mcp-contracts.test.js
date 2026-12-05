// MCP contracts and the score operations behind them (no transport): input and output
// schemas, result references, access classification, error mapping, bounded health checks.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  checkSourceHealthOutput, listSourcesOutput, refInput, scoreAccessOutput, scoreDetailsOutput, searchScoresInput, searchScoresOutput, toolErrorOutput,
} from '../src/adapters/mcp/contracts.js';
import { errorResult, toToolError } from '../src/adapters/mcp/errors.js';
import { TOOL_DEFINITIONS } from '../src/adapters/mcp/tools.js';
import { ScoreOperationError, SCORE_LIMITS, accessOf, createScoreOperations } from '../src/core/scores/scoreOperations.js';

const item = (n, extra = {}) => ({ title: `Work ${n}`, composer: 'Composer, A', pageUrl: `https://imslp.org/wiki/Work_${n}`, files: [], filesListed: false, ...extra });
const source = (code, items, extra = {}) => ({ code, name: code, search: async () => ({ items, hasMore: false }), ...extra });
const ops = (externalSources, extra = {}) => createScoreOperations({ externalSources, logger: { error() {} }, ...extra });

test('input contracts: bounds and allowed values', () => {
  assert.ok(searchScoresInput.safeParse({ query: 'Winterreise Schubert', sources: ['imslp', 'internet-archive'], limit: 20, page: 50 }).success);
  for (const bad of [{ query: '' }, { query: ' ' }, { query: 'x'.repeat(201) }, { query: 'x', sources: [] }, { query: 'x', sources: ['spotify'] }, { query: 'x', limit: 0 }, { query: 'x', limit: 21 }, { query: 'x', page: 51 }, { query: 'x', page: 1.5 }, { query: 'x', url: 'https://x' }]) {
    assert.equal(searchScoresInput.safeParse(bad).success, false, JSON.stringify(bad));
  }
  for (const ref of ['imslp:1', 'internet-archive:42', 'openscore-lieder:7', 'local:work:12']) assert.ok(refInput.safeParse({ ref }).success, ref);
  for (const ref of ['https://imslp.org/wiki/X', 'imslp:0', 'imslp:-1', 'IMSLP:1', 'local:work:x', 'a:1; rm -rf', '']) assert.equal(refInput.safeParse({ ref }).success, false, ref);
  assert.equal(TOOL_DEFINITIONS.length, 5);
});

test('output contracts: real operation results validate; an error payload has its own shape', async () => {
  const o = ops([source('imslp', [item(1)]), source('internet-archive', [item(2, { pageUrl: 'https://archive.org/details/x', access: { status: 'record', label: 'View archival record', url: 'https://archive.org/details/x' }, creators: ['A'], composer: null })])]);
  const search = await o.searchScores({ query: 'work' });
  assert.ok(searchScoresOutput.safeParse(search).success, JSON.stringify(searchScoresOutput.safeParse(search).error?.issues));
  assert.ok(scoreAccessOutput.safeParse(await o.getScoreAccess({ ref: search.rows[0].ref })).success);
  assert.ok(scoreDetailsOutput.safeParse(await o.getScoreDetails({ ref: search.rows[1].ref })).success);
  assert.ok(scoreDetailsOutput.safeParse(await o.getScoreDetails({ ref: 'imslp:99' })).success);
  assert.ok(listSourcesOutput.safeParse(await o.listSources()).success, JSON.stringify(listSourcesOutput.safeParse(await o.listSources()).error?.issues));
  assert.ok(checkSourceHealthOutput.safeParse(await o.checkSourceHealth({ sources: ['imslp'] })).success);
  assert.ok(toolErrorOutput.safeParse(errorResult(new ScoreOperationError('RATE_LIMITED', 'x', true)).structuredContent).success);
});

test('result references: stable for the same result, bounded, documented when unknown', async () => {
  let items = [item(1), item(2)];
  const o = ops([{ code: 'imslp', name: 'IMSLP', search: async () => ({ items, hasMore: false }) }], { limits: { callsPerMinute: 10_000 } });
  const first = (await o.searchScores({ query: 'w', sources: ['imslp'] })).rows.map((r) => r.ref);
  const again = (await o.searchScores({ query: 'w', sources: ['imslp'] })).rows.map((r) => r.ref);
  assert.deepEqual(first, ['imslp:1', 'imslp:2']);
  assert.deepEqual(again, first, 'the same page keeps its ref');
  // The cache keeps the last maxRefs results; older refs answer "not_available".
  for (let batch = 0; batch < Math.ceil(SCORE_LIMITS.maxRefs / 20) + 1; batch += 1) {
    items = Array.from({ length: 20 }, (_, i) => item(1000 + batch * 20 + i));
    await o.searchScores({ query: 'w', sources: ['imslp'], limit: 20 });
  }
  const gone = await o.getScoreAccess({ ref: 'imslp:1' });
  assert.equal(gone.status, 'not_available');
  assert.match(gone.headline, /until the server restarts or the reference is evicted/);
  await assert.rejects(o.getScoreAccess({ ref: 'https://imslp.org/wiki/X' }), { code: 'INVALID_ARGUMENT' });
});

test('access classification keeps the application semantics and never invents a link', () => {
  const ia = { access: { status: 'record', label: 'View archival record', url: 'https://archive.org/details/x' }, files: [{ format: 'pdf', kind: 'pdf', url: 'https://archive.org/download/x/x.pdf' }] };
  assert.equal(accessOf(ia).status, 'record', 'a source access status always wins (a restricted item stays a record)');
  assert.deepEqual(accessOf({ files: [{ format: 'pdf', kind: 'pdf', url: 'https://x/a.pdf' }], pageUrl: 'https://x' }), { status: 'pdf', label: 'Download PDF', url: 'https://x/a.pdf', basis: 'files listed by the source' });
  assert.equal(accessOf({ files: [{ format: 'mxl', kind: 'notation', url: 'https://x/a.mxl' }], pageUrl: 'https://x' }).status, 'digital-score');
  assert.deepEqual(accessOf({ files: [], filesListed: false, pageUrl: 'https://imslp.org/wiki/X' }), { status: 'source-page', label: 'View at source', url: 'https://imslp.org/wiki/X', basis: 'files are listed only on the source page' });
  assert.deepEqual(accessOf({ files: [{ format: 'pdf', kind: 'pdf', url: null }] }), { status: 'record', label: 'View archival record', url: null, basis: 'no page or files known' });
});

test('details: only pages from our own results; local works use their stored IMSLP page', async () => {
  const requested = [];
  const getWork = async ({ pageUrl }) => { requested.push(pageUrl); return null; };
  const o = ops([source('imslp', [item(1)])], {
    workDetails: { imslp: { getWork } },
    listLocalWorks: async () => ({ data: [{ id: 3, title: 'Work 1', composer: { name: 'Composer, A' }, pageUrl: 'https://imslp.org/wiki/Work_1' }], page: { offset: 0, total: 1 } }),
    getLocalWork: async (id) => ({ id, title: 'Work 1', pageUrl: 'https://imslp.org/wiki/Work_1' }),
  });
  const rows = (await o.searchScores({ query: 'work' })).rows;
  assert.equal(rows[0].ref, 'local:work:3');
  const details = await o.getScoreDetails({ ref: 'local:work:3' });
  assert.deepEqual([details.status, details.detailsFrom.source], ['not_available', 'imslp']);
  assert.deepEqual(requested, ['https://imslp.org/wiki/Work_1']);
});

test('local catalogue without a database is "not-configured", never an error', async () => {
  const o = ops([source('imslp', [])]);
  const search = await o.searchScores({ query: 'x' });
  assert.equal(search.sources.find((s) => s.source === 'local').status, 'not-configured');
  assert.equal((await o.listSources()).rows.find((r) => r.code === 'local').configured, false);
  assert.equal((await o.getScoreAccess({ ref: 'local:work:1' })).status, 'not_available');
});

test('health: one probe per source, at most 2 in flight, cached for the cooldown, never at creation', async () => {
  let inFlight = 0;
  let max = 0;
  let calls = 0;
  const slow = (code) => ({ code, name: code, search: async () => { calls += 1; inFlight += 1; max = Math.max(max, inFlight); await new Promise((r) => setTimeout(r, 20)); inFlight -= 1; return { items: [item(code)], hasMore: false }; } });
  let t = 0;
  const o = ops(['imslp', 'openscore-lieder', 'europeana', 'internet-archive'].map(slow), { now: () => t });
  assert.equal(calls, 0, 'nothing is contacted when the operations are created');
  const first = await o.checkSourceHealth();
  assert.equal(calls, 4);
  assert.ok(max <= 2, `max in flight ${max}`);
  assert.deepEqual(first.rows.filter((r) => r.source !== 'local').map((r) => r.health), ['healthy', 'healthy', 'healthy', 'healthy']);
  assert.equal((await o.checkSourceHealth()).cached, true);
  assert.equal(calls, 4, 'cached: no new requests');
  t += 61_000;
  await o.checkSourceHealth();
  assert.equal(calls, 8);
});

test('health classifications: rate-limited, timeout, unavailable, unexpected-response', async () => {
  const busy = { code: 'imslp', name: 'IMSLP', search: async () => { throw Object.assign(new Error('busy'), { name: 'SourceBusyError' }); } };
  const hang = { code: 'openscore-lieder', name: 'Lieder', search: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) };
  const down = { code: 'europeana', name: 'Europeana', search: async () => { throw new Error('HTTP 503'); } };
  const odd = source('internet-archive', [{ title: '', pageUrl: 'http://insecure', files: [] }]);
  const o = ops([busy, hang, down, odd], { timeoutMs: 50 });
  const rows = Object.fromEntries((await o.checkSourceHealth({ sources: ['imslp', 'openscore-lieder', 'europeana', 'internet-archive'] })).rows.map((r) => [r.source, r.health]));
  assert.deepEqual(rows, { imslp: 'rate-limited', 'openscore-lieder': 'timeout', europeana: 'unavailable', 'internet-archive': 'unexpected-response' });
});

test('errors: stable codes, no internal text leaks', () => {
  assert.deepEqual(toToolError(new ScoreOperationError('SOURCE_TIMEOUT', 'IMSLP did not return the work page.', true)), { code: 'SOURCE_TIMEOUT', message: 'IMSLP did not return the work page.', retryable: true });
  assert.deepEqual(toToolError(new Error('connect ECONNREFUSED postgres://admin:pw@db')), { code: 'INTERNAL_ERROR', message: 'The request could not be completed.', retryable: false });
  assert.deepEqual(toToolError(Object.assign(new Error('x'), { name: 'TimeoutError' })).code, 'SOURCE_TIMEOUT');
  const result = errorResult(new Error('secret gsk_abcdef0123456789'));
  assert.equal(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /gsk_|secret/);
});
