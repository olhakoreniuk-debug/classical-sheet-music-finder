// Development Assistant: decisions, follow-ups, termination, safety and reports.
// Offline: tools run against a fake context (fixture outputs), except the
// route probe at the end, which builds the real app from the real contract.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideNext, recommend, runDevAssistant } from '../tools/dev-assistant/agent.js';
import { probeRoutes } from '../tools/dev-assistant/routes.js';
import { UnsafeActionError, assertReadOnlySql, createReadOnlyDb, createRunner, redact, validateArgs } from '../tools/dev-assistant/safety.js';
import { recordProblems } from '../tools/dev-assistant/sources.js';
import { callTool, changedAreas, parseNodeTest, parseTsc, parseVitest } from '../tools/dev-assistant/tools.js';

const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '', timedOut: false, durationMs: 1 });
const failed = (stdout = '', stderr = '') => ({ exitCode: 1, stdout, stderr, timedOut: false, durationMs: 1 });
const NODE_PASS = 'ℹ tests 200\nℹ pass 200\nℹ fail 0\n';
const TSC_API = "src/api/httpCatalogApi.ts(98,52): error TS2339: Property 'agent' does not exist on type 'components[\"schemas\"][\"X\"]'.";
const IMSLP_ITEM = { title: 'Erlkönig, D.328', composer: 'Schubert, Franz', pageUrl: 'https://imslp.org/wiki/Erlk%C3%B6nig', files: [] };
const LIEDER_ITEM = { title: 'Der Erlkönig', composer: 'Mayer, Emilie', pageUrl: 'https://github.com/OpenScore/Lieder/tree/main/x', files: [{ format: 'mxl', url: 'https://raw.githubusercontent.com/x.mxl' }] };

/** A fake tool context; `outputs` overrides command results; calls are recorded. */
function fakeCtx(over = {}) {
  const calls = [];
  const outputs = {
    'backend-tests': ok(NODE_PASS), 'frontend-typecheck': ok(), 'frontend-lint': ok(), 'frontend-tests': ok('Tests  81 passed (81)'),
    'frontend-types-sync': ok('matches'), 'git-status': ok(''), 'git-changed-vs-main': ok(''), ...over.outputs,
  };
  const dbQueries = [];
  const ctx = {
    calls, dbQueries,
    run: async (id) => { calls.push(`run:${id}`); return outputs[id]; },
    fetch: over.fetch ?? (async (url) => { calls.push(`fetch:${url}`); return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' }; }),
    apiUrl: 'http://localhost:3000',
    loadContract: async () => { calls.push('contract'); return {}; },
    readContractDocument: async () => over.contractDoc ?? { paths: { '/works': { get: { operationId: 'listWorks', 'x-implementation-status': 'implemented', 'x-required-role': 'guest' } } } },
    probeRoutes: async () => ({ implemented: 1, unrouted: [], skipped: [] }),
    createSource: over.createSource ?? ((code) => ({ search: async () => ({ items: [code === 'imslp' ? IMSLP_ITEM : LIEDER_ITEM], hasMore: false }) })),
    loadMigrations: async () => [{ version: '0001', checksum: 'a' }],
    openDb: async () => {
      calls.push('db');
      return {
        query: async (sql) => {
          dbQueries.push(sql);
          if (/server_version/.test(sql)) return { rows: [{ version: '17' }] };
          if (/schema_migrations/.test(sql)) return { rows: [{ version: '0001', checksum: 'a' }] };
          return { rows: [{ n: /FROM works$/.test(sql) ? 10 : /FROM composers$/.test(sql) ? 10 : 0 }] };
        },
        end: async () => {},
      };
    },
  };
  return ctx;
}
const tools = (report) => report.steps.map((s) => `${s.tool}${Object.keys(s.args).length ? JSON.stringify(s.args) : ''}`);

// ---------- scenario A: healthy ----------

test('A healthy: the contract task checks its components and stops', async () => {
  const ctx = fakeCtx();
  const r = await runDevAssistant(ctx, { task: 'contract' });
  assert.deepEqual(tools(r), ['validate_openapi', 'compare_generated_types', 'inspect_api_contract']);
  assert.deepEqual([r.stopReason, r.totals.fail], ['healthy', 0]);
  assert.ok(!ctx.calls.includes('db'), 'no unrelated database check');
  assert.deepEqual(r.recommendations, []);
});

// ---------- scenario B: type mismatch ----------

test('B type mismatch: API-layer type errors -> compare types -> validate contract -> recommend regeneration', async () => {
  const ctx = fakeCtx({ outputs: { 'frontend-typecheck': failed(TSC_API), 'frontend-types-sync': failed('', 'schema.ts is out of date') } });
  const r = await runDevAssistant(ctx, { task: 'tests' });
  assert.deepEqual(tools(r), ['run_backend_tests', 'run_frontend_checks{"check":"typecheck"}', 'compare_generated_types', 'validate_openapi']);
  assert.match(r.steps[2].reason, /API layer \(step 2\)/);
  assert.equal(r.stopReason, 'problem-identified');
  assert.ok(!ctx.calls.includes('db') && !ctx.calls.includes('run:frontend-lint'), 'no unrelated checks after the diagnosis');
  assert.equal(r.recommendations.length, 1);
  assert.match(r.recommendations[0].text, /contract is valid but the generated types are stale: regenerate them with `cd frontend && npm run api:types`/);
  assert.deepEqual(r.recommendations[0].basedOn, [3, 4]);
});

// ---------- scenario C: external failure ----------

test('C external failure: search fails -> raw probe -> read-only integrity check; nothing is written', async () => {
  const ctx = fakeCtx({
    createSource: (code) => (code === 'imslp' ? { search: async () => { throw new Error('IMSLP search returned HTTP 503'); } } : { search: async () => ({ items: [LIEDER_ITEM] }) }),
    fetch: async () => ({ ok: false, status: 503, headers: new Headers({ 'content-type': 'text/html' }), text: async () => 'down' }),
  });
  const r = await runDevAssistant(ctx, { task: 'integrations' });
  assert.deepEqual(tools(r), ['check_external_source{"source":"imslp"}', 'check_external_source{"source":"imslp","mode":"raw"}', 'check_database_readonly{"scope":"integrity"}']);
  assert.equal(r.stopReason, 'problem-identified');
  assert.ok(ctx.dbQueries.every((q) => /^\s*select/i.test(q)), 'only SELECT queries');
  assert.match(r.recommendations[0].text, /IMSLP itself is failing \(IMSLP endpoint answers HTTP 503\)\. .*no catalogue data is changed/);
  assert.match(r.recommendations[1].text, /verified intact \(read-only\)/);
});

test('an endpoint that answers while the adapter fails points to a changed response format', async () => {
  const ctx = fakeCtx({ createSource: () => ({ search: async () => { throw new SyntaxError('Unexpected token <'); } }) });
  const r = await runDevAssistant(ctx, { task: 'integrations' });
  assert.match(r.recommendations[0].text, /endpoint answers, but the adapter fails: its response format may have changed/);
});

test('malformed or incomplete records are reported as a warning with the problems', async () => {
  const ctx = fakeCtx({ createSource: () => ({ search: async () => ({ items: [{ title: '', composer: null, pageUrl: 'http://evil.example/x', files: [] }] }) }) });
  const step = await callTool('check_external_source', { source: 'imslp' }, ctx);
  assert.equal(step.status, 'warn');
  assert.match(step.evidence[0], /missing title, missing composer, page URL is not https, page URL not on imslp.org/);
  assert.deepEqual(recordProblems(IMSLP_ITEM, 'imslp.org'), []);
});

// ---------- decisions ----------

test('diagnose observes the git changes first and picks checks for the changed areas', async () => {
  const contract = await runDevAssistant(fakeCtx({ outputs: { 'git-changed-vs-main': ok('openapi.yaml\n') } }), { task: 'diagnose' });
  assert.deepEqual(tools(contract), ['inspect_git_changes', 'validate_openapi', 'compare_generated_types']);
  const frontend = await runDevAssistant(fakeCtx({ outputs: { 'git-status': ok(' M frontend/src/app/Layout.tsx\n') } }), { task: 'diagnose' });
  assert.deepEqual(tools(frontend), ['inspect_git_changes', 'run_frontend_checks{"check":"typecheck"}', 'run_frontend_checks{"check":"tests"}']);
  const nothing = await runDevAssistant(fakeCtx(), { task: 'diagnose' });
  assert.deepEqual(tools(nothing), ['inspect_git_changes', 'validate_openapi', 'compare_generated_types', 'check_local_api_health']);
  assert.deepEqual(changedAreas(['src/adapters/imslp/imslpSearch.js', 'db/migrations/0004_x.sql', 'test/x.test.js', 'tools/dev-assistant/agent.js']), ['integrations', 'database', 'backend-tests', 'dev-tools']);
});

test('failing backend tests lead to the matching follow-up; no action repeats', async () => {
  const out = `${'ℹ tests 3\nℹ pass 1\nℹ fail 2\n'}✖ GET /search contract shape (3ms)\n✖ IMSLP search falls back (2ms)\n✖ failing tests:\n✖ GET /search contract shape (3ms)\n`;
  const ctx = fakeCtx({ outputs: { 'backend-tests': failed(out) } });
  const r = await runDevAssistant(ctx, { task: 'tests' });
  assert.deepEqual(tools(r), ['run_backend_tests', 'validate_openapi', 'check_external_source{"source":"imslp"}']);
  const keys = tools(r);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(r.stopReason, 'problem-identified');
});

test('a running API with failing endpoints leads to a database connectivity check', async () => {
  const ctx = fakeCtx({ fetch: async (url) => ({ ok: !/works/.test(url), status: /works/.test(url) ? 500 : 200, headers: new Headers(), text: async () => '' }) });
  const r = await runDevAssistant(ctx, { task: 'health' });
  assert.deepEqual(tools(r).slice(0, 2), ['check_local_api_health', 'check_database_readonly{"scope":"connectivity"}']);
});

test('limits: step limit and time budget stop the loop', async () => {
  const limited = await runDevAssistant(fakeCtx(), { task: 'tests', limits: { maxSteps: 2 } });
  assert.deepEqual([limited.steps.length, limited.stopReason], [2, 'step-limit']);
  let t = 0;
  const timed = await runDevAssistant(fakeCtx(), { task: 'tests', now: () => (t += 60_000), limits: { timeBudgetMs: 150_000 } });
  assert.equal(timed.stopReason, 'time-budget');
  await assert.rejects(runDevAssistant(fakeCtx(), { task: 'deploy' }), /Unknown task/);
});

test('a crashing tool becomes a failed step; the loop continues and reports it', async () => {
  const ctx = fakeCtx({ createSource: () => { throw new Error('boom postgres://user:secret@host/db'); } });
  const r = await runDevAssistant(ctx, { task: 'integrations' });
  assert.equal(r.steps[0].result.status, 'fail');
  assert.match(r.steps[0].result.summary, /failed: boom postgres:\/\/<redacted>/);
  assert.doesNotMatch(JSON.stringify(r), /secret/, 'no credential anywhere in the report');
  const crash = await callTool('validate_openapi', {}, { ...fakeCtx(), loadContract: async () => ({}), readContractDocument: async () => { throw new Error('disk gone'); } });
  assert.match(crash.summary, /validate_openapi crashed: disk gone/);
  assert.ok(r.steps.length > 1, 'the agent went on to a follow-up');
});

test('reports are grounded: every recommendation cites the steps that support it', async () => {
  const ctx = fakeCtx({ outputs: { 'frontend-lint': failed('✖ 3 problems') } });
  const r = await runDevAssistant(ctx, { task: 'tests' });
  for (const rec of r.recommendations) {
    assert.ok(rec.basedOn.length > 0);
    for (const n of rec.basedOn) assert.ok(r.steps.find((s) => s.step === n), `step ${n} exists`);
  }
  assert.match(r.recommendations[0].text, /ESLint/);
  assert.deepEqual(recommend([]), []);
  assert.equal(decideNext({ task: 'contract', steps: [], done: new Set(), byTool: () => null }).tool, 'validate_openapi');
});

// ---------- safety ----------

test('safety: only allow-listed commands run; no shell, no arbitrary input', async () => {
  const run = createRunner();
  await assert.rejects(run('rm -rf /'), UnsafeActionError);
  await assert.rejects(run('npm install left-pad'), UnsafeActionError);
  await assert.rejects(run('constructor'), UnsafeActionError);
  const step = await callTool('run_frontend_checks', { check: 'typecheck; rm -rf /' }, fakeCtx());
  assert.match(step.summary, /Invalid arguments.*must be one of typecheck, lint, tests/);
});

test('safety: database writes are rejected before reaching the database', async () => {
  for (const sql of ['INSERT INTO works VALUES (1)', 'UPDATE works SET title = 1', 'DELETE FROM works', 'DROP TABLE works', 'SELECT 1; DELETE FROM works', 'WITH x AS (DELETE FROM works RETURNING *) SELECT * FROM x', 'TRUNCATE works', 'SELECT set_config(\'x\', \'y\', false); ALTER TABLE works']) {
    assert.throws(() => assertReadOnlySql(sql), UnsafeActionError, sql);
  }
  assert.equal(assertReadOnlySql('SELECT updated_at, created_at FROM works;'), 'SELECT updated_at, created_at FROM works');
  const sent = [];
  const pool = { connect: async () => ({ query: async (q) => { sent.push(q); return { rows: [] }; }, release: () => sent.push('release') }), end: async () => {} };
  const db = createReadOnlyDb(pool);
  await db.query('SELECT 1');
  assert.deepEqual(sent, ['BEGIN TRANSACTION READ ONLY', 'SELECT 1', 'ROLLBACK', 'release']);
  await assert.rejects(db.query('DELETE FROM works'), UnsafeActionError);
  assert.equal(sent.length, 4, 'the rejected query never reached the pool');
});

test('safety: arguments are validated; the local API URL cannot point elsewhere; secrets are redacted', async () => {
  assert.throws(() => validateArgs({ a: { enum: ['x'] } }, { a: 'x', extra: 1 }), /Unknown argument "extra"/);
  const ctx = fakeCtx();
  const remote = await callTool('check_local_api_health', { baseUrl: 'https://evil.example' }, ctx);
  assert.match(remote.summary, /Invalid arguments/);
  assert.ok(!ctx.calls.some((c) => c.includes('evil')));
  const bad = await callTool('check_external_source', { source: 'any-url' }, ctx);
  assert.match(bad.summary, /Invalid arguments/);
  assert.equal(redact('postgresql://u:p@ep-x.neon.tech/db gsk_abcdefghijklmnop Bearer abc.def'), 'postgres://<redacted> <redacted-key> Bearer <redacted>');
});

// ---------- parsers ----------

test('parsers read node --test, vitest and tsc output', () => {
  assert.deepEqual(parseNodeTest(`ℹ tests 5\nℹ pass 4\nℹ fail 1\n✖ a broken test (2.1ms)\n✖ failing tests:\n✖ a broken test (2.1ms)\n`), { tests: 5, pass: 4, fail: 1, failures: ['a broken test'] });
  assert.deepEqual(parseVitest(' FAIL  src/a.test.tsx > x\n      Tests  2 failed | 79 passed (81)'), { tests: 81, passed: 79, failed: 2, files: ['src/a.test.tsx'] });
  const t = parseTsc(`${TSC_API}\nsrc/app/Layout.tsx(3,1): error TS1005: ';' expected.`);
  assert.deepEqual([t.errors.length, t.apiRelated], [2, 1]);
});

// ---------- real (not mocked): contract versus routes ----------

test('real: every public GET operation marked implemented in openapi.yaml is routed by the app', async () => {
  const { implemented, unrouted } = await probeRoutes(new URL('../openapi.yaml', import.meta.url));
  assert.ok(implemented >= 5);
  assert.deepEqual(unrouted, []);
});
