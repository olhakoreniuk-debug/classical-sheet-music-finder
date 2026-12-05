// The MCP server's database boundary: a dedicated, verified, SELECT-only role or no local
// catalogue at all. No database is needed: pg is faked, and the protocol tests start the
// real entry point without any reachable database.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  CATALOGUE_TABLES, PRIVILEGE_CHECK_SQL, assessPrivileges, createReadOnlyCatalogue, readMcpDatabaseConfig, readOnlyPool,
} from '../src/adapters/postgres/readOnlyAccess.js';
import { createScoreOperations } from '../src/core/scores/scoreOperations.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const NEON = (user, password = 'pw-0123456789') => `postgresql://${user}:${password}@ep-example-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=verify-full`;
const APP = { DATABASE_URL: NEON('neondb_owner', 'ownerSecret123'), DATABASE_DIRECT_URL: NEON('neondb_owner', 'ownerSecret123').replace('-pooler', ''), POSTGRES_USER: 'catalogue', POSTGRES_PASSWORD: 'localSecret' };
const READ_ONLY_ROW = {
  rolname: 'mcp_readonly', rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false,
  can_create_in_database: false, can_create_in_public: false, owns_objects: false, can_write_tables: false, can_use_sequences: false, unreadable_tables: null,
};

// ---------- 1. configuration: dedicated credentials only ----------

test('only MCP_DATABASE_URL is read; the application\'s credentials are never used', () => {
  const none = readMcpDatabaseConfig({ ...APP });
  assert.equal(none.config, null);
  assert.match(none.reason, /MCP_DATABASE_URL is not set .*never used/);
  assert.equal(readMcpDatabaseConfig({}).config, null);
  const ok = readMcpDatabaseConfig({ ...APP, MCP_DATABASE_URL: NEON('mcp_readonly') });
  assert.deepEqual([ok.config.connectionString, ok.role, ok.reason], [NEON('mcp_readonly'), 'mcp_readonly', null]);
});

test('an MCP_DATABASE_URL that reuses the application\'s connection or role is refused', () => {
  for (const [env, why] of [
    [{ ...APP, MCP_DATABASE_URL: APP.DATABASE_URL }, /application's connection string/],
    [{ ...APP, MCP_DATABASE_URL: NEON('neondb_owner', 'other') }, /application's role "neondb_owner"/],
    [{ DATABASE_DIRECT_URL: APP.DATABASE_DIRECT_URL, MCP_DATABASE_URL: NEON('neondb_owner', 'x') }, /role "neondb_owner"/],
    [{ POSTGRES_USER: 'catalogue', MCP_DATABASE_URL: 'postgresql://catalogue:x@localhost:5432/catalogue' }, /role "catalogue"/],
    [{ MCP_DATABASE_URL: 'postgresql://mcp_readonly:x@db.example.com/neondb' }, /sslmode=verify-full/],
    [{ MCP_DATABASE_URL: 'mysql://mcp:x@localhost/db' }, /postgres:\/\//],
  ]) {
    const result = readMcpDatabaseConfig(env);
    assert.equal(result.config, null);
    assert.match(result.reason, why);
    assert.ok(!/ownerSecret123|pw-0123456789|localSecret/.test(result.reason), 'no password in the reason');
  }
});

// ---------- 2. privilege verification ----------

test('privilege check: a SELECT-only role passes; every write capability is refused', () => {
  assert.deepEqual(assessPrivileges(READ_ONLY_ROW), { readOnly: true, problems: [] });
  const cases = {
    rolsuper: /superuser/, rolcreaterole: /create roles/, rolcreatedb: /create databases/, rolbypassrls: /row-level security/,
    can_create_in_database: /create schemas/, can_create_in_public: /schema public/, owns_objects: /owns database objects/,
    can_write_tables: /INSERT, UPDATE, DELETE or TRUNCATE/, can_use_sequences: /sequences/,
  };
  for (const [field, problem] of Object.entries(cases)) {
    const verdict = assessPrivileges({ ...READ_ONLY_ROW, [field]: true });
    assert.equal(verdict.readOnly, false, field);
    assert.match(verdict.problems.join(), problem);
  }
  assert.match(assessPrivileges({ ...READ_ONLY_ROW, unreadable_tables: ['works'] }).problems[0], /cannot SELECT from works/);
  // A Neon owner role (neondb_owner): CREATEROLE, CREATEDB, owns the tables.
  assert.equal(assessPrivileges({ ...READ_ONLY_ROW, rolcreaterole: true, rolcreatedb: true, owns_objects: true, can_write_tables: true, can_create_in_database: true }).problems.length, 5);
  assert.equal(assessPrivileges(undefined).readOnly, false);
  assert.deepEqual(CATALOGUE_TABLES, ['works', 'sources', 'composers']);
});

test('the privilege check itself is one read-only SELECT with no side effects', () => {
  const sql = PRIVILEGE_CHECK_SQL.trim();
  assert.match(sql, /^SELECT\b/);
  assert.ok(!sql.includes(';'), 'a single statement');
  // Privilege NAMES ('INSERT', 'CREATE') appear only as arguments of has_*_privilege; no write statement.
  assert.doesNotMatch(sql, /\b(CREATE\s+(ROLE|USER|TABLE|SCHEMA)|ALTER\s+\w|DROP\s+\w|GRANT\s+\w|REVOKE\s+\w|INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+\w+\s+SET|TRUNCATE\s+TABLE|SET\s+\w+\s*(=|TO))\b/i);
});

// ---------- 3. every statement in a READ ONLY transaction ----------

function fakePg() {
  const log = [];
  const client = { query: async (text) => { log.push(text.trim().split(/\s+/).slice(0, 4).join(' ')); if (/fail/.test(text)) throw new Error('boom'); return { rows: [] }; }, release: () => log.push('release') };
  return { log, pool: { connect: async () => client, end: async () => log.push('end') } };
}

test('readOnlyPool: query() and bare statements run in READ ONLY transactions; a writable BEGIN is refused', async () => {
  const { log, pool } = fakePg();
  const db = readOnlyPool(pool);
  await db.query('SELECT 1');
  assert.deepEqual(log.splice(0), ['BEGIN TRANSACTION READ ONLY', 'SELECT 1', 'COMMIT', 'release']);
  await assert.rejects(db.query('SELECT fail'));
  assert.deepEqual(log.splice(0), ['BEGIN TRANSACTION READ ONLY', 'SELECT fail', 'ROLLBACK', 'release']);

  const client = await db.connect();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); // as listWorks does
  await client.query('SELECT 2');
  await client.query('COMMIT');
  await client.query('SELECT 3'); // outside a transaction: wrapped
  client.release();
  assert.deepEqual(log.splice(0), ['BEGIN ISOLATION LEVEL REPEATABLE', 'SELECT 2', 'COMMIT', 'BEGIN TRANSACTION READ ONLY', 'SELECT 3', 'COMMIT', 'release']);
  for (const begin of ['BEGIN', 'BEGIN ISOLATION LEVEL SERIALIZABLE', 'START TRANSACTION', 'begin read write']) {
    await assert.rejects((await db.connect()).query(begin), /Only READ ONLY transactions/, begin);
  }
});

// ---------- 4. verified lazily, once; refused roles disable the local catalogue ----------

function catalogue(row, { failFirst = false } = {}) {
  const queries = [];
  const logged = [];
  let attempt = 0;
  const poolFactory = () => ({
    connect: async () => ({
      query: async (text) => {
        queries.push(text.includes('pg_roles') ? 'PRIVILEGE_CHECK' : text.trim().split(/\s+/)[0]);
        if (text.includes('pg_roles')) { attempt += 1; if (failFirst && attempt === 1) throw new Error('connect ECONNREFUSED'); return { rows: [row] }; }
        return { rows: [] };
      },
      release: () => {},
    }),
    end: async () => {},
  });
  const made = createReadOnlyCatalogue({
    env: { ...APP, MCP_DATABASE_URL: NEON(row?.rolname ?? 'mcp_readonly') },
    logger: { error: (m) => logged.push(m) },
    poolFactory,
    makePorts: (db) => ({
      listLocalWorks: async () => { await db.query('SELECT works'); return { data: [], page: { offset: 0, total: 0 } }; },
      getLocalWork: async () => { await db.query('SELECT work'); return null; },
    }),
  });
  return { made, queries, logged };
}

test('a SELECT-only role is verified once, before the first query, never at startup', async () => {
  const { made, queries } = catalogue(READ_ONLY_ROW);
  assert.equal(made.hasCredentials, true);
  assert.equal(made.state().status, 'pending-verification', 'credentials present is not "available"');
  assert.deepEqual(queries, [], 'nothing runs when the server starts');
  await made.listLocalWorks({});
  await made.getLocalWork(1);
  assert.deepEqual(queries.filter((q) => q === 'PRIVILEGE_CHECK').length, 1);
  assert.deepEqual(queries.filter((q) => q !== 'BEGIN' && q !== 'COMMIT'), ['PRIVILEGE_CHECK', 'SELECT', 'SELECT']);
});

test('a role that can write is refused: no catalogue query runs, the reason is logged without secrets', async () => {
  const { made, queries, logged } = catalogue({ ...READ_ONLY_ROW, rolname: 'mcp_readonly', can_write_tables: true, owns_objects: true });
  await assert.rejects(made.listLocalWorks({}), (e) => e.name === 'SourceNotConfiguredError');
  await assert.rejects(made.getLocalWork(1), (e) => e.name === 'SourceNotConfiguredError');
  assert.deepEqual(queries.filter((q) => q !== 'BEGIN' && q !== 'COMMIT'), ['PRIVILEGE_CHECK'], 'verified once; no catalogue query');
  assert.match(logged[0], /role "mcp_readonly" refused: it owns database objects .*; has INSERT, UPDATE, DELETE or TRUNCATE/);
  assert.ok(!logged.join(' ').includes('pw-0123456789'));
});

test('a failed connection during verification is retried on the next call', async () => {
  const { made } = catalogue(READ_ONLY_ROW, { failFirst: true });
  await assert.rejects(made.listLocalWorks({}), /ECONNREFUSED/);
  assert.deepEqual(await made.listLocalWorks({}), { data: [], page: { offset: 0, total: 0 } });
});

test('with the role refused, the four external sources keep working and local is not-configured', async () => {
  const { made } = catalogue({ ...READ_ONLY_ROW, can_write_tables: true });
  const imslp = { code: 'imslp', name: 'IMSLP', search: async () => ({ items: [{ title: 'Le nozze di Figaro, K.492', composer: 'Mozart', pageUrl: 'https://imslp.org/wiki/F', files: [] }], hasMore: false }) };
  const ops = createScoreOperations({ externalSources: [imslp], listLocalWorks: made.listLocalWorks, getLocalWork: made.getLocalWork, logger: { error() {} } });
  const search = await ops.searchScores({ query: 'figaro' });
  assert.equal(search.sources.find((s) => s.source === 'local').status, 'not-configured');
  assert.deepEqual(search.rows.map((r) => r.source), ['imslp']);
  assert.equal((await ops.getScoreAccess({ ref: 'local:work:1' })).status, 'not_available');
});

// ---------- 5. static boundary ----------

test('the MCP code never touches the application\'s database configuration or write paths', async () => {
  const entry = await readFile(new URL('../scripts/serve-mcp.js', import.meta.url), 'utf8');
  const code = entry.replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /DATABASE_URL\b(?!.*MCP_)|POSTGRES_|resolveDbConfig|readDbConfig|createPool\(/, 'only readOnlyAccess opens the database');
  assert.match(code, /createReadOnlyCatalogue/);
  assert.doesNotMatch(code, /createPostgresWorkCommands|createWork|migrat|import(Catalog|Run)/, 'no write use case is wired');
  for (const file of ['server.js', 'tools.js', 'contracts.js', 'responses.js', 'errors.js', 'resources.js', 'prompts.js']) {
    assert.doesNotMatch(await readFile(new URL(`../src/adapters/mcp/${file}`, import.meta.url), 'utf8'), /postgres|\bpg\b/, file);
  }
});

// ---------- 6. through the real entry point (MCP protocol, no reachable database) ----------

async function session(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['scripts/serve-mcp.js'], cwd: ROOT, env: { ...process.env, MCP_DATABASE_URL: '', ...env }, stderr: 'pipe' });
  const stderr = [];
  transport.stderr?.on('data', (d) => stderr.push(String(d)));
  const client = new Client({ name: 'db-boundary-test', version: '1.0.0' });
  await client.connect(transport);
  return { client, stderr };
}

test('protocol: with only the application\'s credentials, the local catalogue is not configured', async () => {
  const { client, stderr } = await session({ ...APP });
  try {
    const sources = await client.callTool({ name: 'list_sources', arguments: {} });
    assert.equal(sources.structuredContent.rows.find((r) => r.code === 'local').configured, false);
    const search = await client.callTool({ name: 'search_scores', arguments: { query: 'Figaro', sources: ['local'] } });
    assert.equal(search.structuredContent.sources.find((s) => s.source === 'local').status, 'not-configured');
    assert.match(stderr.join(''), /Local catalogue not configured: MCP_DATABASE_URL is not set/);
    assert.ok(!stderr.join('').includes('ownerSecret123'));
  } finally { await client.close(); }
});

test('protocol: an MCP_DATABASE_URL reusing the owner role is refused before any connection', async () => {
  const { client, stderr } = await session({ ...APP, MCP_DATABASE_URL: NEON('neondb_owner', 'anotherSecret456') });
  try {
    const sources = await client.callTool({ name: 'list_sources', arguments: {} });
    assert.equal(sources.structuredContent.rows.find((r) => r.code === 'local').configured, false);
    assert.match(stderr.join(''), /uses the application's role "neondb_owner"; a dedicated SELECT-only role is required/);
    for (const secret of ['ownerSecret123', 'anotherSecret456']) assert.ok(!JSON.stringify(sources).includes(secret) && !stderr.join('').includes(secret), secret);
  } finally { await client.close(); }
});

// ---------- 7. truthful status: never "configured" merely because MCP_DATABASE_URL is set ----------

test('state: credentials present is "pending-verification"; then available, refused or unreachable', async () => {
  const fine = catalogue(READ_ONLY_ROW).made;
  assert.equal(fine.state().status, 'pending-verification');
  assert.deepEqual(await fine.verify(), { status: 'available', reason: null });
  const bad = catalogue({ ...READ_ONLY_ROW, can_write_tables: true }).made;
  const refused = await bad.verify();
  assert.equal(refused.status, 'refused');
  assert.match(refused.reason, /failed the read-only check \(it has INSERT, UPDATE, DELETE or TRUNCATE on a table\)/);
  assert.ok(!refused.reason.includes('pw-0123456789'));
  const flaky = catalogue(READ_ONLY_ROW, { failFirst: true }).made;
  assert.equal((await flaky.verify()).status, 'unreachable');
  assert.equal((await flaky.verify()).status, 'available', 'retried, then verified');
  assert.equal(readMcpDatabaseConfig({}).config, null);
});

test('list_sources and check_source_health report the local catalogue from the verification, not from the URL', async () => {
  const imslp = { code: 'imslp', name: 'IMSLP', search: async () => ({ items: [{ title: 'Erlkönig, D.328', composer: 'Schubert', pageUrl: 'https://imslp.org/wiki/E', files: [] }], hasMore: false }) };
  for (const [row, status, configured, health] of [
    [READ_ONLY_ROW, 'available', true, 'healthy'],
    [{ ...READ_ONLY_ROW, owns_objects: true }, 'refused', false, 'not-configured'],
  ]) {
    const { made } = catalogue(row);
    const ops = createScoreOperations({ externalSources: [imslp], listLocalWorks: made.listLocalWorks, getLocalWork: made.getLocalWork, localStatus: made, logger: { error() {} } });
    const local = (await ops.listSources()).rows.find((r) => r.code === 'local');
    assert.deepEqual([local.status, local.configured], [status, configured], status);
    const probe = (await ops.checkSourceHealth({ sources: ['local'] })).rows[0];
    assert.equal(probe.health, health);
    if (status === 'refused') {
      assert.match(local.statusReason, /owns database objects/);
      assert.match(probe.note, /failed the read-only check/);
    }
  }
});

for (const [mode, status, health] of [['readonly', 'available', 'healthy'], ['refused', 'refused', 'not-configured'], ['unreachable', 'unreachable', 'unavailable']]) {
  test(`protocol: local role "${mode}" is reported as ${status} by list_sources, scores://sources and check_source_health`, async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: ['test/fixtures/mcp-test-server.mjs'], cwd: ROOT, env: { ...process.env, MCP_TEST_LOCAL_ROLE: mode }, stderr: 'pipe' });
    const stderr = [];
    transport.stderr?.on('data', (d) => stderr.push(String(d)));
    const client = new Client({ name: 'db-status-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      const sources = await client.callTool({ name: 'list_sources', arguments: {} });
      const local = sources.structuredContent.rows.find((r) => r.code === 'local');
      assert.deepEqual([local.status, local.configured], [status, status === 'available']);
      if (status !== 'available') assert.ok(sources.content[0].text.includes(`local (This catalogue, local, ${status})`), sources.content[0].text);
      const resource = JSON.parse((await client.readResource({ uri: 'scores://sources' })).contents[0].text);
      assert.equal(resource.rows.find((r) => r.code === 'local').status, status);
      const search = await client.callTool({ name: 'search_scores', arguments: { query: 'figaro', sources: ['local'] } });
      assert.equal(search.structuredContent.rows.length, status === 'available' ? 1 : 0, 'no local rows unless verified');
      const probe = (await client.callTool({ name: 'check_source_health', arguments: { sources: ['local'] } })).structuredContent.rows[0];
      assert.equal(probe.health, health);
      assert.ok(!JSON.stringify([sources, resource, probe]).includes('test-only-password') && !stderr.join('').includes('test-only-password'), 'no password anywhere');
    } finally {
      await client.close();
    }
  });
}
