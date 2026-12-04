// The musicological record model used by 007 Georgio (in memory; not stored).
// Every statement carries evidence that points back to a source record, so the
// UI and an agent can tell verified facts from unknowns. Unknown = null / [].
//
// Entities kept apart:
//  - the original WORK (title, composer, catalogue number, genre, key, ...);
//  - its PARTS (acts, movements, arias, songs), recursive via `parts[].parts`;
//  - its VERSIONS (editions, arrangements, transcriptions, reductions ...),
//    each with its own contributors (arranger, editor, ...) and files;
//  - RELATED works (borrowed from, reused in, part of a collection).
// Distinct versions are never merged, and contributors are never promoted to composer.

/**
 * @typedef {{ source: string, url: string | null, field: string, excerpt: string }} Evidence
 * @typedef {{ name: string, role: string }} Contributor   role from CONTRIBUTOR_ROLES
 * @typedef {{ name: string, format: string, kind: 'pdf'|'notation'|'audio'|'other', url: string | null }} VersionFile
 *
 * @typedef {object} WorkPart
 * @property {string} title
 * @property {string | null} kind        'aria' | 'recitative' | 'movement' | 'act' | 'song' | ...
 * @property {string | null} character   singing role, e.g. "Irene"
 * @property {string | null} location    e.g. "Act II, sc. 8"
 * @property {boolean} verified          true: stated by the source page; false: inferred
 * @property {Evidence[]} evidence
 *
 * @typedef {object} WorkVersion
 * @property {string} kind               'edition' | 'full-score' | 'parts' | 'vocal-score' | 'arrangement' | 'accompaniment' | 'libretto' | ...
 * @property {string | null} label       e.g. "For Cello and Piano (Cellofun.eu)"
 * @property {string | null} part        the part it contains, e.g. "Aria (Irene): Sposa son disprezzata"
 * @property {Contributor[]} contributors
 * @property {VersionFile[]} files
 * @property {string[]} [contents]     what the files contain, as the source describes them (e.g. "Aria: Sposa, non mi conosci")
 * @property {string | null} keyNote     what the source says about key/transposition, verbatim
 * @property {string | null} publisher
 * @property {string | null} copyright
 * @property {string | null} notes
 *
 * @typedef {object} RelatedWork
 * @property {string} title
 * @property {string | null} composer
 * @property {string | null} pageUrl
 * @property {'borrows-from'|'reused-in'|'collection'|'related'} relation
 * @property {Evidence[]} evidence
 *
 * @typedef {object} WorkRecord
 * @property {string} source
 * @property {string} title
 * @property {string[]} alternativeTitles
 * @property {string | null} composer
 * @property {string | null} attributionNote   e.g. "pasticcio by Vivaldi with music by ..." (kept verbatim)
 * @property {string | null} catalogueNumber
 * @property {string[]} genres                 vocabulary ids
 * @property {string[]} instruments            vocabulary ids (original scoring, from catalogue tags)
 * @property {string | null} instrumentation   the source's own wording
 * @property {string | null} period
 * @property {string | null} language
 * @property {{ label: string, basis: 'catalogue'|'calculated' } | null} key
 * @property {string | null} firstPerformance
 * @property {string | null} compositionDate
 * @property {Contributor[]} contributors      librettist, lyricist ... (never composer duplicates)
 * @property {string | null} structure         e.g. "3 Acts (each with 12, 10, 15 scenes)"
 * @property {WorkPart[]} parts
 * @property {WorkVersion[]} versions
 * @property {RelatedWork[]} relatedWorks
 * @property {string | null} pageUrl
 * @property {Evidence[]} evidence
 */

export const evidence = (source, url, field, excerpt) => ({ source, url, field, excerpt: String(excerpt).slice(0, 400) });

export function emptyWorkRecord(source, title, pageUrl) {
  return {
    source, title, alternativeTitles: [], composer: null, attributionNote: null, catalogueNumber: null,
    genres: [], instruments: [], instrumentation: null, period: null, language: null, key: null,
    firstPerformance: null, compositionDate: null, contributors: [], structure: null,
    parts: [], versions: [], relatedWorks: [], pageUrl, evidence: [],
  };
}
