// Internet Archive adapter (Advanced Search + Metadata API), federated search,
// Georgio and the Development Assistant. Offline: the metadata records are REAL
// Internet Archive responses captured on 05/12/2026 (test/fixtures/internet-archive.json,
// trimmed). No live API call is made; the Internet Archive needs no API key.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  createInternetArchiveSearch, downloadUrl, dropRestrictedCopies, notationEvidence, parseCreator, queryTerms, toQueryText, toScoreItem,
} from '../src/adapters/internetArchive/internetArchiveSearch.js';
import { RECORDING_NOTE, runConversationTurn } from '../src/core/georgio/conversation.js';
import { SourceBusyError, searchCatalogues } from '../src/core/search/searchCatalogues.js';
import { loadContract } from '../src/web/contract.js';
import { runDevAssistant } from '../tools/dev-assistant/agent.js';
import { callTool } from '../tools/dev-assistant/tools.js';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/internet-archive.json', import.meta.url), 'utf8'));
const META = FIXTURE.metadata;
const TORONTO = META['31761058016775']; // open university scan, derived Text PDF
const LENDING = META.didoaeneas0000unse; // lending library: private and encrypted PDFs only
const MIRROR = META['imslp-rv-703-vivaldi-antonio']; // IMSLP mirror, original PDF
const PASSION = META.PassionOfOurLordAccordingToStMatthew; // Novello vocal score, also catalogued "Libretto"
const ANTHOLOGY = META.masterpiecesofmu0000unse_f8h0; // restricted anthology
const BULK = META['lea-pocket-scores-dvg_202403']; // one upload, many separate PDFs
const SONGBOOK = META['rock-pop-folk-lieder-et-cetera.-vol.-2-2.-2.800-songs-pvg'];

const doc = (m) => ({ identifier: m.metadata.identifier, ...m.metadata });
const item = (m, q = '') => toScoreItem(doc(m), m, { terms: queryTerms(q) });
const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
const searchBody = (docs, numFound = docs.length) => ({ responseHeader: { status: 0 }, response: { numFound, start: 0, docs } });

/** A fake fetch: answers stage 1 (advancedsearch) and stage 2 (metadata/{id}) separately; records calls. */
function fakeArchive({ search, metadata = {}, metadataStatus = {} }) {
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fn = async (url, init) => {
    calls.push({ url: String(url), headers: init?.headers });
    const u = new URL(url);
    if (u.pathname === '/advancedsearch.php') return typeof search === 'function' ? search(u) : search;
    const id = decodeURIComponent(u.pathname.replace('/metadata/', ''));
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight -= 1;
    if (metadataStatus[id]) return json({}, metadataStatus[id]);
    return json(metadata[id] ?? {});
  };
  return Object.assign(fn, { calls, maxInFlight: () => maxInFlight });
}

// ---------- classification and access (real records) ----------

test('real open scan: vocal score, "Download PDF" from the listed Text PDF (derived), edition and no invented rights', () => {
  const it = item(TORONTO, 'Purcell Dido and Aeneas');
  assert.deepEqual(it.access, { status: 'pdf', label: 'Download PDF', url: 'https://archive.org/download/31761058016775/31761058016775.pdf' });
  assert.equal(it.documentType, 'Vocal score');
  assert.equal(it.format, 'PDF (derived by the archive)');
  assert.match(it.edition, /1 vocal score \(viii, 87 p\.\)/);
  assert.equal(it.pageUrl, 'https://archive.org/details/31761058016775');
  assert.equal(it.composer, null, 'no role stated: not called the composer');
  assert.deepEqual(it.creators, ['Purcell, Henry']);
  assert.equal(it.licence, null, 'no rights field in the record: none invented');
  assert.deepEqual(it.files, [{ format: 'pdf', kind: 'pdf', url: it.access.url }]);
});

test('real lending-library item: archival record only, never a PDF (private and encrypted files ignored)', () => {
  const it = item(LENDING, 'Purcell Dido and Aeneas');
  assert.equal(it.access.status, 'record');
  assert.equal(it.access.label, 'View archival record');
  assert.equal(it.access.url, 'https://archive.org/details/didoaeneas0000unse');
  assert.deepEqual(it.files, []);
  assert.equal(it.format, null);
  assert.equal(it.composer, 'Purcell, Henry', 'role "composer" stated in the record');
  // Even if the restriction flag were missing, private and encrypted files are never offered.
  const unflagged = structuredClone(LENDING);
  delete unflagged.metadata['access-restricted-item'];
  unflagged.metadata.collection = ['americana'];
  assert.notEqual(toScoreItem(doc(unflagged), unflagged).access.status, 'pdf');
});

test('real IMSLP mirror: original PDF, IMSLP composer and the IMSLP page it copies (for de-duplication)', () => {
  const it = item(MIRROR, 'Vivaldi Bajazet');
  assert.equal(it.access.status, 'pdf');
  assert.equal(it.access.url, 'https://archive.org/download/imslp-rv-703-vivaldi-antonio/PMLP257348-Bajazet_-_Sposa_%2C_son_disprezzata_(Irene).pdf');
  assert.equal(it.format, 'PDF (original upload)');
  assert.equal(it.mirrorOf, 'https://imslp.org/wiki/Bajazet,_RV_703_(Vivaldi,_Antonio)');
  assert.equal(it.composer, 'Vivaldi, Antonio');
  assert.equal(it.documentType, 'Score (IMSLP mirror)');
  assert.equal(it.institution, 'IMSLP (mirrored by the Internet Archive)');
});

test('real vocal score also catalogued "Libretto" is kept; rights only from the record (Public Domain Mark)', () => {
  const it = item(PASSION, 'Bach St Matthew Passion');
  assert.ok(it, 'a "Libretto" subject alone does not reject a vocal score');
  assert.equal(it.access.status, 'pdf');
  assert.match(it.licence, /^Public Domain Mark/);
  assert.deepEqual(it.creators, ['Bach, Johann Sebastian', 'Elgar, Edward', 'Atkins, Ivor']);
  assert.equal(it.composer, null, 'three creators without roles: none is named composer');
});

test('real restricted anthology: kept as a record, labelled "contents not verified"', () => {
  const it = item(ANTHOLOGY, 'Bach St Matthew Passion');
  assert.equal(it.access.status, 'record');
  assert.equal(it.documentType, 'Score collection or anthology (contents not verified)');
});

test('real multi-PDF upload: a download only for the file named after the search, otherwise the item page', () => {
  const winterreise = item(BULK, 'Schubert Winterreise');
  assert.equal(winterreise.access.status, 'pdf');
  assert.equal(winterreise.access.url, 'https://archive.org/download/lea-pocket-scores-dvg_202403/%23024%20Schubert%20-%20Winterreise%2C%20op.%2089.pdf');
  assert.deepEqual(winterreise.files.map((f) => f.url), [winterreise.access.url], 'not the unrelated Bach files');
  // Listed in the upload's own contents (description), but no file of it in the item: the item page.
  const corelli = item(BULK, 'Corelli Concerti Grossi');
  assert.equal(corelli.access.status, 'source-page');
  assert.equal(corelli.access.label, 'View at source');
  assert.deepEqual(corelli.files, []);
  assert.match(corelli.documentType, /^Collection of 3 PDF files \(none named after the search\)$/);
  // Not named anywhere in the record: not a result at all (before the fix: "View at source").
  assert.equal(item(BULK, 'Mozart Le nozze di Figaro'), null);
  assert.equal(item(SONGBOOK, 'Mozart Le nozze di Figaro'), null);
});

test('audio, video and books about music are rejected; a title alone or mediatype:texts is not proof', () => {
  const plain = FIXTURE.plainSearchDocs;
  const byId = (id) => plain.find((d) => d.identifier === id);
  assert.equal(toScoreItem(byId('h-purcell-hail-bright-cecilia-brock-orchestra-vox-luminis-1080p'), null), null, 'video');
  assert.equal(toScoreItem(byId('dm-290-mso-ormandy-sibelius-1-iv'), null), null, 'audio');
  assert.equal(toScoreItem(byId('eartrainingappro0000witt'), null), null, 'a book about music (texts, no notation evidence)');
  assert.equal(toScoreItem(byId('compendiumofessa0000bucc'), null), null, 'essays');
  assert.equal(toScoreItem({ identifier: 'dido', title: 'Dido and Aeneas', mediatype: 'texts' }, null), null, 'a title alone is not proof');
  const libretto = { identifier: 'lib', title: 'Dido and Aeneas: libretto', mediatype: 'texts', subject: ['Operas -- Scores'] };
  assert.equal(toScoreItem(libretto, null), null, 'a libretto by its own title');
  const poster = { identifier: 'p', title: 'Opera poster', mediatype: 'image', subject: ['sheet music'] };
  assert.equal(toScoreItem(poster, null), null, 'not texts');
});

test('metadata unavailable: the search document is shown as "View at source", nothing to download', () => {
  const it = toScoreItem(doc(TORONTO), null, { terms: queryTerms('Dido') });
  assert.equal(it.access.status, 'source-page');
  assert.deepEqual(it.files, []);
  assert.equal(it.filesListed, false);
});

test('download links: built only from listed names, every segment encoded; unsafe and private names skipped', () => {
  assert.equal(downloadUrl('a b', 'dir/#1 x, y?.pdf'), 'https://archive.org/download/a%20b/dir/%231%20x%2C%20y%3F.pdf');
  const crafted = { metadata: { identifier: 'x1', title: 'Score', mediatype: 'texts', subject: ['Operas -- Scores'] },
    files: [{ name: '../evil.pdf', format: 'Text PDF' }, { name: '/abs.pdf', format: 'Text PDF' }, { name: 'p.pdf', format: 'Text PDF', private: 'true' }, { name: 'notes.txt', format: 'DjVuTXT' }] };
  const it = toScoreItem({ identifier: 'x1' }, crafted);
  assert.equal(it.access.status, 'record', 'no usable PDF and no page images');
  assert.equal(toScoreItem({ identifier: 'bad id/..' }, null), null, 'unsafe identifier');
  const images = { ...crafted, files: [{ name: 'x1_jp2.zip', format: 'Single Page Processed JP2 ZIP' }] };
  assert.equal(toScoreItem({ identifier: 'x1' }, images).access.status, 'digital-score');
});

test('helpers: Lucene syntax removed, query terms, creator roles and dates parsed, notation evidence', () => {
  assert.equal(toQueryText('title:(Dido) AND "x" OR y*'), 'title Dido x y');
  assert.deepEqual(queryTerms('Purcell Dido and Aeneas'), ['purcell', 'dido', 'aeneas']);
  assert.deepEqual(parseCreator('Purcell, Henry, 1659-1695, composer.'), { name: 'Purcell, Henry', role: 'composer' });
  assert.deepEqual(parseCreator('Atkins, Ivor, 1869-1953'), { name: 'Atkins, Ivor', role: null });
  assert.deepEqual(parseCreator('Mozart, Wolfgang Amadeus, 1756-1791.'), { name: 'Mozart, Wolfgang Amadeus', role: null });
  assert.equal(notationEvidence(MIRROR.metadata), 'IMSLP mirror');
  assert.equal(notationEvidence(TORONTO.metadata), 'Operas -- Vocal scores with piano');
  assert.equal(notationEvidence({ description: '1 vocal score (viii, 87 p.) ; 26 cm' }), '1 vocal score (viii, 87 p.) ; 26 cm');
  assert.equal(notationEvidence({ subject: ['Music -- History and criticism'] }), null);
});

test('within the archive: a restricted copy of an open score is dropped; open volumes are never merged', () => {
  const open = { title: 'Dido', creators: ['Purcell, Henry'], date: '1889', restricted: false };
  const lending = { ...open, restricted: true };
  const otherYear = { ...lending, date: '1961' };
  const vol2 = { ...open };
  assert.deepEqual(dropRestrictedCopies([open, lending, otherYear, vol2]), [open, otherYear, vol2]);
});

// ---------- search (two stages) ----------

test('search: score filter in stage 1, bounded metadata verification in stage 2, no key, cached', async () => {
  const docs = [doc(LENDING), doc(TORONTO), doc(MIRROR), doc(PASSION), doc(ANTHOLOGY), FIXTURE.plainSearchDocs[2]];
  const fetchFn = fakeArchive({ search: json(searchBody(docs, 9)), metadata: META });
  const source = createInternetArchiveSearch({ fetchFn, concurrency: 2 });
  const { items, hasMore } = await source.search({ q: 'Purcell Dido and Aeneas', limit: 10, offset: 0 });
  const first = new URL(fetchFn.calls[0].url);
  assert.equal(first.origin + first.pathname, 'https://archive.org/advancedsearch.php');
  assert.match(first.searchParams.get('q'), /^\(Purcell Dido and Aeneas\) AND mediatype:texts AND subject:\(score OR scores/);
  assert.deepEqual([first.searchParams.get('rows'), first.searchParams.get('page'), first.searchParams.get('output')], ['10', '1', 'json']);
  assert.doesNotMatch(fetchFn.calls.map((c) => c.url).join(' '), /key|token|secret/i);
  // Only the two Dido scores are notation AND relevant in the search record: the audio doc,
  // the Vivaldi mirror, the St Matthew Passion and the anthology cost no metadata request.
  assert.equal(fetchFn.calls.filter((c) => c.url.includes('/metadata/')).length, 2);
  assert.ok(fetchFn.maxInFlight() <= 2, 'metadata requests are bounded');
  assert.equal(hasMore, false, '9 found, 10 per page');
  assert.equal(items[0].pageUrl, 'https://archive.org/details/31761058016775', 'names more of the search: first');
  assert.ok(!items.some((it) => it.access.status === 'pdf' && /didoaeneas0000unse/.test(it.access.url)));
  const before = fetchFn.calls.length;
  await source.search({ q: 'Purcell Dido and Aeneas', limit: 10, offset: 0 });
  assert.equal(fetchFn.calls.length, before, 'second identical search served from cache');
});

test('pagination: offset becomes the archive page; hasMore from numFound', async () => {
  const fetchFn = fakeArchive({ search: json(searchBody([doc(TORONTO)], 25)), metadata: META });
  const { hasMore } = await createInternetArchiveSearch({ fetchFn }).search({ q: 'Dido', limit: 10, offset: 10 });
  assert.equal(new URL(fetchFn.calls[0].url).searchParams.get('page'), '2');
  assert.equal(hasMore, true);
});

test('empty query, empty results and incomplete records', async () => {
  const none = fakeArchive({ search: json(searchBody([])) });
  assert.deepEqual(await createInternetArchiveSearch({ fetchFn: none }).search({ q: '"()"', limit: 5, offset: 0 }), { items: [], hasMore: false });
  assert.equal(none.calls.length, 0, 'nothing to search: no request');
  assert.deepEqual((await createInternetArchiveSearch({ fetchFn: none }).search({ q: 'Dido', limit: 5, offset: 0 })).items, []);
  const broken = fakeArchive({ search: json(searchBody([{ title: 'no identifier', subject: ['Scores'] }, { identifier: 'x', subject: ['Scores'] }])), metadata: {} });
  assert.deepEqual((await createInternetArchiveSearch({ fetchFn: broken }).search({ q: 'Dido', limit: 5, offset: 0 })).items, []);
});

test('errors: 429 is "busy", 5xx, timeout, malformed JSON and unexpected shape are safe errors', async () => {
  const run = (search) => createInternetArchiveSearch({ fetchFn: fakeArchive({ search }), searchTimeoutMs: 30 }).search({ q: 'Dido', limit: 5, offset: 0 });
  await assert.rejects(run(json({}, 429)), SourceBusyError);
  await assert.rejects(run(json({}, 503)), /Internet Archive returned HTTP 503/);
  await assert.rejects(run(json('<html>oops')), /malformed JSON/);
  await assert.rejects(run(json('"Error: invalid query"')), /unexpected search response/);
  const slow = createInternetArchiveSearch({ searchTimeoutMs: 20, fetchFn: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))) });
  await assert.rejects(slow.search({ q: 'Dido', limit: 5, offset: 0 }), /did not answer in time/);
  // Stage 2: a failing record is shown unverified; a rate limit stops the search.
  const partial = fakeArchive({ search: json(searchBody([doc(TORONTO)])), metadataStatus: { '31761058016775': 500 } });
  const { items } = await createInternetArchiveSearch({ fetchFn: partial }).search({ q: 'Dido', limit: 5, offset: 0 });
  assert.equal(items[0].access.status, 'source-page');
  const limited = fakeArchive({ search: json(searchBody([doc(TORONTO)])), metadataStatus: { '31761058016775': 429 } });
  await assert.rejects(createInternetArchiveSearch({ fetchFn: limited }).search({ q: 'Dido', limit: 5, offset: 0 }), SourceBusyError);
});

// ---------- federated search ----------

const listLocalWorks = async () => ({ data: [], page: { offset: 0, total: 0 } });

test('federated: the IMSLP mirror merges into the IMSLP result; results match the contract; failures break nothing', async () => {
  const imslp = { code: 'imslp', name: 'IMSLP', search: async () => ({ items: [{ title: 'Bajazet, RV 703', composer: 'Vivaldi, Antonio', pageUrl: 'https://imslp.org/wiki/Bajazet,_RV_703_(Vivaldi,_Antonio)', files: [], filesListed: false }], hasMore: false }) };
  const ia = createInternetArchiveSearch({ fetchFn: fakeArchive({ search: json(searchBody([doc(MIRROR), doc(TORONTO)])), metadata: META }) });
  const res = await searchCatalogues({ listLocalWorks, externalSources: [imslp, ia] }, { q: 'Bajazet Dido' });
  assert.deepEqual(res.results.map((r) => r.source), ['imslp', 'internet-archive']);
  assert.deepEqual(res.results[0].alsoAt.map((a) => [a.source, a.pageUrl]), [['internet-archive', 'https://archive.org/details/imslp-rv-703-vivaldi-antonio']]);
  assert.equal(res.results[0].files[0].format, 'pdf', 'the mirror PDF is added to the IMSLP result');
  const open = res.results[1];
  assert.deepEqual([open.access.label, open.documentType, open.format], ['Download PDF', 'Vocal score', 'PDF (derived by the archive)']);
  const contract = await loadContract(new URL('../openapi.yaml', import.meta.url));
  assert.deepEqual(contract.validateResponse('SearchResponse', res), []);

  for (const [answer, status] of [[json({}, 500), 'unavailable'], [json({}, 429), 'busy']]) {
    const down = await searchCatalogues({ listLocalWorks, logger: { error() {} }, externalSources: [imslp, createInternetArchiveSearch({ fetchFn: fakeArchive({ search: answer }) })] }, { q: 'Bajazet' });
    assert.equal(down.sources.find((s) => s.source === 'internet-archive').status, status);
    assert.equal(down.results.length, 1, 'IMSLP still answers');
  }
});

// ---------- Georgio ----------

test('Georgio: Internet Archive access explained honestly; a lending copy is never a download; recordings explained', async () => {
  const deps = {
    listLocalWorks,
    externalSources: [createInternetArchiveSearch({ fetchFn: fakeArchive({ search: json(searchBody([doc(TORONTO), doc(LENDING)])), metadata: META }) })],
    workDetails: {},
    logger: { error() {} },
  };
  const turn = await runConversationTurn(deps, { message: 'Dido and Aeneas recording', sources: ['internet-archive'] });
  assert.deepEqual(turn.results.map((r) => r.source), ['internet-archive', 'internet-archive']);
  assert.match(turn.reply, /a PDF listed in the Internet Archive item can be downloaded/);
  assert.match(turn.reply, /catalogue record only: the scan is restricted \(lending library\), so no download is offered/);
  assert.ok(turn.reply.endsWith(RECORDING_NOTE));
  const plain = await runConversationTurn(deps, { message: 'Dido and Aeneas', sources: ['internet-archive'] });
  assert.ok(!plain.reply.includes(RECORDING_NOTE));
});

// ---------- Development Assistant ----------

function devCtx({ archive, head = { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/pdf' }) }, raw }) {
  const heads = [];
  return {
    heads,
    env: {},
    run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    fetch: async (url, init) => {
      if (init?.method === 'HEAD') { heads.push(url); return head; }
      if (/archive\.org/.test(url)) return raw ?? { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(searchBody([])) };
      return { ok: true, status: 200, headers: new Headers(), text: async () => '{}' };
    },
    createSource: (code) => (code === 'internet-archive' ? archive : { search: async () => ({ items: [{ title: 'T', composer: 'C', pageUrl: code === 'imslp' ? 'https://imslp.org/wiki/T' : 'https://github.com/x', files: [] }] }) }),
    openDb: async () => ({ query: async () => ({ rows: [{ n: 0 }] }), end: async () => {} }),
  };
}

const okArchive = () => createInternetArchiveSearch({ fetchFn: fakeArchive({ search: json(searchBody([doc(TORONTO), doc(LENDING)])), metadata: META }) });

test('Development Assistant: no key needed; healthy records and a HEAD-checked PDF link pass', async () => {
  const ctx = devCtx({ archive: okArchive() });
  const step = await callTool('check_external_source', { source: 'internet-archive' }, ctx);
  assert.equal(step.status, 'pass', step.summary);
  assert.deepEqual(ctx.heads, ['https://archive.org/download/31761058016775/31761058016775.pdf']);
  assert.match(step.evidence.join(' '), /HEAD .*HTTP 200, application\/pdf/);
});

test('Development Assistant: broken link, 429, timeout, invalid JSON and unexpected formats are diagnosed per source', async () => {
  const broken = await callTool('check_external_source', { source: 'internet-archive' }, devCtx({ archive: okArchive(), head: { ok: false, status: 401, headers: new Headers({ 'content-type': 'text/html' }) } }));
  assert.equal(broken.status, 'warn');
  assert.match(broken.summary, /"Download PDF" link is broken \(HTTP 401/);

  const busy = await callTool('check_external_source', { source: 'internet-archive' }, devCtx({ archive: createInternetArchiveSearch({ fetchFn: fakeArchive({ search: json({}, 429) }) }) }));
  assert.equal(busy.data.rateLimited, true);

  const badJson = await callTool('check_external_source', { source: 'internet-archive', mode: 'raw' }, devCtx({ raw: { ok: true, status: 200, headers: new Headers({ 'content-type': 'text/plain' }), text: async () => '<html>' } }));
  assert.equal(badJson.data.invalidJson, true);
  const shape = await callTool('check_external_source', { source: 'internet-archive', mode: 'raw' }, devCtx({ raw: { ok: true, status: 200, headers: new Headers(), text: async () => '"Error"' } }));
  assert.match(shape.summary, /no response\.docs list/);
  const timeout = await callTool('check_external_source', { source: 'internet-archive', mode: 'raw' }, { ...devCtx({}), fetch: async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); } });
  assert.match(timeout.summary, /did not answer within 15 s \(timeout\)/);

  const odd = { search: async () => ({ items: [{ title: 'T', composer: null, pageUrl: 'https://archive.org/details/t', files: [{ format: 'midi', kind: 'audio', url: 'https://archive.org/download/t/t.mid' }], access: { status: 'pdf', label: 'Download PDF', url: 'https://example.org/t.pdf' } }] }) };
  const formats = await callTool('check_external_source', { source: 'internet-archive' }, devCtx({ archive: odd }));
  assert.equal(formats.status, 'warn');
  assert.match(formats.evidence[0], /PDF link not in the documented download form, unexpected file format \(midi\)/);

  const report = await runDevAssistant(devCtx({ archive: createInternetArchiveSearch({ fetchFn: fakeArchive({ search: json({}, 503) }) }), raw: { ok: false, status: 503, headers: new Headers(), text: async () => '' } }), { task: 'integrations' });
  const text = report.recommendations.map((r) => r.text).join(' ');
  assert.match(text, /Internet Archive itself is failing \(Internet Archive endpoint answers HTTP 503\).*specific to Internet Archive/);
  assert.ok(report.steps.every((s) => !/import|migrate|write/i.test(s.tool)), 'read-only tools only');
});
