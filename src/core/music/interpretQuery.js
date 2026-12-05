// Turns a natural-language request into structured search criteria,
// deterministically (vocabulary + patterns; no model calls). Every recognized
// part is reported, so the user can see how Georgio understood the request.

import { cleanText, extractCatalogueNumber, matchKey } from '../search/searchCatalogues.js';
import { FORMS, GENRES, INSTRUMENTS, PERIODS, VERSION_KINDS, VOICES, findTerms, parseKey } from './vocabulary.js';

const FILLER = new Set(('find search show list give me please all any known some works work compositions composition pieces piece music scores score '
  + 'sheet for from of the a an and with in by this that these period era suitable written versions version which').split(' '));

// A catalogue number needs digits ("D.328", "K. 492", "BWV 244"). Only Hoboken numbers use
// Roman numerals, and only in capitals ("Hob. XVI:52"): otherwise the Italian "di" in
// "Le nozze di Figaro" reads as Deutsch number "D. I" (a production bug, 05/12/2026).
const CATALOGUE = /\b((?:RV|BWV|HWV|TWV|MWV|WAB|WoO|Hob\.?|K\.?|KV|D\.?|S\.?|L\.?|Op\.?)\s*\d+[a-z]?(?:[:/.]\s*\d+[a-z]?)?(?:\s*No\.\s*\d+)?)\b/i;
const HOBOKEN = /\b(Hob\.?\s*[IVXLC]+[a-z]?(?::\s*\d+[a-z]?)?)(?![\p{L}\d])/u;
// "Mozart — Le nozze di Figaro", "Purcell: Dido and Aeneas", "Bach - St Matthew Passion":
// capitalised name(s), then a dash or colon, then the work.
const COMPOSER_DASH_TITLE = /^([\p{Lu}][\p{L}'’-]*(?:\s+[\p{Lu}][\p{L}'’-]*){0,2})\s*(?:[—–]|:\s|\s-\s)\s*(\S.*)$/u;
const KEY = /\b([A-Ha-h](?:\s*-?\s*(?:flat|sharp)|[b#♭♯]|is|es)?)\s*-?\s*(major|minor|dur|moll)\b/i;

/**
 * @param {string} text  e.g. "Find soprano arias by Vivaldi in D minor"
 * @returns {{
 *   original: string, title: string | null, keywords: string[], composer: string | null,
 *   contributor: { role: string, name: string } | null, catalogueNumber: string | null,
 *   genres: string[], voices: string[], instruments: string[], periods: string[],
 *   versionKinds: string[], key: object | null, aCappella: boolean, searchText: string | null,
 * }}
 */
export function interpretQuery(text) {
  const original = cleanText(text) ?? '';
  let rest = original;
  const take = (regex, accept = () => true) => {
    const m = regex.exec(rest);
    if (m && !accept(m)) return null;
    if (m) rest = `${rest.slice(0, m.index)} ${rest.slice(m.index + m[0].length)}`;
    return m;
  };

  const quoted = take(/["“„«]([^"”“»]+)["”»]/);
  const dashed = !quoted ? COMPOSER_DASH_TITLE.exec(rest) : null;
  const dashComposer = dashed && !FILLER.has(matchKey(dashed[1])) ? cleanText(dashed[1]) : null;
  const dashTitle = dashComposer ? cleanText(dashed[2].replace(/[?!.]+$/, '')) : null;
  if (dashComposer) rest = dashed[2];
  const catalogueMatch = take(CATALOGUE) ?? take(HOBOKEN);
  const keyMatch = take(KEY);
  const key = keyMatch ? parseKey(`${keyMatch[1]} ${keyMatch[2]}`) : null;
  const arranged = take(/\b(arranged|transcribed|orchestrated|edited|harmoni[sz]ed|adapted|translated)\s+by\s+([\p{L}.'’ -]+?)(?=\s+(?:for|in|from|with)\b|[,.;]|$)/iu);
  const notFiller = (m) => !FILLER.has(matchKey(m[1]));
  const by = !dashComposer && take(/\bby\s+([\p{L}.'’ -]+?)(?=\s+(?:for|in|from|with|arranged)\b|[,.;]|$)/iu, notFiller);
  const possessive = !dashComposer && !by && take(/\b([\p{Lu}][\p{L}-]+)['’]s\b/u, notFiller);
  const leadingComposer = !dashComposer && !by && !possessive && take(/^(?:[Ff]ind|[Ss]earch|[Ss]how|[Ll]ist)?\s*([\p{Lu}][\p{L}-]+)\s+(?=(?:concert\s+)?(?:arias?|songs?|lieder|operas?|masses|cantatas?|sonatas?|symphon|concert|works|compositions|motets?|madrigals?))/u, notFiller);
  const aCappella = Boolean(take(/\ba\s*cap+ell+a\b/i));

  const genres = [...findTerms(GENRES, rest), ...findTerms(FORMS, rest)];
  const voices = findTerms(VOICES, rest);
  const instruments = findTerms(INSTRUMENTS, rest).filter((f) => !voices.some((v) => v.alias === f.alias));
  const periods = findTerms(PERIODS, rest);
  const versionKinds = findTerms(VERSION_KINDS, rest);
  const consumed = new Set([...genres, ...voices, ...instruments, ...periods, ...versionKinds].flatMap((f) => f.alias.split(' ')));

  const keywords = matchKey(rest).split(' ').filter((w) => w && !FILLER.has(w) && !consumed.has(w));
  const roleOf = { arranged: 'arranger', transcribed: 'transcriber', orchestrated: 'orchestrator', edited: 'editor', harmonized: 'harmonizer', harmonised: 'harmonizer', adapted: 'adapter', translated: 'translator' };
  const composer = dashComposer ?? cleanText(by?.[1] ?? possessive?.[1] ?? leadingComposer?.[1] ?? null);
  const catalogueNumber = catalogueMatch ? cleanText(catalogueMatch[1]) : extractCatalogueNumber(original);
  const title = cleanText(quoted?.[1] ?? null) ?? dashTitle;
  const genreLabels = genres.map((g) => g.term.label);

  // Words sent to the catalogues: the title (or remaining keywords), the catalogue
  // number and the composer. Without a title, genre words are added (IMSLP titles
  // contain them: "Vivaldi Aria" finds "Aria, ... (Vivaldi, Antonio)", verified
  // 04/12/2026); voice and period words only when there is nothing else, because
  // titles rarely contain them. Those criteria are checked against the details instead.
  const generic = !title && keywords.length === 0;
  const searchText = cleanText([
    title ?? keywords.join(' '),
    catalogueNumber,
    composer,
    arranged ? arranged[2] : null,
    generic ? genreLabels.join(' ') : null,
    generic && !composer && genreLabels.length === 0 && !arranged
      ? [...voices.map((v) => v.term.label), ...periods.map((p) => p.term.label)].join(' ')
      : null,
  ].filter(Boolean).join(' '));

  return {
    original,
    title,
    keywords,
    composer,
    contributor: arranged ? { role: roleOf[arranged[1].toLowerCase()] ?? 'arranger', name: cleanText(arranged[2]) } : null,
    catalogueNumber,
    genres: [...new Set(genres.map((g) => g.term.id))],
    voices: voices.map((v) => v.term.id),
    instruments: instruments.map((i) => i.term.id),
    periods: periods.map((p) => p.term.id),
    versionKinds: versionKinds.map((v) => v.term.id),
    key,
    aCappella,
    searchText,
  };
}
