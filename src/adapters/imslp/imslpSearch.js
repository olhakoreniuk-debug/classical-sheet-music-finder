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
    .replace(/%2C/g, ',').replace(/%28/g, '(').replace(/%29/g, ')').replace(/%3A/g, ':');
  return `${wikiUrl}${path}`;
}

export function buildSearchUrl({ q, limit, offset }, apiUrl = DEFAULTS.apiUrl) {
  const params = new URLSearchParams({
    action: 'query', list: 'search', srsearch: q, srnamespace: '0',
    srlimit: String(limit), sroffset: String(offset), srprop: '', format: 'json',
  });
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

export function createImslpSearch(options = {}) {
  const config = { ...DEFAULTS, ...options };
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const cache = new Map();
  let nextSlotAt = 0;

  /** Reserves the next request slot, or declines if the wait would be too long. */
  async function takeSlot() {
    const start = Math.max(now(), nextSlotAt);
    const waitMs = start - now();
    if (waitMs > config.maxWaitMs) throw new SourceBusyError();
    nextSlotAt = start + config.minIntervalMs;
    if (waitMs > 0) await sleep(waitMs);
  }

  return {
    code: 'imslp',
    name: 'IMSLP',
    async search({ q, limit, offset, signal }) {
      const key = `${q.toLowerCase()}|${limit}|${offset}`;
      const cached = cache.get(key);
      if (cached && cached.expiresAt > now()) return cached.value;

      await takeSlot();
      const response = await fetchFn(buildSearchUrl({ q, limit, offset }, config.apiUrl), {
        signal, headers: { 'User-Agent': config.userAgent, Accept: 'application/json' },
      });
      if (!response.ok) throw new Error(`IMSLP search returned HTTP ${response.status}`);
      const value = parseSearchResponse(JSON.parse(await response.text()), config.wikiUrl);

      cache.set(key, { value, expiresAt: now() + config.cacheTtlMs });
      if (cache.size > config.cacheSize) cache.delete(cache.keys().next().value);
      return value;
    },
  };
}
