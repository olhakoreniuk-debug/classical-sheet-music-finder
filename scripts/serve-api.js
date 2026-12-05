// npm run api: starts the REST API (composition root, ADR-0004).
// Reads configuration, creates the PostgreSQL adapters, binds them to the core
// use cases and starts Express. Never prints credentials.
//
// Configuration (.env locally, platform variables in production):
//   API_HOST, API_PORT/PORT, API_WRITES_ENABLED, API_ALLOWED_ORIGINS,
//   TRUST_PROXY, FRONTEND_DIST_DIR   see src/web/apiConfig.js
//   DATABASE_URL (pooled) or POSTGRES_*   see src/adapters/postgres/db.js
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, OIDC_REDIRECT_URI
//                         Google sign-in (ADR-0008); all empty = sign-in off

import { generateToken, hashSecret } from '../src/adapters/crypto/secretHasher.js';
import { readGoogleConfig } from '../src/adapters/google/config.js';
import { createGoogleIdentityProvider } from '../src/adapters/google/googleIdentityProvider.js';
import { createPool, resolveDbConfig } from '../src/adapters/postgres/db.js';
import { createPostgresIdentityRepository } from '../src/adapters/postgres/identityRepository.js';
import {
  createPostgresSourceQueries,
  createPostgresWorkCommands,
  createPostgresWorkQueries,
} from '../src/adapters/postgres/catalogRepository.js';
import { createWork } from '../src/core/catalog/createWork.js';
import { getWork } from '../src/core/catalog/getWork.js';
import { listSources } from '../src/core/catalog/listSources.js';
import { listWorks } from '../src/core/catalog/listWorks.js';
import { searchCatalogues } from '../src/core/search/searchCatalogues.js';
import { createImslpGate, createImslpSearch } from '../src/adapters/imslp/imslpSearch.js';
import { createImslpWorkPages } from '../src/adapters/imslp/imslpWorkPage.js';
import { createMusicXmlAnalyzer } from '../src/adapters/musicxml/musicXmlFiles.js';
import { runGeorgioAgent } from '../src/core/georgio/agentLoop.js';
import { runConversationTurn } from '../src/core/georgio/conversation.js';
import { createChatModel, readChatModelConfig } from '../src/adapters/llm/chatModel.js';
import { createLiederCatalog } from '../src/adapters/openscore/liederCatalog.js';
import { createEuropeanaSearch } from '../src/adapters/europeana/europeanaSearch.js';
import { createInternetArchiveSearch } from '../src/adapters/internetArchive/internetArchiveSearch.js';
import { readApiConfig } from '../src/web/apiConfig.js';
import { loadContract } from '../src/web/contract.js';
import { createApp } from '../src/web/createApp.js';
import { createIdempotencyStore } from '../src/web/idempotency.js';

const config = readApiConfig(process.env);
const googleConfig = readGoogleConfig(process.env);
const pool = createPool(resolveDbConfig(process.env, 'pooled'), { max: 10 });
const ports = {
  workQueries: createPostgresWorkQueries(pool),
  workCommands: createPostgresWorkCommands(pool),
  sourceQueries: createPostgresSourceQueries(pool),
};
// Live external catalogues for discovery search (read-only; nothing is imported).
// One IMSLP crawl-delay gate for every IMSLP request of this process.
const imslpGate = createImslpGate();
const lieder = createLiederCatalog();
// Europeana: server-side key only (EUROPEANA_API_KEY); without it the source reports 'not-configured'.
const europeana = createEuropeanaSearch({ apiKey: process.env.EUROPEANA_API_KEY });
// Internet Archive: public APIs, no key.
const externalSources = [createImslpSearch({ gate: imslpGate }), lieder, europeana, createInternetArchiveSearch()];
// 007 Georgio (deterministic deep search; no AI model, nothing imported).
const georgioDeps = {
  listLocalWorks: (c) => listWorks(ports, c),
  externalSources,
  workDetails: { imslp: createImslpWorkPages({ gate: imslpGate }), 'openscore-lieder': lieder },
  musicXml: createMusicXmlAnalyzer(),
  logger: console,
};
// Free-tier language model for conversations (server-side key only; optional).
const chatModelConfig = readChatModelConfig(process.env);
const languageModel = createChatModel(chatModelConfig, { logger: console });
const app = createApp({
  useCases: {
    listWorks: (criteria) => listWorks(ports, criteria),
    getWork: (workId) => getWork(ports, workId),
    createWork: (input) => createWork(ports, input),
    listSources: () => listSources(ports),
    georgioSearch: (request) => runGeorgioAgent(georgioDeps, request),
    georgioChat: (body, options) => runConversationTurn(
      { ...georgioDeps, languageModel },
      { message: body.message, state: body.state, sources: body.sources },
      options,
    ),
    searchCatalogues: (criteria) => searchCatalogues(
      { listLocalWorks: (c) => listWorks(ports, c), externalSources, logger: console },
      criteria,
    ),
  },
  contract: await loadContract(new URL('../openapi.yaml', import.meta.url)),
  idempotency: createIdempotencyStore(),
  config,
  auth: {
    sessionDeps: { identityRepository: createPostgresIdentityRepository(pool), hashSecret, generateToken },
    identityProvider: googleConfig ? createGoogleIdentityProvider(googleConfig) : null,
  },
});

const server = app.listen(config.port, config.host, () => {
  console.log(
    `API listening on http://${config.host}:${config.port}/api/v1 (writes ${config.writesEnabled ? 'enabled' : 'disabled'}, `
      + `Google sign-in ${googleConfig ? 'enabled' : 'not configured'}, `
      + `Georgio language model ${languageModel.available ? chatModelConfig.model : 'not configured (built-in rules)'}, `
      + `Europeana ${europeana.configured ? 'configured' : 'not configured'})`,
  );
});

async function shutdown() {
  server.close();
  await pool.end();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
