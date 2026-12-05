// Federated discovery search (searchCatalogues): the local catalogue plus live
// external catalogues, combined into one normalized, de-duplicated list.
//
// Discovery only: nothing is imported or stored. External catalogues are ports
// (ExternalCatalogSearch, see ports.js), so this use case is the stable entry
// point for the web API and for a future AI agent or MCP tool alike.

export const SEARCH_SOURCES = ['local', 'imslp', 'openscore-lieder', 'europeana', 'internet-archive'];
export const DEFAULT_SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 20;
export const MAX_SEARCH_PAGE = 50;
export const DEFAULT_SOURCE_TIMEOUT_MS = 6_000;

/** Thrown by an adapter that declines a request to respect the source's rate limit. */
export class SourceBusyError extends Error {
  constructor(message = 'The source is rate-limited; try again shortly.') {
    super(message);
    this.name = 'SourceBusyError';
  }
}

export class SearchCriteriaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SearchCriteriaError';
  }
}

// ---------- normalization ----------

/** Collapses whitespace; empty -> null. */
export function cleanText(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}

/** Lower case, no accents or punctuation, single spaces: for matching only. */
export function matchKey(value) {
  return (cleanText(value) ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[’'`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Composer key independent of name order ("Schubert, Franz" = "Franz Schubert"). */
export function composerKey(value) {
  return matchKey(value).split(' ').filter(Boolean).sort().join(' ');
}

/** Canonical form of a page URL for identity comparison (scheme, case, _ vs space, %-encoding). */
export function pageKey(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return `${parsed.hostname.replace(/^www\./, '')}${decodeURIComponent(parsed.pathname).replace(/_/g, ' ')}`.toLowerCase();
  } catch {
    return null;
  }
}

// Thematic catalogues identify one work per number for a composer (unlike opus
// numbers, which often cover a set), so they are safe for de-duplication.
const THEMATIC = String.raw`(?:D|BWV|K|KV|Hob|HWV|RV|WoO|S|TWV|MWV|L|WAB|Sz|BB|JW|FP)`;
const CATALOGUE_AT_END = new RegExp(String.raw`,\s*((?:${THEMATIC}\.?\s*[\w./-]+|Op\.\s*[\w./-]+(?:\s*No\.\s*\w+)?))(?:\s*\(Op\.[^)]*\))?\s*$`);

/** "Erlkönig, D.328 (Op.1)" -> "D.328"; "Winterreise, Op.89" -> "Op.89"; otherwise null. */
export function extractCatalogueNumber(title) {
  const match = CATALOGUE_AT_END.exec(cleanText(title) ?? '');
  return match ? match[1].replace(/\s+/g, ' ') : null;
}

/** Key for a thematic catalogue number ("D. 328" = "D.328"); null for opus numbers. */
export function thematicKey(catalogueNumber) {
  const text = cleanText(catalogueNumber);
  if (!text || !new RegExp(`^${THEMATIC}\\b`).test(text)) return null;
  return text.toLowerCase().replace(/[\s.]+/g, '');
}

/** Shapes a source item into a SearchResult (contract schema). */
export function normalizeResult(source, item) {
  return {
    source,
    title: cleanText(item.title) ?? '(untitled)',
    composer: cleanText(item.composer),
    catalogueNumber: cleanText(item.catalogueNumber) ?? extractCatalogueNumber(item.title),
    pageUrl: item.pageUrl ?? null,
    workId: source === 'local' ? item.workId ?? null : null,
    licence: cleanText(item.licence),
    attribution: cleanText(item.attribution),
    files: Array.isArray(item.files) ? item.files : [],
    filesListed: item.filesListed ?? Array.isArray(item.files),
    alsoAt: [],
    // Optional record details (sources that provide them, e.g. Europeana); absent otherwise.
    ...(Array.isArray(item.creators) && item.creators.length ? { creators: item.creators.slice(0, 4) } : {}),
    ...(item.institution ? { institution: cleanText(item.institution) } : {}),
    ...(item.documentType ? { documentType: cleanText(item.documentType) } : {}),
    ...(item.date ? { date: cleanText(item.date) } : {}),
    ...(item.edition ? { edition: cleanText(item.edition) } : {}),
    ...(item.format ? { format: cleanText(item.format) } : {}),
    ...(item.mirrorOf ? { mirrorOf: item.mirrorOf } : {}),
    ...(item.access ? { access: { status: item.access.status, label: item.access.label, url: item.access.url } } : {}),
  };
}

/**
 * Merges results that are reliably the same work:
 *  1. the same page URL (e.g. a local work imported from IMSLP and the live IMSLP hit),
 *     including a mirror's `mirrorOf` page (the Internet Archive's IMSLP mirror);
 *  2. the same normalized title AND composer (both present);
 *  3. the same composer AND thematic catalogue number (D.328, BWV 1007; not Op.).
 * Only results from different sources are merged. The first occurrence wins
 * (sources are combined in priority order: local, IMSLP, OpenScore Lieder);
 * later ones are recorded in `alsoAt`, and their files are added.
 */
export function deduplicate(results) {
  const kept = [];
  const byPage = new Map();
  const byWork = new Map();
  const byCatalogue = new Map();
  for (const result of results) {
    const page = pageKey(result.pageUrl);
    const composer = result.composer ? composerKey(result.composer) : null;
    const work = composer && matchKey(result.title) ? `${matchKey(result.title)}|${composer}` : null;
    const thematic = thematicKey(result.catalogueNumber);
    const catalogue = composer && thematic ? `${thematic}|${composer}` : null;
    // An aggregator's record of another source's page (e.g. Europeana's copy of an IMSLP record).
    const original = result.access && result.access.status !== 'record' ? pageKey(result.access.url) : null;
    // A mirror's copy of another source's page (e.g. the Internet Archive's IMSLP mirror).
    const mirrored = pageKey(result.mirrorOf);
    const existing = [byPage.get(page), byPage.get(original), byPage.get(mirrored), byWork.get(work), byCatalogue.get(catalogue)]
      // One partner per source: two pages of the same source stay separate results.
      .find((candidate) => candidate && candidate.source !== result.source
        && !candidate.alsoAt.some((other) => other.source === result.source));
    if (existing) {
      existing.alsoAt.push({ source: result.source, pageUrl: result.pageUrl, workId: result.workId });
      const known = new Set(existing.files.map((f) => f.url));
      existing.files.push(...result.files.filter((f) => !known.has(f.url)));
      if (existing.files.length) existing.filesListed = existing.filesListed || result.filesListed;
      if (page && !byPage.has(page)) byPage.set(page, existing);
      continue;
    }
    kept.push(result);
    if (page && !byPage.has(page)) byPage.set(page, result);
    if (work && !byWork.has(work)) byWork.set(work, result);
    if (catalogue && !byCatalogue.has(catalogue)) byCatalogue.set(catalogue, result);
  }
  return kept;
}

// ---------- criteria ----------

function readCriteria(criteria) {
  const q = cleanText(criteria.q);
  if (!q || q.length > 200) throw new SearchCriteriaError('q must be 1-200 characters.');
  const limit = criteria.limit ?? DEFAULT_SEARCH_LIMIT;
  const page = criteria.page ?? 1;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) throw new SearchCriteriaError(`limit must be 1-${MAX_SEARCH_LIMIT}.`);
  if (!Number.isInteger(page) || page < 1 || page > MAX_SEARCH_PAGE) throw new SearchCriteriaError(`page must be 1-${MAX_SEARCH_PAGE}.`);
  const requested = criteria.sources ?? SEARCH_SOURCES;
  const sources = SEARCH_SOURCES.filter((code) => requested.includes(code));
  if (sources.length === 0 || requested.some((code) => !SEARCH_SOURCES.includes(code))) {
    throw new SearchCriteriaError(`sources must be a subset of ${SEARCH_SOURCES.join(', ')}.`);
  }
  return { q, limit, page, offset: (page - 1) * limit, sources };
}

/** Runs fn(signal) with a deadline; rejects with a 'timeout' marker and aborts the signal. */
async function withDeadline(fn, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      // Reject first so the race reports a timeout, then cancel the source's request.
      reject(Object.assign(new Error('timeout'), { searchTimeout: true }));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([fn(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {{
 *   listLocalWorks: (criteria: object) => Promise<{ data: object[], page: { offset: number, total: number } }>,  the listWorks use case, bound
 *   externalSources: import('../ports.js').ExternalCatalogSearch[],
 *   logger?: { error: Function },
 *   timeoutMs?: number,
 * }} deps
 * @param {{ q: string, sources?: string[], limit?: number, page?: number }} criteria
 */
export async function searchCatalogues({ listLocalWorks, externalSources, logger = console, timeoutMs = DEFAULT_SOURCE_TIMEOUT_MS }, criteria) {
  const { q, limit, page, offset, sources } = readCriteria(criteria);
  const external = new Map(externalSources.map((adapter) => [adapter.code, adapter]));

  const searchers = {
    local: {
      name: 'This catalogue',
      run: async () => {
        const { data, page: info } = await listLocalWorks({ q, limit, offset, sort: 'title' });
        return {
          hasMore: info.offset + data.length < info.total,
          items: data.map((work) => ({
            workId: work.id,
            title: work.title,
            composer: work.composer?.name ?? null,
            catalogueNumber: work.catalogueNumber,
            pageUrl: work.pageUrl,
            licence: null,
            attribution: work.attribution ?? null,
            files: [],
            filesListed: false,
          })),
        };
      },
    },
  };
  for (const [code, adapter] of external) {
    searchers[code] = { name: adapter.name, run: (signal) => adapter.search({ q, limit, offset, signal }) };
  }

  const statuses = [];
  const perSource = await Promise.all(SEARCH_SOURCES.map(async (code) => {
    const searcher = searchers[code];
    if (!sources.includes(code) || !searcher) {
      statuses.push({ source: code, name: searcher?.name ?? code, status: 'skipped', returned: 0, hasMore: false });
      return [];
    }
    try {
      const { items, hasMore } = await withDeadline((signal) => searcher.run(signal), timeoutMs);
      const results = items.slice(0, limit).map((item) => normalizeResult(code, item));
      statuses.push({ source: code, name: searcher.name, status: 'ok', returned: results.length, hasMore: Boolean(hasMore) });
      return results;
    } catch (error) {
      const status = error?.searchTimeout ? 'timeout'
        : error instanceof SourceBusyError || error?.name === 'SourceBusyError' ? 'busy'
          : error?.name === 'SourceNotConfiguredError' ? 'not-configured' : 'unavailable';
      if (status === 'unavailable') logger.error(`Search source ${code} failed: ${error?.message ?? error}`);
      statuses.push({ source: code, name: searcher.name, status, returned: 0, hasMore: false });
      return [];
    }
  }));

  statuses.sort((a, b) => SEARCH_SOURCES.indexOf(a.source) - SEARCH_SOURCES.indexOf(b.source));
  return { query: q, page, limit, results: deduplicate(perSource.flat()), sources: statuses };
}
