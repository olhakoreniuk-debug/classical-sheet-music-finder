// 007 Georgio: vocabulary, query interpretation, IMSLP page parsing, MusicXML
// analysis, deep search and tools. Offline: fixtures mirror the structure of
// the live IMSLP pages read on 04/12/2026 (shortened excerpts).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { createImslpSearch, buildSearchUrl } from '../src/adapters/imslp/imslpSearch.js';
import { parseImslpWorkPage, parsePartLabel, stripWiki } from '../src/adapters/imslp/imslpWorkPage.js';
import { createMusicXmlAnalyzer, scoreFromMxl } from '../src/adapters/musicxml/musicXmlFiles.js';
import { buildLiederIndex, liederWorkRecord } from '../src/adapters/openscore/liederCatalog.js';
import { deepSearch, evaluateCriteria } from '../src/core/georgio/deepSearch.js';
import { createGeorgioTools } from '../src/core/georgio/tools.js';
import { analyzeMusicXml } from '../src/core/music/analyzeMusicXml.js';
import { interpretQuery } from '../src/core/music/interpretQuery.js';
import { keyFromFifths, parseKey, sameKey, termsFromImslpTags } from '../src/core/music/vocabulary.js';
import { loadContract } from '../src/web/contract.js';
import { createApp } from '../src/web/createApp.js';
import { createIdempotencyStore } from '../src/web/idempotency.js';

// ---------- fixtures ----------

const BAJAZET_TITLE = 'Bajazet/Il Tamerlano, RV 703 (Vivaldi, Antonio)';
const BAJAZET = `{{Attrib|This is a pasticcio by {{LinkComp|Antonio|Vivaldi}} with music by {{LinkComp|Riccardo|Broschi}}, {{LinkComp|Geminiano|Giacomelli}} and {{LinkComp|Johann Adolph|Hasse}}.}}
{{#fte:imslppage
| *****FILES***** =
===Full Scores===
====Aria (Irene): Sposa son disprezzata====
{{#fte:imslpfile
|File Name 1=PMLP531385-sposa_full.pdf
|Editor={{LinkEd|Andrey|Sharapov||}}
|Copyright=Public Domain
|Misc. Notes=
}}
===Arrangements and Transcriptions===
====Selections====
=====For Bass and Piano (Devine)=====
{{#fte:imslpfile
|File Name 1=PMLP531385-devine.pdf
|File Description 1=Aria di Bajazette (Atto II, sc. 8) - A suoi piedi, padre esangue
|Arranger={{LinkArr|Philippe|Devine|1950|}}
|Editor=
}}
====Aria (Irene): Sposa Son Disprezzata====
=====For Cello and Piano (Cellofun.eu)=====
{{#fte:imslpfile
|File Name 1=PMLP531385-sposa_PNO_SCORE.pdf
|File Name 2=PMLP531385-vivaldi_sposa_complete_XML.zip
|Arranger={{LinkArr|Cellofun.eu||1959|}}
|Copyright=Creative Commons Attribution-NonCommercial 4.0
|Misc. Notes=In the original key. Three versions of the cello part are offered.
}}
|Work Title=Il Bajazet ; Il Tamerlano
|Opus/Catalogue Number=RV 703
|Key=
|Number of Movements/Sections=3 Acts (each with 12, 10, 15 scenes)
|First Performance=1735 Carnival {{FirstPerf|1735|VerTF}}
|Extra Information=A 'pasticcio' which includes items borrowed from the following
# {{LinkWork|Merope||Giacomelli|Geminiano|1}}
|Librettist={{LinkLib|Agostino|Piovene}} (1671-1721)
|Language=Italian
|Piece Style=Baroque
|Instrumentation=voices, orchestra
|Tags=operas ; vv orch ; it ; pasticcios
}}`;

const MEROPE_TITLE = 'Merope (Giacomelli, Geminiano)';
const MEROPE = `{{#fte:imslppage
| *****FILES***** =
====Selections====
{{#fte:imslpfile
|File Name 1=PMLP409065-AAA_Giacomelli_Aria_Merope_II.pdf
|File Description 1=Aria: Sposa, non mi conosci
|Editor=Kingfisher
|Misc. Notes=Transcription after a contemporary manuscript. - Antonio Vivaldi used this aria in his opera "Bajazet", with some changes to the text ("Sposa son disprezzata") as well as to the music itself.
}}
|Work Title=Merope
|Librettist={{LinkLib|Apostolo|Zeno|1668|1750}}; revised by {{LinkLib|Domenico|Lalli|1679|1741}}
|Language=Italian
|Piece Style=Baroque
|Instrumentation=7 voices, chorus, orchestra
|Tags=opera seria ; vv ch orch ; it
}}`;

function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(text));
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(data.length, 18); local.writeUInt16LE(nameBuf.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(8, 10); dir.writeUInt32LE(data.length, 20); dir.writeUInt16LE(nameBuf.length, 28); dir.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    central.push(dir, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const dirBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(dirBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dirBuf, end]);
}

const MUSICXML = `<score-partwise><part-list>
<score-part id="P1"><part-name>Soprano</part-name></score-part>
<score-part id="P2"><part-name>Piano</part-name></score-part></part-list>
<part id="P1"><measure><attributes><key><fifths>-1</fifths><mode>minor</mode></key></attributes>
<note><pitch><step>D</step><octave>4</octave></pitch><lyric><text>Spo</text></lyric></note>
<note><pitch><step>B</step><alter>-1</alter><octave>5</octave></pitch></note>
<note><rest/></note></measure></part>
<part id="P2"><measure><note><pitch><step>D</step><octave>2</octave></pitch></note></measure></part>
</score-partwise>`;

// ---------- vocabulary and interpretation ----------

test('keys: English and German names, enharmonic equivalents, key signatures', () => {
  assert.equal(parseKey('E-flat major').label, 'E♭ major');
  assert.equal(parseKey('fis-moll').label, 'F♯ minor');
  assert.equal(parseKey('Es-Dur').label, 'E♭ major');
  assert.equal(parseKey('B-Dur').label, 'B♭ major', 'German B is B-flat');
  assert.equal(parseKey('h-moll').label, 'B minor');
  assert.ok(sameKey(parseKey('F sharp major'), parseKey('G flat major')));
  assert.ok(!sameKey(parseKey('D minor'), parseKey('D major')));
  assert.equal(keyFromFifths(-1, 'minor').label, 'D minor');
  assert.equal(keyFromFifths(3).label, 'A major');
  assert.equal(parseKey('something'), null);
});

test('IMSLP tags map to genres, instruments and voices', () => {
  assert.deepEqual(termsFromImslpTags('operas ; vv orch ; it ; pasticcios'), { genres: ['opera', 'pasticcio'], instruments: ['voice', 'orchestra'], voices: [] });
  assert.deepEqual(termsFromImslpTags('opera seria ; vv ch orch ; it').instruments, ['voice', 'choir', 'orchestra']);
});

test('interpretQuery turns the example requests into structured criteria', () => {
  const vivaldi = interpretQuery('Find soprano arias by Vivaldi.');
  assert.deepEqual([vivaldi.composer, vivaldi.genres, vivaldi.voices], ['Vivaldi', ['aria'], ['soprano']]);
  assert.equal(vivaldi.searchText, 'Vivaldi Aria', 'voice words are checked against details, not sent to title search');
  const mozart = interpretQuery('Find Mozart concert arias for soprano.');
  assert.equal(mozart.composer, 'Mozart');
  assert.ok(mozart.genres.includes('concert-aria'));
  const satb = interpretQuery('Find SATB a cappella works from the Renaissance.');
  assert.deepEqual([satb.voices, satb.periods, satb.aCappella], [['satb'], ['renaissance'], true]);
  const bach = interpretQuery('Find piano arrangements of Bach compositions.');
  assert.deepEqual([bach.instruments, bach.versionKinds, bach.searchText], [['piano'], ['arrangement'], 'bach']);
  assert.equal(interpretQuery('Find this composition in D minor.').key.label, 'D minor');
  assert.deepEqual(interpretQuery('Find works arranged by Philippe Devine').contributor, { role: 'arranger', name: 'Philippe Devine' });
  const baroque = interpretQuery('Find compositions from the Baroque period for soprano and orchestra.');
  assert.deepEqual([baroque.periods, baroque.voices, baroque.instruments, baroque.composer], [['baroque'], ['soprano'], ['orchestra'], null]);
  assert.equal(interpretQuery('Bajazet RV 703').catalogueNumber, 'RV 703');
  assert.equal(interpretQuery('"Sposa son disprezzata"').title, 'Sposa son disprezzata');
  assert.equal(interpretQuery('Find this composition in D minor.').searchText, null, 'nothing specific to search for');
});

// ---------- IMSLP work pages ----------

test('stripWiki keeps names and removes markup', () => {
  assert.equal(stripWiki('{{LinkArr|Philippe|Devine|1950|}}'), 'Philippe Devine');
  assert.equal(stripWiki('1735 Carnival {{FirstPerf|1735|VerTF}}'), '1735 Carnival');
  assert.equal(stripWiki('[[wikipedia:Bajazet_(opera)|Wikipedia article]]'), 'Wikipedia article');
});

test('parsePartLabel reads aria headings and file descriptions', () => {
  assert.deepEqual(parsePartLabel('Aria (Irene): Sposa son disprezzata'), { kind: 'aria', character: 'Irene', location: null, title: 'Sposa son disprezzata' });
  assert.deepEqual(parsePartLabel('Aria di Bajazette (Atto II, sc. 8) - A suoi piedi, padre esangue'), { kind: 'aria', character: 'Bajazette', location: 'Atto II, sc. 8', title: 'A suoi piedi, padre esangue' });
  assert.deepEqual(parsePartLabel('Aria: Sposa, non mi conosci'), { kind: 'aria', character: null, location: null, title: 'Sposa, non mi conosci' });
  assert.equal(parsePartLabel('Selections'), null);
});

test('IMSLP page: work fields, parts, versions with roles, relations and evidence', () => {
  const r = parseImslpWorkPage(BAJAZET, { pageTitle: BAJAZET_TITLE });
  assert.equal(r.pageUrl, 'https://imslp.org/wiki/Bajazet/Il_Tamerlano,_RV_703_(Vivaldi,_Antonio)');
  assert.equal(r.composer, 'Vivaldi, Antonio');
  assert.match(r.attributionNote, /pasticcio by Antonio Vivaldi with music by Riccardo Broschi, Geminiano Giacomelli and Johann Adolph Hasse/);
  assert.deepEqual([r.catalogueNumber, r.period, r.language, r.key], ['RV 703', 'baroque', 'Italian', null]);
  assert.deepEqual(r.genres, ['opera', 'pasticcio']);
  assert.deepEqual(r.contributors, [{ name: 'Agostino Piovene', role: 'librettist' }]);
  // Parts: heading spellings "Sposa son" / "Sposa Son" are one part, verified.
  const sposa = r.parts.filter((p) => /sposa/i.test(p.title));
  assert.equal(sposa.length, 1);
  assert.deepEqual([sposa[0].kind, sposa[0].character, sposa[0].verified], ['aria', 'Irene', true]);
  assert.ok(r.parts.some((p) => p.character === 'Bajazette' && p.location === 'Atto II, sc. 8'));
  // Versions: arrangers stay arrangers; versions are not merged.
  const arrangements = r.versions.filter((v) => v.kind === 'arrangement');
  assert.deepEqual(arrangements.map((v) => v.contributors), [[{ name: 'Philippe Devine', role: 'arranger' }], [{ name: 'Cellofun.eu', role: 'arranger' }]]);
  assert.equal(arrangements[1].keyNote, 'In the original key. Three versions of the cello part are offered.');
  assert.deepEqual(arrangements[1].files.map((f) => `${f.format}:${f.kind}:${f.url}`), ['pdf:pdf:null', 'other:other:null']);
  assert.equal(r.versions.find((v) => v.kind === 'full-score').contributors[0].role, 'editor');
  assert.ok(!r.versions.flatMap((v) => v.contributors).some((c) => c.role === 'composer'));
  // Relations come from {{LinkWork}} with the source's wording as evidence.
  assert.deepEqual(r.relatedWorks.map((w) => [w.relation, w.title, w.composer, w.pageUrl]), [['borrows-from', 'Merope', 'Giacomelli, Geminiano', 'https://imslp.org/wiki/Merope_(Giacomelli,_Geminiano)']]);
  assert.match(r.relatedWorks[0].evidence[0].excerpt, /borrowed from/);
});

test('IMSLP page: a file description names the aria; a note records its reuse', () => {
  const r = parseImslpWorkPage(MEROPE, { pageTitle: MEROPE_TITLE });
  assert.deepEqual(r.parts.map((p) => p.title), ['Sposa, non mi conosci']);
  assert.deepEqual(r.contributors, [{ name: 'Apostolo Zeno', role: 'librettist' }], '"revised by" is not mislabelled');
  assert.deepEqual(r.relatedWorks.map((w) => [w.relation, w.title, w.pageUrl]), [['reused-in', 'Bajazet', null]]);
  assert.match(r.relatedWorks[0].evidence[0].excerpt, /\("Sposa son disprezzata"\)/);
  assert.deepEqual(r.versions[0].contents, ['Aria: Sposa, non mi conosci']);
});

// ---------- IMSLP search: title first, then page text ----------

test('IMSLP search falls back to page text when no title matches (verified behaviour)', async () => {
  const urls = [];
  const imslp = createImslpSearch({
    now: () => 0, sleep: async () => {},
    fetchFn: async (url) => {
      urls.push(url);
      const hits = url.includes('srwhat=text') ? [{ ns: 0, title: MEROPE_TITLE }, { ns: 0, title: BAJAZET_TITLE }] : [];
      return { ok: true, text: async () => JSON.stringify({ query: { search: hits } }) };
    },
    minIntervalMs: 0,
  });
  const result = await imslp.search({ q: 'Sposa son disprezzata', limit: 5, offset: 0, patient: true });
  assert.equal(urls.length, 2);
  assert.doesNotMatch(urls[0], /srwhat/);
  assert.match(urls[1], /srwhat=text/);
  assert.equal(result.matchedBy, 'page-text');
  assert.equal(result.hasMore, false);
  assert.deepEqual(result.items.map((i) => i.title), ['Merope', 'Bajazet/Il Tamerlano, RV 703']);
  assert.match(buildSearchUrl({ q: 'x', limit: 1, offset: 0, what: 'text' }), /srwhat=text/);
});

// ---------- MusicXML ----------

test('MusicXML analysis: key signature, vocal part and range are calculated, not catalogued', () => {
  const a = analyzeMusicXml(MUSICXML);
  assert.equal(a.basis, 'calculated');
  assert.deepEqual(a.keySignatures, [{ label: 'D minor', fifths: -1, mode: 'minor' }]);
  assert.deepEqual(a.parts.map((p) => [p.name, p.vocal, p.range?.lowest, p.range?.highest]), [['Soprano', true, 'D4', 'A♯5'], ['Piano', false, 'D2', 'D2']]);
  assert.match(a.caveat, /not a tonal analysis/);
  const noMode = analyzeMusicXml('<part id="P1"><key><fifths>-2</fifths></key></part>');
  assert.equal(noMode.keySignatures[0].label, 'B♭ major (or relative minor)');
});

test('.mxl archives are opened via META-INF/container.xml; only allowed hosts are fetched', async () => {
  const mxl = zip({ 'META-INF/container.xml': '<container><rootfiles><rootfile full-path="score.xml"/></rootfiles></container>', 'score.xml': MUSICXML });
  assert.match(scoreFromMxl(mxl), /<score-partwise>/);
  const calls = [];
  const analyzer = createMusicXmlAnalyzer({ fetchFn: async (url) => { calls.push(url); return { ok: true, arrayBuffer: async () => mxl }; } });
  const ok = await analyzer.analyze({ url: 'https://raw.githubusercontent.com/OpenScore/Lieder/main/scores/x/lc1.mxl' });
  assert.equal(ok.keySignatures[0].label, 'D minor');
  await assert.rejects(analyzer.analyze({ url: 'http://169.254.169.254/latest.mxl' }), /not allowed/);
  await assert.rejects(analyzer.analyze({ url: 'https://example.com/a.mxl' }), /not allowed/);
  assert.equal(calls.length, 1);
});

// ---------- Lieder records ----------

test('Lieder record: collection (song cycle) relation, lyricist, language, files', () => {
  const [entry] = buildLiederIndex({
    scores: { 111: { path: 'Schubert,_Franz/Winterreise,_D.911/01_Gute_Nacht', set_id: 3, lyricist: 'Wilhelm Müller', language: 'DE', instruments: 'Voice, Piano' } },
    sets: { 3: { name: 'Winterreise, D.911', composer_id: 10 } },
    composers: { 10: { name: 'Franz Schubert' } },
  });
  const r = liederWorkRecord(entry);
  assert.deepEqual([r.title, r.composer, r.language, r.genres, r.instruments], ['Gute Nacht', 'Schubert, Franz', 'DE', ['art-song'], ['piano', 'voice']]);
  assert.deepEqual(r.contributors, [{ name: 'Wilhelm Müller', role: 'lyricist' }]);
  assert.deepEqual(r.relatedWorks.map((w) => [w.relation, w.title]), [['collection', 'Winterreise, D.911']]);
  assert.match(r.relatedWorks[0].pageUrl, /tree\/main\/scores\/Schubert%2C_Franz\/Winterreise%2C_D.911$/);
  assert.deepEqual(r.versions[0].files.map((f) => f.format), ['mxl', 'mscz']);
});

// ---------- deep search: the mandatory acceptance case ----------

function acceptanceDeps() {
  const pages = {
    'https://imslp.org/wiki/Bajazet/Il_Tamerlano,_RV_703_(Vivaldi,_Antonio)': parseImslpWorkPage(BAJAZET, { pageTitle: BAJAZET_TITLE }),
    'https://imslp.org/wiki/Merope_(Giacomelli,_Geminiano)': parseImslpWorkPage(MEROPE, { pageTitle: MEROPE_TITLE }),
  };
  const imslpItem = (pageTitle) => {
    const [title, composer] = /^(.*) \((.*)\)$/.exec(pageTitle).slice(1);
    return { title, composer, pageUrl: parseImslpWorkPage('', { pageTitle }).pageUrl, licence: null, attribution: 'IMSLP', files: [], filesListed: false };
  };
  return {
    listLocalWorks: async () => ({ data: [], page: { offset: 0, total: 0 } }),
    externalSources: [
      { code: 'imslp', name: 'IMSLP', search: async ({ patient }) => { assert.equal(patient, true); return { items: [imslpItem(MEROPE_TITLE), imslpItem(BAJAZET_TITLE)], hasMore: false }; } },
      { code: 'openscore-lieder', name: 'OpenScore Lieder', search: async () => ({ items: [], hasMore: false }) },
    ],
    workDetails: { imslp: { getWork: async ({ pageUrl }) => structuredClone(pages[pageUrl]) ?? null } },
    logger: { error() {} },
  };
}

test('ACCEPTANCE "Sposa son disprezzata": the aria leads to Bajazet (parent) and Merope (original), with evidence', async () => {
  const response = await deepSearch(acceptanceDeps(), { q: 'Sposa son disprezzata' });
  const [bajazet, merope] = response.results;

  assert.equal(bajazet.title, 'Bajazet/Il Tamerlano, RV 703');
  assert.equal(bajazet.matchType, 'part', 'found as the opera that contains the aria');
  assert.deepEqual(bajazet.matchedParts.map((p) => [p.kind, p.character, p.verified]), [['aria', 'Irene', true]]);
  assert.match(bajazet.details.attributionNote, /pasticcio/, 'attribution uncertainty is preserved');
  assert.equal(bajazet.details.relatedWorks[0].foundInResults.title, 'Merope');

  assert.equal(merope.title, 'Merope');
  assert.equal(merope.composer, 'Giacomelli, Geminiano');
  assert.equal(merope.matchType, 'mention', 'found through the source note about the reuse');
  assert.match(merope.mentions[0].excerpt, /Antonio Vivaldi used this aria in his opera "Bajazet"/);
  assert.match(merope.mentions[0].field, /Aria: Sposa, non mi conosci/, 'the original aria title is named');
  assert.deepEqual(merope.details.parts.map((p) => p.title), ['Sposa, non mi conosci']);
  assert.equal(merope.details.relatedWorks[0].foundInResults.title, 'Bajazet/Il Tamerlano, RV 703');

  // Distinct versions are kept; no key or voice type is invented.
  assert.equal(bajazet.details.versions.filter((v) => v.kind === 'arrangement').length, 2);
  assert.equal(bajazet.details.key, null);
  assert.equal(bajazet.calculated, null);
});

test('ACCEPTANCE: a voice request is "unknown" unless a source states it; a stated mismatch excludes', async () => {
  const response = await deepSearch(acceptanceDeps(), { q: 'Sposa son disprezzata', filters: { voice: 'soprano' } });
  const bajazet = response.results.find((r) => r.title.startsWith('Bajazet'));
  assert.deepEqual(bajazet.criteria, [{ criterion: 'voice: Soprano', status: 'unknown', basis: null }]);

  const romantic = await deepSearch(acceptanceDeps(), { q: 'Sposa son disprezzata', filters: { period: 'romantic' } });
  assert.equal(romantic.results.length, 0, 'both works are stated to be Baroque');
  assert.match(romantic.notes.join(' '), /left out/);
});

test('evaluateCriteria: composer via attribution note, genre via parts, key from catalogue or calculation', () => {
  const record = parseImslpWorkPage(BAJAZET, { pageTitle: BAJAZET_TITLE });
  const criteria = { ...interpretQuery('arias by Giacomelli'), key: parseKey('D minor') };
  const out = evaluateCriteria(criteria, record, { keySignatures: [{ label: 'D minor', mode: 'minor' }] });
  assert.deepEqual(out.map((c) => `${c.criterion}=${c.status}/${c.basis}`), ['composer: Giacomelli=match/catalogue', 'genre: aria=match/catalogue', 'key: D minor=match/calculated']);
});

test('deep search asks for something specific instead of searching for nothing', async () => {
  const response = await deepSearch(acceptanceDeps(), { q: 'Find this composition in D minor.' });
  assert.equal(response.results.length, 0);
  assert.match(response.notes[0], /Please name a work/);
});

// ---------- tools ----------

test('tools: stable names and JSON schemas; read-only handlers', async () => {
  const tools = createGeorgioTools({ ...acceptanceDeps(), musicXml: createMusicXmlAnalyzer({ fetchFn: async () => { throw new Error('no network'); } }) });
  assert.deepEqual(tools.list().map((t) => t.name), ['search_scores', 'search_movements', 'get_work_metadata', 'get_parent_work', 'get_available_editions', 'analyze_musicxml_metadata']);
  assert.ok(tools.list().every((t) => t.inputSchema.type === 'object' && t.description.length > 20));
  const movements = await tools.call('search_movements', { title: 'Sposa son disprezzata' });
  assert.deepEqual(movements.results.map((r) => r.matchType), ['part', 'mention']);
  const parents = await tools.call('get_parent_work', { source: 'imslp', pageUrl: 'https://imslp.org/wiki/Merope_(Giacomelli,_Geminiano)' });
  assert.equal(parents[0].relation, 'reused-in');
  const editions = await tools.call('get_available_editions', { source: 'imslp', pageUrl: 'https://imslp.org/wiki/Bajazet/Il_Tamerlano,_RV_703_(Vivaldi,_Antonio)' });
  assert.ok(editions.some((v) => v.label === 'For Cello and Piano (Cellofun.eu)'));
  await assert.rejects(tools.call('get_work_metadata', { source: 'local', pageUrl: 'https://x' }), /source must be/);
  await assert.rejects(tools.call('analyze_musicxml_metadata', { url: 'https://example.com/a.mxl' }), /not allowed/);
  await assert.rejects(tools.call('nope'), /Unknown tool/);
});

// ---------- HTTP endpoint ----------

let server;
let base;
const requests = [];

before(async () => {
  const app = createApp({
    useCases: {
      listWorks: async () => ({ data: [], page: { total: 0, limit: 20, offset: 0 } }),
      getWork: async () => null, createWork: async () => null, listSources: async () => [],
      georgioSearch: (request) => { requests.push(request); return deepSearch(acceptanceDeps(), request); },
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

test('GET /georgio/search returns interpretation, results with evidence and source statuses', async () => {
  const response = await fetch(`${base}/georgio/search?q=Sposa%20son%20disprezzata&sources=imslp&voice=soprano`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ['query', 'interpretation', 'results', 'sources', 'notes']);
  assert.deepEqual(requests.at(-1), { q: 'Sposa son disprezzata', sources: ['imslp'], filters: { voice: 'soprano' } });
  assert.equal(body.results[0].matchType, 'part');
  assert.ok(body.results[0].details.evidence.length > 0);
});

test('GET /georgio/search validates its parameters', async () => {
  for (const query of ['', '?q=x&unknown=1', '?q=x&sources=nope', `?q=x&key=${'x'.repeat(41)}`]) {
    assert.equal((await fetch(`${base}/georgio/search${query}`)).status, 400, query);
  }
});
