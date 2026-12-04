// External music sources the Development Assistant can check. To add a new
// source (e.g. a third score catalogue), add one entry here: the agent, its
// policy and its report do not change.
//
//   code         the source code used by the app (SearchSourceCode)
//   probe        a query that should always return results
//   create()     builds the app's own adapter (ExternalCatalogSearch port)
//   rawUrl       a lightweight endpoint for the "raw" follow-up probe (HTTP status, content type)
//   expectHost   every result's pageUrl must be on this host

import { createImslpSearch } from '../../src/adapters/imslp/imslpSearch.js';
import { createLiederCatalog } from '../../src/adapters/openscore/liederCatalog.js';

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
};

/** Problems in one search item (malformed records, missing metadata). Empty = fine. */
export function recordProblems(item, expectHost) {
  const problems = [];
  if (typeof item?.title !== 'string' || !item.title.trim()) problems.push('missing title');
  if (!item?.composer) problems.push('missing composer');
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
