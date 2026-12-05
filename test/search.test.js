// Federated search: normalization, de-duplication, fan-out, failures and the
// HTTP endpoint. Offline: external sources are small fakes or fixtures.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createImslpSearch, parseSearchResponse, parseWorkPageTitle, wikiPageUrl, buildSearchUrl } from '../src/adapters/imslp/imslpSearch.js';
import { buildLiederIndex, createLiederCatalog, searchLiederIndex } from '../src/adapters/openscore/liederCatalog.js';
import {
  SourceBusyError, composerKey, deduplicate, extractCatalogueNumber, matchKey, normalizeResult, pageKey, searchCatalogues,
} from '../src/core/search/searchCatalogues.js';
import { loadContract } from '../src/web/contract.js';
import { createApp } from '../src/web/createApp.js';
import { createIdempotencyStore } from '../src/web/idempotency.js';

// ---------- fixtures (shapes verified against the live sources on 04/12/2026) ----------

const IMSLP_RESPONSE = {
  query: { search: [
    { ns: 0, title: 'Erlkönig, D.328 (Schubert, Franz)' },
    { ns: 0, title: 'Erlkönig (Reissiger, Carl Gottlieb)' },
    { ns: 14, title: 'Category:Schubert, Franz' },
  ] },
  'query-continue': { search: { sroffset: 3 } },
};

const LIEDER = {
  scores: {
    29062370: { path: 'Schubert,_Franz/_/Der_Erlkönig,_D.328', set_id: 1, lyricist: 'Johann Wolfgang von Goethe' },
    6050301: { path: 'Schröter,_Corona/25_Lieder/17_Der_Erlkönig', set_id: 2, number: 17 },
    111: { path: 'Schubert,_Franz/Winterreise,_D.911/01_Gute_Nacht', set_id: 3 },
  },
  sets: {
    1: { name: 'Other songs by Franz Schubert', composer_id: 10 },
    2: { name: '25 Lieder', composer_id: 20 },
    3: { name: 'Winterreise, D.911', composer_id: 10 },
  },
  composers: { 10: { name: 'Franz Schubert' }, 20: { name: 'Corona Schröter' } },
};

const localWork = (overrides = {}) => ({
  id: 7, title: 'Erlkönig, D.328', composer: { id: 1, name: 'Schubert, Franz' }, catalogueNumber: 'D.328',
  pageUrl: 'https://imslp.org/wiki/Erlk%C3%B6nig,_D.328_(Schubert,_Franz)', attribution: 'IMSLP', ...overrides,
});

// ---------- normalization ----------

test('matchKey and composerKey ignore case, accents, punctuation and name order', () => {
  assert.equal(matchKey('  Der  Erlkönig! '), 'der erlkonig');
  assert.equal(matchKey('Gefror’ne Thränen'), 'gefrorne thranen');
  assert.equal(composerKey('Schubert, Franz'), composerKey('Franz Schubert'));
});

test('extractCatalogueNumber finds thematic and opus numbers at the end of a title', () => {
  assert.equal(extractCatalogueNumber('Erlkönig, D.328'), 'D.328');
  assert.equal(extractCatalogueNumber('Erlkönig, D.328 (Op.1)'), 'D.328');
  assert.equal(extractCatalogueNumber('Erlkönig, WoO 131'), 'WoO 131');
  assert.equal(extractCatalogueNumber('Winterreise, Op.89'), 'Op.89');
  assert.equal(extractCatalogueNumber('Der Erlkönig'), null);
});

test('pageKey treats %-encoding, underscores and case as the same page', () => {
  assert.equal(
    pageKey('https://imslp.org/wiki/Erlk%C3%B6nig,_D.328_(Schubert,_Franz)'),
    pageKey('https://IMSLP.org/wiki/Erlkönig, D.328 (Schubert, Franz)'),
  );
  assert.equal(pageKey('not a url'), null);
});

test('normalizeResult fills every contract field and derives the catalogue number', () => {
  const result = normalizeResult('imslp', { title: ' Erlkönig,  D.328 ', composer: 'Schubert, Franz', pageUrl: 'https://imslp.org/wiki/X' });
  assert.deepEqual(Object.keys(result).sort(), ['alsoAt', 'attribution', 'catalogueNumber', 'composer', 'files', 'filesListed', 'licence', 'pageUrl', 'source', 'title', 'workId'].sort());
  assert.equal(result.title, 'Erlkönig, D.328');
  assert.equal(result.catalogueNumber, 'D.328');
  assert.equal(result.workId, null);
});

// ---------- de-duplication ----------

test('deduplicate merges the same page, the same title+composer, and the same thematic number', () => {
  const local = normalizeResult('local', { workId: 7, title: 'Erlkönig, D.328', composer: 'Schubert, Franz', pageUrl: localWork().pageUrl });
  const imslp = normalizeResult('imslp', { title: 'Erlkönig, D.328', composer: 'Schubert, Franz', pageUrl: 'https://imslp.org/wiki/Erlkönig,_D.328_(Schubert,_Franz)' });
  const lieder = normalizeResult('openscore-lieder', {
    title: 'Der Erlkönig, D.328', composer: 'Schubert, Franz', pageUrl: 'https://github.com/x',
    files: [{ format: 'mxl', kind: 'notation', url: 'https://raw.example/a.mxl' }],
  });
  const [merged, ...rest] = deduplicate([local, imslp, lieder]);
  assert.equal(rest.length, 0);
  assert.equal(merged.source, 'local');
  assert.deepEqual(merged.alsoAt.map((a) => a.source), ['imslp', 'openscore-lieder']);
  assert.equal(merged.files[0].format, 'mxl');
});

test('deduplicate keeps opus-only matches, different composers and same-source pages apart', () => {
  const results = [
    normalizeResult('imslp', { title: 'Lieder, Op.1', composer: 'Schubert, Franz', pageUrl: 'https://imslp.org/wiki/A' }),
    normalizeResult('openscore-lieder', { title: 'Something else, Op.1', composer: 'Schubert, Franz', pageUrl: 'https://github.com/b' }),
    normalizeResult('openscore-lieder', { title: 'Der Erlkönig', composer: 'Mayer, Emilie', pageUrl: 'https://github.com/c' }),
    normalizeResult('openscore-lieder', { title: 'Der Erlkönig', composer: 'Schröter, Corona', pageUrl: 'https://github.com/d' }),
    normalizeResult('imslp', { title: 'Erlkönig, D.328', composer: 'Schubert, Franz', pageUrl: 'https://imslp.org/wiki/E' }),
    normalizeResult('imslp', { title: 'Erlkönig, D.328 (Op.1)', composer: 'Schubert, Franz', pageUrl: 'https://imslp.org/wiki/F' }),
  ];
  assert.equal(deduplicate(results).length, 6);
});

// ---------- fan-out ----------

const okSource = (code, items, hasMore = false) => ({ code, name: code, search: async () => ({ items, hasMore }) });
const listLocalWorks = async ({ limit }) => ({ data: [localWork()].slice(0, limit), page: { offset: 0, total: 1 } });

test('searchCatalogues combines local and external results with a status per source', async () => {
  const response = await searchCatalogues({
    listLocalWorks,
    externalSources: [
      okSource('imslp', [{ title: 'Erlkönig, D.328', composer: 'Schubert, Franz', pageUrl: localWork().pageUrl }], true),
      okSource('openscore-lieder', [{ title: 'Der Erlkönig', composer: 'Mayer, Emilie', pageUrl: 'https://github.com/m', files: [] }]),
    ],
  }, { q: 'erlkönig', limit: 5 });
  assert.equal(response.query, 'erlkönig');
  assert.deepEqual(response.results.map((r) => r.source), ['local', 'openscore-lieder']);
  assert.equal(response.results[0].workId, 7);
  assert.deepEqual(response.results[0].alsoAt.map((a) => a.source), ['imslp']);
  assert.deepEqual(response.sources.map((s) => `${s.source}:${s.status}:${s.returned}:${s.hasMore}`), [
    'local:ok:1:false', 'imslp:ok:1:true', 'openscore-lieder:ok:1:false', 'europeana:skipped:0:false', 'internet-archive:skipped:0:false',
  ]);
});

test('a failing, slow or rate-limited source does not fail the search', async () => {
  const errors = [];
  const response = await searchCatalogues({
    listLocalWorks,
    logger: { error: (m) => errors.push(m) },
    timeoutMs: 50,
    externalSources: [
      { code: 'imslp', name: 'IMSLP', search: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) },
      { code: 'openscore-lieder', name: 'Lieder', search: async () => { throw new Error('HTTP 503'); } },
    ],
  }, { q: 'x' });
  assert.deepEqual(response.sources.map((s) => s.status), ['ok', 'timeout', 'unavailable', 'skipped', 'skipped']);
  assert.equal(response.results.length, 1);
  assert.match(errors.join(), /openscore-lieder failed: HTTP 503/);

  const busy = await searchCatalogues({
    listLocalWorks, externalSources: [{ code: 'imslp', name: 'IMSLP', search: async () => { throw new SourceBusyError(); } }],
  }, { q: 'x', sources: ['imslp'] });
  assert.deepEqual(busy.sources.map((s) => s.status), ['skipped', 'busy', 'skipped', 'skipped', 'skipped']);
});

test('searchCatalogues passes paging to every source and enforces the per-source limit', async () => {
  const seen = [];
  const many = Array.from({ length: 9 }, (_, i) => ({ title: `T${i}`, composer: null, pageUrl: null }));
  const response = await searchCatalogues({
    listLocalWorks: async (c) => { seen.push(['local', c.offset, c.limit]); return { data: [], page: { offset: c.offset, total: 0 } }; },
    externalSources: [{ code: 'imslp', name: 'IMSLP', search: async (c) => { seen.push(['imslp', c.offset, c.limit]); return { items: many, hasMore: true }; } }],
  }, { q: 'x', limit: 3, page: 2, sources: ['local', 'imslp'] });
  assert.deepEqual(seen, [['local', 3, 3], ['imslp', 3, 3]]);
  assert.equal(response.results.length, 3);
});

test('searchCatalogues rejects invalid criteria', async () => {
  const deps = { listLocalWorks, externalSources: [] };
  for (const criteria of [{ q: ' ' }, { q: 'x', limit: 21 }, { q: 'x', page: 0 }, { q: 'x', sources: ['nope'] }]) {
    await assert.rejects(searchCatalogues(deps, criteria), { name: 'SearchCriteriaError' });
  }
});

// ---------- IMSLP adapter ----------

test('IMSLP: page titles, URLs and search responses are parsed', () => {
  assert.deepEqual(parseWorkPageTitle('Erlkönig, D.328 (Op.1) (Schubert, Franz)'), { title: 'Erlkönig, D.328 (Op.1)', composer: 'Schubert, Franz' });
  assert.equal(wikiPageUrl('Erlkönig, D.328 (Schubert, Franz)'), 'https://imslp.org/wiki/Erlk%C3%B6nig,_D.328_(Schubert,_Franz)');
  assert.match(buildSearchUrl({ q: 'a b', limit: 5, offset: 10 }), /list=search&srsearch=a\+b&srnamespace=0&srlimit=5&sroffset=10/);
  const { items, hasMore } = parseSearchResponse(IMSLP_RESPONSE);
  assert.equal(hasMore, true);
  assert.equal(items.length, 2, 'non-work namespaces are dropped');
  assert.deepEqual(items[0], {
    title: 'Erlkönig, D.328', composer: 'Schubert, Franz', catalogueNumber: 'D.328',
    pageUrl: 'https://imslp.org/wiki/Erlk%C3%B6nig,_D.328_(Schubert,_Franz)',
    licence: 'Varies per file; see the IMSLP page', attribution: 'IMSLP / Petrucci Music Library', files: [], filesListed: false,
  });
  assert.throws(() => parseSearchResponse('Error: bad request'), /IMSLP error/);
});

function fakeClock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}

test('IMSLP: one request per 2 s, a long wait is declined, identical searches are cached', async () => {
  const urls = [];
  const clock = fakeClock();
  const imslp = createImslpSearch({
    ...clock,
    fetchFn: async (url) => { urls.push(url); return { ok: true, text: async () => JSON.stringify(IMSLP_RESPONSE) }; },
  });
  await imslp.search({ q: 'a', limit: 2, offset: 0 });
  await imslp.search({ q: 'A', limit: 2, offset: 0 }); // cached (case-insensitive)
  assert.equal(urls.length, 1);
  // Three new searches at the same instant: the 2nd waits 2 s, the 3rd would wait 4 s -> busy.
  const now = clock.now;
  const frozen = { value: now() };
  const imslp2 = createImslpSearch({
    now: () => frozen.value, sleep: async () => {},
    fetchFn: async () => ({ ok: true, text: async () => JSON.stringify(IMSLP_RESPONSE) }),
  });
  await imslp2.search({ q: 'b', limit: 1, offset: 0 });
  await imslp2.search({ q: 'c', limit: 1, offset: 0 });
  await assert.rejects(imslp2.search({ q: 'd', limit: 1, offset: 0 }), SourceBusyError);
});

test('IMSLP: HTTP errors are reported, not cached', async () => {
  let calls = 0;
  const imslp = createImslpSearch({ ...fakeClock(), fetchFn: async () => { calls += 1; return { ok: false, status: 503, text: async () => '' }; } });
  await assert.rejects(imslp.search({ q: 'a', limit: 1, offset: 0 }), /HTTP 503/);
  await assert.rejects(imslp.search({ q: 'a', limit: 1, offset: 0 }), /HTTP 503/);
  assert.equal(calls, 2);
});

// ---------- OpenScore Lieder adapter ----------

test('Lieder: titles, composers and file links come from the corpus metadata', () => {
  const index = buildLiederIndex(LIEDER);
  const { items } = searchLiederIndex(index, { q: 'erlkönig', limit: 10, offset: 0 });
  assert.deepEqual(items.map((i) => `${i.title} | ${i.composer}`), ['Der Erlkönig | Schröter, Corona', 'Der Erlkönig, D.328 | Schubert, Franz']);
  const schubert = items[1];
  assert.equal(schubert.licence, 'CC0-1.0 (public domain dedication)');
  assert.deepEqual(schubert.files.map((f) => `${f.format}:${f.kind}`), ['mxl:notation', 'mscz:notation']);
  assert.equal(schubert.files[0].url, 'https://raw.githubusercontent.com/OpenScore/Lieder/main/scores/Schubert%2C_Franz/_/Der_Erlk%C3%B6nig%2C_D.328/lc29062370.mxl');
  assert.equal(schubert.pageUrl, 'https://github.com/OpenScore/Lieder/tree/main/scores/Schubert%2C_Franz/_/Der_Erlk%C3%B6nig%2C_D.328');
  assert.ok(!schubert.files.some((f) => f.format === 'pdf'), 'the corpus has no PDFs');
});

test('Lieder: every word must match; set numbers are stripped; paging works', () => {
  const index = buildLiederIndex(LIEDER);
  assert.deepEqual(searchLiederIndex(index, { q: 'winterreise schubert', limit: 5, offset: 0 }).items.map((i) => i.title), ['Gute Nacht']);
  assert.deepEqual(searchLiederIndex(index, { q: 'goethe', limit: 5, offset: 0 }).items.map((i) => i.composer), ['Schubert, Franz']);
  const page = searchLiederIndex(index, { q: 'schubert', limit: 1, offset: 0 });
  assert.equal(page.items.length, 1);
  assert.equal(page.hasMore, true);
});

test('Lieder: metadata is downloaded once, shared by concurrent searches; a failed load is retried', async () => {
  const yamlOf = (doc) => Object.entries(doc).map(([id, v]) => `${id}:\n${Object.entries(v).map(([k, x]) => `  ${k}: ${JSON.stringify(x)}`).join('\n')}`).join('\n');
  let calls = 0;
  let fail = true;
  const fetchFn = async (url) => {
    calls += 1;
    if (fail) return { ok: false, status: 500, text: async () => '' };
    const name = url.split('/').pop().replace('.yaml', '');
    return { ok: true, text: async () => yamlOf(LIEDER[name]) };
  };
  const lieder = createLiederCatalog({ fetchFn });
  await assert.rejects(lieder.search({ q: 'x', limit: 1, offset: 0 }), /HTTP 500/);
  fail = false;
  calls = 0;
  const [a, b] = await Promise.all([lieder.search({ q: 'erlkönig', limit: 5, offset: 0 }), lieder.search({ q: 'nacht', limit: 5, offset: 0 })]);
  assert.equal(calls, 3, 'three metadata files, fetched once');
  assert.equal(a.items.length, 2);
  assert.equal(b.items[0].title, 'Gute Nacht');
});

// ---------- HTTP endpoint ----------

let server;
let base;
const calls = [];

before(async () => {
  const app = createApp({
    useCases: {
      listWorks: async () => ({ data: [], page: { total: 0, limit: 20, offset: 0 } }),
      getWork: async () => null,
      createWork: async () => null,
      listSources: async () => [],
      searchCatalogues: (criteria) => {
        calls.push(criteria);
        return searchCatalogues({
          listLocalWorks,
          externalSources: [okSource('imslp', []), { code: 'openscore-lieder', name: 'Lieder', search: async () => { throw new Error('down'); } }],
          logger: { error() {} },
        }, criteria);
      },
    },
    contract: await loadContract(new URL('../openapi.yaml', import.meta.url)),
    idempotency: createIdempotencyStore(),
    config: { writesEnabled: false, allowedOrigins: [] },
    logger: { error() {} },
  });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});

after(async () => {
  await new Promise((resolve) => server?.close(resolve));
});

test('GET /search returns the contract shape and passes typed criteria', async () => {
  const response = await fetch(`${base}/search?q=erlk%C3%B6nig&sources=local,openscore-lieder&limit=5&page=1`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ['query', 'page', 'limit', 'results', 'sources']);
  assert.deepEqual(calls.at(-1), { q: 'erlkönig', sources: ['local', 'openscore-lieder'], limit: 5, page: 1 });
  assert.deepEqual(body.sources.map((s) => s.status), ['ok', 'skipped', 'unavailable', 'skipped', 'skipped']);
  assert.equal(body.results[0].workId, 7);
});

test('GET /search rejects missing or invalid parameters with 400 and other methods with 405', async () => {
  for (const query of ['', '?q=', '?q=x&sources=nope', '?q=x&limit=21', '?q=x&page=0', '?q=x&extra=1']) {
    const response = await fetch(`${base}/search${query}`);
    assert.equal(response.status, 400, query);
  }
  assert.equal((await fetch(`${base}/search?q=x`, { method: 'POST' })).status, 405);
});
