// The Development Assistant's bounded agent loop:
//   OBSERVE (results so far) -> DECIDE (policy) -> EXECUTE one tool -> EVALUATE -> repeat,
// until the project is healthy, a problem is diagnosed, nothing useful is left,
// or the step/time limit is reached. The policy is deterministic: evidence from
// a failed check selects the follow-up diagnostic; otherwise the task's plan
// continues. No tool runs twice with the same arguments.

import { SOURCE_CHECKS } from './sources.js';
import { callTool } from './tools.js';

export const LIMITS = { maxSteps: 10, timeBudgetMs: 15 * 60_000 };
export const TASKS = ['diagnose', 'health', 'tests', 'contract', 'integrations'];

const key = (tool, args = {}) => `${tool}${JSON.stringify(args)}`;
const act = (tool, args, reason) => ({ tool, args, reason });
const sources = Object.keys(SOURCE_CHECKS);

/** The task's plan, given what has been observed (diagnose depends on the changed areas). */
function plan(task, state) {
  const contract = [act('validate_openapi', {}, 'Validate the API contract.'), act('compare_generated_types', {}, 'Check the generated frontend API types against the contract.'), act('inspect_api_contract', {}, 'Check that implemented operations are routed.')];
  const integrations = sources.map((s) => act('check_external_source', { source: s }, `Check the ${SOURCE_CHECKS[s].name} integration.`));
  const tests = [act('run_backend_tests', {}, 'Run the backend test suite.'), act('run_frontend_checks', { check: 'typecheck' }, 'Type-check the frontend.'), act('run_frontend_checks', { check: 'lint' }, 'Lint the frontend.'), act('run_frontend_checks', { check: 'tests' }, 'Run the frontend test suite.')];
  const health = [act('check_local_api_health', {}, 'Check the running local API.'), act('check_database_readonly', { scope: 'connectivity' }, 'Check database connectivity and migrations (read-only).'), act('check_database_readonly', { scope: 'integrity' }, 'Check catalogue data integrity (read-only).')];
  if (task === 'contract') return contract;
  const llm = act('check_language_model', {}, 'Check the Georgio language model (live only with --allow-llm-call).');
  if (task === 'integrations') return [...integrations, llm];
  if (task === 'tests') return tests;
  if (task === 'health') return health;
  // diagnose: observe the changes first, then check what they can break.
  const observed = state.byTool('inspect_git_changes');
  if (!observed) return [act('inspect_git_changes', {}, 'Observe what changed, to choose the relevant checks.')];
  const areas = observed.data.areas ?? [];
  const steps = [];
  if (areas.includes('contract') || areas.includes('generated-types')) steps.push(...contract.slice(0, 2));
  if (areas.includes('frontend')) steps.push(tests[1], tests[3]);
  if (areas.some((a) => ['backend', 'backend-tests', 'dev-tools', 'integrations', 'database'].includes(a))) steps.push(tests[0]);
  if (areas.includes('integrations')) steps.push(...integrations);
  if (areas.includes('database')) steps.push(health[1]);
  if (!steps.length) steps.push(contract[0], contract[1], health[0]); // nothing changed: a quick health check
  return steps.map((s) => ({ ...s, reason: `${s.reason} (changed: ${areas.join(', ') || 'nothing'})` }));
}

/** Follow-up diagnostics a result calls for (evidence-driven). */
function followUps(step) {
  const r = step.result;
  const out = [];
  if (step.tool === 'run_frontend_checks' && step.args.check === 'typecheck' && r.status === 'fail' && r.data.apiRelated > 0) {
    out.push(act('compare_generated_types', {}, `TypeScript errors are in the API layer (step ${step.step}); check whether the generated types are stale.`));
  }
  if (step.tool === 'run_frontend_checks' && step.args.check === 'tests' && r.status === 'fail') {
    out.push(act('run_frontend_checks', { check: 'typecheck' }, `Frontend tests failed (step ${step.step}); type errors are a common cause.`));
  }
  if (step.tool === 'compare_generated_types' && r.status === 'fail') {
    out.push(act('validate_openapi', {}, `Generated types are stale (step ${step.step}); make sure the contract itself is valid before regenerating.`));
  }
  if (step.tool === 'run_backend_tests' && r.status === 'fail') {
    const names = (r.data.failures ?? []).join(' ');
    if (/contract|openapi|api|endpoint|problem/i.test(names)) out.push(act('validate_openapi', {}, `Failing tests concern the API (step ${step.step}).`));
    if (/imslp|lieder|search|source|georgio/i.test(names)) out.push(act('check_external_source', { source: 'imslp' }, `Failing tests concern external sources (step ${step.step}).`));
    if (/db|database|migration|postgres/i.test(names)) out.push(act('check_database_readonly', { scope: 'connectivity' }, `Failing tests concern the database (step ${step.step}).`));
  }
  if (step.tool === 'check_external_source' && (step.args.mode ?? 'search') === 'search' && (r.status === 'fail' || r.status === 'warn')) {
    out.push(act('check_external_source', { source: step.args.source, mode: 'raw' }, `${SOURCE_CHECKS[step.args.source].name} search ${r.status === 'fail' ? 'failed' : 'returned bad records'} (step ${step.step}); probe its endpoint directly.`));
  }
  if (step.tool === 'check_external_source' && step.args.mode === 'raw') {
    out.push(act('check_database_readonly', { scope: 'integrity' }, `Confirm (read-only) that the catalogue is intact despite the ${SOURCE_CHECKS[step.args.source].name} problem.`));
  }
  if (step.tool === 'check_local_api_health' && r.status === 'fail') {
    out.push(act('check_database_readonly', { scope: 'connectivity' }, `API endpoints fail (step ${step.step}); the database is a common cause.`));
  }
  return out;
}

/**
 * The policy: follow up on problems first; otherwise continue the plan.
 * @returns {{ tool: string, args: object, reason: string } | { stop: string, reason: string }}
 */
export function decideNext(state) {
  const fresh = (a) => !state.done.has(key(a.tool, a.args));
  for (const step of state.steps) {
    const next = followUps(step).find(fresh);
    if (next) return next;
  }
  const problems = state.steps.filter((s) => s.result.status === 'fail');
  if (problems.length) return { stop: 'problem-identified', reason: `Diagnosed: ${problems.map((p) => p.result.summary).join(' ')}` };
  const next = plan(state.task, state).find(fresh);
  if (next) return next;
  const warnings = state.steps.filter((s) => s.result.status === 'warn').length;
  return { stop: warnings ? 'healthy-with-warnings' : 'healthy', reason: warnings ? `All checks ran; ${warnings} warning(s).` : 'All relevant checks passed.' };
}

/** Practical next steps, each grounded in the steps that support it. */
export function recommend(steps) {
  const by = (tool, pred = () => true) => steps.filter((s) => s.tool === tool && pred(s));
  const refs = (list) => list.map((s) => s.step);
  const recs = [];
  const add = (text, list) => recs.push({ text, basedOn: refs(list) });
  const stale = by('compare_generated_types', (s) => s.result.status === 'fail');
  const contractBad = by('validate_openapi', (s) => s.result.status === 'fail');
  const contractOk = by('validate_openapi', (s) => s.result.status === 'pass');
  if (contractBad.length) add('Fix openapi.yaml (see the listed problems), then regenerate the frontend types: cd frontend && npm run api:types.', contractBad);
  else if (stale.length) add('The contract is valid but the generated types are stale: regenerate them with `cd frontend && npm run api:types`, then re-run `npm run check`.', [...stale, ...contractOk]);
  const tsc = by('run_frontend_checks', (s) => s.args.check === 'typecheck' && s.result.status === 'fail');
  if (tsc.length && !stale.length) add(`Fix the TypeScript errors: ${tsc[0].result.evidence.slice(0, 3).join('; ')}.`, tsc);
  const lint = by('run_frontend_checks', (s) => s.args.check === 'lint' && s.result.status === 'fail');
  if (lint.length) add('Fix the ESLint problems (cd frontend && npm run lint).', lint);
  const backend = by('run_backend_tests', (s) => s.result.status === 'fail');
  if (backend.length) add(`Fix the failing backend tests: ${backend[0].result.evidence.slice(0, 3).join('; ')}.`, backend);
  const unrouted = by('inspect_api_contract', (s) => s.result.status === 'fail');
  if (unrouted.length) add('Route the operations marked implemented, or mark them planned/partial in openapi.yaml.', unrouted);
  for (const source of sources) {
    const name = SOURCE_CHECKS[source].name;
    const search = by('check_external_source', (s) => s.args.source === source && (s.args.mode ?? 'search') === 'search' && s.result.status !== 'pass');
    const raw = by('check_external_source', (s) => s.args.source === source && s.args.mode === 'raw');
    const notConfigured = by('check_external_source', (s) => s.args.source === source && s.result.data.notConfigured);
    if (notConfigured.length) add(`${name} is not configured here (its API key is not set): a configuration limitation, not an outage. Set it in the server environment to include ${name}.`, notConfigured);
    if (!search.length) continue;
    const others = by('check_external_source', (s) => s.args.source !== source && (s.args.mode ?? 'search') === 'search' && s.result.status === 'pass').map((s) => SOURCE_CHECKS[s.args.source].name);
    const scope = others.length ? ` The other sources checked (${others.join(', ')}) work, so the problem is specific to ${name}.` : '';
    if (search[0].result.data.auth || raw[0]?.result.data.auth) { add(`${name} rejects the API key: check the server-side key for ${name} (never print or commit it).${scope}`, [...search, ...raw]); continue; }
    if (search[0].result.data.rateLimited || raw[0]?.result.data.rateLimited) { add(`${name} rate limit reached: retry later and keep request volumes low.${scope}`, [...search, ...raw]); continue; }
    if (raw[0]?.result.data.invalidJson || raw[0]?.result.data.unexpectedFormat) { add(`${name} answers but its response is not what the adapter expects (${raw[0].result.summary.replace(/\.$/, '')}). Search reports it as unavailable; inspect the ${name} adapter in src/adapters/ with a saved response.${scope}`, [...search, ...raw]); continue; }
    if (search[0].result.data.nonMusical) { add(`${name} answers successfully but returns non-musical documents (${search[0].result.summary.replace(/\.$/, '')}). An HTTP 200 is not proof of correct results: check the adapter's notation classification and relevance filter in src/adapters/.${scope}`, search); continue; }
    if (search[0].result.data.brokenLink) { add(`${name}: ${search[0].result.summary.replace(/\.$/, '')}. Check that the adapter builds download links only from file names listed in the item metadata.${scope}`, search); continue; }
    if (raw[0]?.result.status === 'fail') add(`${name} itself is failing (${raw[0].result.summary.replace(/\.$/, '')}). Search and Georgio report it as unavailable and no catalogue data is changed; retry later and check the source's status if it persists.${scope}`, [...search, ...raw]);
    else if (raw[0]?.result.status === 'pass' && search[0].result.status === 'fail') add(`${name}'s endpoint answers, but the adapter fails: its response format may have changed. Inspect the ${name} adapter in src/adapters/ with a saved response.`, [...search, ...raw]);
    else if (search[0].result.status === 'warn') add(`${name} returns incomplete records (${search[0].result.evidence[0]}); check whether the adapter's parsing still matches the source.`, search);
  }
  const llmFail = by('check_language_model', (s) => s.result.status === 'fail');
  if (llmFail.length) add(`${llmFail[0].result.summary} Search keeps working; only the conversation is degraded.`, llmFail);
  const llmAsk = by('check_language_model', (s) => s.result.data.needsAuthorization);
  if (llmAsk.length) add('The Georgio language model is configured but was not called (it uses API quota): run `npm run agent:dev -- --task integrations --allow-llm-call` to test it.', llmAsk);
  const intact = by('check_database_readonly', (s) => s.args.scope === 'integrity' && s.result.status === 'pass');
  if (intact.length && by('check_external_source', (s) => s.result.status !== 'pass').length) add('The catalogue was verified intact (read-only); nothing needs repairing in the database.', intact);
  const apiDown = by('check_local_api_health', (s) => s.result.status === 'skipped');
  if (apiDown.length) add('The local API is not running: start it with `npm run api` to include the endpoint checks.', apiDown);
  const apiBad = by('check_local_api_health', (s) => s.result.status === 'fail');
  if (apiBad.length) add(`Investigate the failing endpoints: ${apiBad[0].result.evidence.filter((e) => !e.startsWith('200')).join('; ')}.`, apiBad);
  const dbSkip = by('check_database_readonly', (s) => s.result.status === 'skipped');
  if (dbSkip.length) add('No database is configured: set POSTGRES_* (local Docker) or DATABASE_URL in .env to include database checks.', dbSkip);
  const dbFail = by('check_database_readonly', (s) => s.result.status === 'fail');
  if (dbFail.length) add(`Database: ${dbFail[0].result.summary} For local development, check that Docker is running (docker compose up -d db) and that .env points to it.`, dbFail);
  const pending = by('check_database_readonly', (s) => s.result.data.pending?.length);
  if (pending.length) add('Apply the pending migrations when you decide to: npm run migrate (the assistant never runs it).', pending);
  return recs;
}

/**
 * @param {object} ctx   tool context (runner, fetch, database, contract) — see cli.js
 * @param {{ task?: string, limits?: Partial<typeof LIMITS>, now?: () => number, onStep?: (step: object) => void }} options
 */
export async function runDevAssistant(ctx, { task = 'diagnose', limits: overrides = {}, now = Date.now, onStep = () => {} } = {}) {
  if (!TASKS.includes(task)) throw new TypeError(`Unknown task "${task}". Use one of: ${TASKS.join(', ')}.`);
  const limits = { ...LIMITS, ...overrides };
  const started = now();
  const steps = [];
  const state = { task, steps, done: new Set(), byTool: (tool) => steps.find((s) => s.tool === tool)?.result };
  let stopReason;
  let stopNote;
  for (;;) {
    if (steps.length >= limits.maxSteps) { stopReason = 'step-limit'; stopNote = `Stopped after ${limits.maxSteps} steps.`; break; }
    if (now() - started >= limits.timeBudgetMs) { stopReason = 'time-budget'; stopNote = `Stopped: the ${Math.round(limits.timeBudgetMs / 1000)} s time budget is used.`; break; }
    const decision = decideNext(state);
    if (decision.stop) { stopReason = decision.stop; stopNote = decision.reason; break; }
    state.done.add(key(decision.tool, decision.args));
    const t0 = now();
    const result = await callTool(decision.tool, decision.args, ctx);
    const step = { step: steps.length + 1, tool: decision.tool, args: decision.args, reason: decision.reason, result, durationMs: now() - t0 };
    steps.push(step);
    onStep(step);
  }
  const count = (status) => steps.filter((s) => s.result.status === status).length;
  return {
    task, stopReason, stopNote, limits, durationMs: now() - started,
    totals: { steps: steps.length, pass: count('pass'), fail: count('fail'), warn: count('warn'), skipped: count('skipped') },
    steps, recommendations: recommend(steps),
  };
}
