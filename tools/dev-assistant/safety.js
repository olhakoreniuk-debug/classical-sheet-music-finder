// Safety layer of the Development Assistant.
//
// - Commands: only the fixed command lines below can run. Tools refer to them
//   by id; no argument from the user, a report or a model ever becomes part of a
//   command line. They run with `node` directly (no shell), with a timeout.
// - Database: only single SELECT/WITH statements, inside a READ ONLY transaction
//   that is always rolled back.
// - Arguments: every tool validates its arguments against a small schema.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FRONTEND = `${ROOT}frontend`;
const node = process.execPath;

/** The complete list of commands the assistant can run (read-only checks). */
export const COMMANDS = {
  'backend-tests': { cmd: node, args: ['--test', 'test/*.test.js'], cwd: ROOT, timeoutMs: 240_000 },
  'frontend-typecheck': { cmd: node, args: ['node_modules/typescript/bin/tsc', '--noEmit'], cwd: FRONTEND, timeoutMs: 180_000 },
  'frontend-lint': { cmd: node, args: ['node_modules/eslint/bin/eslint.js', '.'], cwd: FRONTEND, timeoutMs: 180_000 },
  'frontend-tests': { cmd: node, args: ['node_modules/vitest/vitest.mjs', 'run'], cwd: FRONTEND, timeoutMs: 240_000 },
  'frontend-types-sync': { cmd: node, args: ['scripts/check-api-types.mjs'], cwd: FRONTEND, timeoutMs: 120_000 },
  'git-status': { cmd: 'git', args: ['status', '--porcelain'], cwd: ROOT, timeoutMs: 20_000 },
  'git-changed-vs-main': { cmd: 'git', args: ['diff', '--name-only', 'origin/main...HEAD'], cwd: ROOT, timeoutMs: 20_000 },
};

export class UnsafeActionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsafeActionError';
  }
}

/** Runs an allow-listed command by id. Resolves { exitCode, stdout, stderr, timedOut, durationMs }. */
export function createRunner({ env = process.env } = {}) {
  return function run(commandId) {
    const spec = Object.hasOwn(COMMANDS, commandId) ? COMMANDS[commandId] : null;
    if (!spec) return Promise.reject(new UnsafeActionError(`Command "${commandId}" is not on the allow-list.`));
    const started = Date.now();
    return new Promise((resolve) => {
      const child = spawn(spec.cmd, spec.args, { cwd: spec.cwd, env: { ...env, FORCE_COLOR: '0', NO_COLOR: '1' }, shell: false, windowsHide: true });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, spec.timeoutMs);
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', (error) => { clearTimeout(timer); resolve({ exitCode: -1, stdout, stderr: `${stderr}${error.message}`, timedOut, durationMs: Date.now() - started }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ exitCode: code ?? -1, stdout, stderr, timedOut, durationMs: Date.now() - started }); });
    });
  };
}

const WRITE_WORDS = /\b(insert|update|delete|merge|drop|alter|truncate|create|grant|revoke|comment|vacuum|reindex|cluster|copy|call|do|lock|refresh|security|set\s+role)\b/i;

/** Throws unless sql is one plain read statement. */
export function assertReadOnlySql(sql) {
  const text = String(sql).trim().replace(/;\s*$/, '');
  if (!/^(select|with)\b/i.test(text)) throw new UnsafeActionError('Only SELECT/WITH queries are allowed.');
  if (text.includes(';')) throw new UnsafeActionError('Only a single statement is allowed.');
  if (WRITE_WORDS.test(text.replace(/'[^']*'/g, "''"))) throw new UnsafeActionError('The query contains a write or DDL keyword.');
  return text;
}

/** Read-only queries on one pooled connection: READ ONLY transaction, always rolled back. */
export function createReadOnlyDb(pool) {
  return {
    async query(sql, params = []) {
      const text = assertReadOnlySql(sql);
      const client = await pool.connect();
      try {
        await client.query('BEGIN TRANSACTION READ ONLY');
        return await client.query(text, params);
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    },
    end: () => pool.end(),
  };
}

/**
 * Validates tool arguments: { name: { enum?, type?, maxLength?, optional? } }.
 * Unknown arguments are rejected. Returns the validated arguments.
 */
export function validateArgs(schema, args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('Arguments must be an object.');
  for (const key of Object.keys(args)) if (!Object.hasOwn(schema, key)) throw new TypeError(`Unknown argument "${key}".`);
  const out = {};
  for (const [key, rule] of Object.entries(schema)) {
    const value = args[key];
    if (value === undefined) {
      if (!rule.optional) throw new TypeError(`Missing argument "${key}".`);
      continue;
    }
    if (rule.enum && !rule.enum.includes(value)) throw new TypeError(`"${key}" must be one of ${rule.enum.join(', ')}.`);
    if (rule.type && typeof value !== rule.type) throw new TypeError(`"${key}" must be a ${rule.type}.`);
    if (rule.maxLength && String(value).length > rule.maxLength) throw new TypeError(`"${key}" is too long.`);
    if (rule.pattern && !rule.pattern.test(String(value))) throw new TypeError(`"${key}" has an invalid format.`);
    out[key] = value;
  }
  return out;
}

/** Removes connection strings, keys and bearer tokens from text that goes into a report. */
export function redact(text) {
  return String(text ?? '')
    .replace(/postgres(ql)?:\/\/[^\s'"]+/gi, 'postgres://<redacted>')
    .replace(/\b(gsk|sk|npg|GOCSPX)[-_][A-Za-z0-9_-]{8,}/g, '<redacted-key>')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1<redacted>');
}
