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
    });
  }
  entries.sort((a, b) => a.titleKey.localeCompare(b.titleKey));
  return entries;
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
  };
}
