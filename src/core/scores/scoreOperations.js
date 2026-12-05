// Score operations: the application layer behind the MCP server (and any other
// read-only client). They reuse the existing core: federated search
// (searchCatalogues: per-source deadlines, normalization, deduplication, access
// classification) and the work-detail ports (IMSLP work pages, OpenScore Lieder).
// Nothing here searches a catalogue itself, fetches a URL supplied by a caller,
// writes data or needs the language model.
//
// Result references (`ref`):
//   local:work:<id>   a local catalogue work; resolvable for as long as the work exists.
//   <source>:<n>      an external result seen by THIS process (bounded cache, oldest
//                     evicted first). Not valid after a restart or eviction: the
//                     operations then answer status "not_available"; search again.
// The same result (same source and page) keeps its ref while it is cached.

import {
  DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT, MAX_SEARCH_PAGE, SEARCH_SOURCES, searchCatalogues,
} from '../search/searchCatalogues.js';

export const RESULT_VERSION = 1;
export const SCORE_LIMITS = { maxQueryLength: 200, maxLimit: MAX_SEARCH_LIMIT, defaultLimit: DEFAULT_SEARCH_LIMIT, maxPage: MAX_SEARCH_PAGE, maxRefs: 500 };
export const ACCESS_STATUSES = ['pdf', 'digital-score', 'source-page', 'record'];
const DETAIL_SOURCES = ['imslp', 'openscore-lieder'];

/** What each access status means (the application's existing semantics). */
export const ACCESS_DESCRIPTIONS = {
  pdf: 'A PDF file the source lists for this item can be downloaded.',
  'digital-score': 'A digitised or digital score can be opened (page images or notation files), but no verified PDF download.',
  'source-page': "Only the source's own page: files and rights are shown there, or digital notation is not confirmed.",
  record: 'A catalogue or archival record only: no digital notation is offered online (or the scan is restricted, e.g. a lending library).',
};

/** The catalogues: facts about each source (no secrets; configuration is reported, never its value). */
export const SOURCE_CATALOGUE = [
  {
    code: 'local', name: 'This catalogue', kind: 'local', website: null,
    description: 'Works imported into this project\'s own PostgreSQL catalogue (from IMSLP metadata).',
    capabilities: ['search', 'details'],
    configuration: 'Needs MCP_DATABASE_URL: a dedicated SELECT-only role, verified read-only before first use. The application\'s database credentials are never used.',
    limitations: ['Metadata only: no score files are stored.', 'Contains only what has been imported.'],
  },
  {
    code: 'imslp', name: 'IMSLP', kind: 'external', website: 'https://imslp.org',
    description: 'Petrucci Music Library: public-domain and freely licensed scores, searched live.',
    capabilities: ['search', 'details', 'editions'],
    configuration: 'Public API, no key. Requests are spaced to respect IMSLP\'s crawl delay.',
    limitations: ['PDFs are listed on each IMSLP work page with a licence per file; search results do not list them, so access is "source-page".', 'Copyright status can differ by country.'],
  },
  {
    code: 'openscore-lieder', name: 'OpenScore Lieder', kind: 'external', website: 'https://github.com/OpenScore/Lieder',
    description: 'Transcribed nineteenth-century songs as editable notation (MusicXML, MuseScore), CC0.',
    capabilities: ['search', 'details', 'notation-files'],
    configuration: 'Public data on GitHub, no key.',
    limitations: ['Songs only.', 'Files are editable notation, not PDFs.'],
  },
  {
    code: 'europeana', name: 'Europeana', kind: 'external', website: 'https://www.europeana.eu',
    description: 'European libraries\' digitised and catalogued scores and music manuscripts.',
    capabilities: ['search', 'access-classification'],
    configuration: 'Needs EUROPEANA_API_KEY on the server; without it the source reports "not-configured".',
    limitations: ['Creators are listed without roles, so no composer is named.', 'Many items are records only or viewed at the holding institution.'],
  },
  {
    code: 'internet-archive', name: 'Internet Archive', kind: 'external', website: 'https://archive.org',
    description: 'Digitised university-library scores, IMSLP mirrors and uploads; recordings and books are filtered out.',
    capabilities: ['search', 'access-classification', 'pdf-verification'],
    configuration: 'Public APIs, no key.',
    limitations: ['Lending-library scans are records only (never downloads).', 'Anthology contents are not verified.', 'Ranking can change between requests.'],
  },
];

// One light probe per source for health checks: a query each source should always answer quickly.
// Internet Archive: a query with one known score, because each candidate costs a metadata request
// ("Purcell Dido and Aeneas" checks several and can exceed the per-source deadline; seen 05/12/2026).
const HEALTH_PROBES = { local: 'Mozart', imslp: 'Erlkönig', 'openscore-lieder': 'Erlkönig', europeana: 'Purcell Dido and Aeneas', 'internet-archive': 'Vivaldi Bajazet' };
const HEALTH_FROM_SEARCH = { ok: 'healthy', 'not-configured': 'not-configured', busy: 'rate-limited', timeout: 'timeout', unavailable: 'unavailable' };

/** Error with a stable code for callers (the MCP adapter maps it to a tool error). */
export class ScoreOperationError extends Error {
  constructor(code, message, retryable = false) {
    super(message);
    this.name = 'ScoreOperationError';
    this.code = code;
    this.retryable = retryable;
  }
}

/** Fixed-window limiter: at most `max` calls per `windowMs`. */
function createLimiter(max, windowMs, now) {
  const calls = [];
  return () => {
    const t = now();
    while (calls.length && t - calls[0] >= windowMs) calls.shift();
    if (calls.length >= max) throw new ScoreOperationError('RATE_LIMITED', `Too many requests: at most ${max} per ${Math.round(windowMs / 1000)} s. Try again shortly.`, true);
    calls.push(t);
  };
}

/** Access of a search result, using the application's semantics. */
export function accessOf(result) {
  const files = result.files ?? [];
  if (result.access && ACCESS_STATUSES.includes(result.access.status)) {
    return { status: result.access.status, label: result.access.label, url: result.access.url, basis: 'source metadata' };
  }
  // Sources without an access field (local, IMSLP, OpenScore Lieder): derived from the listed files only.
  const pdf = files.find((f) => f.kind === 'pdf' && f.url);
  if (pdf) return { status: 'pdf', label: 'Download PDF', url: pdf.url, basis: 'files listed by the source' };
  const notation = files.find((f) => f.kind === 'notation' && f.url);
  if (notation) return { status: 'digital-score', label: 'Open notation file', url: notation.url, basis: 'files listed by the source' };
  if (result.pageUrl) return { status: 'source-page', label: 'View at source', url: result.pageUrl, basis: result.filesListed ? 'no files listed by the source' : 'files are listed only on the source page' };
  return { status: 'record', label: 'View archival record', url: null, basis: 'no page or files known' };
}

/**
 * @param {{
 *   externalSources: object[], workDetails?: Record<string, { getWork: Function }>,
 *   listLocalWorks?: Function | null, getLocalWork?: Function | null,
 *   configured?: Record<string, boolean>, logger?: { error: Function },
 *   now?: () => number, timeoutMs?: number, limits?: { callsPerMinute?: number, healthCooldownMs?: number },
 * }} deps
 */
export function createScoreOperations(deps) {
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? { error() {} };
  const workDetails = deps.workDetails ?? {};
  const localAvailable = typeof deps.listLocalWorks === 'function';
  /**
   * The local catalogue's real state. deps.localStatus (the database adapter) knows whether its
   * role passed the read-only check; without it, a wired catalogue counts as available.
   * @param {boolean} check  run the adapter's one-time verification if it is still pending
   */
  async function localState(check) {
    if (!localAvailable) return { status: 'not-configured', reason: 'The local catalogue is not configured on this server.' };
    if (!deps.localStatus) return { status: 'available', reason: null };
    return check ? deps.localStatus.verify() : deps.localStatus.state();
  }
  const notConfigured = () => Object.assign(new Error('The local catalogue is not configured (no database).'), { name: 'SourceNotConfiguredError' });
  const listLocalWorks = localAvailable ? deps.listLocalWorks : async () => { throw notConfigured(); };
  const limit = createLimiter(deps.limits?.callsPerMinute ?? 30, 60_000, now);
  const healthCooldownMs = deps.limits?.healthCooldownMs ?? 60_000;
  let lastHealth = null;

  // ---- result references (bounded, per process) ----
  const byRef = new Map();
  const byKey = new Map();
  let counter = 0;
  function remember(result) {
    if (result.source === 'local' && Number.isInteger(result.workId)) return `local:work:${result.workId}`;
    const key = `${result.source}|${result.pageUrl ?? result.title}`;
    let ref = byKey.get(key);
    if (!ref) {
      counter += 1;
      ref = `${result.source}:${counter}`;
      byKey.set(key, ref);
    }
    byRef.delete(ref);
    byRef.set(ref, result); // most recent last
    while (byRef.size > SCORE_LIMITS.maxRefs) {
      const [oldest, old] = byRef.entries().next().value;
      byRef.delete(oldest);
      byKey.delete(`${old.source}|${old.pageUrl ?? old.title}`);
    }
    return ref;
  }
  const parseRef = (ref) => {
    const local = /^local:work:([1-9]\d{0,9})$/.exec(ref);
    if (local) return { kind: 'local', workId: Number(local[1]) };
    if (/^[a-z-]{2,20}:[1-9]\d{0,9}$/.test(ref)) return { kind: 'external' };
    throw new ScoreOperationError('INVALID_ARGUMENT', 'ref must look like "imslp:3" or "local:work:42" (as returned by search_scores).');
  };

  async function resolve(ref) {
    const parsed = parseRef(ref);
    if (parsed.kind === 'external') return byRef.get(ref) ?? null;
    if (!deps.getLocalWork) return null;
    try {
      const work = await deps.getLocalWork(parsed.workId);
      if (!work) return null;
      return {
        source: 'local', title: work.title, composer: work.composer?.name ?? null, catalogueNumber: work.catalogueNumber ?? null,
        pageUrl: work.pageUrl ?? null, workId: work.id, licence: null, attribution: work.attribution ?? null, files: [], filesListed: false, alsoAt: [],
      };
    } catch (error) {
      // Unknown work, or the local catalogue is disabled (e.g. its database role was refused).
      if (error?.name === 'WorkNotFoundError' || error?.name === 'SourceNotConfiguredError') return null;
      throw new ScoreOperationError('SOURCE_UNAVAILABLE', 'The local catalogue could not be read.', true);
    }
  }

  const unknownRef = (tool, ref) => ({
    result_version: RESULT_VERSION, tool, status: 'not_available', ref,
    headline: `No result "${ref}" is known to this server process. References from search_scores last until the server restarts or the reference is evicted; search again.`,
  });

  return {
    /** Federated search (the same core as the website's GET /search). */
    async searchScores({ query, sources, limit: pageSize, page }) {
      limit();
      const response = await searchCatalogues(
        { listLocalWorks, externalSources: deps.externalSources, logger, timeoutMs: deps.timeoutMs },
        { q: query, sources, limit: pageSize ?? SCORE_LIMITS.defaultLimit, page: page ?? 1 },
      );
      const rows = response.results.map((result) => ({ ref: remember(result), ...result, access: accessOf(result) }));
      return {
        result_version: RESULT_VERSION, tool: 'search_scores', status: 'ok',
        headline: rows.length ? `Found ${rows.length} result${rows.length === 1 ? '' : 's'} for "${response.query}".` : `No matching scores found for "${response.query}" in the selected sources.`,
        query: { query: response.query, sources: sources ?? SEARCH_SOURCES, limit: response.limit, page: response.page },
        rows,
        sources: response.sources,
      };
    },

    /** Work details from the source's work page, for a ref returned by search. */
    async getScoreDetails({ ref }) {
      const result = await resolve(ref);
      if (!result) return unknownRef('get_score_details', ref);
      const summary = { ref, source: result.source, title: result.title, composer: result.composer, catalogueNumber: result.catalogueNumber, pageUrl: result.pageUrl };
      const base = { result_version: RESULT_VERSION, tool: 'get_score_details', ref, result: summary };
      // The work page to read: the result's own, or that of a source it was merged with (alsoAt).
      // A local work imported from IMSLP keeps its IMSLP page. Only pages from our own results are used.
      const pageSource = (location) => (location.source === 'local' && /^https:\/\/imslp\.org\/wiki\//.test(location.pageUrl ?? '') ? 'imslp' : location.source);
      const page = [{ source: result.source, pageUrl: result.pageUrl }, ...(result.alsoAt ?? [])]
        .map((location) => ({ source: pageSource(location), pageUrl: location.pageUrl }))
        .find((location) => DETAIL_SOURCES.includes(location.source) && workDetails[location.source] && location.pageUrl);
      if (page) base.detailsFrom = { source: page.source, pageUrl: page.pageUrl };
      const adapter = page ? workDetails[page.source] : null;
      if (!adapter) {
        return {
          ...base, status: 'unsupported', details: null,
          headline: `${result.source} offers no work-page metadata here; the search result is all that is known (see get_score_access).`,
        };
      }
      limit();
      let record;
      try {
        // Only the page URL from our own search result is ever requested.
        record = await adapter.getWork({ pageUrl: page.pageUrl });
      } catch (error) {
        logger.error(`Score details for ${page.source} failed: ${error?.message ?? error}`);
        throw new ScoreOperationError(error?.searchTimeout || error?.name === 'TimeoutError' ? 'SOURCE_TIMEOUT' : 'SOURCE_UNAVAILABLE', `${page.source} did not return the work page.`, true);
      }
      if (!record) return { ...base, status: 'not_available', details: null, headline: `${page.source} has no work page for "${result.title}".` };
      // Score editions first (full score, vocal score, parts, arrangements ...); recordings, which
      // IMSLP lists on the same page, after them and counted separately.
      const isRecording = (v) => v.kind === 'recording' || v.kind === 'audio';
      const versions = [...record.versions.filter((v) => !isRecording(v)), ...record.versions.filter(isRecording)];
      const recordings = record.versions.length - record.versions.filter((v) => !isRecording(v)).length;
      return {
        ...base, status: 'ok',
        headline: `Details of "${record.title}" from ${page.source}: ${record.versions.length - recordings} score edition(s) or version(s), ${recordings} recording(s), ${record.parts.length} part(s).`,
        details: {
          title: record.title,
          alternativeTitles: record.alternativeTitles,
          composer: record.composer,
          attributionNote: record.attributionNote,
          catalogueNumber: record.catalogueNumber,
          genres: record.genres,
          instrumentation: record.instrumentation,
          period: record.period,
          language: record.language,
          key: record.key,
          compositionDate: record.compositionDate,
          firstPerformance: record.firstPerformance,
          structure: record.structure,
          contributors: record.contributors,
          parts: record.parts.slice(0, 40).map((p) => ({ title: p.title, kind: p.kind, character: p.character, location: p.location, verified: p.verified })),
          versions: versions.slice(0, 40).map((v) => ({
            kind: v.kind, label: v.label, part: v.part, contributors: v.contributors, publisher: v.publisher, copyright: v.copyright,
            files: v.files.filter((f) => f.url).slice(0, 10).map((f) => ({ name: f.name, format: f.format, kind: f.kind, url: f.url })),
          })),
          relatedWorks: record.relatedWorks.slice(0, 20).map((w) => ({ title: w.title, composer: w.composer, relation: w.relation })),
          pageUrl: record.pageUrl,
          unknown: ['composer', 'catalogueNumber', 'instrumentation', 'period', 'language', 'key', 'compositionDate', 'firstPerformance', 'structure']
            .filter((k) => record[k] == null),
          truncated: record.parts.length > 40 || record.versions.length > 40 || record.relatedWorks.length > 20,
        },
      };
    },

    /** How the score can be opened, from the result's own metadata (no request is made). */
    async getScoreAccess({ ref }) {
      const result = await resolve(ref);
      if (!result) return unknownRef('get_score_access', ref);
      const access = accessOf(result);
      const files = (result.files ?? []).filter((f) => f.url);
      const restrictions = [];
      if (access.status === 'record' && result.source === 'internet-archive') restrictions.push('Restricted scan (lending library): no download is offered.');
      if (result.source === 'imslp') restrictions.push('IMSLP lists a licence per file on the work page; copyright status can differ by country.');
      if (result.documentType && /contents not verified/i.test(result.documentType)) restrictions.push('A collection or anthology: whether it contains the requested work is not verified.');
      const limitations = [`Basis of the classification: ${access.basis}. This server does not download or open files.`];
      if (access.status === 'pdf') limitations.push('The PDF link comes from the source\'s metadata and was not opened.');
      return {
        result_version: RESULT_VERSION, tool: 'get_score_access', status: 'ok', ref,
        headline: `${result.title}: ${ACCESS_DESCRIPTIONS[access.status]}`,
        access: {
          status: access.status,
          label: access.label,
          description: ACCESS_DESCRIPTIONS[access.status],
          url: access.url,
          basis: access.basis,
          formats: [...new Set(files.map((f) => f.format))],
          files: files.slice(0, 10).map((f) => ({ format: f.format, kind: f.kind, url: f.url })),
          pdfOrigin: result.format ?? null,
          rights: result.licence ?? null,
          attribution: result.attribution ?? null,
          institution: result.institution ?? null,
          restrictions,
          limitations,
        },
        source: result.source,
        pageUrl: result.pageUrl,
      };
    },

    /**
     * The catalogues and whether each is usable here. The local catalogue is "available" only
     * when its database role has been verified read-only: an unverified role is checked now
     * (one read-only query, once per process while it succeeds), never assumed.
     */
    async listSources() {
      const local = await localState(true);
      const states = {
        local,
        europeana: deps.configured?.europeana ? { status: 'available', reason: null } : { status: 'not-configured', reason: 'EUROPEANA_API_KEY is not set on this server.' },
      };
      const rows = SOURCE_CATALOGUE.map((s) => {
        const state = states[s.code] ?? { status: 'available', reason: null };
        return { ...s, configured: state.status === 'available', status: state.status, statusReason: state.reason };
      });
      return {
        result_version: RESULT_VERSION, tool: 'list_sources', status: 'ok',
        headline: `${rows.length} sources: ${rows.filter((r) => r.configured).length} available here${local.status === 'available' ? '' : `; the local catalogue is ${local.status}`}.`,
        rows,
        accessStatuses: ACCESS_STATUSES.map((status) => ({ status, description: ACCESS_DESCRIPTIONS[status] })),
      };
    },

    /** One bounded probe search per source, at most once per cooldown (never at startup). */
    async checkSourceHealth({ sources } = {}) {
      const wanted = sources?.length ? sources : SEARCH_SOURCES;
      const key = [...wanted].sort().join(',');
      if (lastHealth && lastHealth.key === key && now() - lastHealth.at < healthCooldownMs) return { ...lastHealth.value, cached: true };
      limit();
      const rows = [];
      // Two sources at a time; each probe is one search with the core's per-source deadline.
      for (let i = 0; i < wanted.length; i += 2) {
        rows.push(...await Promise.all(wanted.slice(i, i + 2).map(async (code) => {
          const started = now();
          const response = await searchCatalogues(
            { listLocalWorks, externalSources: deps.externalSources, logger, timeoutMs: deps.timeoutMs },
            { q: HEALTH_PROBES[code], sources: [code], limit: 3, page: 1 },
          );
          const status = response.sources.find((s) => s.source === code);
          let health = HEALTH_FROM_SEARCH[status?.status] ?? 'unexpected-response';
          let note = null;
          if (health === 'healthy' && code !== 'local' && response.results.length === 0) { health = 'unexpected-response'; note = `no results for the probe "${HEALTH_PROBES[code]}"`; }
          if (health === 'healthy' && response.results.some((r) => !r.title || (r.pageUrl && !/^https:\/\//.test(r.pageUrl)))) { health = 'unexpected-response'; note = 'malformed records'; }
          // The local catalogue says why it is off: no credentials, a refused role, or unreachable.
          if (code === 'local' && health !== 'healthy') {
            const local = await localState(false);
            if (local.status === 'unreachable') health = 'unavailable';
            note = local.reason ?? note;
          }
          return { source: code, health, probe: HEALTH_PROBES[code], returned: response.results.length, durationMs: now() - started, note };
        })));
      }
      const unhealthy = rows.filter((r) => r.health !== 'healthy' && r.health !== 'not-configured');
      const value = {
        result_version: RESULT_VERSION, tool: 'check_source_health', status: 'ok', cached: false,
        headline: unhealthy.length ? `${unhealthy.length} of ${rows.length} sources need attention: ${unhealthy.map((r) => `${r.source} (${r.health})`).join(', ')}.` : `All ${rows.length} checked sources are healthy or not configured.`,
        rows,
      };
      lastHealth = { key, at: now(), value };
      return value;
    },
  };
}
