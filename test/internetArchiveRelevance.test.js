// Regression tests for the production bug of 05/12/2026: 007 Georgio answered
// "Mozart — Le nozze di Figaro" with "ERIC ED494242", an education report on school
// vouchers, labelled "Download PDF". Root causes (all verified against live data):
//   1. planning: the Italian "di" was read as Deutsch catalogue number "D. I", so Mozart and
//      the title were dropped and every source was searched for "di";
//   2. classification: the ERIC record's subject "Scores" (test scores) counted as notation;
//   3. relevance: computed for sorting but never enforced.
// Offline: real, trimmed Internet Archive records (test/fixtures/internet-archive.json).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  classifyNotation, createInternetArchiveSearch, queryTerms, relevanceOf, requiredMatches, toQueryText, toScoreItem,
} from '../src/adapters/internetArchive/internetArchiveSearch.js';
import { INTENT_SCHEMA, interpretWithRules, runConversationTurn, sanitizeState } from '../src/core/georgio/conversation.js';
import { interpretQuery } from '../src/core/music/interpretQuery.js';
import { searchCatalogues } from '../src/core/search/searchCatalogues.js';

const META = JSON.parse(readFileSync(new URL('./fixtures/internet-archive.json', import.meta.url), 'utf8')).metadata;
const ERIC_VOUCHERS = META.ERIC_ED494242; // the record from the bug report (open Text PDF)
const ERIC_SPENDING = META.ERIC_ED613513;
const ERIC_ASSESSMENT = META.ERIC_ED582118;
const FIGARO = META.B33881625; // Le nozze di Figaro, vocal score, Gaylord Music Library
const TORONTO = META['31761058016775']; // Dido and Aeneas, vocal score
const GALOP = META['loc-american-sheet-mus-2023800211-linda-di-chamounix-galop']; // 1847, sparse record
const PRODUCTION_QUERY = 'Mozart — Le nozze di Figaro';

const doc = (m) => ({ identifier: m.metadata.identifier, ...m.metadata });
const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const searchBody = (docs) => ({ responseHeader: { status: 0 }, response: { numFound: docs.length, start: 0, docs } });

/** A fake archive answering every search with `docs` (and the real metadata); records the queries. */
function fakeArchive(docs) {
  const queries = [];
  const fn = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/advancedsearch.php') { queries.push(u.searchParams.get('q')); return json(searchBody(docs)); }
    return json(META[decodeURIComponent(u.pathname.replace('/metadata/', ''))] ?? {});
  };
  return Object.assign(fn, { queries });
}
const listLocalWorks = async () => ({ data: [], page: { offset: 0, total: 0 } });
const isEric = (r) => /ERIC/.test(r.title) || /ERIC_/.test(r.pageUrl ?? '');

// ---------- Test 1: the confirmed production bug ----------

test('Test 1: the production query keeps composer and title, and never returns ERIC ED494242', async () => {
  const q = interpretQuery(PRODUCTION_QUERY);
  assert.deepEqual([q.composer, q.title, q.catalogueNumber], ['Mozart', 'Le nozze di Figaro', null], '"di" is not a catalogue number');
  const rules = interpretWithRules(PRODUCTION_QUERY, sanitizeState({}));
  assert.equal(rules.set.composer, 'Mozart');
  assert.equal(rules.set.title, 'Le nozze di Figaro');
  assert.equal(rules.set.catalogueNumber, undefined);

  const archive = fakeArchive([doc(ERIC_VOUCHERS), doc(ERIC_SPENDING), doc(FIGARO)]);
  const deps = { listLocalWorks, externalSources: [createInternetArchiveSearch({ fetchFn: archive })], workDetails: {}, logger: { error() {} } };
  const turn = await runConversationTurn(deps, { message: PRODUCTION_QUERY, sources: ['internet-archive'] });
  assert.ok(archive.queries.length >= 1);
  for (const sent of archive.queries) {
    assert.match(sent, /Mozart/);
    assert.match(sent, /Figaro/);
    assert.doesNotMatch(sent, /^\(di\)/, 'not the bare "di" of the bug');
    assert.doesNotMatch(sent, /—/, 'no em dash reaches the archive (it answers with an error)');
  }
  assert.ok(turn.results.length >= 1);
  assert.ok(!turn.results.some(isEric), 'no ERIC document');
  assert.equal(turn.results[0].pageUrl, 'https://archive.org/details/B33881625');
  assert.doesNotMatch(turn.reply, /ERIC|Voucher/i);
});

// ---------- Tests 2-5: classification and relevance ----------

test('Test 2: education documents whose subjects say "Scores" or "test scores" are not sheet music', () => {
  for (const eric of [ERIC_VOUCHERS, ERIC_SPENDING, ERIC_ASSESSMENT]) {
    assert.ok([].concat(eric.metadata.subject).some((s) => /scores/i.test(s)), 'the real record does carry "Scores"');
    assert.equal(classifyNotation(eric.metadata), null, eric.metadata.identifier);
    assert.equal(toScoreItem(doc(eric), eric), null);
  }
  const synthetic = { identifier: 'x', title: 'Reading outcomes', mediatype: 'texts', subject: ['Test Scores', 'Scores', 'Music Education', 'Academic Achievement'] };
  assert.equal(classifyNotation(synthetic), null, '"Music Education" is about teaching, not notation');
});

test('Test 3: a genuine vocal score ("Operas -- Vocal scores with piano") is still accepted', () => {
  assert.deepEqual(classifyNotation(TORONTO.metadata), { strength: 'strong', evidence: 'Operas -- Vocal scores with piano' });
  assert.deepEqual(classifyNotation(FIGARO.metadata), { strength: 'strong', evidence: 'Operas--Vocal scores with piano' });
  const figaro = toScoreItem(doc(FIGARO), FIGARO, { terms: queryTerms('Le nozze di Figaro Mozart') });
  assert.equal(figaro.access.status, 'pdf');
  assert.equal(figaro.documentType, 'Vocal score');
  assert.deepEqual(figaro.matchedTerms.sort(), ['figaro', 'mozart', 'nozze']);
});

test('Test 4: historical editions with sparse metadata are kept', () => {
  // 1847 Library of Congress galop: no "score" subject at all, only collection headings.
  const galop = toScoreItem(doc(GALOP), GALOP, { terms: queryTerms('Linda di Chamounix') });
  assert.ok(galop);
  assert.equal(galop.notationStrength, 'strong');
  assert.equal(galop.access.status, 'digital-score', 'page images, no PDF');
  assert.match(galop.licence, /Public Domain Mark/);
  // A bare "Scores" heading WITH a music heading (and nothing else) is enough.
  assert.deepEqual(classifyNotation({ subject: ['Scores', 'Galops'] }), { strength: 'contextual', evidence: 'Scores + Galops' });
  assert.equal(classifyNotation({ subject: ['Scores', 'Music -- History and criticism'] }), null);
  // The Metadata API's joined form ("a; b; c") is read heading by heading.
  assert.deepEqual(classifyNotation({ subject: 'Library of Congress; Scores; Galops' }), { strength: 'contextual', evidence: 'Scores + Galops' });
  assert.ok(classifyNotation({ subject: ['Partitions de poche'] }), 'French "partitions"');
  assert.equal(classifyNotation({ subject: ['Partitions (Mathematics)'] }), null);
});

test('Test 5: a downloadable education PDF is not a result for a Mozart opera, and relevance is enforced', () => {
  const terms = queryTerms('Le nozze di Figaro Mozart');
  assert.equal(requiredMatches(terms), 2);
  assert.deepEqual(relevanceOf(ERIC_VOUCHERS.metadata, terms).found, []);
  assert.ok(ERIC_VOUCHERS.files.some((f) => f.format === 'Text PDF' && !f.private), 'it really is an open PDF');
  assert.equal(toScoreItem(doc(ERIC_VOUCHERS), ERIC_VOUCHERS, { terms }), null);
  // Even a real score is dropped when it does not name enough of the search.
  assert.equal(toScoreItem(doc(TORONTO), TORONTO, { terms }), null, 'Dido and Aeneas is not Figaro');
  // Alternative titles and languages still count.
  const german = { ...FIGARO.metadata, title: "Figaro's Hochzeit : komische Oper" };
  assert.ok(relevanceOf(german, terms).relevant, '"Figaro" + creator Mozart');
});

test('a query with nothing to match on is not sent; punctuation never reaches the archive', async () => {
  const archive = fakeArchive([doc(ERIC_VOUCHERS)]);
  const source = createInternetArchiveSearch({ fetchFn: archive });
  assert.deepEqual(await source.search({ q: 'di', limit: 5, offset: 0 }), { items: [], hasMore: false });
  assert.equal(archive.queries.length, 0);
  assert.equal(toQueryText(PRODUCTION_QUERY), 'Mozart Le nozze di Figaro');
});

// ---------- Test 6: federated search ----------

test('Test 6: unrelated archive documents never displace genuine results from the other sources', async () => {
  const imslp = { code: 'imslp', name: 'IMSLP', search: async () => ({ items: [{ title: 'Le nozze di Figaro, K.492', composer: 'Mozart, Wolfgang Amadeus', pageUrl: 'https://imslp.org/wiki/Le_nozze_di_Figaro,_K.492_(Mozart,_Wolfgang_Amadeus)', files: [], filesListed: false }], hasMore: false }) };
  const lieder = { code: 'openscore-lieder', name: 'OpenScore Lieder', search: async () => ({ items: [], hasMore: false }) };
  const europeana = { code: 'europeana', name: 'Europeana', search: async () => ({ items: [{ title: 'Le nozze di Figaro', composer: null, creators: ['Mozart, Wolfgang Amadeus'], pageUrl: 'https://www.europeana.eu/item/1/figaro', files: [], filesListed: true, access: { status: 'record', label: 'View archival record', url: 'https://www.europeana.eu/item/1/figaro' } }], hasMore: false }) };
  const archive = createInternetArchiveSearch({ fetchFn: fakeArchive([doc(ERIC_VOUCHERS), doc(ERIC_SPENDING), doc(ERIC_ASSESSMENT), doc(FIGARO)]) });
  const res = await searchCatalogues({ listLocalWorks, externalSources: [imslp, lieder, europeana, archive] }, { q: 'Le nozze di Figaro Mozart' });
  assert.ok(!res.results.some(isEric));
  assert.deepEqual(res.results.map((r) => r.source), ['imslp', 'europeana', 'internet-archive']);
  assert.equal(res.sources.find((s) => s.source === 'internet-archive').returned, 1);
});

// ---------- Test 7: Georgio, both explanation paths ----------

const nullSet = () => Object.fromEntries(Object.keys(INTENT_SCHEMA.properties.set.properties).map((k) => [k, null]));

test('Test 7: Georgio (rules and language model) explains only relevant, verified music results', async () => {
  const docs = [doc(ERIC_VOUCHERS), doc(ERIC_SPENDING), doc(FIGARO)];
  const deps = () => ({ listLocalWorks, externalSources: [createInternetArchiveSearch({ fetchFn: fakeArchive(docs) })], workDetails: {}, logger: { error() {} } });

  // Deterministic path (production today: the model was "unavailable").
  const rules = await runConversationTurn(deps(), { message: PRODUCTION_QUERY, sources: ['internet-archive'] });
  assert.equal(rules.understoodBy, 'rules');
  assert.ok(!rules.results.some(isEric));
  assert.match(rules.reply, /Le nozze di figaro/i);

  // Model path: the model only interprets and explains; it sees only the verified results.
  const seen = [];
  const model = {
    available: true, name: 'fake-model',
    async completeJson({ schemaName, messages }) {
      seen.push({ schemaName, content: messages.at(-1).content });
      if (schemaName === 'georgio_intent') {
        return { action: 'search', set: { ...nullSet(), composer: 'Mozart', workTitle: 'Le nozze di Figaro' }, clear: [], resultRef: null, clarifyingQuestion: null, clarificationOptions: [], clarificationBlocking: false, reply: null };
      }
      return { message: 'Result 1 is a vocal score of Le nozze di Figaro.', highlights: [{ ref: 1, why: 'the opera itself' }] };
    },
  };
  const llm = await runConversationTurn({ ...deps(), languageModel: model }, { message: PRODUCTION_QUERY, sources: ['internet-archive'] });
  assert.equal(llm.understoodBy, 'language-model');
  assert.ok(!llm.results.some(isEric));
  const evidence = seen.find((s) => s.schemaName === 'georgio_explanation');
  assert.ok(evidence, 'the explanation was asked for');
  assert.doesNotMatch(evidence.content, /ERIC|Voucher|ED494242/i, 'the model never sees the education report');
  assert.match(evidence.content, /Le nozze di figaro/i);
});

// ---------- Development Assistant ----------

test('Development Assistant: HTTP 200 with non-musical documents is diagnosed (read-only)', async () => {
  const { callTool } = await import('../tools/dev-assistant/tools.js');
  const { runDevAssistant } = await import('../tools/dev-assistant/agent.js');
  // The endpoint itself is healthy: valid JSON for the raw probe, a PDF for the HEAD check.
  const ok = (init) => (init?.method === 'HEAD'
    ? { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/pdf' }), text: async () => '' }
    : { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(searchBody([])) });
  const ctx = (archive) => ({
    env: {},
    run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    fetch: async (url, init) => ok(init),
    createSource: (code) => (code === 'internet-archive' ? archive : { search: async () => ({ items: [{ title: 'T', composer: 'C', pageUrl: code === 'imslp' ? 'https://imslp.org/wiki/T' : 'https://github.com/x', files: [] }] }) }),
    openDb: async () => ({ query: async () => ({ rows: [{ n: 0 }] }), end: async () => {} }),
  });
  // A broken adapter (as before the fix): answers the probe correctly, but also returns
  // the education report for the non-music probe.
  const figaro = toScoreItem(doc(FIGARO), FIGARO, { terms: queryTerms('Le nozze di Figaro Mozart') });
  const leaky = { search: async ({ q }) => ({ items: /test scores/.test(q) ? [{ title: ERIC_VOUCHERS.metadata.title, composer: null, pageUrl: 'https://archive.org/details/ERIC_ED494242', files: [], access: { status: 'record', label: 'View archival record', url: 'https://archive.org/details/ERIC_ED494242' } }] : [figaro] }) };
  const step = await callTool('check_external_source', { source: 'internet-archive' }, ctx(leaky));
  assert.equal(step.status, 'warn');
  assert.match(step.summary, /answered \(HTTP 200\) but returned 1 non-musical document/);
  const report = await runDevAssistant(ctx(leaky), { task: 'integrations' });
  assert.match(report.recommendations.map((r) => r.text).join(' '), /non-musical documents.*An HTTP 200 is not proof of correct results/);

  // The fixed adapter, given the same ERIC records for every query, returns nothing for the noise probe.
  const fixed = createInternetArchiveSearch({ fetchFn: fakeArchive([doc(ERIC_VOUCHERS), doc(ERIC_ASSESSMENT), doc(FIGARO)]) });
  const healthy = await callTool('check_external_source', { source: 'internet-archive' }, { ...ctx(fixed), createSource: () => ({ search: (a) => fixed.search({ ...a, q: /test scores/.test(a.q) ? a.q : 'Le nozze di Figaro Mozart' }) }) });
  assert.equal(healthy.status, 'pass', healthy.summary);
  assert.match(healthy.evidence.join(' '), /non-music probe .*0 results/);
});
