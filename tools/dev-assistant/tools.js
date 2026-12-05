// Diagnostic tools of the Development Assistant. Every tool:
//   - validates its arguments (validateArgs) and never takes a command line;
//   - only reads (tests, type checks, HTTP GETs, read-only SQL, git status);
//   - returns { status: 'pass'|'fail'|'warn'|'skipped'|'info', summary, evidence: string[], data }.
// Side effects go through `ctx` (runner, fetch, database, contract loader), so
// tests replace them with fakes.

import { createChatModel, readChatModelConfig } from '../../src/adapters/llm/chatModel.js';
import { EXPLAIN_SCHEMA, EXPLAIN_SYSTEM, INTENT_SCHEMA, MODEL_TOKENS, UNDERSTAND_SYSTEM } from '../../src/core/georgio/conversation.js';
import { SOURCE_CHECKS, recordProblems } from './sources.js';
import { ROOT, redact, validateArgs } from './safety.js';

// Summaries and evidence are always redacted: error messages can contain connection strings.
const result = (status, summary, evidence = [], data = {}) => ({ status, summary: redact(summary), evidence: evidence.slice(0, 12).map(redact), data });
const tail = (text, n = 6) => String(text).split(/\r?\n/).filter((l) => l.trim()).slice(-n).map((l) => l.trim().slice(0, 240));

// ---------- output parsers (exported for tests) ----------

/** node --test (spec reporter): counts and failing test names. */
export function parseNodeTest(out) {
  const num = (label) => Number(new RegExp(`^ℹ ${label} (\\d+)`, 'm').exec(out)?.[1] ?? NaN);
  const failures = [...new Set([...out.matchAll(/^✖ (.+?)(?: \([\d.]+m?s\))?$/gm)].map((m) => m[1]).filter((n) => n !== 'failing tests:'))];
  return { tests: num('tests'), pass: num('pass'), fail: num('fail'), failures };
}

/** vitest run: "Tests  2 failed | 79 passed (81)" and failing files. */
export function parseVitest(out) {
  const line = /Tests\s+(.+?)\s*\((\d+)\)/.exec(out);
  const failed = Number(/(\d+) failed/.exec(line?.[1] ?? '')?.[1] ?? 0);
  const passed = Number(/(\d+) passed/.exec(line?.[1] ?? '')?.[1] ?? 0);
  const files = [...new Set([...out.matchAll(/FAIL\s+(\S+\.tsx?)/g)].map((m) => m[1]))];
  return { tests: Number(line?.[2] ?? NaN), passed, failed, files };
}

/** tsc --noEmit: "src/x.ts(1,2): error TS2322: message". */
export function parseTsc(out) {
  const errors = [...out.matchAll(/^(\S+?\.tsx?)\((\d+),\d+\): error (TS\d+): (.+)$/gm)].map((m) => ({ file: m[1], line: Number(m[2]), code: m[3], message: m[4] }));
  // Errors that typically come from stale generated API types: the API layer, or
  // messages naming the generated `components`/`operations` types.
  const apiRelated = errors.filter((e) => /src\/api\//.test(e.file) || /components\[|operations\[|generated\/schema/.test(e.message));
  return { errors, apiRelated: apiRelated.length };
}

/** git paths -> areas that guide which checks matter. */
export function changedAreas(paths) {
  const areas = new Set();
  for (const p of paths) {
    if (p === 'openapi.yaml') areas.add('contract');
    else if (p.startsWith('frontend/src/api/generated/')) areas.add('generated-types');
    else if (p.startsWith('frontend/')) areas.add('frontend');
    else if (/^src\/adapters\/(imslp|openscore|musicxml)\//.test(p)) areas.add('integrations');
    else if (p.startsWith('db/migrations/') || p.startsWith('src/adapters/postgres/')) areas.add('database');
    else if (p.startsWith('src/') || p.startsWith('scripts/')) areas.add('backend');
    else if (p.startsWith('test/')) areas.add('backend-tests');
    else if (p.startsWith('tools/')) areas.add('dev-tools');
  }
  return [...areas];
}

// ---------- tools ----------

// Why the Georgio language model is not usable, in words (category from LanguageModelError).
const LLM_DIAGNOSIS = {
  auth: 'rejects the API key (authentication): check GEORGIO_LLM_API_KEY on the server',
  forbidden: 'denies access to this model or account (HTTP 403)',
  'model-not-found': 'does not offer this model or endpoint: check GEORGIO_LLM_MODEL and GEORGIO_LLM_BASE_URL',
  'bad-request': "rejects the request as invalid or unsupported: a parameter or the structured-output schema is not accepted",
  'schema-mismatch': 'answers, but not with JSON matching the structured-output schema',
  truncated: 'stops before finishing the answer (max_completion_tokens reached; reasoning tokens count towards it)',
  'bad-response': 'answers without usable JSON content',
  'rate-limited': 'rate limit reached (HTTP 429): try again later',
  quota: 'local daily/minute cap reached',
  timeout: 'did not answer in time',
  network: 'cannot be reached (connection or DNS failure)',
  'provider-error': 'has a server-side failure (HTTP 5xx)',
  unavailable: 'answers with an unexpected HTTP status',
};

export const TOOLS = {
  check_language_model: {
    description: 'Checks the Georgio language model. Without --allow-llm-call it only reads the configuration; with it, it sends one tiny structured-output request per Georgio schema (intent, explanation) and classifies the answer.',
    args: {},
    async run(_args, ctx) {
      const config = readChatModelConfig(ctx.env ?? {});
      const where = `${config.model} at ${(() => { try { return new URL(config.baseUrl).hostname; } catch { return config.baseUrl; } })()}`;
      if (!config.apiKey) return result('skipped', `Georgio language model is not configured (GEORGIO_LLM_API_KEY not set): Georgio uses its built-in rules. A configuration limitation, not an outage.`, [where], { notConfigured: true });
      if (!ctx.allowLlmCall) return result('skipped', `Georgio language model is configured (${where}); the live check was not run because it uses API quota. Re-run with --allow-llm-call to test it.`, [where], { needsAuthorization: true });
      const model = (ctx.createLanguageModel ?? ((c) => createChatModel(c, { fetchFn: ctx.fetch })))(config);
      const probes = [
        { stage: 'intent', system: UNDERSTAND_SYSTEM, schemaName: 'georgio_intent', schema: INTENT_SCHEMA, maxTokens: MODEL_TOKENS.intent, content: JSON.stringify({ currentConstraints: {}, earlierResults: [], questionsAlreadyAsked: [], message: 'Mozart: Le nozze di Figaro' }) },
        { stage: 'explanation', system: EXPLAIN_SYSTEM, schemaName: 'georgio_explanation', schema: EXPLAIN_SCHEMA, maxTokens: MODEL_TOKENS.explanation, content: JSON.stringify({ request: { title: 'Le nozze di Figaro' }, results: [{ ref: 1, title: 'Le nozze di Figaro, K.492', composer: 'Mozart, Wolfgang Amadeus', source: 'imslp' }] }) },
      ];
      const evidence = [where];
      const failures = [];
      for (const probe of probes) {
        const started = Date.now();
        try {
          // Georgio's real prompts and budgets, so the check reproduces production requests exactly.
          await model.completeJson({ system: probe.system, messages: [{ role: 'user', content: probe.content }], schemaName: probe.schemaName, schema: probe.schema, maxTokens: probe.maxTokens });
          evidence.push(`${probe.stage}: valid structured output (${((Date.now() - started) / 1000).toFixed(1)} s)`);
        } catch (error) {
          const category = error?.reason ?? 'bad-response';
          failures.push({ stage: probe.stage, category, status: error?.status ?? null, code: error?.code ?? null });
          evidence.push(`${probe.stage}: ${category}${error?.status ? ` HTTP ${error.status}` : ''}${error?.code ? ` code ${error.code}` : ''}`);
        }
      }
      if (!failures.length) return result('pass', `Georgio language model ${where} answers with valid structured output for intent and explanation.`, evidence, { ok: true });
      const first = failures[0];
      return result('fail', `Georgio language model ${where} ${LLM_DIAGNOSIS[first.category] ?? first.category} (${first.stage}${first.status ? `, HTTP ${first.status}` : ''}${first.code ? `, code ${first.code}` : ''}). Georgio falls back to its built-in rules.`, evidence, { category: first.category, status: first.status, code: first.code, failures });
    },
  },

  inspect_git_changes: {
    description: 'Lists changed files (working tree and branch vs origin/main) and maps them to areas.',
    args: {},
    async run(_args, ctx) {
      const status = await ctx.run('git-status');
      const branch = await ctx.run('git-changed-vs-main');
      const paths = [...new Set([
        ...status.stdout.split(/\r?\n/).filter(Boolean).map((l) => l.slice(3).trim().replace(/^"|"$/g, '')),
        ...branch.stdout.split(/\r?\n/).filter(Boolean),
      ])];
      const areas = changedAreas(paths);
      return result('info', paths.length ? `${paths.length} changed file(s); areas: ${areas.join(', ') || 'other'}` : 'No changes against origin/main.', paths.slice(0, 12), { paths, areas });
    },
  },

  run_backend_tests: {
    description: 'Runs the offline backend test suite (node --test test/*.test.js).',
    args: {},
    async run(_args, ctx) {
      const r = await ctx.run('backend-tests');
      if (r.timedOut) return result('fail', 'Backend tests timed out.', tail(r.stdout));
      const p = parseNodeTest(r.stdout);
      if (r.exitCode === 0) return result('pass', `Backend tests: ${p.pass}/${p.tests} passed.`, [], p);
      return result('fail', `Backend tests: ${p.fail} of ${p.tests} failed.`, p.failures.length ? p.failures : tail(r.stdout + r.stderr), p);
    },
  },

  run_frontend_checks: {
    description: 'Runs one frontend check: TypeScript, ESLint or the Vitest suite.',
    args: { check: { enum: ['typecheck', 'lint', 'tests'] } },
    async run({ check }, ctx) {
      const r = await ctx.run({ typecheck: 'frontend-typecheck', lint: 'frontend-lint', tests: 'frontend-tests' }[check]);
      const out = `${r.stdout}\n${r.stderr}`;
      if (r.timedOut) return result('fail', `Frontend ${check} timed out.`, tail(out));
      if (check === 'typecheck') {
        const t = parseTsc(out);
        if (r.exitCode === 0) return result('pass', 'TypeScript: no errors.', [], t);
        return result('fail', `TypeScript: ${t.errors.length} error(s), ${t.apiRelated} in the API layer.`, t.errors.map((e) => `${e.file}:${e.line} ${e.code} ${e.message}`), t);
      }
      if (check === 'lint') {
        if (r.exitCode === 0) return result('pass', 'ESLint: no problems.');
        return result('fail', `ESLint: ${/(\d+) problems?/.exec(out)?.[0] ?? 'problems found'}.`, tail(out, 10));
      }
      const v = parseVitest(out);
      if (r.exitCode === 0) return result('pass', `Frontend tests: ${v.passed}/${v.tests} passed.`, [], v);
      return result('fail', `Frontend tests: ${v.failed} of ${v.tests} failed.`, v.files.length ? v.files : tail(out), v);
    },
  },

  compare_generated_types: {
    description: 'Checks that frontend/src/api/generated/schema.ts matches openapi.yaml.',
    args: {},
    async run(_args, ctx) {
      const r = await ctx.run('frontend-types-sync');
      if (r.exitCode === 0) return result('pass', 'Generated API types match openapi.yaml.');
      return result('fail', 'Generated API types are out of date with openapi.yaml.', tail(`${r.stdout}\n${r.stderr}`, 3), { stale: true });
    },
  },

  validate_openapi: {
    description: 'Loads openapi.yaml with the app\'s contract loader (all schemas compile) and checks operation metadata.',
    args: {},
    async run(_args, ctx) {
      let contract;
      try {
        contract = await ctx.loadContract();
      } catch (error) {
        return result('fail', 'openapi.yaml cannot be loaded or compiled.', [error.message.slice(0, 300)]);
      }
      const doc = await ctx.readContractDocument();
      const problems = [];
      const ids = new Set();
      for (const [path, item] of Object.entries(doc.paths ?? {})) {
        for (const [method, op] of Object.entries(item)) {
          if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
          if (!op.operationId) problems.push(`${method.toUpperCase()} ${path}: no operationId`);
          else if (ids.has(op.operationId)) problems.push(`duplicate operationId ${op.operationId}`);
          ids.add(op.operationId);
          if (!op['x-implementation-status']) problems.push(`${op.operationId}: no x-implementation-status`);
          if (!op['x-required-role']) problems.push(`${op.operationId}: no x-required-role`);
        }
      }
      if (problems.length) return result('fail', `openapi.yaml loads, but ${problems.length} operation(s) lack required metadata.`, problems);
      return result('pass', `openapi.yaml is valid (${ids.size} operations, all schemas compile).`, [], { operations: ids.size, loaded: Boolean(contract) });
    },
  },

  inspect_api_contract: {
    description: 'Compares the contract with the Express app: every operation marked implemented (public, GET) must be routed.',
    args: {},
    async run(_args, ctx) {
      const { implemented, unrouted, skipped } = await ctx.probeRoutes();
      if (unrouted.length) return result('fail', `${unrouted.length} operation(s) marked implemented are not routed.`, unrouted);
      return result('pass', `All ${implemented} implemented public GET operations are routed.`, skipped.length ? [`not probed: ${skipped.join(', ')}`] : [], { implemented });
    },
  },

  check_local_api_health: {
    description: 'Calls the running local API (health, sources, works, search). Read-only GET requests.',
    args: { baseUrl: { type: 'string', optional: true, maxLength: 200, pattern: /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/ } },
    async run({ baseUrl }, ctx) {
      const base = baseUrl ?? ctx.apiUrl;
      const paths = ['/healthz', '/api/v1/sources', '/api/v1/works?limit=1', '/api/v1/search?q=a&sources=local&limit=1'];
      const lines = [];
      let failed = 0;
      for (const path of paths) {
        try {
          const r = await ctx.fetch(`${base}${path}`, { signal: AbortSignal.timeout(10_000) });
          lines.push(`${r.status} GET ${path}`);
          if (r.status >= 400) failed += 1;
        } catch (error) {
          if (path === '/healthz') return result('skipped', `The local API is not running at ${base}.`, [error.cause?.code ?? error.message], { running: false });
          lines.push(`ERR GET ${path}: ${error.message}`);
          failed += 1;
        }
      }
      return failed ? result('fail', `${failed} local endpoint(s) failed.`, lines, { running: true, failed }) : result('pass', `Local API healthy at ${base}.`, lines, { running: true });
    },
  },

  check_external_source: {
    description: 'Searches an external source through the app\'s own adapter and checks the records (mode "search"), or probes its raw endpoint (mode "raw").',
    args: { source: { enum: Object.keys(SOURCE_CHECKS) }, mode: { enum: ['search', 'raw'], optional: true } },
    async run({ source, mode = 'search' }, ctx) {
      const def = SOURCE_CHECKS[source];
      if (def.configured && !def.configured(ctx.env ?? {})) {
        return result('skipped', `${def.name} is not configured (its API key is not set here): a configuration limitation, not an outage.`, [], { notConfigured: true });
      }
      if (mode === 'raw') {
        try {
          const r = await ctx.fetch(def.rawUrl, { signal: AbortSignal.timeout(15_000), headers: { 'User-Agent': 'classical-sheet-music-finder-dev-assistant/0.1', ...(def.rawHeaders?.(ctx.env ?? {}) ?? {}) } });
          const type = r.headers?.get?.('content-type') ?? '?';
          const body = await r.text();
          const evidence = [`HTTP ${r.status}`, `content-type: ${type}`, `${body.length} bytes`];
          if (r.status === 401 || r.status === 403) return result('fail', `${def.name} rejects the API key (HTTP ${r.status}): an authentication problem.`, evidence, { status: r.status, auth: true });
          if (r.status === 429) return result('fail', `${def.name} rate limit reached (HTTP 429).`, evidence, { status: r.status, rateLimited: true });
          if (!r.ok) return result('fail', `${def.name} endpoint answers HTTP ${r.status}.`, evidence, { status: r.status });
          if (def.rawJson) {
            let parsed;
            try { parsed = JSON.parse(body); } catch { return result('fail', `${def.name} endpoint answers HTTP ${r.status} but the body is not valid JSON.`, evidence, { status: r.status, invalidJson: true }); }
            const shape = def.rawShape?.(parsed);
            if (shape) return result('fail', `${def.name} endpoint answers, but ${shape}.`, evidence, { status: r.status, unexpectedFormat: true });
          }
          return result('pass', `${def.name} endpoint is reachable (HTTP ${r.status}).`, evidence, { status: r.status });
        } catch (error) {
          if (error?.name === 'TimeoutError') return result('fail', `${def.name} endpoint did not answer within 15 s (timeout).`, [error.name], { timeout: true });
          return result('fail', `${def.name} endpoint is unreachable.`, [error.cause?.code ?? error.name, error.message], { unreachable: true });
        }
      }
      try {
        const { items } = await ctx.createSource(source).search({ q: def.probe, limit: 5, offset: 0, signal: AbortSignal.timeout(20_000) });
        if (!items.length) return result('fail', `${def.name} returned no results for the probe "${def.probe}".`, [], { empty: true });
        const bad = items.map((item, i) => ({ i, problems: [...recordProblems(item, def.expectHost, def), ...(def.itemProblems?.(item) ?? [])] })).filter((b) => b.problems.length);
        const evidence = items.slice(0, 3).map((item) => `${item.title} | ${item.composer ?? '?'} | ${item.pageUrl}`);
        if (bad.length) return result('warn', `${def.name}: ${bad.length} of ${items.length} records are malformed or incomplete.`, [...bad.map((b) => `record ${b.i + 1}: ${b.problems.join(', ')}`), ...evidence], { malformed: bad.length });
        // Result quality: an HTTP 200 is not proof of correct results. A probe that matches only
        // non-musical documents (e.g. education reports with the subject "test scores") must
        // return nothing from a music-score search.
        if (def.noiseProbe) {
          const noise = await ctx.createSource(source).search({ q: def.noiseProbe, limit: 5, offset: 0, signal: AbortSignal.timeout(20_000) });
          if (noise.items.length) {
            return result('warn', `${def.name}: the search answered (HTTP 200) but returned ${noise.items.length} non-musical document(s) for the non-music probe "${def.noiseProbe}".`,
              [...noise.items.slice(0, 3).map((item) => `${item.title} | ${item.pageUrl}`), ...evidence], { nonMusical: noise.items.length });
          }
          evidence.push(`non-music probe "${def.noiseProbe}": 0 results (as expected)`);
        }
        // Broken links: one HEAD request for the first download link (headers only, nothing downloaded).
        const link = def.checkLinks ? items.find((item) => item.access?.status === 'pdf')?.access.url : null;
        if (link) {
          try {
            const head = await ctx.fetch(link, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(15_000), headers: { 'User-Agent': 'classical-sheet-music-finder-dev-assistant/0.1' } });
            const type = head.headers?.get?.('content-type') ?? '?';
            if (!head.ok || !/pdf/i.test(type)) return result('warn', `${def.name}: a "Download PDF" link is broken (HTTP ${head.status}, ${type}).`, [link, ...evidence], { brokenLink: true, status: head.status });
            evidence.push(`HEAD ${link}: HTTP ${head.status}, ${type}`);
          } catch (error) {
            return result('warn', `${def.name}: a "Download PDF" link could not be checked (${error.name}).`, [link, ...evidence], { brokenLink: true });
          }
        }
        return result('pass', `${def.name}: ${items.length} well-formed records for "${def.probe}".`, evidence, { records: items.length });
      } catch (error) {
        return result('fail', `${def.name} search failed: ${error.message.slice(0, 160)}`, [error.name], { error: error.name, auth: error.name === 'SourceAuthError', rateLimited: error.name === 'SourceBusyError' });
      }
    },
  },

  check_database_readonly: {
    description: 'Read-only database diagnostics: connectivity and migrations, or catalogue integrity.',
    args: { scope: { enum: ['connectivity', 'integrity'] } },
    async run({ scope }, ctx) {
      let db;
      try {
        db = await ctx.openDb();
      } catch (error) {
        return result('skipped', `No database configured: ${error.message.slice(0, 120)}`);
      }
      try {
        if (scope === 'connectivity') {
          const v = await db.query("SELECT current_setting('server_version') AS version");
          const applied = (await db.query('SELECT version, checksum FROM schema_migrations ORDER BY version')).rows;
          const files = await ctx.loadMigrations();
          const pending = files.filter((f) => !applied.some((a) => a.version === f.version)).map((f) => f.version);
          const changed = files.filter((f) => applied.some((a) => a.version === f.version && a.checksum !== f.checksum)).map((f) => f.version);
          const evidence = [`PostgreSQL ${v.rows[0].version}`, `applied: ${applied.map((a) => a.version).join(', ')}`];
          if (changed.length) return result('fail', `Applied migration(s) changed since they ran: ${changed.join(', ')}.`, evidence, { changed });
          if (pending.length) return result('warn', `Migrations not yet applied: ${pending.join(', ')}.`, evidence, { pending });
          return result('pass', 'Database reachable; all migrations applied.', evidence, { applied: applied.length });
        }
        const q = async (sql) => Number((await db.query(sql)).rows[0].n);
        const checks = {
          works: await q('SELECT count(*) AS n FROM works'),
          composers: await q('SELECT count(*) AS n FROM composers'),
          'works without a title': await q("SELECT count(*) AS n FROM works WHERE title IS NULL OR btrim(title) = ''"),
          'works with a non-https page URL': await q("SELECT count(*) AS n FROM works WHERE permlink IS NOT NULL AND permlink NOT LIKE 'https://%'"),
          'works whose composer is missing': await q('SELECT count(*) AS n FROM works w WHERE w.composer_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM composers c WHERE c.id = w.composer_id)'),
          'duplicate page URLs': await q('SELECT count(*) AS n FROM (SELECT page_url_key FROM works WHERE page_url_key IS NOT NULL GROUP BY page_url_key HAVING count(*) > 1) d'),
          'works without a composer': await q('SELECT count(*) AS n FROM works WHERE composer_id IS NULL'),
        };
        const evidence = Object.entries(checks).map(([k, v]) => `${k}: ${v}`);
        const broken = ['works without a title', 'works with a non-https page URL', 'works whose composer is missing', 'duplicate page URLs'].filter((k) => checks[k] > 0);
        if (broken.length) return result('fail', `Catalogue integrity problems: ${broken.join(', ')}.`, evidence, checks);
        if (checks['works without a composer'] > 0) return result('warn', `${checks['works without a composer']} work(s) have no composer (missing metadata).`, evidence, checks);
        return result('pass', `Catalogue integrity OK (${checks.works} works).`, evidence, checks);
      } catch (error) {
        return result('fail', `Database check failed: ${redact(error.message).slice(0, 160)}`, [error.code ?? error.name]);
      } finally {
        await db.end?.().catch?.(() => {});
      }
    },
  },
};

/** Runs one tool with validated arguments; tool errors become a result, never a crash. */
export async function callTool(name, args, ctx) {
  const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
  if (!tool) return result('fail', `Unknown tool "${name}".`);
  let valid;
  try {
    valid = validateArgs(tool.args, args);
  } catch (error) {
    return result('fail', `Invalid arguments for ${name}: ${error.message}`);
  }
  try {
    return await tool.run(valid, ctx);
  } catch (error) {
    return result('fail', `${name} crashed: ${redact(error.message).slice(0, 200)}`, [error.name]);
  }
}

export { ROOT };
