// OpenScore Lieder search (ExternalCatalogSearch port).
//
// OpenScore Lieder has no search API. Verified 04/12/2026: the corpus is the
// GitHub repository OpenScore/Lieder (CC0-1.0) with metadata in YAML files
// (data/scores.yaml, data/sets.yaml, data/composers.yaml; 1,462 songs) and,
// per song, scores/<composer>/<set>/<song>/lc<id>.{mscz,mxl,mscx}. PDF and
// MIDI are not in the repository (.gitignore).
//
// The adapter downloads the three metadata files (about 0.5 MB) once, keeps an
// index in memory for `ttlMs`, and searches it locally. Score files are linked,
// never downloaded or converted. Only mscz and mxl are linked: every song has
// both (mscx is missing for some).

import { parse } from 'yaml';
import { emptyWorkRecord, evidence } from '../../core/music/workModel.js';
import { INSTRUMENTS, findTerms } from '../../core/music/vocabulary.js';
import { extractCatalogueNumber } from '../../core/search/searchCatalogues.js';

const DEFAULTS = {
  rawBaseUrl: 'https://raw.githubusercontent.com/OpenScore/Lieder/main',
  repoUrl: 'https://github.com/OpenScore/Lieder',
  ttlMs: 24 * 60 * 60_000,
  timeoutMs: 15_000,
};

const LICENCE = 'CC0-1.0 (public domain dedication)';
const ATTRIBUTION = 'OpenScore Lieder Corpus (github.com/OpenScore/Lieder), CC0';

function fold(value) {
  return String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[’'`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

const fromPath = (segment) => segment.replace(/_/g, ' ').trim();
const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');

/** Builds the search index from the parsed YAML documents. Pure; exported for tests. */
export function buildLiederIndex({ scores, sets, composers }, { rawBaseUrl = DEFAULTS.rawBaseUrl, repoUrl = DEFAULTS.repoUrl } = {}) {
  const entries = [];
  for (const [id, score] of Object.entries(scores ?? {})) {
    if (!score?.path) continue;
    const segments = String(score.path).split('/');
    const set = sets?.[score.set_id];
    const composerPath = segments[0];
    const composerRecord = set ? composers?.[set.composer_id] : null;
    let title = fromPath(segments.at(-1));
    // Songs inside a numbered set: "01 Gute Nacht" -> "Gute Nacht" ("_" = loose songs).
    if (segments.length >= 3 && segments[1] !== '_') title = title.replace(/^\d{1,3}[a-z]?\s+/, '');
    const composer = composerPath ? fromPath(composerPath) : null; // "Schubert, Franz"
    const setName = set?.name && !/^Other songs by /.test(set.name) ? set.name : null;
    const base = `${rawBaseUrl}/scores/${encodePath(score.path)}/lc${id}`;
    entries.push({
      item: {
        title,
        composer,
        catalogueNumber: null,
        pageUrl: `${repoUrl}/tree/main/scores/${encodePath(score.path)}`,
        licence: LICENCE,
        attribution: ATTRIBUTION,
        files: [
          { format: 'mxl', kind: 'notation', url: `${base}.mxl` },
          { format: 'mscz', kind: 'notation', url: `${base}.mscz` },
        ],
        filesListed: true,
      },
      titleKey: fold(title),
      haystack: fold([title, composer, composerRecord?.name, setName, score.lyricist].filter(Boolean).join(' ')),
      details: {
        id,
        setName,
        setPageUrl: setName ? `${repoUrl}/tree/main/scores/${encodePath(segments.slice(0, -1).join('/'))}` : null,
        number: score.number ?? null,
        lyricist: score.lyricist ?? null,
        language: score.language ?? null,
        instruments: score.instruments ?? null,
      },
    });
  }
  entries.sort((a, b) => a.titleKey.localeCompare(b.titleKey));
  return entries;
}

/** WorkRecord (core/music/workModel.js) from an index entry; only fields the corpus states. */
export function liederWorkRecord({ item, details }) {
  const record = emptyWorkRecord('openscore-lieder', item.title, item.pageUrl);
  const ev = (field, excerpt) => evidence('openscore-lieder', item.pageUrl, field, excerpt);
  record.composer = item.composer;
  record.catalogueNumber = extractCatalogueNumber(item.title);
  record.genres = ['art-song'];
  record.evidence.push(ev('corpus', 'OpenScore Lieder Corpus: a corpus of art songs (data/scores.yaml)'));
  if (details.language) { record.language = details.language; record.evidence.push(ev('language', details.language)); }
  if (details.lyricist) { record.contributors.push({ name: details.lyricist, role: 'lyricist' }); record.evidence.push(ev('lyricist', details.lyricist)); }
  if (details.instruments) {
    record.instrumentation = details.instruments;
    record.instruments = findTerms(INSTRUMENTS, details.instruments).map((f) => f.term.id);
    record.evidence.push(ev('instruments', details.instruments));
  }
  if (details.setName) {
    record.relatedWorks.push({
      title: details.setName, composer: item.composer, pageUrl: details.setPageUrl, relation: 'collection',
      evidence: [ev('set', `${details.setName}${details.number ? `, no. ${details.number}` : ''}`)],
    });
  }
  record.versions.push({
    kind: 'edition', label: 'OpenScore Lieder transcription', part: null, contributors: [],
    files: item.files.map((f) => ({ name: f.url.split('/').pop(), format: f.format, kind: f.kind, url: f.url })),
    keyNote: null, publisher: 'OpenScore', copyright: LICENCE, notes: null,
  });
  return record;
}

/** Every word of q must occur; title matches rank first. Pure; exported for tests. */
export function searchLiederIndex(index, { q, limit, offset }) {
  const words = fold(q).split(' ').filter(Boolean);
  if (words.length === 0) return { items: [], hasMore: false };
  const matches = index.filter((entry) => words.every((word) => entry.haystack.includes(word)));
  const ranked = [
    ...matches.filter((entry) => words.every((word) => entry.titleKey.includes(word))),
    ...matches.filter((entry) => !words.every((word) => entry.titleKey.includes(word))),
  ];
  return { items: ranked.slice(offset, offset + limit).map((entry) => entry.item), hasMore: offset + limit < ranked.length };
}

export function createLiederCatalog(options = {}) {
  const config = { ...DEFAULTS, ...options };
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now;
  let index = null;
  let loadedAt = 0;
  let loading = null;

  async function fetchYaml(name) {
    const response = await fetchFn(`${config.rawBaseUrl}/data/${name}`, { signal: AbortSignal.timeout(config.timeoutMs) });
    if (!response.ok) throw new Error(`OpenScore Lieder ${name}: HTTP ${response.status}`);
    return parse(await response.text(), { uniqueKeys: false, maxAliasCount: 0 });
  }

  /** One shared download; a failed load is not cached, a stale index is kept until a reload succeeds. */
  async function getIndex() {
    if (index && now() - loadedAt < config.ttlMs) return index;
    loading ??= (async () => {
      try {
        const [scores, sets, composers] = await Promise.all(['scores.yaml', 'sets.yaml', 'composers.yaml'].map(fetchYaml));
        index = buildLiederIndex({ scores, sets, composers }, config);
        loadedAt = now();
        return index;
      } catch (error) {
        if (index) return index;
        throw error;
      } finally {
        loading = null;
      }
    })();
    return loading;
  }

  return {
    code: 'openscore-lieder',
    name: 'OpenScore Lieder',
    async search({ q, limit, offset }) {
      return searchLiederIndex(await getIndex(), { q, limit, offset });
    },
    /** WorkRecord for a song page URL returned by search(), from the corpus metadata only. */
    async getWork({ pageUrl }) {
      const entry = (await getIndex()).find((e) => e.item.pageUrl === pageUrl);
      return entry ? liederWorkRecord(entry) : null;
    },
  };
}
