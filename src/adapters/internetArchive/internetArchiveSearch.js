// Internet Archive (ExternalCatalogSearch port): the fourth external source.
// Public read APIs, no API key (docs: https://archive.org/developers/):
//   Stage 1  GET https://archive.org/advancedsearch.php   (find promising items)
//   Stage 2  GET https://archive.org/metadata/{identifier} (verify notation, files and access)
//
// Verified against live responses (05/12/2026):
//  - A plain query returns mostly recordings, videos and concert programmes, so
//    stage 1 requires mediatype:texts AND score subject headings ("Operas --
//    Vocal scores with piano", "sheet music", "Scores featuring the voice" ...).
//  - Stage 2 keeps an item only with notation evidence in its own metadata
//    (subjects, the physical description "1 vocal score (viii, 87 p.)", or the
//    IMSLP mirror collection); librettos, programmes and books about music are dropped.
//  - Lending-library books are access-restricted (access-restricted-item, private
//    files, only encrypted PDFs): they are never offered as downloads.
// Access (never guessed; no PDF is opened):
//   pdf            an open, non-private PDF file listed in the item's metadata
//   digital-score  open page images (viewer) but no open PDF
//   source-page    the item page; its files could not be verified (metadata unavailable)
//   record         restricted (lending) or no usable files: the catalogue record only
// Download URLs follow the documented form https://archive.org/download/{identifier}/{file},
// built only from names listed in the metadata, each path segment encoded.

import { SourceBusyError, cleanText, matchKey } from '../../core/search/searchCatalogues.js';
import { rightsLabel } from '../europeana/europeanaSearch.js';
import { createTtlCache } from '../imslp/imslpSearch.js';

export const IA_SEARCH_URL = 'https://archive.org/advancedsearch.php';
export const IA_METADATA_URL = 'https://archive.org/metadata/';
const DETAILS = 'https://archive.org/details/';
const DOWNLOAD = 'https://archive.org/download/';
const USER_AGENT = 'classical-sheet-music-finder/0.1';

const SCORE_SUBJECTS = 'subject:(score OR scores OR "vocal scores" OR "sheet music" OR partitur OR partituren OR partition OR partitions OR partitura OR partiture)';
// ---- Notation evidence (see classifyNotation). "Score(s)" on its own is NOT evidence:
// ERIC education reports carry the subject "Scores" (test scores). Verified 05/12/2026.
// Strong: each alone shows that the item is notated music.
const NOTATION_SUBJECT = new RegExp([
  String.raw`vocal scores?`, String.raw`sheet[\s_-]?music`, String.raw`scores? featuring`,
  String.raw`--\s*(?:scores?|parts|vocal scores?(?: with [\p{L} ]+)?|scores and parts|excerpts,? vocal scores?)\s*$`, // LCSH "Operas -- Vocal scores with piano"
  String.raw`\b(?:full|study|miniature|piano|chorus|choral|close|organ|pocket) scores?\b`,
  String.raw`\bscores? (?:with|for) (?:piano|orchestra|organ|voice|voices|chorus)`,
  // French "partition(s)" ("Partitions de poche"), but not the mathematical sense.
  String.raw`partitur(?:en)?\b`, String.raw`\bpartitions?\b(?!\s*\((?:math|computer))`, String.raw`\bpartitura\b`, String.raw`\bspartit`, String.raw`klavierauszug`,
  String.raw`musical notation`, String.raw`notated music`, String.raw`printed music`,
].join('|'), 'iu');
// "1 vocal score (viii, 87 p.)", "1 study score (277 pages)": a count, "score", then pages.
const PHYSICAL_SCORE = /(?:^|[;:.]\s*)\d+\s+(?:vocal |full |study |miniature |piano |chorus |choral |close |pocket )?scores?\s*\([^)]*\b(?:p\.|pages?|leaves)/i;
const SHEET_MUSIC_COLLECTION = /^(?:imslp|.*sheet[-_]?music.*|.*musicalscores?.*|.*musicscores?.*)$/i;
// Contextual: a bare "Score(s)" subject counts only together with a music subject heading
// that describes the music itself, not teaching, testing or writing about it.
const GENERIC_SCORE_SUBJECT = /^\s*(?:music\s*--\s*)?scores?\s*$/i;
const MUSIC_FORM_SUBJECT = /\b(?:music|operas?|oratorios?|cantatas?|masses|motets?|madrigals?|symphon\p{L}*|sonatas?|songs?|lieder|arias?|choruses|part-songs|hymns?|galops?|waltz(?:es)?|marches|polkas?|quadrilles|quartets?|concertos?|overtures?|suites?|fugues?|preludes?|nocturnes?|passions?)\b/iu;
const NOT_THE_MUSIC_ITSELF = /educat|teach|instruct|student|curricul|assessment|achievement|\btest(?:s|ing)?\b|history and criticism|analysis|appreciation|bibliograph|discograph|biograph|criticism|periodicals|programs?\b/i;
const NOT_A_SCORE = /\b(concert programs?|programmes?|librettos?|discography|sound recordings?|biograph|history and criticism|criticism, interpretation)\b/i;
const MANUSCRIPT = /manuscript|autograph|handschrift|manoscritt/i;
const VOCAL = /vocal scores?|klavierauszug|piano[- ]vocal|chant et piano|canto e pianoforte/i;
const PDF_FORMATS = /^(text pdf|image container pdf|additional text pdf|pdf)$/i;
// Page images the archive viewer shows (not "DjVuTXT", which is OCR text, nor "JPEG Thumb").
const VIEWER_FORMATS = /jp2|^djvu$|^jpeg$|tiff/i;
const ACCESS_RANK = { pdf: 0, 'digital-score': 1, 'source-page': 2, record: 3 };
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]).filter((x) => typeof x === 'string');
const one = (v) => cleanText(list(v)[0] ?? null);
// Subject headings, one per entry: the Metadata API often returns them as ONE string joined
// with "; " (search results return a list), verified 05/12/2026.
const subjectsOf = (meta) => list(meta.subject).flatMap((s) => s.split(/\s*;\s*/)).map((s) => s.trim()).filter(Boolean);

/**
 * User text as plain words: Lucene syntax, dashes and other punctuation removed
 * (an em dash made the archive answer with an error string), apostrophes kept.
 */
export function toQueryText(q) {
  return cleanText(String(q).replace(/[^\p{L}\p{N}'’\s]/gu, ' ').replace(/\b(AND|OR|NOT|TO)\b/g, ' ')) ?? '';
}

const STOP_WORDS = new Set(['the', 'and', 'for', 'von', 'der', 'die', 'das', 'les', 'des', 'del', 'della', 'una', 'und', 'with', 'from', 'opera', 'score']);

/** Significant query words (3+ letters, no stop words), matched without accents or case. */
export function queryTerms(q) {
  return [...new Set(matchKey(q).split(' ').filter((w) => w.length >= 3 && !STOP_WORDS.has(w)))];
}

/** The terms that occur in the text as whole words (a plural or possessive "s" allowed). */
const matched = (terms, text) => { const key = ` ${matchKey(text)} `; return terms.filter((t) => key.includes(` ${t} `) || key.includes(` ${t}s `)); };
const hits = (terms, text) => matched(terms, text).length;

/** How many query terms an item must name: 1 of 1-2 terms, otherwise at least half. */
export const requiredMatches = (terms) => (terms.length <= 2 ? Math.min(1, terms.length) : Math.ceil(terms.length / 2));

/**
 * Relevance to the search: query terms found in the record's own title, creators, subjects,
 * description (e.g. an anthology's contents list) or IMSLP work title. Alternative titles and
 * languages count ("Figaro's Hochzeit", "Matthäus-Passion" with creator Bach).
 */
export function relevanceOf(meta, terms, extra = '') {
  const title = one(meta.title) ?? '';
  const record = [title, ...list(meta.creator), ...list(meta.subject), ...list(meta.description).map((d) => d.slice(0, 5000)), extra].join(' ');
  const found = matched(terms, record);
  return { found, inTitle: matched(terms, title), relevant: terms.length > 0 && found.length >= requiredMatches(terms) };
}

/** "Purcell, Henry, 1659-1695, composer" -> { name: 'Purcell, Henry', role: 'composer' }. */
export function parseCreator(raw) {
  const text = cleanText(raw)?.replace(/\.$/, ''); // "Mozart, Wolfgang Amadeus, 1756-1791."
  if (!text) return null;
  const role = /,\s*(composer|arranger|editor|lyricist|librettist|translator|compiler|author)\.?$/i.exec(text)?.[1]?.toLowerCase() ?? null;
  const name = cleanText(text.replace(/,\s*(composer|arranger|editor|lyricist|librettist|translator|compiler|author)\.?$/i, '').replace(/,\s*\d{3,4}\??-(\d{3,4}\??)?$/, '').replace(/,\s*(b\.|d\.|fl\.)\s*\d{3,4}$/, ''));
  return name ? { name, role } : null;
}

/**
 * Only the physical-description clause of a record ("1 vocal score (228 p.) ; 26 x 35 cm"),
 * never the notes or HTML around it (descriptions are often HTML with long notes).
 */
export function physicalDescription(descriptions) {
  for (const raw of descriptions) {
    const plain = cleanText(String(raw).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' '));
    const match = plain && /\d+\s+(?:vocal |full |study |miniature |piano |chorus |choral |close |pocket )?scores?\s*\([^)]*\b(?:p\.|pages?|leaves)[^)]*\)(?:\s*;\s*[\dx ]+cm\.?)?/i.exec(plain);
    if (match) return cleanText(match[0]);
  }
  return null;
}

/** Download URL for a file name listed in the metadata (each path segment encoded). */
export function downloadUrl(identifier, fileName) {
  return `${DOWNLOAD}${encodeURIComponent(identifier)}/${fileName.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * Is this record notated music? Returns { strength, evidence } or null.
 *   strong:     an explicit score/sheet-music subject heading, a physical description of a
 *               score, the IMSLP mirror or a sheet-music collection;
 *   contextual: a bare "Score(s)" subject together with a heading describing the music itself
 *               ("Galops", "Piano music", "Operas"); never with education or testing headings.
 * A title, "mediatype:texts" or a PDF alone is never evidence.
 */
export function classifyNotation(meta) {
  const subjects = subjectsOf(meta);
  const collections = list(meta.collection);
  if (collections.includes('imslp')) return { strength: 'strong', evidence: 'IMSLP mirror' };
  const subject = subjects.find((s) => NOTATION_SUBJECT.test(s));
  if (subject) return { strength: 'strong', evidence: subject };
  const physical = list(meta.description).find((d) => PHYSICAL_SCORE.test(d));
  if (physical) return { strength: 'strong', evidence: cleanText(physical).slice(0, 120) };
  const collection = collections.find((c) => SHEET_MUSIC_COLLECTION.test(c));
  if (collection) return { strength: 'strong', evidence: `collection ${collection}` };
  const musical = subjects.filter((s) => MUSIC_FORM_SUBJECT.test(s) && !NOT_THE_MUSIC_ITSELF.test(s));
  const generic = subjects.find((s) => GENERIC_SCORE_SUBJECT.test(s));
  if (generic && musical.length) return { strength: 'contextual', evidence: `${generic} + ${musical[0]}` };
  return null;
}

/** The notation evidence as text, or null (kept for callers and diagnostics). */
export function notationEvidence(meta) {
  return classifyNotation(meta)?.evidence ?? null;
}

/** IMSLP mirror items keep IMSLP's own record: its composer and page (https). */
function imslpMirror(response, meta) {
  const record = response?.['imslp-item'];
  const raw = cleanText(record?.permlink) ?? cleanText(one(meta.source));
  let page = null;
  try {
    const url = raw ? new URL(raw) : null;
    if (url && /(^|\.)imslp\.org$/.test(url.hostname)) { url.protocol = 'https:'; page = url.href; }
  } catch { /* not a URL: no mirrorOf */ }
  return { composer: cleanText(record?.intvals?.composer) ?? cleanText(one(meta.creator)), page };
}

/**
 * Stage 2: a metadata record (+ files) -> port item, or null when it is not notation.
 * `metadata` may be null (the request failed): the stage-1 document is used, access unverified.
 * `terms` (queryTerms of the search) pick the matching file in a multi-file upload and flag
 * collections whose title does not name the searched work.
 */
export function toScoreItem(doc, metadataResponse, { terms = [] } = {}) {
  const meta = metadataResponse?.metadata ?? doc;
  const identifier = cleanText(meta?.identifier ?? doc?.identifier);
  if (!identifier || !IDENTIFIER.test(identifier)) return null;
  if (one(meta.mediatype) && one(meta.mediatype) !== 'texts') return null;
  const notation = classifyNotation(meta);
  if (!notation) return null;
  const evidence = notation.evidence;
  const subjects = list(meta.subject).join(' ');
  const title = one(meta.title);
  if (!title) return null;
  // Relevance is enforced, not only used for sorting: a record that does not name enough of
  // the search (title, creators, subjects, contents, IMSLP work title) is not a result.
  const imslpTitle = cleanText(metadataResponse?.['imslp-item']?.intvals?.worktitle) ?? '';
  const relevance = terms.length ? relevanceOf(meta, terms, imslpTitle) : null;
  if (relevance && !relevance.relevant) return null;
  // A libretto, programme or study whose own title says so. Subjects alone do not decide:
  // a vocal score is often also catalogued under "Libretto" or "History and criticism".
  if (NOT_A_SCORE.test(title) && !PHYSICAL_SCORE.test(list(meta.description).join(' ')) && !list(meta.collection).includes('imslp')) return null;

  const collections = list(meta.collection);
  const restricted = String(meta['access-restricted-item']) === 'true' || collections.some((c) => /^(inlibrary|printdisabled|lendinglibrary)$/.test(c));
  const files = Array.isArray(metadataResponse?.files) ? metadataResponse.files : null;
  const usable = (f) => f && typeof f.name === 'string' && !f.name.startsWith('/') && !f.name.includes('..') && String(f.private) !== 'true';
  const pdfs = (files ?? []).filter((f) => usable(f) && PDF_FORMATS.test(f.format ?? '') && /\.pdf$/i.test(f.name))
    .sort((a, b) => (a.source === 'original' ? -1 : 0) - (b.source === 'original' ? -1 : 0));
  const viewer = (files ?? []).some((f) => usable(f) && VIEWER_FORMATS.test(f.format ?? ''));
  const page = `${DETAILS}${encodeURIComponent(identifier)}`;
  const isMirror = collections.includes('imslp');
  // One scanned book has one original (or one derived) PDF. An upload of many separate PDFs
  // (a "bulk" collection) gets a download link only for a file named after the search.
  const originals = pdfs.filter((f) => f.source === 'original');
  let chosen = pdfs[0] ?? null;
  let bulk = false;
  if (originals.length > 1 && !isMirror) {
    const scored = originals.map((pdf) => ({ pdf, n: terms.length ? hits(terms, pdf.name.replace(/\.pdf$/i, '')) : 0 }))
      .sort((a, b) => b.n - a.n);
    const need = Math.max(1, Math.ceil(terms.length / 2));
    chosen = scored[0].n >= need ? scored[0].pdf : null;
    bulk = true;
  }

  let access;
  if (restricted) access = { status: 'record', label: 'View archival record', url: page };
  else if (files === null) access = { status: 'source-page', label: 'View at source', url: page };
  else if (chosen) access = { status: 'pdf', label: 'Download PDF', url: downloadUrl(identifier, chosen.name) };
  else if (bulk) access = { status: 'source-page', label: 'View at source', url: page };
  else if (viewer) access = { status: 'digital-score', label: 'View digital score', url: page };
  else access = { status: 'record', label: 'View archival record', url: page };

  const creators = list(meta.creator).map(parseCreator).filter(Boolean);
  const mirror = isMirror ? imslpMirror(metadataResponse, meta) : null;
  // A composer only when the record says so (role "composer", or IMSLP's composer field);
  // otherwise the names are listed as creators without roles.
  const composer = mirror?.composer ?? creators.find((c) => c.role === 'composer')?.name ?? null;
  const descriptions = list(meta.description).map((d) => cleanText(d)).filter(Boolean);
  const physical = physicalDescription(descriptions);
  const text = `${title} ${subjects} ${descriptions.join(' ')}`;
  // A collection, or a volume whose title does not name the searched work (e.g. "Opera arias").
  const namesWork = !terms.length || hits(terms, `${title} ${imslpTitle}`) > 0;
  const anthology = !isMirror && (/anthology|collections?\b|selected|arias for|choruses|album/i.test(`${title} ${subjects}`) || !namesWork);
  const documentType = isMirror ? 'Score (IMSLP mirror)'
    : bulk ? `Collection of ${originals.length} PDF files${chosen ? '' : ' (none named after the search)'}`
      : anthology ? 'Score collection or anthology (contents not verified)'
        : MANUSCRIPT.test(text) ? 'Music manuscript'
          : VOCAL.test(text) ? 'Vocal score' : 'Score';
  const rights = cleanText(meta.licenseurl) ? rightsLabel(cleanText(meta.licenseurl)) : cleanText(one(meta['possible-copyright-status']) ?? one(meta.rights));
  const contributor = one(meta.contributor);
  return {
    title: title.slice(0, 300),
    composer,
    creators: [...new Set(creators.map((c) => c.name))].slice(0, 4),
    catalogueNumber: null,
    ...(mirror?.page ? { mirrorOf: mirror.page } : {}),
    pageUrl: page,
    licence: rights,
    attribution: [contributor && contributor !== 'Internet Archive' ? contributor : null, 'Internet Archive'].filter(Boolean).join(' · '),
    institution: collections.includes('imslp') ? 'IMSLP (mirrored by the Internet Archive)' : contributor ?? null,
    documentType,
    date: one(meta.date)?.slice(0, 10) ?? null,
    edition: [one(meta.publisher), physical].filter(Boolean).join(' · ') || null,
    format: access.status === 'pdf' ? `PDF (${chosen.source === 'original' ? 'original upload' : 'derived by the archive'})` : access.status === 'digital-score' ? 'Page images (archive viewer)' : null,
    access,
    // Original uploads (an IMSLP mirror may hold several parts); otherwise the one derived PDF.
    files: access.status !== 'pdf' ? [] : (bulk ? [chosen] : originals.length ? originals : [chosen]).slice(0, 3)
      .map((pdf) => ({ format: 'pdf', kind: 'pdf', url: downloadUrl(identifier, pdf.name) })),
    filesListed: files !== null,
    notationEvidence: evidence,
    notationStrength: notation.strength,
    // Ranking: terms named in the title count double; then terms anywhere in the record.
    relevance: relevance ? relevance.inTitle.length * 2 + relevance.found.length : 0,
    matchedTerms: relevance?.found ?? [],
    restricted,
  };
}

/**
 * Within the archive: a lending-library copy (restricted) of a score that is also open
 * (same title, same first creator, same year) adds nothing, so only the open copy is kept.
 * Open copies are never merged with each other: volumes 1-4 of one edition share a title.
 */
export function dropRestrictedCopies(items) {
  const key = (it) => `${matchKey(it.title)}|${matchKey(it.creators[0] ?? '')}|${(it.date ?? '').slice(0, 4)}`;
  const open = new Set(items.filter((it) => !it.restricted).map(key));
  return items.filter((it) => !it.restricted || !open.has(key(it)));
}

/** Runs fn over items with at most `limit` in flight. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

export function createInternetArchiveSearch(options = {}) {
  const fetchFn = options.fetchFn ?? fetch;
  const searchTimeoutMs = options.searchTimeoutMs ?? 10_000;
  const metadataTimeoutMs = options.metadataTimeoutMs ?? 8_000;
  const concurrency = options.concurrency ?? 4;
  const now = options.now ?? Date.now;
  const searchCache = createTtlCache(10 * 60_000, 100, now);
  const metadataCache = createTtlCache(60 * 60_000, 300, now);

  async function getJson(url, timeoutMs, signal) {
    let response;
    try {
      const deadline = AbortSignal.timeout(timeoutMs);
      response = await fetchFn(url, { signal: signal ? AbortSignal.any([signal, deadline]) : deadline, headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } });
    } catch (error) {
      throw new Error(error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'Internet Archive did not answer in time.' : 'Internet Archive is unreachable.');
    }
    if (response.status === 429) throw new SourceBusyError('Internet Archive rate limit reached; try again later.');
    if (!response.ok) throw new Error(`Internet Archive returned HTTP ${response.status}.`);
    try {
      return JSON.parse(await response.text());
    } catch {
      throw new Error('Internet Archive returned malformed JSON.');
    }
  }

  async function metadata(identifier, signal) {
    const cached = metadataCache.get(identifier);
    if (cached) return cached;
    try {
      const body = await getJson(`${IA_METADATA_URL}${encodeURIComponent(identifier)}`, metadataTimeoutMs, signal);
      if (!body || typeof body !== 'object' || !body.metadata || Array.isArray(body)) return null; // dark or missing item
      metadataCache.set(identifier, body);
      return body;
    } catch (error) {
      if (error instanceof SourceBusyError) throw error;
      return null; // unverified: shown as "View at source"
    }
  }

  return {
    code: 'internet-archive',
    name: 'Internet Archive',
    async search({ q, limit, offset, signal }) {
      const words = toQueryText(q);
      const terms = queryTerms(words);
      // Nothing to establish relevance with (e.g. only "di"): the archive's millions of texts
      // would match on noise, so it is not asked at all.
      if (!words || !terms.length) return { items: [], hasMore: false };
      const rows = Math.min(20, Math.max(1, limit));
      const page = Math.floor(offset / rows) + 1;
      const key = `${words.toLowerCase()}|${rows}|${page}`;
      const cached = searchCache.get(key);
      if (cached) return cached;

      const params = new URLSearchParams({ q: `(${words}) AND mediatype:texts AND ${SCORE_SUBJECTS}`, rows: String(rows), page: String(page), output: 'json' });
      for (const field of ['identifier', 'title', 'creator', 'subject', 'description', 'mediatype', 'collection', 'date', 'publisher', 'source']) params.append('fl[]', field);
      const body = await getJson(`${IA_SEARCH_URL}?${params}`, searchTimeoutMs, signal);
      const docs = body?.response?.docs;
      if (!Array.isArray(docs)) throw new Error('Internet Archive returned an unexpected search response.');

      // Only documents with notation evidence AND relevance in the search record itself are
      // verified in stage 2 (no metadata request is spent on an unrelated document).
      const candidates = docs.filter((d) => d && typeof d.identifier === 'string' && IDENTIFIER.test(d.identifier)
        && classifyNotation(d) && relevanceOf(d, terms).relevant);
      const metas = await mapLimit(candidates, concurrency, (d) => metadata(d.identifier, signal));
      const seen = new Set();
      const verified = candidates.map((d, i) => toScoreItem(d, metas[i], { terms })).filter((it) => it && !seen.has(it.pageUrl) && seen.add(it.pageUrl));
      // Items whose title and creators name more of the search first; on a tie, open access
      // before restricted records (stable: the archive's order otherwise).
      const items = dropRestrictedCopies(verified).sort((a, b) => b.relevance - a.relevance || ACCESS_RANK[a.access.status] - ACCESS_RANK[b.access.status]);
      const value = { items, hasMore: page * rows < (body.response.numFound ?? 0) };
      searchCache.set(key, value);
      return value;
    },
  };
}
