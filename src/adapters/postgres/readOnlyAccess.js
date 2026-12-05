// Read-only database access for the MCP server (defence in depth). Three layers:
//
//  1. Dedicated credentials only: MCP_DATABASE_URL, a SELECT-only role. The application's
//     DATABASE_URL / DATABASE_DIRECT_URL / POSTGRES_* are never used, and an MCP_DATABASE_URL
//     that reuses their role (or is identical) is refused.
//  2. Verified before first use: one read-only catalogue query checks that the role cannot write
//     (no superuser/CREATEROLE/CREATEDB/BYPASSRLS, owns nothing, no INSERT/UPDATE/DELETE/TRUNCATE
//     on any table, no sequence use, no CREATE on the database or schema public) and can read the
//     catalogue tables. Otherwise the local catalogue is refused as not configured.
//  3. Every statement runs inside a READ ONLY transaction, so PostgreSQL itself rejects writes
//     even if a role were granted too much.
//
// Nothing here creates roles, changes grants, runs migrations or alters settings.

import { createPool, parseDatabaseUrl } from './db.js';

/** Tables the catalogue queries read (works joined with sources and composers). */
export const CATALOGUE_TABLES = ['works', 'sources', 'composers'];

const userOf = (connectionString) => {
  try { return decodeURIComponent(new URL(connectionString).username) || null; } catch { return null; }
};

/**
 * The MCP's database configuration, or null with the reason. Reads ONLY MCP_DATABASE_URL.
 * @returns {{ config: { connectionString: string } | null, role: string | null, reason: string | null }}
 */
export function readMcpDatabaseConfig(env = process.env) {
  const value = env.MCP_DATABASE_URL?.trim();
  if (!value) return { config: null, role: null, reason: 'MCP_DATABASE_URL is not set (the application\'s database credentials are never used by the MCP server).' };
  let config;
  try {
    config = parseDatabaseUrl('MCP_DATABASE_URL', value);
  } catch (error) {
    return { config: null, role: null, reason: error.message };
  }
  const role = userOf(value);
  const appUrls = [env.DATABASE_URL, env.DATABASE_DIRECT_URL].map((u) => u?.trim()).filter(Boolean);
  const appRoles = new Set([...appUrls.map(userOf), env.POSTGRES_USER?.trim()].filter(Boolean));
  if (appUrls.includes(value)) return { config: null, role, reason: 'MCP_DATABASE_URL is the application\'s connection string; a dedicated SELECT-only role is required.' };
  if (appRoles.has(role)) return { config: null, role, reason: `MCP_DATABASE_URL uses the application's role "${role}"; a dedicated SELECT-only role is required.` };
  return { config, role, reason: null };
}

/** Read-only catalogue query: what the connected role is allowed to do (run inside a READ ONLY transaction). */
export const PRIVILEGE_CHECK_SQL = `
  SELECT r.rolname, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolbypassrls,
         has_database_privilege(current_user, current_database(), 'CREATE') AS can_create_in_database,
         has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_in_public,
         EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
                   AND pg_has_role(current_user, c.relowner, 'USAGE')) AS owns_objects,
         EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
                   AND (has_table_privilege(current_user, c.oid, 'INSERT') OR has_table_privilege(current_user, c.oid, 'UPDATE')
                     OR has_table_privilege(current_user, c.oid, 'DELETE') OR has_table_privilege(current_user, c.oid, 'TRUNCATE'))) AS can_write_tables,
         EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND c.relkind = 'S'
                   AND (has_sequence_privilege(current_user, c.oid, 'USAGE') OR has_sequence_privilege(current_user, c.oid, 'UPDATE'))) AS can_use_sequences,
         (SELECT array_agg(t) FROM unnest($1::text[]) AS t
          WHERE to_regclass('public.' || t) IS NULL OR NOT has_table_privilege(current_user, ('public.' || t)::regclass, 'SELECT')) AS unreadable_tables
  FROM pg_roles r WHERE r.rolname = current_user`;

/** Turns the privilege row into a verdict. Pure, for tests. */
export function assessPrivileges(row) {
  if (!row) return { readOnly: false, problems: ['the connected role could not be inspected'] };
  const problems = [];
  if (row.rolsuper) problems.push('is a superuser');
  if (row.rolcreaterole) problems.push('can create roles');
  if (row.rolcreatedb) problems.push('can create databases');
  if (row.rolbypassrls) problems.push('bypasses row-level security');
  if (row.can_create_in_database) problems.push('can create schemas in the database');
  if (row.can_create_in_public) problems.push('can create objects in schema public');
  if (row.owns_objects) problems.push('owns database objects (an owner can always write them)');
  if (row.can_write_tables) problems.push('has INSERT, UPDATE, DELETE or TRUNCATE on a table');
  if (row.can_use_sequences) problems.push('can use or update sequences');
  if (row.unreadable_tables?.length) problems.push(`cannot SELECT from ${row.unreadable_tables.join(', ')}`);
  return { readOnly: problems.length === 0, problems };
}

/**
 * A pool facade where every statement runs inside a READ ONLY transaction:
 * query() wraps the statement; connect() returns a client that refuses a BEGIN without
 * READ ONLY and wraps any statement issued outside a transaction.
 */
export function readOnlyPool(pool) {
  const isBegin = (text) => /^\s*(BEGIN|START\s+TRANSACTION)\b/i.test(text);
  const isEnd = (text) => /^\s*(COMMIT|ROLLBACK|END)\b/i.test(text);
  async function inReadOnlyTransaction(client, text, params) {
    await client.query('BEGIN TRANSACTION READ ONLY');
    try {
      const result = await client.query(text, params);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }
  return {
    async query(text, params) {
      const client = await pool.connect();
      try { return await inReadOnlyTransaction(client, text, params); } finally { client.release(); }
    },
    async connect() {
      const client = await pool.connect();
      let inTransaction = false;
      return {
        async query(text, params) {
          if (isBegin(text)) {
            if (!/\bREAD\s+ONLY\b/i.test(text)) throw new Error('Only READ ONLY transactions are allowed on the MCP database connection.');
            inTransaction = true;
            return client.query(text, params);
          }
          if (isEnd(text)) { inTransaction = false; return client.query(text, params); }
          return inTransaction ? client.query(text, params) : inReadOnlyTransaction(client, text, params);
        },
        release: (...args) => client.release(...args),
      };
    },
    end: () => pool.end(),
  };
}

/**
 * Local catalogue for the MCP: the dedicated, verified, read-only connection, or null.
 * The role is verified lazily, once, before the first catalogue query (no work at startup).
 * `state()` reports the local catalogue truthfully, never "available" merely because
 * MCP_DATABASE_URL is set:
 *   not-configured        no acceptable MCP_DATABASE_URL (missing, invalid, or the application's credentials)
 *   pending-verification  configured, not checked yet (it is checked on first use, or by verify())
 *   available             the role was verified read-only
 *   refused               the role can write or cannot read the catalogue: the local catalogue stays off
 *   unreachable           the last check could not reach the database (retried on the next request)
 * `verify()` runs the one-time check if it has not succeeded yet and returns the state.
 * @param {{ env: object, logger: { error: Function }, poolFactory?: Function, makePorts: (db: object) => { listLocalWorks: Function, getLocalWork: Function } }} options
 */
export function createReadOnlyCatalogue({ env, logger, poolFactory = (config) => createPool(config, { max: 2 }), makePorts }) {
  const { config, role, reason } = readMcpDatabaseConfig(env);
  if (!config) {
    const state = { status: 'not-configured', reason };
    return { hasCredentials: false, reason, role, state: () => state, verify: async () => state, end: async () => {} };
  }
  const pool = poolFactory(config);
  const db = readOnlyPool(pool);
  const ports = makePorts(db);
  let verdict = null;
  let state = { status: 'pending-verification', reason: 'The dedicated read-only role is verified on the first local request.' };
  const notConfigured = (message) => Object.assign(new Error(message), { name: 'SourceNotConfiguredError' });

  async function check() {
    verdict ??= db.query(PRIVILEGE_CHECK_SQL, [CATALOGUE_TABLES]).then(
      ({ rows }) => assessPrivileges(rows[0]),
      (error) => { verdict = null; throw error; }, // a connection failure is retried on the next call
    );
    try {
      const result = await verdict;
      if (!result.readOnly && state.status !== 'refused') {
        logger.error(`MCP database role "${role}" refused: it ${result.problems.join('; ')}. The local catalogue stays disabled; see docs/MCP.md (read-only database role).`);
      }
      state = result.readOnly
        ? { status: 'available', reason: null }
        : { status: 'refused', reason: `The MCP database role "${role}" failed the read-only check (it ${result.problems.join('; ')}).` };
    } catch (error) {
      state = { status: 'unreachable', reason: 'The MCP database could not be reached; it is checked again on the next request.' };
      throw error;
    }
    return state;
  }
  async function verified() {
    if ((await check()).status !== 'available') throw notConfigured('The MCP database role is not read-only.');
  }
  return {
    hasCredentials: true, reason: null, role,
    state: () => state,
    verify: async () => { try { return await check(); } catch { return state; } },
    listLocalWorks: async (criteria) => { await verified(); return ports.listLocalWorks(criteria); },
    getLocalWork: async (id) => { await verified(); return ports.getLocalWork(id); },
    end: () => pool.end(),
  };
}
