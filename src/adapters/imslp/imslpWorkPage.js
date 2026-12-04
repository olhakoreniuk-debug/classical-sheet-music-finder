// IMSLP work pages -> WorkRecord (core/music/workModel.js).
//
// Reads a page's wikitext through api.php (action=query&prop=revisions), which
// robots.txt allows; never the file pages or files. The parser is pure and
// only records what the page states, with evidence:
//   - header fields (|Work Title=, |Opus/Catalogue Number=, |Key=, |Tags= ...);
//   - section headings: ===Full Scores=== / ===Arrangements and Transcriptions===
//     (version kind), ====Aria (Irene): Sposa son disprezzata==== (a part),
//     =====For Cello and Piano (Cellofun.eu)===== (an arrangement);
//   - file entries {{#fte:imslpfile ...}} with Editor, Arranger, Copyright, notes;
//   - {{LinkWork|...}} in "Extra Information" and reuse notes (related works).

import { cleanText, matchKey } from '../../core/search/searchCatalogues.js';
import { emptyWorkRecord, evidence } from '../../core/music/workModel.js';
import { termsFromImslpTags, parseKey, PERIODS } from '../../core/music/vocabulary.js';
import { createImslpGate, createTtlCache, parseWorkPageTitle, wikiPageUrl } from './imslpSearch.js';

const SOURCE = 'imslp';

/** "{{LinkComp|Antonio|Vivaldi}}" -> "Antonio Vivaldi"; strips other markup. */
export function stripWiki(text) {
  let s = String(text ?? '');
  s = s.replace(/\{\{Link(?:Comp|Lib|Ed|Arr|Trans|Pub|Perf)\|([^|}]*)\|([^|}]*)(?:\|[^}]*)?\}\}/g, (_, first, last) => cleanText(`${first} ${last}`) ?? '');
  s = s.replace(/\{\{LinkWork\|([^|}]*)\|[^|}]*\|([^|}]*)\|([^|}]*)(?:\|[^}]*)?\}\}/g, (_, title, last, first) => `${title} (${last}, ${first})`);
  for (let i = 0; i < 3; i += 1) s = s.replace(/\{\{[^{}]*\}\}/g, '');
  s = s.replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, '$1').replace(/\[https?:\/\/\S+\s+([^\]]+)\]/g, '$1');
  s = s.replace(/<br\s*\/?>/gi, '; ').replace(/<[^>]+>/g, '').replace(/''+/g, '');
  return cleanText(s);
}

const ROLE_FIELDS = { Arranger: 'arranger', Editor: 'editor', Translator: 'translator', Orchestrator: 'orchestrator' };
const PART_KINDS = /^(aria|arietta|arioso|recitative|recitativo|duet|duetto|trio|terzetto|quartet|chorus|coro|sinfonia|overture|ouverture|ballet|march|cavatina|cabaletta|scena|finale|movement|song)\b/i;
const VERSION_OF_CATEGORY = [
  [/arrangements|transcriptions/i, 'arrangement'], [/vocal scores?/i, 'vocal-score'], [/full scores?/i, 'full-score'],
  [/parts/i, 'parts'], [/accompaniments?/i, 'accompaniment'], [/librett/i, 'libretto'], [/selections/i, 'selection'],
];

function formatOf(fileName) {
  const ext = fileName.split('.').pop().toLowerCase();
  if (ext === 'pdf') return { format: 'pdf', kind: 'pdf' };
  if (ext === 'mxl' || ext === 'musicxml' || ext === 'xml') return { format: ext === 'mxl' ? 'mxl' : 'musicxml', kind: 'notation' };
  if (ext === 'mid' || ext === 'midi') return { format: 'midi', kind: 'notation' };
  if (['mp3', 'ogg', 'flac', 'wav', 'm4a'].includes(ext)) return { format: 'other', kind: 'audio' };
  return { format: 'other', kind: 'other' };
}

/** "Aria (Irene): Sposa son disprezzata" / "Aria di Bajazette (Atto II, sc. 8) - A suoi piedi". */
export function parsePartLabel(label) {
  const text = cleanText(label);
  if (!text) return null;
  let m = /^([^():]+?)\s*\(([^)]+)\):\s*(.+)$/.exec(text);
  if (m && PART_KINDS.test(m[1])) return { kind: matchKey(m[1]).split(' ')[0], character: m[2], location: null, title: m[3] };
  m = /^([^():]+?)\s+di\s+([^()]+?)\s*\(([^)]+)\)\s*[-–]\s*(.+)$/.exec(text);
  if (m && PART_KINDS.test(m[1])) return { kind: matchKey(m[1]).split(' ')[0], character: m[2], location: m[3], title: m[4] };
  m = /^([^():]+?):\s*(.+)$/.exec(text);
  if (m && PART_KINDS.test(m[1])) return { kind: matchKey(m[1]).split(' ')[0], character: null, location: null, title: m[2] };
  if (PART_KINDS.test(text)) return { kind: matchKey(text).split(' ')[0], character: null, location: null, title: text };
  return null;
}

/** Notes such as: Antonio Vivaldi used this aria in his opera "Bajazet", ... ("Sposa son disprezzata"). */
const REUSE = /used this (?:aria|piece|work|movement|music)\s+in\s+(?:his|her|their)\s+(\w+)\s+["“']([^"”']+)["”']/i;

/**
 * @param {string} wikitext
 * @param {{ pageTitle: string, pageUrl?: string }} page
 * @returns {import('../../core/music/workModel.js').WorkRecord}
 */
export function parseImslpWorkPage(wikitext, { pageTitle, pageUrl = wikiPageUrl(pageTitle) }) {
  const { title: pageWorkTitle, composer } = parseWorkPageTitle(pageTitle);
  const record = emptyWorkRecord(SOURCE, pageWorkTitle, pageUrl);
  record.composer = composer;
  const ev = (field, excerpt) => evidence(SOURCE, pageUrl, field, excerpt);
  const lines = String(wikitext).split('\n');

  // ---------- header fields (single-line "|Name=value") ----------
  const field = (name) => {
    const line = lines.find((l) => l.startsWith(`|${name}=`));
    return line ? line.slice(name.length + 2) : null;
  };
  const set = (name, apply) => {
    const raw = field(name);
    const value = stripWiki(raw);
    if (value) {
      apply(value, raw);
      record.evidence.push(ev(name, value));
    }
  };
  set('Work Title', (v) => { if (matchKey(v) !== matchKey(record.title)) record.alternativeTitles.push(v); });
  set('Alternative Title', (v) => record.alternativeTitles.push(v));
  set('Opus/Catalogue Number', (v) => { record.catalogueNumber = v; });
  set('Key', (v) => { record.key = { label: parseKey(v)?.label ?? v, basis: 'catalogue' }; });
  set('Number of Movements/Sections', (v) => { record.structure = v; });
  set('First Performance', (v) => { record.firstPerformance = v.split(';')[0]; });
  set('Year/Date of Composition', (v) => { record.compositionDate = v; });
  set('Language', (v) => { record.language = v; });
  set('Instrumentation', (v) => { record.instrumentation = v; });
  set('Piece Style', (v) => { record.period = PERIODS.find((p) => matchKey(p.label) === matchKey(v))?.id ?? v; });
  set('Librettist', (v) => {
    for (const name of v.split(/;|<br>|\bwith texts of\b|\band\b/).map((n) => cleanText(n.replace(/\(.*?\)/g, ''))).filter(Boolean)) {
      if (!/revised by/i.test(name)) record.contributors.push({ name, role: 'librettist' });
    }
  });
  set('Tags', (v) => {
    const terms = termsFromImslpTags(v);
    record.genres = terms.genres;
    record.instruments = terms.instruments;
  });
  const attrib = /\{\{Attrib\|(.+)\}\}\s*$/m.exec(wikitext);
  if (attrib) {
    record.attributionNote = stripWiki(attrib[1]);
    record.evidence.push(ev('Attribution', record.attributionNote));
  }
  const extra = field('Extra Information');
  const extraIndex = lines.findIndex((l) => l.startsWith('|Extra Information='));
  if (extra !== null) {
    const block = [extra, ...lines.slice(extraIndex + 1).filter((_, i, all) => !all.slice(0, i + 1).some((l) => l.startsWith('|')))].join('\n');
    const borrowed = /borrow/i.test(block);
    for (const m of block.matchAll(/\{\{LinkWork\|([^|}]*)\|[^|}]*\|([^|}]*)\|([^|}]*)(?:\|[^}]*)?\}\}/g)) {
      const target = `${m[1]} (${m[2]}, ${m[3]})`;
      record.relatedWorks.push({
        title: m[1], composer: `${m[2]}, ${m[3]}`, pageUrl: wikiPageUrl(target),
        relation: borrowed ? 'borrows-from' : 'related', evidence: [ev('Extra Information', stripWiki(block))],
      });
    }
  }

  // ---------- sections and file entries ----------
  const headings = { 2: null, 3: null, 4: null, 5: null };
  const parts = new Map();
  const addPart = (label, how) => {
    const part = parsePartLabel(label);
    if (!part) return;
    const key = matchKey(part.title);
    const existing = parts.get(key);
    if (existing) {
      if (!existing.character && part.character) existing.character = part.character;
      if (!existing.location && part.location) existing.location = part.location;
      if (existing.evidence.length < 3) existing.evidence.push(ev(how, label));
      return;
    }
    parts.set(key, { ...part, title: cleanText(part.title), verified: true, evidence: [ev(how, label)] });
  };

  let entry = null;
  const finishEntry = () => {
    if (!entry) return;
    const f = entry.fields;
    const category = headings[3] ?? headings[2] ?? '';
    const kind = VERSION_OF_CATEGORY.find(([regex]) => regex.test(category))?.[1] ?? 'edition';
    const contributors = Object.entries(ROLE_FIELDS)
      .map(([name, role]) => ({ name: stripWiki(f[name]), role }))
      .filter((c) => c.name && !/^(anonymous|unknown)\b/i.test(c.name));
    const files = Object.keys(f).filter((k) => /^File Name \d+$/.test(k)).map((k) => {
      const name = cleanText(f[k]);
      return { name, ...formatOf(name), description: stripWiki(f[k.replace('Name', 'Description')]), url: null };
    });
    for (const file of files) if (file.description) addPart(file.description, 'File Description');
    const notes = stripWiki(f['Misc. Notes']);
    const keyNote = notes && /(original key|transpos|\bin [A-G](?:[- ]?(?:flat|sharp|♭|♯|b))?\s+(?:major|minor)\b)/i.exec(notes) ? notes : null;
    const reuse = notes ? REUSE.exec(notes) : null;
    if (reuse) {
      record.relatedWorks.push({
        title: reuse[2], composer: null, pageUrl: null, relation: 'reused-in', evidence: [ev('Misc. Notes', notes)],
      });
      const newTitle = /\(["“]([^"”]+)["”]\)/.exec(notes);
      if (newTitle) record.evidence.push(ev('Misc. Notes (text of the reuse)', notes));
    }
    record.versions.push({
      kind: entry.audio ? 'recording' : kind,
      label: headings[5] ? cleanText(headings[5]) : null,
      part: headings[4] ? cleanText(headings[4]) : null,
      contributors,
      files: files.map(({ description, ...file }) => file),
      contents: files.map((file) => file.description).filter(Boolean),
      keyNote,
      publisher: stripWiki(f['Publisher Information']),
      copyright: stripWiki(f.Copyright),
      notes,
    });
    entry = null;
  };

  for (const line of lines) {
    const heading = /^(={2,5})\s*([^=].*?)\s*\1\s*$/.exec(line);
    if (heading) {
      finishEntry();
      const level = heading[1].length;
      headings[level] = heading[2];
      for (let l = level + 1; l <= 5; l += 1) headings[l] = null;
      if (level === 4) addPart(heading[2], 'Section heading');
      continue;
    }
    if (/^\{\{#fte:imslp(file|audio)/.test(line)) {
      finishEntry();
      entry = { audio: line.includes('imslpaudio'), fields: {} };
      continue;
    }
    if (entry) {
      if (line.trim() === '}}') { finishEntry(); continue; }
      const m = /^\|([^=]+)=(.*)$/.exec(line);
      if (m) entry.fields[m[1].trim()] = m[2];
    }
  }
  finishEntry();
  record.parts = [...parts.values()];
  return record;
}

/** Fetches and parses work pages, sharing the IMSLP crawl-delay gate. */
export function createImslpWorkPages(options = {}) {
  const apiUrl = options.apiUrl ?? 'https://imslp.org/api.php';
  const fetchFn = options.fetchFn ?? fetch;
  const gate = options.gate ?? createImslpGate(options);
  const cache = createTtlCache(options.cacheTtlMs ?? 30 * 60_000, options.cacheSize ?? 100, gate.now);
  const userAgent = options.userAgent ?? 'classical-sheet-music-finder/0.1 (+https://github.com/olhakoreniuk-debug/classical-sheet-music-finder)';

  return {
    /** @param {{ pageUrl: string, signal?: AbortSignal, maxWaitMs?: number }} request */
    async getWork({ pageUrl, signal, maxWaitMs = 12_000 }) {
      const url = new URL(pageUrl);
      if (url.hostname !== 'imslp.org' || !url.pathname.startsWith('/wiki/')) throw new Error('Not an IMSLP work page URL');
      const title = decodeURIComponent(url.pathname.slice('/wiki/'.length)).replace(/_/g, ' ');
      const cached = cache.get(title);
      if (cached) return cached;
      await gate.take(maxWaitMs);
      const params = new URLSearchParams({ action: 'query', prop: 'revisions', rvprop: 'content', redirects: '1', format: 'json', titles: title });
      const response = await fetchFn(`${apiUrl}?${params}`, { signal, headers: { 'User-Agent': userAgent, Accept: 'application/json' } });
      if (!response.ok) throw new Error(`IMSLP page returned HTTP ${response.status}`);
      const body = JSON.parse(await response.text());
      const page = Object.values(body?.query?.pages ?? {})[0];
      const text = page?.revisions?.[0]?.['*'];
      if (typeof text !== 'string') return null;
      const record = parseImslpWorkPage(text, { pageTitle: page.title, pageUrl: wikiPageUrl(page.title) });
      cache.set(title, record);
      return record;
    },
  };
}
