// Europeana Search API (ExternalCatalogSearch port): the third external source.
//   GET https://api.europeana.eu/record/v2/search.json  (docs: https://api.europeana.eu/en)
// Authentication: the documented `X-Api-Key` header (server-side EUROPEANA_API_KEY).
// The key never goes into a URL, log, error message or result.
//
// Europeana holds every kind of cultural-heritage record, so the adapter only
// returns MUSICAL NOTATION (verified on 05/12/2026 against live responses):
//   1. the query asks for notation in the subject/type fields (`what:`);
//   2. each item must itself be typed as notation (dcTypeLangAware such as
//      "notated music", "Musical score", "Sheet Music", "Partituras"); recordings,
//      costumes, programmes and articles are dropped, even when they have a PDF.
// Access is reported honestly (never guessed):
//   pdf            Europeana reports the item's media as application/pdf (MIME_TYPE filter)
//   digital-score  a digitised copy exists (edmIsShownBy); view it at the provider
//   record         a catalogue record only, without accessible digital notation
// Creator names (edmAgentLabel) are listed without roles, because Europeana
// does not say who is the composer, the librettist or the editor.
//
// The response fields `link` and `guid` contain the API key (as `wskey=` and
// `utm_campaign=`); they are never used. Record pages are built from the stable `id`.

import { SourceBusyError, cleanText } from '../../core/search/searchCatalogues.js';
import { createTtlCache } from '../imslp/imslpSearch.js';

export const EUROPEANA_SEARCH_URL = 'https://api.europeana.eu/record/v2/search.json';
const ITEM_PAGE = 'https://www.europeana.eu/item';

/** The key is missing: a configuration limitation, not an outage. */
export class SourceNotConfiguredError extends Error {
  constructor(message = 'Europeana is not configured (EUROPEANA_API_KEY is not set).') {
    super(message);
    this.name = 'SourceNotConfiguredError';
  }
}

/** HTTP 401/403: the key is missing, invalid or not allowed. */
export class SourceAuthError extends Error {
  constructor(status) {
    super(`Europeana rejected the API key (HTTP ${status}).`);
    this.name = 'SourceAuthError';
    this.status = status;
  }
}

// Terms Europeana providers use for notation (English, German, Italian, Spanish, French, Dutch, Polish …).
const NOTATION = /notated music|musical score|sheet music|printed music|music manuscript|manuscript music|\bscores?\b|partitur|partitura|partition\b|spartit|noten\b|musikdruck|musikhandschrift|musikalien|bladmuziek|nuty|partitions?\b/i;
const NOTATION_QUERY = 'what:("notated music" OR "musical score" OR "sheet music" OR "printed music" OR score OR scores OR partitur OR partitura OR partition OR noten OR musikdruck OR musikhandschrift)';
const MANUSCRIPT = /manuscript|handschrift|mus\.\s?ms|manoscritt|manuscrit|autograph|abschrift/i;
const VOCAL_SCORE = /vocal score|klavierauszug|klavier-auszug|piano[- ]vocal|canto e pianoforte|chant et piano|riduzione per canto|réduction pour chant/i;
const RIGHTS = [
  [/publicdomain\/mark/, 'Public Domain Mark'], [/publicdomain\/zero/, 'CC0'],
  [/licenses\/by-nc-sa/, 'CC BY-NC-SA'], [/licenses\/by-nc-nd/, 'CC BY-NC-ND'], [/licenses\/by-nc\//, 'CC BY-NC'],
  [/licenses\/by-sa/, 'CC BY-SA'], [/licenses\/by-nd/, 'CC BY-ND'], [/licenses\/by\//, 'CC BY'],
  [/rightsstatements\.org\/vocab\/InC/, 'In Copyright'], [/rightsstatements\.org\/vocab\/NoC-NC/, 'No Copyright, non-commercial use only'],
  [/rightsstatements\.org\/vocab\/NoC-OKLR/, 'No Copyright, other known legal restrictions'], [/rightsstatements\.org\/vocab\/CNE/, 'Copyright not evaluated'],
];

/** Removes Solr query syntax from user text, so it is searched as words. */
export function toQueryText(q) {
  return cleanText(String(q).replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, ' ').replace(/\b(AND|OR|NOT)\b/g, ' ')) ?? '';
}

const first = (value) => (Array.isArray(value) ? value[0] : value) ?? null;
const langValues = (map) => Object.values(map ?? {}).flat().filter((v) => typeof v === 'string');
const httpUrl = (value) => (typeof value === 'string' && /^https?:\/\/\S+$/.test(value) ? value : null);

export function rightsLabel(url) {
  if (!url) return null;
  const match = RIGHTS.find(([regex]) => regex.test(url));
  return match ? `${match[1]} (${url})` : url;
}

/** Readable creator names (no URIs), "Surname, Given" forms first, de-duplicated. */
export function creatorNames(item) {
  // Language-keyed labels hold every transliteration ("Henrijs Pērsels"); only major-language forms are kept.
  const keyed = item.edmAgentLabelLangAware;
  const labels = keyed
    ? ['en', 'de', 'fr', 'it', 'es', 'def'].flatMap((lang) => keyed[lang] ?? [])
    : (item.edmAgentLabel ?? []).map((l) => l?.def ?? first(Object.values(l ?? {}))).filter(Boolean);
  const plain = (item.dcCreator ?? []).filter((c) => typeof c === 'string' && !/^https?:\/\//.test(c));
  const names = [...plain, ...labels].map((n) => cleanText(n)).filter((n) => n && /^[\p{Script=Latin}\s.,'’()-]+$/u.test(n));
  const seen = new Set();
  return names.filter((n) => {
    const key = n.toLowerCase().split(/[\s,]+/).filter(Boolean).sort().join(' ');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 4);
}

/**
 * One Europeana item -> port item, or null when it is not musical notation.
 * @param {Set<string>} pdfIds  items whose media Europeana reports as application/pdf
 */
export function toScoreItem(item, pdfIds = new Set()) {
  if (!item || typeof item.id !== 'string' || !/^\/[\w-]+\/[\w-]+$/.test(item.id)) return null;
  const docTypes = langValues(item.dcTypeLangAware).filter((t) => !/^https?:\/\//.test(t));
  if (!['TEXT', 'IMAGE'].includes(item.type) || !docTypes.some((t) => NOTATION.test(t))) return null;
  const title = cleanText(first(item.title) ?? first(langValues(item.dcTitleLangAware)));
  if (!title) return null;

  const text = `${title} ${docTypes.join(' ')} ${langValues(item.dcSubjectLangAware).join(' ')}`;
  const documentType = MANUSCRIPT.test(text) ? 'Music manuscript' : VOCAL_SCORE.test(text) ? 'Vocal score' : 'Printed or notated score';
  const itemPage = `${ITEM_PAGE}${item.id}`;
  const shownBy = httpUrl(first(item.edmIsShownBy));
  const shownAt = httpUrl(first(item.edmIsShownAt));
  // pdf: Europeana reports PDF media; digital-score: Europeana has digitised media;
  // source-page: only the institution's own page (digital notation not confirmed);
  // record: only the Europeana record.
  const access = pdfIds.has(item.id) && shownBy
    ? { status: 'pdf', label: 'Download PDF', url: shownBy }
    : shownBy
      ? { status: 'digital-score', label: 'View digital score', url: shownAt ?? itemPage }
      : shownAt
        ? { status: 'source-page', label: 'View at source', url: shownAt }
        : { status: 'record', label: 'View archival record', url: itemPage };
  const institution = cleanText(first(item.dataProvider));
  const aggregator = cleanText(first(item.provider));
  return {
    title: title.slice(0, 300),
    composer: null, // Europeana lists creators without roles; see `creators`
    creators: creatorNames(item),
    catalogueNumber: null,
    pageUrl: itemPage,
    licence: rightsLabel(first(item.rights)),
    attribution: [institution, aggregator && aggregator !== institution ? `via ${aggregator}` : null, 'Europeana'].filter(Boolean).join(' · '),
    institution,
    documentType,
    date: cleanText(first(item.year)) ?? cleanText(first(item.edmTimespanLabel)?.def) ?? null,
    access,
    files: access.status === 'pdf' ? [{ format: 'pdf', kind: 'pdf', url: shownBy }] : [],
    filesListed: true,
  };
}

export function createEuropeanaSearch(options = {}) {
  const apiKey = options.apiKey?.trim() || null;
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const cache = createTtlCache(options.cacheTtlMs ?? 10 * 60_000, 100, options.now ?? Date.now);

  async function request(params, signal) {
    const url = `${EUROPEANA_SEARCH_URL}?${params}`;
    let response;
    try {
      const deadline = AbortSignal.timeout(timeoutMs);
      response = await fetchFn(url, { signal: signal ? AbortSignal.any([signal, deadline]) : deadline, headers: { 'X-Api-Key': apiKey, Accept: 'application/json' } });
    } catch (error) {
      throw new Error(error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'Europeana did not answer in time.' : 'Europeana is unreachable.');
    }
    if (response.status === 401 || response.status === 403) throw new SourceAuthError(response.status);
    if (response.status === 429) throw new SourceBusyError('Europeana rate limit reached; try again later.');
    if (!response.ok) throw new Error(`Europeana returned HTTP ${response.status}.`);
    let body;
    try {
      body = JSON.parse(await response.text());
    } catch {
      throw new Error('Europeana returned malformed JSON.');
    }
    if (!body || body.success !== true || !Array.isArray(body.items ?? [])) throw new Error('Europeana returned an unexpected response.');
    return body;
  }

  return {
    code: 'europeana',
    name: 'Europeana',
    configured: Boolean(apiKey),
    async search({ q, limit, offset, signal }) {
      if (!apiKey) throw new SourceNotConfiguredError();
      const query = toQueryText(q);
      if (!query) return { items: [], hasMore: false };
      const rows = Math.min(50, Math.max(limit * 2, limit));
      const key = `${query.toLowerCase()}|${rows}|${offset}`;
      const cached = cache.get(key);
      if (cached) return cached;

      const params = new URLSearchParams({ query, profile: 'rich', rows: String(rows), start: String(offset + 1) });
      params.append('qf', NOTATION_QUERY);
      const body = await request(params, signal);
      const items = (body.items ?? []).filter((it) => it && typeof it.id === 'string');

      // Verified PDFs only: ask Europeana which of these items have PDF media (MIME type from its media processing).
      let pdfIds = new Set();
      if (items.some((it) => /\.pdf($|\?)/i.test(first(it.edmIsShownBy) ?? ''))) {
        const pdfParams = new URLSearchParams(params);
        pdfParams.append('qf', 'MIME_TYPE:application/pdf');
        try {
          pdfIds = new Set(((await request(pdfParams, signal)).items ?? []).map((it) => it.id));
        } catch { /* unverified: no item is labelled as a PDF */ }
      }

      const seen = new Set();
      const scores = items.map((it) => toScoreItem(it, pdfIds)).filter((it) => it && !seen.has(it.pageUrl) && seen.add(it.pageUrl));
      const value = { items: scores.slice(0, limit), hasMore: offset + rows < (body.totalResults ?? 0) };
      cache.set(key, value);
      return value;
    },
  };
}
