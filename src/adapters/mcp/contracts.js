// MCP request and response contracts (Zod v4, as the MCP SDK v2 expects). The
// input schemas are the request models; the output schemas describe the
// `structuredContent` of a successful call and are published in tools/list.
// Every output shares one envelope: result_version, tool, status, headline.

import * as z from 'zod';
import { ACCESS_STATUSES, SCORE_LIMITS } from '../../core/scores/scoreOperations.js';
import { SEARCH_SOURCES } from '../../core/search/searchCatalogues.js';

const sourceCode = z.enum(SEARCH_SOURCES);
const url = z.string();
const text = z.string().nullable();
const ref = z.string().min(3).max(40).regex(/^(local:work:[1-9]\d{0,9}|[a-z-]{2,20}:[1-9]\d{0,9})$/, 'a ref returned by search_scores, e.g. "imslp:3" or "local:work:42"')
  .describe('Result reference from search_scores (e.g. "imslp:3", "local:work:42").');

const envelope = (tool, status = z.literal('ok')) => ({
  result_version: z.literal(1),
  tool: z.literal(tool),
  status,
  headline: z.string(),
});

// ---------- inputs (request models) ----------

export const searchScoresInput = z.object({
  query: z.string().trim().min(1).max(SCORE_LIMITS.maxQueryLength)
    .describe('Search words, e.g. "Le nozze di Figaro Mozart" or "Winterreise Schubert". Title and composer work best.'),
  sources: z.array(sourceCode).min(1).max(SEARCH_SOURCES.length).optional()
    .describe(`Sources to search (default: all). One or more of ${SEARCH_SOURCES.join(', ')}.`),
  limit: z.number().int().min(1).max(SCORE_LIMITS.maxLimit).optional().describe(`Results per source per page (1-${SCORE_LIMITS.maxLimit}, default ${SCORE_LIMITS.defaultLimit}).`),
  page: z.number().int().min(1).max(SCORE_LIMITS.maxPage).optional().describe(`Page number (1-${SCORE_LIMITS.maxPage}, default 1).`),
}).strict();

export const refInput = z.object({ ref }).strict();

export const listSourcesInput = z.object({}).strict();

export const checkSourceHealthInput = z.object({
  sources: z.array(sourceCode).min(1).max(SEARCH_SOURCES.length).optional().describe('Sources to check (default: all). Each check is one probe search.'),
}).strict();

// ---------- outputs ----------

const accessShape = z.object({
  status: z.enum(ACCESS_STATUSES),
  label: z.string(),
  url: url.nullable(),
  basis: z.string().describe('Where the classification comes from: "source metadata" or the files the source lists.'),
});

const scoreFile = z.object({ format: z.string(), kind: z.string(), url });

const searchRow = z.object({
  ref: z.string(),
  source: sourceCode,
  title: z.string(),
  composer: text.describe('Only when the source states the composer; otherwise null (see creators).'),
  creators: z.array(z.string()).optional().describe('Names linked to the record WITHOUT roles: not necessarily composers.'),
  catalogueNumber: text,
  pageUrl: url.nullable(),
  workId: z.number().int().nullable(),
  institution: z.string().optional(),
  documentType: z.string().optional(),
  date: z.string().optional(),
  edition: z.string().optional(),
  format: z.string().optional(),
  mirrorOf: z.string().optional(),
  access: accessShape,
  files: z.array(scoreFile),
  filesListed: z.boolean(),
  licence: text,
  attribution: text,
  alsoAt: z.array(z.object({ source: sourceCode, pageUrl: url.nullable(), workId: z.number().int().nullable() })),
}).loose();

const sourceStatus = z.object({
  source: sourceCode, name: z.string(),
  status: z.enum(['ok', 'timeout', 'unavailable', 'busy', 'skipped', 'not-configured']),
  returned: z.number().int(), hasMore: z.boolean(),
});

export const searchScoresOutput = z.object({
  ...envelope('search_scores'),
  query: z.object({ query: z.string(), sources: z.array(sourceCode), limit: z.number().int(), page: z.number().int() }),
  rows: z.array(searchRow),
  sources: z.array(sourceStatus),
});

const resultSummary = z.object({ ref: z.string(), source: sourceCode, title: z.string(), composer: text, catalogueNumber: text, pageUrl: url.nullable() });
const contributor = z.object({ name: z.string(), role: z.string() });

export const scoreDetailsOutput = z.object({
  ...envelope('get_score_details', z.enum(['ok', 'not_available', 'unsupported'])),
  ref: z.string(),
  result: resultSummary.optional(),
  detailsFrom: z.object({ source: sourceCode, pageUrl: url }).optional().describe('The work page the details come from: the result\'s own, or that of a source it was merged with.'),
  details: z.object({
    title: z.string(),
    alternativeTitles: z.array(z.string()),
    composer: text,
    attributionNote: text,
    catalogueNumber: text,
    genres: z.array(z.string()),
    instrumentation: text,
    period: text,
    language: text,
    key: z.object({ label: z.string(), basis: z.string() }).nullable(),
    compositionDate: text,
    firstPerformance: text,
    structure: text,
    contributors: z.array(contributor),
    parts: z.array(z.object({ title: z.string(), kind: text, character: text, location: text, verified: z.boolean() })),
    versions: z.array(z.object({
      kind: z.string(), label: text, part: text, contributors: z.array(contributor), publisher: text, copyright: text,
      files: z.array(z.object({ name: z.string(), format: z.string(), kind: z.string(), url })),
    })),
    relatedWorks: z.array(z.object({ title: z.string(), composer: text, relation: z.string() })),
    pageUrl: url.nullable(),
    unknown: z.array(z.string()).describe('Fields the source does not state.'),
    truncated: z.boolean(),
  }).nullable().optional(),
});

export const scoreAccessOutput = z.object({
  ...envelope('get_score_access', z.enum(['ok', 'not_available'])),
  ref: z.string(),
  source: sourceCode.optional(),
  pageUrl: url.nullable().optional(),
  access: z.object({
    status: z.enum(ACCESS_STATUSES),
    label: z.string(),
    description: z.string(),
    url: url.nullable(),
    basis: z.string(),
    formats: z.array(z.string()),
    files: z.array(scoreFile),
    pdfOrigin: text.describe('"PDF (original upload)" or "PDF (derived by the archive)" when the source documents it.'),
    rights: text,
    attribution: text,
    institution: text,
    restrictions: z.array(z.string()),
    limitations: z.array(z.string()),
  }).optional(),
});

export const listSourcesOutput = z.object({
  ...envelope('list_sources'),
  rows: z.array(z.object({
    code: sourceCode, name: z.string(), kind: z.enum(['local', 'external']), website: url.nullable(), description: z.string(),
    capabilities: z.array(z.string()), configuration: z.string(), limitations: z.array(z.string()),
    configured: z.boolean().describe('true only when the source is usable here; for "local", only after its database role was verified read-only.'),
    status: z.enum(['available', 'not-configured', 'pending-verification', 'refused', 'unreachable'])
      .describe('available; not-configured (no credentials); refused (the local database role failed the read-only check); unreachable (the local database could not be reached; checked again next time).'),
    statusReason: z.string().nullable(),
  })),
  accessStatuses: z.array(z.object({ status: z.enum(ACCESS_STATUSES), description: z.string() })),
});

export const checkSourceHealthOutput = z.object({
  ...envelope('check_source_health'),
  cached: z.boolean().describe('true: the result of a check made within the last minute (checks are rate-limited).'),
  rows: z.array(z.object({
    source: sourceCode,
    health: z.enum(['healthy', 'not-configured', 'rate-limited', 'timeout', 'unavailable', 'unexpected-response']),
    probe: z.string(), returned: z.number().int(), durationMs: z.number(), note: text,
  })),
});

/** The structuredContent of a tool error (isError: true). */
export const toolErrorOutput = z.object({
  error: z.object({
    code: z.enum(['INVALID_ARGUMENT', 'RATE_LIMITED', 'SOURCE_TIMEOUT', 'SOURCE_UNAVAILABLE', 'INTERNAL_ERROR']),
    message: z.string(),
    retryable: z.boolean(),
  }),
});
