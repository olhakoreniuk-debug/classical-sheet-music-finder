// Deterministic MCP server for the protocol tests: the REAL MCP adapter and score
// operations over a REAL stdio transport, with fake score sources (no network).
//   query "timeout"  -> IMSLP never answers (per-source deadline 150 ms)
//   query "busy"     -> IMSLP reports its rate limit
//   query "crash"    -> IMSLP throws an internal error carrying a fake secret
// MCP_TEST_CALLS_PER_MINUTE sets the per-process tool-call limit.

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createMcpServer } from '../../src/adapters/mcp/server.js';
import { createScoreOperations } from '../../src/core/scores/scoreOperations.js';
import { SourceBusyError } from '../../src/core/search/searchCatalogues.js';
import { createReadOnlyCatalogue } from '../../src/adapters/postgres/readOnlyAccess.js';

const log = (m) => process.stderr.write(`[test-server] ${m}\n`);
const IMSLP_PAGE = 'https://imslp.org/wiki/Le_nozze_di_Figaro,_K.492_(Mozart,_Wolfgang_Amadeus)';

const imslp = {
  code: 'imslp', name: 'IMSLP',
  search: async ({ q, signal }) => {
    if (q === 'timeout') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    if (q === 'busy') throw new SourceBusyError('IMSLP rate limit');
    if (q === 'crash') throw new Error('database password=hunter2 at postgres://admin:hunter2@db/x');
    if (!/figaro|nozze/i.test(q)) return { items: [], hasMore: false };
    return {
      items: [{ title: 'Le nozze di Figaro, K.492', composer: 'Mozart, Wolfgang Amadeus', pageUrl: IMSLP_PAGE, licence: 'Varies per file; see the IMSLP page', attribution: 'IMSLP / Petrucci Music Library', files: [], filesListed: false }],
      hasMore: false,
    };
  },
};
const internetArchive = {
  code: 'internet-archive', name: 'Internet Archive',
  search: async ({ q }) => (/figaro|nozze/i.test(q) ? {
    items: [
      {
        title: 'Le nozze di figaro = Figaro\'s Hochzeit : komische Oper in vier Aufzugen', composer: null, creators: ['Mozart, Wolfgang Amadeus', 'Da Ponte, Lorenzo'],
        catalogueNumber: null, pageUrl: 'https://archive.org/details/B33881625', licence: 'Public Domain Mark (http://creativecommons.org/publicdomain/mark/1.0/)',
        attribution: 'Gaylord Music Library · Internet Archive', institution: 'Gaylord Music Library', documentType: 'Vocal score', date: '[1819]',
        edition: 'Leipzig : bey Breitkopf & Härtel · 1 vocal score (228 p.) ; 26 x 35 cm.', format: 'PDF (original upload)',
        access: { status: 'pdf', label: 'Download PDF', url: 'https://archive.org/download/B33881625/b33881625.pdf' },
        files: [{ format: 'pdf', kind: 'pdf', url: 'https://archive.org/download/B33881625/b33881625.pdf' }], filesListed: true,
      },
      {
        title: 'Le nozze di Figaro = The marriage of Figaro', composer: 'Mozart, Wolfgang Amadeus', creators: ['Mozart, Wolfgang Amadeus'],
        pageUrl: 'https://archive.org/details/lenozzedifigarom0000moza', licence: null, attribution: 'Internet Archive', documentType: 'Vocal score',
        access: { status: 'record', label: 'View archival record', url: 'https://archive.org/details/lenozzedifigarom0000moza' }, files: [], filesListed: true,
      },
    ],
    hasMore: false,
  } : { items: [], hasMore: false }),
};
const lieder = { code: 'openscore-lieder', name: 'OpenScore Lieder', search: async () => ({ items: [], hasMore: false }) };
const europeana = { code: 'europeana', name: 'Europeana', search: async () => { throw Object.assign(new Error('no key'), { name: 'SourceNotConfiguredError' }); } };

const workRecord = {
  source: 'imslp', title: 'Le nozze di Figaro, K.492', alternativeTitles: ['The Marriage of Figaro'], composer: 'Mozart, Wolfgang Amadeus', attributionNote: null,
  catalogueNumber: 'K.492', genres: ['opera'], instruments: [], instrumentation: 'voices, mixed chorus, orchestra', period: 'classical', language: 'Italian',
  key: null, firstPerformance: '1786-05-01, Vienna', compositionDate: '1786', contributors: [{ name: 'Lorenzo Da Ponte', role: 'librettist' }], structure: '4 acts',
  parts: [{ title: 'Overture', kind: 'overture', character: null, location: null, verified: true, evidence: [] }],
  versions: [
    { kind: 'recording', label: 'Complete recording', part: null, contributors: [], files: [], keyNote: null, publisher: null, copyright: null, notes: null },
    { kind: 'vocal-score', label: 'Vocal score (Breitkopf & Härtel)', part: null, contributors: [{ name: 'Gustav Rösler', role: 'arranger' }], files: [{ name: 'Figaro_VS.pdf', format: 'pdf', kind: 'pdf', url: null }], keyNote: null, publisher: 'Breitkopf & Härtel', copyright: 'Public Domain', notes: null },
    { kind: 'full-score', label: 'Full score', part: null, contributors: [], files: [], keyNote: null, publisher: 'Breitkopf & Härtel', copyright: 'Public Domain', notes: null },
  ],
  relatedWorks: [], pageUrl: IMSLP_PAGE, evidence: [],
};

const listLocalWorks = async ({ q }) => ({ data: /figaro/i.test(q) ? [{ id: 7, title: 'Le nozze di Figaro, K.492', composer: { name: 'Mozart, Wolfgang Amadeus' }, catalogueNumber: 'K.492', pageUrl: IMSLP_PAGE }] : [], page: { offset: 0, total: /figaro/i.test(q) ? 1 : 0 } });
const getLocalWork = async (id) => (id === 7 ? { id: 7, title: 'Le nozze di Figaro, K.492', composer: { name: 'Mozart, Wolfgang Amadeus' }, catalogueNumber: 'K.492', pageUrl: IMSLP_PAGE } : Promise.reject(Object.assign(new Error(`There is no work with id ${id}.`), { name: 'WorkNotFoundError' })));

// MCP_TEST_LOCAL_ROLE=readonly|refused|unreachable: the local catalogue goes through the REAL
// read-only access layer (createReadOnlyCatalogue) with a fake database whose role is a
// verified SELECT-only role, a role that can write, or unreachable.
let local = { listLocalWorks, getLocalWork };
if (process.env.MCP_TEST_LOCAL_ROLE) {
  const mode = process.env.MCP_TEST_LOCAL_ROLE;
  const row = { rolname: 'mcp_readonly', rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false, can_create_in_database: false, can_create_in_public: false, owns_objects: false, can_write_tables: mode === 'refused', can_use_sequences: false, unreadable_tables: null };
  const catalogue = createReadOnlyCatalogue({
    env: { MCP_DATABASE_URL: 'postgresql://mcp_readonly:test-only-password@localhost:5432/catalogue' },
    logger: { error: log },
    poolFactory: () => ({
      connect: async () => {
        if (mode === 'unreachable') throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
        return { query: async (text) => ({ rows: text.includes('pg_roles') ? [row] : [] }), release() {} };
      },
      end: async () => {},
    }),
    makePorts: () => ({ listLocalWorks, getLocalWork }),
  });
  local = { listLocalWorks: catalogue.listLocalWorks, getLocalWork: catalogue.getLocalWork, localStatus: catalogue };
}

const operations = createScoreOperations({
  externalSources: [imslp, lieder, europeana, internetArchive],
  workDetails: { imslp: { getWork: async ({ pageUrl }) => (pageUrl === IMSLP_PAGE ? workRecord : null) } },
  ...local,
  configured: { europeana: false },
  logger: { error: log },
  timeoutMs: 150,
  limits: { callsPerMinute: Number(process.env.MCP_TEST_CALLS_PER_MINUTE ?? 100), healthCooldownMs: 60_000 },
});

const handle = serveStdio(() => createMcpServer(operations, { logger: { error: log } }), { onerror: (e) => log(`transport error: ${e.message}`) });
process.stdin.on('end', async () => { await handle.close().catch(() => {}); process.exit(0); });
log('ready');
