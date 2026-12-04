// Live IMSLP search (ExternalCatalogSearch port) through IMSLP's MediaWiki API:
//   https://imslp.org/api.php?action=query&list=search&srnamespace=0&...
// Verified 04/12/2026: returns work pages ("Title (Surname, Given)") with
// `query-continue` for paging; api.php is not disallowed by robots.txt.
// The worklist API used by the importer (imslpClient.js) has no search.
//
// Respect for IMSLP (robots.txt Crawl-delay: 2):
//   - at most one request every 2 s across all users of this process;
//   - a request that would have to wait too long is declined (SourceBusyError);
//   - identical searches are answered from a short in-memory cache;
//   - files are never fetched (robots.txt disallows /images/ and /wiki/File:),
//     results link to the work page, where IMSLP lists its files and licences.

import { SourceBusyError, extractCatalogueNumber } from '../../core/search/searchCatalogues.js';

const DEFAULTS = {
  apiUrl: 'https://imslp.org/api.php',
  wikiUrl: 'https://imslp.org/wiki/',
  minIntervalMs: 2_000,
  maxWaitMs: 2_500,
  patientWaitMs: 12_000,
  cacheTtlMs: 10 * 60_000,
  cacheSize: 200,
  userAgent: 'classical-sheet-music-finder/0.1 (+https://github.com/olhakoreniuk-debug/classical-sheet-music-finder)',
};

const ATTRIBUTION = 'IMSLP / Petrucci Music Library';
const LICENCE = 'Varies per file; see the IMSLP page';

/** "Erlkönig, D.328 (Schubert, Franz)" -> { title: 'Erlkönig, D.328', composer: 'Schubert, Franz' } */
export function parseWorkPageTitle(pageTitle) {
  const match = /^(.*\S)\s*\(([^()]+)\)\s*$/.exec(pageTitle);
  return match ? { title: match[1], composer: match[2] } : { title: pageTitle, composer: null };
}

/** MediaWiki page URL: spaces become underscores; reserved characters are %-encoded. */
export function wikiPageUrl(pageTitle, wikiUrl = DEFAULTS.wikiUrl) {
  const path = encodeURIComponent(pageTitle.replace(/ /g, '_'))
    .replace(/%2C/g, ',').replace(/%28/g, '(').replace(/%29/g, ')').replace(/%3A/g, ':').replace(/%2F/g, '/');
  return `${wikiUrl}${path}`;
}

/** `what`: 'title' (IMSLP's default) or 'text' (page contents). */
export function buildSearchUrl({ q, limit, offset, what = 'title' }, apiUrl = DEFAULTS.apiUrl) {
  const params = new URLSearchParams({
    action: 'query', list: 'search', srsearch: q, srnamespace: '0',
    srlimit: String(limit), sroffset: String(offset), srprop: '', format: 'json',
  });
  if (what === 'text') params.set('srwhat', 'text');
  return `${apiUrl}?${params}`;
}

/** Turns an api.php search response into port items. Throws on an unexpected body. */
export function parseSearchResponse(body, wikiUrl = DEFAULTS.wikiUrl) {
  const hits = body?.query?.search;
  if (!Array.isArray(hits)) throw new Error(typeof body === 'string' ? `IMSLP error: ${body.slice(0, 200)}` : 'Unexpected IMSLP search response');
  const items = hits
    .filter((hit) => hit?.ns === 0 && typeof hit.title === 'string')
    .map((hit) => {
      const { title, composer } = parseWorkPageTitle(hit.title);
      return {
        title,
        composer,
        catalogueNumber: extractCatalogueNumber(title),
        pageUrl: wikiPageUrl(hit.title, wikiUrl),
        licence: LICENCE,
        attribution: ATTRIBUTION,
        files: [],
        filesListed: false,
      };
    });
  return { items, hasMore: Boolean(body['query-continue']?.search ?? body.continue?.sroffset) };
}

/**
 * One crawl-delay gate per process, shared by every IMSLP adapter (search and
 * work pages): at most one request per `minIntervalMs`. `take(maxWaitMs)`
 * reserves the next slot, or throws SourceBusyError if it would wait longer.
 */
export function createImslpGate(options = {}) {
  const minIntervalMs = options.minIntervalMs ?? DEFAULTS.minIntervalMs;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let nextSlotAt = 0;
  return {
    now,
    async take(maxWaitMs) {
      const start = Math.max(now(), nextSlotAt);
      const waitMs = start - now();
      if (waitMs > maxWaitMs) throw new SourceBusyError();
      nextSlotAt = start + minIntervalMs;
      if (waitMs > 0) await sleep(waitMs);
    },
  };
}

/** A small time-limited cache with a size bound (oldest entry evicted first). */
export function createTtlCache(ttlMs, size, now) {
  const map = new Map();
  return {
    get(key) {
      const hit = map.get(key);
      return hit && hit.expiresAt > now() ? hit.value : undefined;
    },
    set(key, value) {
      map.set(key, { value, expiresAt: now() + ttlMs });
      if (map.size > size) map.delete(map.keys().next().value);
    },
  };
}

export function createImslpSearch(options = {}) {
  const config = { ...DEFAULTS, ...options };
  const fetchFn = options.fetchFn ?? fetch;
  const gate = options.gate ?? createImslpGate(options);
  const cache = createTtlCache(config.cacheTtlMs, config.cacheSize, gate.now);

  async function query({ q, limit, offset, signal, maxWaitMs, what }) {
    const key = `${what}|${q.toLowerCase()}|${limit}|${offset}`;
    const cached = cache.get(key);
    if (cached) return cached;
    await gate.take(maxWaitMs);
    const response = await fetchFn(buildSearchUrl({ q, limit, offset, what }, config.apiUrl), {
      signal, headers: { 'User-Agent': config.userAgent, Accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`IMSLP search returned HTTP ${response.status}`);
    const value = parseSearchResponse(JSON.parse(await response.text()), config.wikiUrl);
    cache.set(key, value);
    return value;
  }

  return {
    code: 'imslp',
    name: 'IMSLP',
    /**
     * Title search first. IMSLP's default search matches page TITLES only
     * (verified 04/12/2026: "sposa son disprezzata" finds nothing by title, but
     * with srwhat=text it finds the operas Merope and Bajazet, whose pages
     * contain the aria). So when the first page of title results is empty, the
     * page text is searched instead; those hits only say the words occur on the
     * page, so `matchedBy` is 'page-text' and paging stops there.
     * `patient` (deep search) allows a longer wait for the crawl-delay slot.
     */
    async search({ q, limit, offset, signal, patient = false }) {
      const maxWaitMs = patient ? config.patientWaitMs : config.maxWaitMs;
      const byTitle = await query({ q, limit, offset, signal, maxWaitMs, what: 'title' });
      if (byTitle.items.length > 0 || offset > 0) return { ...byTitle, matchedBy: 'title' };
      const byText = await query({ q, limit, offset, signal, maxWaitMs, what: 'text' });
      // Page text also matches lists and wishlists; work pages are "Title (Composer)".
      return { items: byText.items.filter((item) => item.composer), hasMore: false, matchedBy: 'page-text' };
    },
  };
}
