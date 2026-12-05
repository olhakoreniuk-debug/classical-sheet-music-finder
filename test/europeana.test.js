// Europeana Search API adapter, federated search, Georgio and the Development
// Assistant. Offline: the items are REAL Europeana responses captured on
// 05/12/2026 (test/fixtures/europeana-items.json, trimmed; key-bearing fields
// hold placeholders). No live API call and no API key are used here.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  SourceAuthError, SourceNotConfiguredError, createEuropeanaSearch, creatorNames, rightsLabel, toQueryText, toScoreItem,
} from '../src/adapters/europeana/europeanaSearch.js';
import { runConversationTurn } from '../src/core/georgio/conversation.js';
import { SourceBusyError, searchCatalogues } from '../src/core/search/searchCatalogues.js';
import { runDevAssistant } from '../tools/dev-assistant/agent.js';
import { callTool } from '../tools/dev-assistant/tools.js';

const { items: REAL } = JSON.parse(readFileSync(new URL('./fixtures/europeana-items.json', import.meta.url), 'utf8'));
const [BAJAZET_MS, ORFEO_A, ORFEO_B, FIGARO_RECORDING, VIVALDI_PDF_ARTICLE] = REAL;
const KEY = 'test-key-7f3a9c'; // a fake key; it must never appear in any output

const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const page = (items, totalResults = items.length) => ({ success: true, itemsCount: items.length, totalResults, items });

/** A fake fetch that records requests and answers per call. */
function fakeFetch(...answers) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const next = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(url) : next;
  };
  return Object.assign(fn, { calls });
}

// ---------- mapping and classification (real items) ----------

test('real items: notation kept, recordings and non-score PDFs dropped', () => {
  assert.ok(toScoreItem(BAJAZET_MS), 'notated-music manuscript is kept');
  assert.ok(toScoreItem(ORFEO_A) && toScoreItem(ORFEO_B), '"Musical score" records are kept');
  assert.equal(toScoreItem(FIGARO_RECORDING), null, 'a gramophone recording is not a score');
  assert.equal(toScoreItem(VIVALDI_PDF_ARTICLE), null, 'a PDF article is not a score');
  assert.equal(toScoreItem({ id: '/x/y', type: 'TEXT', dcTypeLangAware: { en: ['notated music'] } }), null, 'no title -> dropped');
  assert.equal(toScoreItem({ id: '../evil', type: 'TEXT', title: ['x'], dcTypeLangAware: { en: ['score'] } }), null, 'unsafe id -> dropped');
});

test('real manuscript: institution, document type, creators without roles, rights, digital access', () => {
  const r = toScoreItem(BAJAZET_MS);
  assert.equal(r.title.startsWith('Il Bajazet, Excerpts'), true);
  assert.equal(r.composer, null, 'Europeana gives no roles: no composer is claimed');
  assert.deepEqual(r.creators.slice(0, 2), ['Agostino Piovene', 'Andrea Bernasconi']);
  assert.equal(r.institution, 'Bavarian State Library');
  assert.equal(r.documentType, 'Music manuscript');
  assert.match(r.licence, /^CC BY-NC-SA \(http:\/\/creativecommons\.org\/licenses\/by-nc-sa\/4\.0\/\)$/);
  assert.equal(r.attribution, 'Bavarian State Library · via German Digital Library · Europeana');
  assert.deepEqual(r.access, { status: 'digital-score', label: 'View digital score', url: 'http://mdz-nbn-resolving.de/urn:nbn:de:bvb:12-bsb00107174-8' });
  assert.equal(r.pageUrl, `https://www.europeana.eu/item${BAJAZET_MS.id}`);
  assert.deepEqual(r.files, [], 'page images are not offered as a download');
});

test('real record without digital media: "View at source" (the institution page), no download', () => {
  const r = toScoreItem(ORFEO_A);
  assert.deepEqual([r.access.status, r.access.label, r.access.url], ['source-page', 'View at source', 'http://digitale.bnc.roma.sbn.it/tecadigitale/spartito/BVE0312455/1']);
  assert.equal(r.institution, 'National Central Library of Rome');
  assert.deepEqual(r.files, []);
  const recordOnly = toScoreItem({ ...ORFEO_A, edmIsShownAt: undefined });
  assert.deepEqual([recordOnly.access.status, recordOnly.access.label, recordOnly.access.url], ['record', 'View archival record', `https://www.europeana.eu/item${ORFEO_A.id}`]);
});

test('creator names: major-language labels only (no transliterations)', () => {
  const keyed = { dcCreator: [], edmAgentLabelLangAware: { de: ['Purcell, Henry', 'Henry Purcell'], lv: ['Henrijs Pērsels'], ru: ['Генри Пёрселл'], fr: ['Henry Purcell'] } };
  assert.deepEqual(creatorNames(keyed), ['Purcell, Henry']);
});

test('"Download PDF" only when Europeana reports the media type as PDF', () => {
  const pdfScore = { ...ORFEO_B, id: '/9/pdf_score', edmIsShownBy: ['https://example.org/score.pdf'], edmIsShownAt: ['https://example.org/view'] };
  assert.equal(toScoreItem(pdfScore).access.status, 'digital-score', 'a .pdf ending alone is not verified');
  const verified = toScoreItem(pdfScore, new Set(['/9/pdf_score']));
  assert.deepEqual(verified.access, { status: 'pdf', label: 'Download PDF', url: 'https://example.org/score.pdf' });
  assert.deepEqual(verified.files, [{ format: 'pdf', kind: 'pdf', url: 'https://example.org/score.pdf' }]);
});

test('helpers: Solr syntax removed from user text; rights labelled; creator names without URIs', () => {
  assert.equal(toQueryText('who:"Vivaldi" AND (Bajazet) OR *'), 'who Vivaldi Bajazet');
  assert.equal(rightsLabel('http://rightsstatements.org/vocab/InC/1.0/'), 'In Copyright (http://rightsstatements.org/vocab/InC/1.0/)');
  assert.equal(rightsLabel(null), null);
  assert.deepEqual(creatorNames({ dcCreator: ['https://d-nb.info/gnd/1', 'Purcell, Henry'], edmAgentLabel: [{ def: 'Henry Purcell' }, { def: 'Генри Пёрселл' }] }), ['Purcell, Henry']);
});

// ---------- adapter: requests, errors, secrets ----------

test('search: X-Api-Key header, notation filter, no key in the URL; key-bearing fields never returned', async () => {
  const fetchFn = fakeFetch(json(page([BAJAZET_MS, FIGARO_RECORDING, ORFEO_A], 3)));
  const eu = createEuropeanaSearch({ apiKey: KEY, fetchFn });
  const { items, hasMore } = await eu.search({ q: 'Bajazet', limit: 10, offset: 0 });
  assert.equal(fetchFn.calls.length, 1);
  const url = new URL(fetchFn.calls[0].url);
  assert.equal(url.origin + url.pathname, 'https://api.europeana.eu/record/v2/search.json');
  assert.deepEqual([url.searchParams.get('query'), url.searchParams.get('profile'), url.searchParams.get('start')], ['Bajazet', 'rich', '1']);
  assert.match(url.searchParams.get('qf'), /^what:\("notated music"/);
  assert.equal(url.searchParams.has('wskey'), false);
  assert.equal(fetchFn.calls[0].headers['X-Api-Key'], KEY);
  assert.deepEqual(items.map((i) => i.access.status), ['digital-score', 'source-page']);
  assert.equal(hasMore, false);
  const out = JSON.stringify(items);
  assert.doesNotMatch(out, /FIXTURE-KEY|wskey|utm_campaign|api\.europeana\.eu\/record/, 'link and guid are never used');
});

test('verified PDF: a second, filtered request confirms which items have PDF media', async () => {
  const pdfScore = { ...ORFEO_B, id: '/9/pdf_score', edmIsShownBy: ['https://example.org/score.pdf'] };
  const fetchFn = fakeFetch(json(page([pdfScore, BAJAZET_MS])), json(page([pdfScore])));
  const { items } = await createEuropeanaSearch({ apiKey: KEY, fetchFn }).search({ q: 'Orfeo', limit: 5, offset: 0 });
  assert.match(new URL(fetchFn.calls[1].url).search, /qf=MIME_TYPE%3Aapplication%2Fpdf/);
  assert.deepEqual(items.map((i) => i.access.status), ['pdf', 'digital-score']);
  const failing = fakeFetch(json(page([pdfScore])), json({}, 503));
  const unverified = await createEuropeanaSearch({ apiKey: KEY, fetchFn: failing }).search({ q: 'Orfeo', limit: 5, offset: 0 });
  assert.equal(unverified.items[0].access.status, 'digital-score', 'when verification fails, no PDF claim');
});

test('empty results, incomplete metadata and duplicates', async () => {
  assert.deepEqual(await createEuropeanaSearch({ apiKey: KEY, fetchFn: fakeFetch(json(page([]))) }).search({ q: 'nothing', limit: 5, offset: 0 }), { items: [], hasMore: false });
  const sparse = { id: '/1/sparse', type: 'TEXT', title: ['A score'], dcTypeLangAware: { en: ['notated music'] } };
  const { items } = await createEuropeanaSearch({ apiKey: KEY, fetchFn: fakeFetch(json(page([sparse, sparse, BAJAZET_MS]))) }).search({ q: 'x', limit: 5, offset: 0 });
  assert.equal(items.length, 2, 'the duplicate record is dropped');
  assert.deepEqual([items[0].institution, items[0].licence, items[0].date, items[0].creators, items[0].access.status], [null, null, null, [], 'record']);
  assert.deepEqual(await createEuropeanaSearch({ apiKey: KEY, fetchFn: fakeFetch(json(page([]))) }).search({ q: ' ** ', limit: 5, offset: 0 }), { items: [], hasMore: false });
});

test('errors: missing key, 401/403, 429, 5xx, timeout and malformed JSON; no secret in any message', async () => {
  const run = (answer) => createEuropeanaSearch({ apiKey: KEY, fetchFn: fakeFetch(answer) }).search({ q: 'x', limit: 5, offset: 0 });
  const noKey = fakeFetch(json(page([])));
  await assert.rejects(createEuropeanaSearch({ fetchFn: noKey }).search({ q: 'x', limit: 5, offset: 0 }), SourceNotConfiguredError);
  assert.equal(noKey.calls.length, 0, 'no request without a key');
  const errors = [];
  for (const [answer, type, text] of [
    [json({ success: false, error: 'Unauthorized', code: 'invalid_apikey' }, 401), SourceAuthError, /rejected the API key \(HTTP 401\)/],
    [json({}, 403), SourceAuthError, /HTTP 403/],
    [json({}, 429), SourceBusyError, /rate limit/],
    [json({}, 502), Error, /HTTP 502/],
    [Object.assign(new Error('t'), { name: 'TimeoutError' }), Error, /did not answer in time/],
    [{ ok: true, status: 200, text: async () => '<html>oops' }, Error, /malformed JSON/],
    [json({ success: false, error: 'boom' }), Error, /unexpected response/],
  ]) {
    await assert.rejects(run(answer), (e) => { errors.push(e.message); return e instanceof type && text.test(e.message); });
  }
  assert.doesNotMatch(errors.join(' '), new RegExp(KEY));
});

// ---------- federated search ----------

const listLocalWorks = async () => ({ data: [], page: { offset: 0, total: 0 } });

test('federated: Europeana results join the others; an unavailable or unconfigured Europeana breaks nothing', async () => {
  const imslp = { code: 'imslp', name: 'IMSLP', search: async () => ({ items: [{ title: 'Dido and Aeneas, Z.626', composer: 'Purcell, Henry', pageUrl: 'https://imslp.org/wiki/Dido', files: [] }], hasMore: false }) };
  const ok = await searchCatalogues({ listLocalWorks, externalSources: [imslp, createEuropeanaSearch({ apiKey: KEY, fetchFn: fakeFetch(json(page([BAJAZET_MS]))) })] }, { q: 'Dido' });
  assert.deepEqual(ok.results.map((r) => r.source), ['imslp', 'europeana']);
  const eu = ok.results[1];
  assert.deepEqual([eu.institution, eu.documentType, eu.access.label, eu.creators[0]], ['Bavarian State Library', 'Music manuscript', 'View digital score', 'Agostino Piovene']);

  const logged = [];
  const down = await searchCatalogues({ listLocalWorks, logger: { error: (m) => logged.push(m) }, externalSources: [imslp, createEuropeanaSearch({ apiKey: KEY, fetchFn: fakeFetch(json({}, 500)) })] }, { q: 'Dido' });
  assert.deepEqual(down.sources.map((s) => `${s.source}:${s.status}`), ['local:ok', 'imslp:ok', 'openscore-lieder:skipped', 'europeana:unavailable', 'internet-archive:skipped']);
  assert.equal(down.results.length, 1);
  assert.doesNotMatch(logged.join(' '), new RegExp(KEY));

  const unconfigured = await searchCatalogues({ listLocalWorks, externalSources: [imslp, createEuropeanaSearch({})] }, { q: 'Dido' });
  assert.equal(unconfigured.sources.find((s) => s.source === 'europeana').status, 'not-configured');
  // Europeana aggregates IMSLP: its copy of an IMSLP record is merged into the IMSLP result.
  const imslpCopy = { ...ORFEO_A, id: '/9/imslp_copy', title: ['Dido and Aeneas, Z.626 (Purcell, Henry)'], dataProvider: ['IMSLP/Petrucci Music Library'], edmIsShownAt: ['https://imslp.org/wiki/Dido'] };
  const merged = await searchCatalogues({ listLocalWorks, externalSources: [imslp, createEuropeanaSearch({ apiKey: KEY, fetchFn: fakeFetch(json(page([imslpCopy]))) })] }, { q: 'Dido' });
  assert.equal(merged.results.length, 1);
  assert.deepEqual(merged.results[0].alsoAt.map((a) => [a.source, a.pageUrl]), [['europeana', 'https://www.europeana.eu/item/9/imslp_copy']]);
  const limited = await searchCatalogues({ listLocalWorks, externalSources: [createEuropeanaSearch({ apiKey: KEY, fetchFn: fakeFetch(json({}, 429)) })] }, { q: 'Dido' });
  assert.equal(limited.sources.find((s) => s.source === 'europeana').status, 'busy');
});

// ---------- Georgio ----------

test('Georgio searches Europeana and explains access honestly, without naming a composer from role-less creators', async () => {
  const deps = {
    listLocalWorks,
    externalSources: [createEuropeanaSearch({ apiKey: KEY, fetchFn: fakeFetch(json(page([BAJAZET_MS, ORFEO_A]))) })],
    workDetails: {},
    logger: { error() {} },
  };
  const turn = await runConversationTurn(deps, { message: 'Bajazet', sources: ['europeana'] });
  assert.deepEqual(turn.results.map((r) => r.source), ['europeana', 'europeana']);
  assert.match(turn.reply, /Music manuscript, Bavarian State Library; a digitised score can be viewed at the institution; creators listed without roles: Agostino Piovene/);
  assert.ok(turn.reply.includes("only the institution's catalogue page (digital notation not confirmed)"));
  assert.doesNotMatch(turn.reply, /Download PDF|\(Agostino Piovene\)|\(Andrea Bernasconi\)/);
  assert.equal(turn.state.lastResults[0].source, 'europeana');
});

// ---------- Development Assistant ----------

function devCtx(env, eu) {
  return {
    env,
    run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    fetch: async (url, init) => (/europeana/.test(url) ? eu.raw(init) : { ok: true, status: 200, headers: new Headers(), text: async () => '{}' }),
    // A healthy Internet Archive returns nothing for its non-music probe ("... test scores").
    createSource: (code) => (code === 'europeana' ? eu.source : { search: async ({ q }) => ({ items: code === 'internet-archive' && /test scores/.test(q) ? [] : [code === 'internet-archive'
      ? { title: 'T', composer: null, pageUrl: 'https://archive.org/details/t', files: [], access: { status: 'record', label: 'View archival record', url: 'https://archive.org/details/t' } }
      : { title: 'T', composer: 'C', pageUrl: code === 'imslp' ? 'https://imslp.org/wiki/T' : 'https://github.com/x', files: [] }] }) }),
    openDb: async () => ({ query: async () => ({ rows: [{ n: 0 }] }), end: async () => {} }),
  };
}

test('Development Assistant: an unconfigured key is a limitation, not an outage', async () => {
  const report = await runDevAssistant(devCtx({}, { source: createEuropeanaSearch({}), raw: () => { throw new Error('must not probe'); } }), { task: 'integrations' });
  const step = report.steps.find((s) => s.args.source === 'europeana');
  assert.equal(step.result.status, 'skipped');
  assert.match(step.result.summary, /not configured.*configuration limitation, not an outage/);
  assert.equal(report.stopReason, 'healthy');
  assert.match(report.recommendations.map((r) => r.text).join(' '), /Europeana is not configured here/);
});

test('Development Assistant: a rejected key is diagnosed as authentication, specific to Europeana; the key is not printed', async () => {
  const sent = [];
  const eu = {
    source: createEuropeanaSearch({ apiKey: KEY, fetchFn: fakeFetch(json({ success: false }, 401)) }),
    raw: (init) => { sent.push(init.headers); return { ok: false, status: 401, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' }; },
  };
  const report = await runDevAssistant(devCtx({ EUROPEANA_API_KEY: KEY }, eu), { task: 'integrations' });
  const tools = report.steps.map((s) => `${s.tool}:${s.args.source ?? s.args.scope}:${s.args.mode ?? ''}:${s.result.status}`);
  assert.deepEqual(tools, ['check_external_source:imslp::pass', 'check_external_source:openscore-lieder::pass', 'check_external_source:europeana::fail', 'check_external_source:europeana:raw:fail', 'check_database_readonly:integrity::pass']);
  assert.equal(sent[0]['X-Api-Key'], KEY, 'the raw probe authenticates with the header');
  const text = report.recommendations.map((r) => r.text).join(' ');
  assert.match(text, /Europeana rejects the API key.*specific to Europeana/);
  assert.doesNotMatch(JSON.stringify(report), new RegExp(KEY));

  const limited = await callTool('check_external_source', { source: 'europeana', mode: 'raw' }, devCtx({ EUROPEANA_API_KEY: KEY }, { raw: () => ({ ok: false, status: 429, headers: new Headers(), text: async () => '' }) }));
  assert.match(limited.summary, /rate limit reached \(HTTP 429\)/);
});
