// npm run mcp: Classical Sheet Music MCP server over stdio (composition root).
// Independent of the REST API process. Read-only. Does not need the Groq key.
//
// stdout carries MCP protocol messages ONLY: every diagnostic goes to stderr.
// No source is contacted at startup; work happens only when a client calls a tool.
//
// Configuration (optional; the project .env is loaded by this script itself):
//   MCP_DATABASE_URL    the local catalogue, through a DEDICATED SELECT-only role (docs/MCP.md).
//                       The application's DATABASE_URL / POSTGRES_* are never used. Without a
//                       verified read-only role, "local" is reported as not-configured.
//   EUROPEANA_API_KEY   Europeana (without it: not-configured)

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
import { createReadOnlyCatalogue } from '../src/adapters/postgres/readOnlyAccess.js';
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

// Local catalogue: only through MCP_DATABASE_URL's dedicated role, verified read-only before
// its first query; every statement runs in a READ ONLY transaction. The pool connects lazily.
const catalogue = createReadOnlyCatalogue({
  env: process.env,
  logger,
  makePorts: (db) => {
    const ports = { workQueries: createPostgresWorkQueries(db) };
    return { listLocalWorks: (criteria) => listWorks(ports, criteria), getLocalWork: (id) => getWork(ports, id) };
  },
});
if (!catalogue.hasCredentials) log(`Local catalogue not configured: ${catalogue.reason}`);
// localStatus lets list_sources and check_source_health report the role's real state (verified or not).
const local = catalogue.hasCredentials
  ? { listLocalWorks: catalogue.listLocalWorks, getLocalWork: catalogue.getLocalWork, localStatus: catalogue }
  : {};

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
log('ready on stdio (read-only; Europeana ' + (europeana.configured ? 'configured' : 'not configured') + ', local catalogue ' + (catalogue.hasCredentials ? `pending verification (role "${catalogue.role}" is checked read-only on first use)` : 'not configured') + ').');

let closing = false;
async function shutdown(reason) {
  if (closing) return;
  closing = true;
  log(`shutting down (${reason}).`);
  await handle.close().catch(() => {});
  await catalogue.end().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// The client closed our stdin: the transport has closed; release the database pool and exit.
process.stdin.on('end', () => shutdown('stdin closed'));
