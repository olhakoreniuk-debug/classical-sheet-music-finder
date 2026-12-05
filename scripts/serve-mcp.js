// npm run mcp: Classical Sheet Music MCP server over stdio (composition root).
// Independent of the REST API process. Read-only. Does not need the Groq key.
//
// stdout carries MCP protocol messages ONLY: every diagnostic goes to stderr.
// No source is contacted at startup; work happens only when a client calls a tool.
//
// Configuration (.env locally, optional):
// The project .env is loaded by this script itself (see below).
//   DATABASE_URL or POSTGRES_*   the local catalogue (without it: "local" is not-configured)
//   EUROPEANA_API_KEY            Europeana (without it: not-configured)

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createImslpGate, createImslpSearch } from '../src/adapters/imslp/imslpSearch.js';
import { createImslpWorkPages } from '../src/adapters/imslp/imslpWorkPage.js';
import { createLiederCatalog } from '../src/adapters/openscore/liederCatalog.js';
import { createEuropeanaSearch } from '../src/adapters/europeana/europeanaSearch.js';
import { createInternetArchiveSearch } from '../src/adapters/internetArchive/internetArchiveSearch.js';
import { createMcpServer } from '../src/adapters/mcp/server.js';
import { createScoreOperations } from '../src/core/scores/scoreOperations.js';
import { createPool, resolveDbConfig } from '../src/adapters/postgres/db.js';
import { createPostgresWorkQueries } from '../src/adapters/postgres/catalogRepository.js';
import { getWork } from '../src/core/catalog/getWork.js';
import { listWorks } from '../src/core/catalog/listWorks.js';

// The project's .env, found from this file's location, so the server works whatever the
// working directory its MCP client starts it in. Variables already set are not overridden.
const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const log = (message) => process.stderr.write(`[classical-sheet-music-mcp] ${message}\n`);
const logger = { error: log, info: log, warn: log };
// Nothing may write to stdout except the transport: route stray console output to stderr.
console.log = (...args) => log(args.join(' '));
console.info = console.log;

// Local catalogue only when a database is configured (the pool connects lazily, on first use).
let pool = null;
let local = {};
try {
  pool = createPool(resolveDbConfig(process.env, 'pooled'), { max: 2 });
  const ports = { workQueries: createPostgresWorkQueries(pool) };
  local = { listLocalWorks: (criteria) => listWorks(ports, criteria), getLocalWork: (id) => getWork(ports, id) };
} catch {
  log('No database configured: the local catalogue is reported as not-configured.');
}

const imslpGate = createImslpGate();
const lieder = createLiederCatalog();
const europeana = createEuropeanaSearch({ apiKey: process.env.EUROPEANA_API_KEY });

// One operations object for the whole process: its result-reference cache and rate limits
// are shared by every connection the factory serves.
const operations = createScoreOperations({
  ...local,
  externalSources: [createImslpSearch({ gate: imslpGate }), lieder, europeana, createInternetArchiveSearch()],
  workDetails: { imslp: createImslpWorkPages({ gate: imslpGate }), 'openscore-lieder': lieder },
  configured: { europeana: europeana.configured },
  logger,
});

const handle = serveStdio(() => createMcpServer(operations, { logger }), { onerror: (error) => log(`transport error: ${error.message}`) });
log('ready on stdio (read-only; Europeana ' + (europeana.configured ? 'configured' : 'not configured') + ', local catalogue ' + (pool ? 'configured' : 'not configured') + ').');

let closing = false;
async function shutdown(reason) {
  if (closing) return;
  closing = true;
  log(`shutting down (${reason}).`);
  await handle.close().catch(() => {});
  await pool?.end().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// The client closed our stdin: the transport has closed; release the database pool and exit.
process.stdin.on('end', () => shutdown('stdin closed'));
