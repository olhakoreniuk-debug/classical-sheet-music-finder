// 007 Georgio: deterministic musicological deep search (no model calls).
//
// Progressive strategy, reusing searchCatalogues and the source adapters:
//   1. interpret the request (title, composer, catalogue number, genre, voice,
//      instruments, key, period, version kind, contributor);
//   2. federated search with the specific words (IMSLP retries without short words);
//   3. read structured details of the best hits (IMSLP work pages, Lieder metadata);
//   4. find the request inside works: movements/arias (parent discovery),
//      alternative titles and source notes that mention it;
//   5. link works the sources relate (borrowed from / reused in / collection);
//   6. check each criterion as match / mismatch / unknown; only a stated
//      mismatch removes a result (unknown is shown as unknown);
//   7. calculate key signatures and vocal ranges from MusicXML where available.
// Nothing is written to the database; every statement carries evidence.

import { interpretQuery } from '../music/interpretQuery.js';
import { parseKey, sameKey, VOICES } from '../music/vocabulary.js';
import { composerKey, matchKey, searchCatalogues } from '../search/searchCatalogues.js';

export const DEEP_DEFAULTS = { limit: 8, detailsPerSource: 3, analyses: 3, timeoutMs: 25_000 };

const significantWords = (text) => matchKey(text).split(' ').filter((w) => w.length > 2);
const containsAll = (haystack, words) => words.length > 0 && words.every((w) => ` ${matchKey(haystack)} `.includes(` ${w} `));

/** Merges explicit filters (UI) into the interpreted criteria. */
export function criteriaFrom(q, filters = {}) {
  const c = interpretQuery(q);
  const add = (list, value) => (value && !list.includes(value) ? [...list, value] : list);
  return {
    ...c,
    genres: add(c.genres, filters.genre),
    voices: add(c.voices, filters.voice),
    instruments: add(c.instruments, filters.instrument),
    periods: add(c.periods, filters.period),
    key: filters.key ? parseKey(filters.key) ?? c.key : c.key,
    composer: filters.composer ?? c.composer,
    language: filters.language ?? null,
  };
}

// Sources state languages as names (IMSLP "Italian") or ISO codes (Lieder "DE").
const LANGUAGE_CODES = { it: 'italian', de: 'german', fr: 'french', en: 'english', la: 'latin', es: 'spanish', ru: 'russian', cs: 'czech', pl: 'polish' };
const languageWords = (text) => matchKey(text).split(' ').map((w) => LANGUAGE_CODES[w] ?? w);

/** match / mismatch / unknown for each requested criterion. */
export function evaluateCriteria(criteria, record, calculated) {
  const out = [];
  const check = (criterion, status, basis) => out.push({ criterion, status, basis });
  if (criteria.language) {
    const wanted = languageWords(criteria.language)[0];
    if (!record?.language) check(`language: ${criteria.language}`, 'unknown', null);
    else check(`language: ${criteria.language}`, languageWords(record.language).includes(wanted) ? 'match' : 'mismatch', 'catalogue');
  }
  if (criteria.composer) {
    if (!record?.composer) check(`composer: ${criteria.composer}`, 'unknown', null);
    else {
      const ok = composerKey(criteria.composer).split(' ').every((w) => composerKey(record.composer).includes(w))
        || (record.attributionNote && containsAll(record.attributionNote, significantWords(criteria.composer)));
      check(`composer: ${criteria.composer}`, ok ? 'match' : 'mismatch', 'catalogue');
    }
  }
  for (const genre of criteria.genres) {
    const known = [...(record?.genres ?? []), ...(record?.parts ?? []).map((p) => p.kind)];
    if (!record || known.length === 0) check(`genre: ${genre}`, 'unknown', null);
    else check(`genre: ${genre}`, known.includes(genre) || (genre === 'aria' && known.includes('concert-aria')) ? 'match' : 'mismatch', 'catalogue');
  }
  for (const voice of criteria.voices) {
    // Voice types are only matched when a source states them; never inferred from a range.
    const label = VOICES.find((v) => v.id === voice)?.label ?? voice;
    const stated = record && [record.instrumentation, ...(record.parts ?? []).map((p) => p.character)].some((t) => t && containsAll(t, significantWords(label)));
    check(`voice: ${label}`, stated ? 'match' : 'unknown', stated ? 'catalogue' : null);
  }
  for (const instrument of criteria.instruments) {
    if (!record?.instruments?.length) check(`instrument: ${instrument}`, 'unknown', null);
    else check(`instrument: ${instrument}`, record.instruments.includes(instrument) ? 'match' : 'mismatch', 'catalogue');
  }
  for (const period of criteria.periods) {
    if (!record?.period) check(`period: ${period}`, 'unknown', null);
    else check(`period: ${period}`, record.period === period ? 'match' : 'mismatch', 'catalogue');
  }
  if (criteria.key) {
    const catalogue = record?.key ? parseKey(record.key.label) : null;
    const signatures = calculated?.keySignatures ?? [];
    if (catalogue) check(`key: ${criteria.key.label}`, sameKey(catalogue, criteria.key) ? 'match' : 'mismatch', 'catalogue');
    else if (signatures.some((s) => s.mode && sameKey(parseKey(s.label), criteria.key))) check(`key: ${criteria.key.label}`, 'match', 'calculated');
    else check(`key: ${criteria.key.label}`, 'unknown', null);
  }
  for (const kind of criteria.versionKinds) {
    const versions = record?.versions ?? [];
    if (!record) check(`version: ${kind}`, 'unknown', null);
    else check(`version: ${kind}`, versions.some((v) => v.kind === kind || (kind === 'transcription' && v.kind === 'arrangement')) ? 'match' : 'unknown', 'catalogue');
  }
  if (criteria.contributor) {
    const { role, name } = criteria.contributor;
    const found = (record?.versions ?? []).some((v) => v.contributors.some((c) => c.role === role && containsAll(c.name, significantWords(name))));
    check(`${role}: ${name}`, found ? 'match' : 'unknown', found ? 'catalogue' : null);
  }
  return out;
}

/** Where the request occurs inside a record: parts, alternative titles, notes. */
export function locateInRecord(record, words) {
  if (!record || words.length === 0) return { matchType: null, matchedParts: [], mentions: [] };
  const titleHit = containsAll(record.title, words) || record.alternativeTitles.some((t) => containsAll(t, words));
  const matchedParts = record.parts.filter((p) => containsAll(p.title, words));
  const mentions = [
    ...record.relatedWorks.flatMap((r) => r.evidence),
    ...record.versions.filter((v) => v.notes && containsAll(v.notes, words)).map((v) => ({ source: record.source, url: record.pageUrl, field: v.contents?.length ? `Misc. Notes (${v.contents.join('; ')})` : 'Misc. Notes', excerpt: v.notes.slice(0, 400) })),
  ].filter((e) => containsAll(e.excerpt, words));
  const unique = [...new Map(mentions.map((m) => [m.excerpt, m])).values()];
  const matchType = titleHit ? 'work' : matchedParts.length ? 'part' : unique.length ? 'mention' : null;
  return { matchType, matchedParts, mentions: unique };
}

/** Links records the sources relate to each other (e.g. Merope "reused in" Bajazet). */
export function linkRelated(results) {
  for (const result of results) {
    for (const related of result.details?.relatedWorks ?? []) {
      const firstWord = significantWords(related.title)[0];
      const target = firstWord && results.find((other) => other !== result && other.details
        && matchKey(other.details.title).split(' ').includes(firstWord)
        && (!related.composer || composerKey(other.details.composer ?? '') === composerKey(related.composer)));
      if (target) related.foundInResults = { title: target.title, pageUrl: target.pageUrl, source: target.source };
    }
  }
}

/**
 * @param {{
 *   listLocalWorks: Function, externalSources: object[],
 *   workDetails: Record<string, { getWork: (r: { pageUrl: string, signal?: AbortSignal }) => Promise<object | null> }>,
 *   musicXml?: { isAllowed: (url: string) => boolean, analyze: (r: { url: string }) => Promise<object> },
 *   logger?: { error: Function }, options?: Partial<typeof DEEP_DEFAULTS>,
 * }} deps
 * @param {{ q: string, sources?: string[], filters?: object }} request
 */
export async function deepSearch(deps, { q, sources, filters = {} }) {
  const options = { ...DEEP_DEFAULTS, ...deps.options };
  const logger = deps.logger ?? console;
  const criteria = criteriaFrom(q, filters);
  const notes = [];
  if (!criteria.searchText) {
    return { query: q, interpretation: criteria, results: [], sources: [], notes: ['Please name a work, composer, catalogue number or contributor to search for.'] };
  }

  const patientSources = deps.externalSources.map((source) => ({ ...source, search: (r) => source.search({ ...r, patient: true }) }));
  const base = await searchCatalogues(
    { listLocalWorks: deps.listLocalWorks, externalSources: patientSources, logger, timeoutMs: options.timeoutMs },
    { q: criteria.searchText, sources, limit: options.limit },
  );

  // Read details for the best hits per source (IMSLP pages also for local works imported from IMSLP).
  const quota = new Map();
  const detailsTasks = base.results.map(async (result) => {
    const candidates = [{ source: result.source, pageUrl: result.pageUrl }, ...result.alsoAt];
    const pick = candidates.find((c) => c.pageUrl && (c.source === 'imslp' || c.source === 'openscore-lieder' || /imslp\.org\/wiki\//.test(c.pageUrl)));
    if (!pick) return null;
    const source = /imslp\.org\/wiki\//.test(pick.pageUrl) ? 'imslp' : pick.source;
    const used = quota.get(source) ?? 0;
    if (!deps.workDetails[source] || used >= options.detailsPerSource) return null;
    quota.set(source, used + 1);
    try {
      return await deps.workDetails[source].getWork({ pageUrl: pick.pageUrl });
    } catch (error) {
      notes.push(`Details from ${source} could not be read for "${result.title}" (${error?.name === 'SourceBusyError' ? 'rate limit' : 'unavailable'}).`);
      if (error?.name !== 'SourceBusyError') logger.error(`Georgio details ${source}: ${error?.message ?? error}`);
      return null;
    }
  });
  const details = await Promise.all(detailsTasks);

  // MusicXML analysis (calculated metadata), only for allowed hosts.
  let analysesLeft = options.analyses;
  const calculated = await Promise.all(base.results.map(async (result) => {
    const file = result.files.find((f) => f.format === 'mxl' || f.format === 'musicxml');
    if (!file || !deps.musicXml?.isAllowed(file.url) || analysesLeft <= 0) return null;
    analysesLeft -= 1;
    try {
      return await deps.musicXml.analyze({ url: file.url });
    } catch (error) {
      notes.push(`The MusicXML file of "${result.title}" could not be analyzed.`);
      logger.error(`Georgio MusicXML: ${error?.message ?? error}`);
      return null;
    }
  }));

  const words = significantWords(criteria.title ?? criteria.keywords.join(' '));
  let results = base.results.map((result, i) => {
    const record = details[i];
    const located = locateInRecord(record, words);
    const evaluated = evaluateCriteria(criteria, record ?? { composer: result.composer, genres: [], parts: [], versions: [], instruments: [] }, calculated[i]);
    return {
      ...result,
      matchType: located.matchType ?? (record ? 'search-hit' : 'search-hit-without-details'),
      matchedParts: located.matchedParts,
      mentions: located.mentions,
      criteria: evaluated,
      details: record ? {
        ...record,
        parts: record.parts.slice(0, 40),
        versions: record.versions.slice(0, 30),
        evidence: record.evidence.slice(0, 20),
      } : null,
      calculated: calculated[i],
    };
  });
  linkRelated(results);

  const excluded = results.filter((r) => r.criteria.some((c) => c.status === 'mismatch'));
  if (excluded.length) notes.push(`${excluded.length} result(s) left out because a source states a different value for a requested criterion.`);
  const rank = { work: 0, part: 1, mention: 2, 'search-hit': 3, 'search-hit-without-details': 4 };
  results = results
    .filter((r) => !excluded.includes(r))
    .sort((a, b) => rank[a.matchType] - rank[b.matchType]
      || b.criteria.filter((c) => c.status === 'match').length - a.criteria.filter((c) => c.status === 'match').length);

  if (results.some((r) => r.matchType === 'part')) notes.push('Some results are works that contain the requested piece (for example an aria inside an opera).');
  return { query: q, interpretation: criteria, results, sources: base.sources, notes };
}
