// npm run agent:dev -- [--task diagnose|health|tests|contract|integrations]
//                      [--json report.json] [--max-steps N] [--api-url http://localhost:3000]
//                      [--demo type-mismatch|external-failure] [--allow-llm-call]
//   --allow-llm-call  lets the language-model check send two tiny requests (uses API quota)
//
// The Development Assistant: diagnoses this project with read-only tools in a
// bounded agent loop and prints each decision, its evidence and the
// recommended next steps. It never changes code, data, configuration or git.
// --demo runs a SIMULATED failure (fixtures), to show the loop's decisions
// without damaging the project.

import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import { createPool, resolveDbConfig } from '../../src/adapters/postgres/db.js';
import { loadMigrations } from '../../src/adapters/postgres/migrations.js';
import { loadContract } from '../../src/web/contract.js';
import { LIMITS, TASKS, runDevAssistant } from './agent.js';
import { probeRoutes } from './routes.js';
import { createReadOnlyDb, createRunner, redact, ROOT } from './safety.js';
import { SOURCE_CHECKS } from './sources.js';
import { DEMOS, demoContext } from './demo.js';

const ICON = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', skipped: 'SKIP', info: 'INFO' };

export function createContext(env = process.env) {
  const contractUrl = new URL('openapi.yaml', `file:///${ROOT.replace(/\\/g, '/')}`);
  return {
    run: createRunner({ env }),
    fetch: (url, init) => fetch(url, init),
    apiUrl: env.DEV_ASSISTANT_API_URL ?? `http://localhost:${env.API_PORT ?? 3000}`,
    loadContract: () => loadContract(contractUrl),
    readContractDocument: async () => parse(await readFile(contractUrl, 'utf8')),
    probeRoutes: () => probeRoutes(contractUrl),
    env,
    createSource: (code) => SOURCE_CHECKS[code].create(env),
    loadMigrations: () => loadMigrations(new URL('db/migrations/', `file:///${ROOT.replace(/\\/g, '/')}`)),
    openDb: async () => {
      const pool = createPool(resolveDbConfig(env, 'pooled'), { max: 1, connectionTimeoutMillis: 8000 });
      return createReadOnlyDb(pool);
    },
  };
}

function printStep(step) {
  const args = Object.keys(step.args).length ? ` ${JSON.stringify(step.args)}` : '';
  console.log(`\n${step.step}. ${step.tool}${args}`);
  console.log(`   why:    ${step.reason}`);
  console.log(`   result: ${ICON[step.result.status]}  ${step.result.summary}  (${(step.durationMs / 1000).toFixed(1)} s)`);
  for (const line of step.result.evidence.slice(0, 6)) console.log(`           · ${line}`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      task: { type: 'string', default: 'diagnose' },
      json: { type: 'string' },
      'max-steps': { type: 'string' },
      'api-url': { type: 'string' },
      demo: { type: 'string' },
      // Explicit authorization to spend language-model quota (two tiny requests).
      'allow-llm-call': { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (!TASKS.includes(values.task)) throw new Error(`--task must be one of ${TASKS.join(', ')}`);
  if (values.demo && !Object.hasOwn(DEMOS, values.demo)) throw new Error(`--demo must be one of ${Object.keys(DEMOS).join(', ')}`);
  const maxSteps = values['max-steps'] ? Number(values['max-steps']) : LIMITS.maxSteps;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 25) throw new Error('--max-steps must be 1-25');
  const env = { ...process.env, ...(values['api-url'] ? { DEV_ASSISTANT_API_URL: values['api-url'] } : {}) };
  if (values['api-url'] && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(values['api-url'])) throw new Error('--api-url must be a local http://localhost:PORT address');

  let ctx = { ...createContext(env), allowLlmCall: values['allow-llm-call'] };
  let task = values.task;
  if (values.demo) {
    ({ ctx, task } = demoContext(values.demo, ctx));
    console.log(`*** SIMULATED SCENARIO "${values.demo}": ${DEMOS[values.demo].description} ***`);
  }
  console.log(`Development Assistant · task: ${task} · max ${maxSteps} steps · read-only`);
  const report = await runDevAssistant(ctx, { task, limits: { maxSteps }, onStep: printStep });

  console.log(`\nStopped: ${report.stopReason} — ${report.stopNote}`);
  console.log(`Steps: ${report.totals.steps} · pass ${report.totals.pass} · fail ${report.totals.fail} · warn ${report.totals.warn} · skipped ${report.totals.skipped} · ${(report.durationMs / 1000).toFixed(1)} s`);
  if (report.recommendations.length) {
    console.log('\nRecommended next steps (nothing was changed):');
    for (const r of report.recommendations) console.log(`  - ${r.text}  [evidence: step ${r.basedOn.join(', ')}]`);
  }
  if (values.json) {
    await writeFile(values.json, `${redact(JSON.stringify({ ...report, simulated: values.demo ?? null }, null, 2))}\n`);
    console.log(`\nJSON report: ${values.json}`);
  }
  return report.stopReason === 'problem-identified' ? 1 : 0;
}

process.exitCode = await main().catch((error) => {
  console.error(`Development Assistant failed: ${redact(error.message)}`);
  return 2;
});
