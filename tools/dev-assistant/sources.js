// External music sources the Development Assistant can check. To add a new
// source (e.g. a third score catalogue), add one entry here: the agent, its
// policy and its report do not change.
//
//   code         the source code used by the app (SearchSourceCode)
//   probe        a query that should always return results
//   create()     builds the app's own adapter (ExternalCatalogSearch port)
//   rawUrl       a lightweight endpoint for the "raw" follow-up probe (HTTP status, content type)
//   expectHost   every result's pageUrl must be on this host
//   configured(env)  optional: false = not configured (a limitation, not an outage)
//   rawHeaders(env)  optional: headers for the raw probe (e.g. the API key header; never printed)
//   requireComposer  optional (default true): false if the source lists creators without roles
//   rawJson          optional: the raw probe must return valid JSON; rawShape(body) names an unexpected shape
//   itemProblems(item)  optional: source-specific record checks (e.g. access and link formats)
//   noiseProbe       optional: a query matching only non-musical documents; any result is a warning
//   checkLinks       optional: HEAD-check the first "Download PDF" link (headers only)

import { createImslpSearch } from '../../src/adapters/imslp/imslpSearch.js';
import { createLiederCatalog } from '../../src/adapters/openscore/liederCatalog.js';
import { EUROPEANA_SEARCH_URL, createEuropeanaSearch } from '../../src/adapters/europeana/europeanaSearch.js';
import { IA_SEARCH_URL, createInternetArchiveSearch } from '../../src/adapters/internetArchive/internetArchiveSearch.js';

export const SOURCE_CHECKS = {
  imslp: {
    code: 'imslp',
    name: 'IMSLP',
    probe: 'Erlkönig',
    create: () => createImslpSearch(),
    rawUrl: 'https://imslp.org/api.php?action=query&list=search&srsearch=Erlk%C3%B6nig&srnamespace=0&srlimit=1&srprop=&format=json',
    expectHost: 'imslp.org',
  },
  'openscore-lieder': {
    code: 'openscore-lieder',
    name: 'OpenScore Lieder',
    probe: 'Erlkönig',
    create: () => createLiederCatalog(),
    rawUrl: 'https://raw.githubusercontent.com/OpenScore/Lieder/main/data/composers.yaml',
    expectHost: 'github.com',
  },
  europeana: {
    code: 'europeana',
    name: 'Europeana',
    probe: 'Purcell Dido and Aeneas',
    create: (env = {}) => createEuropeanaSearch({ apiKey: env.EUROPEANA_API_KEY }),
    rawUrl: `${EUROPEANA_SEARCH_URL}?query=Purcell&rows=1`,
    rawHeaders: (env = {}) => ({ 'X-Api-Key': env.EUROPEANA_API_KEY ?? '' }),
    configured: (env = {}) => Boolean(env.EUROPEANA_API_KEY?.trim()),
    requireComposer: false,
    expectHost: 'www.europeana.eu',
  },
  'internet-archive': {
    code: 'internet-archive',
    name: 'Internet Archive',
    probe: 'Purcell Dido and Aeneas',
    create: () => createInternetArchiveSearch(),
    // Public API, no key (so no configured() check).
    rawUrl: `${IA_SEARCH_URL}?q=${encodeURIComponent('Purcell AND mediatype:texts')}&fl%5B%5D=identifier&rows=1&output=json`,
    rawJson: true,
    rawShape: (body) => (Array.isArray(body?.response?.docs) ? null : 'the search response has no response.docs list'),
    requireComposer: false,
    expectHost: 'archive.org',
    itemProblems: (item) => {
      const problems = [];
      const access = item?.access;
      if (!access) return ['missing access status'];
      if (access.status === 'pdf' && !/^https:\/\/archive\.org\/download\/[^/]+\/.+\.pdf$/i.test(access.url)) problems.push('PDF link not in the documented download form');
      if (access.status !== 'pdf' && (item.files ?? []).length) problems.push('files listed without a verified PDF');
      for (const file of item.files ?? []) if (file.format !== 'pdf') problems.push(`unexpected file format (${file.format})`);
      if (Array.isArray(item.matchedTerms) && !item.matchedTerms.length) problems.push('not related to the search (no query term in the record)');
      return problems;
    },
    checkLinks: true,
    // Regression (05/12/2026): education reports with the subject "Scores" were returned as scores.
    noiseProbe: 'academic achievement test scores',
  },
};

/** Problems in one search item (malformed records, missing metadata). Empty = fine. */
export function recordProblems(item, expectHost, { requireComposer = true } = {}) {
  const problems = [];
  if (typeof item?.title !== 'string' || !item.title.trim()) problems.push('missing title');
  if (requireComposer && !item?.composer) problems.push('missing composer');
  try {
    const url = new URL(item?.pageUrl);
    if (url.protocol !== 'https:') problems.push('page URL is not https');
    if (expectHost && url.hostname !== expectHost) problems.push(`page URL not on ${expectHost}`);
  } catch {
    problems.push('missing or invalid page URL');
  }
  for (const file of item?.files ?? []) {
    if (!/^https:\/\//.test(file?.url ?? '')) problems.push(`file link is not https (${file?.format ?? '?'})`);
  }
  return problems;
}
