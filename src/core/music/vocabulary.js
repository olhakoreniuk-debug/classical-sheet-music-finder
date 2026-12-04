// Musicological vocabulary for 007 Georgio (deterministic; no model calls).
// Each term has an id, a label, a category and aliases (English, German,
// Italian, French spellings and IMSLP tag forms). Matching uses matchKey()
// (lower case, no accents or punctuation).

import { matchKey } from '../search/searchCatalogues.js';

const t = (id, label, aliases = [], extra = {}) => ({ id, label, aliases: [label, ...aliases], ...extra });

/** Genre (what kind of work), form (how it is built) and medium (who performs) are kept apart. */
export const GENRES = [
  t('opera', 'Opera', ['operas', 'opera seria', 'opera buffa', 'dramma per musica', 'dramma giocoso', 'singspiel']),
  t('operetta', 'Operetta', ['operettas']),
  t('pasticcio', 'Pasticcio', ['pasticcios', 'pasticci']),
  t('oratorio', 'Oratorio', ['oratorios']),
  t('cantata', 'Cantata', ['cantatas', 'kantate']),
  t('mass', 'Mass', ['masses', 'missa', 'messe', 'messa']),
  t('requiem', 'Requiem', ['requiems']),
  t('motet', 'Motet', ['motets', 'motette']),
  t('madrigal', 'Madrigal', ['madrigals', 'madrigali']),
  t('art-song', 'Art song', ['lied', 'lieder', 'song', 'songs', 'melodie', 'mélodies', 'art songs']),
  t('song-cycle', 'Song cycle', ['song cycles', 'liederzyklus', 'liederkreis']),
  t('aria', 'Aria', ['arias', 'arie']),
  t('concert-aria', 'Concert aria', ['concert arias', 'konzertarie']),
  t('recitative', 'Recitative', ['recitatives', 'recitativo']),
  t('choral-work', 'Choral work', ['choral works', 'choral music', 'chorus', 'choruses']),
  t('symphony', 'Symphony', ['symphonies', 'sinfonie']),
  t('sonata', 'Sonata', ['sonatas', 'sonate']),
  t('concerto', 'Concerto', ['concertos', 'concerti', 'konzert']),
  t('concerto-grosso', 'Concerto grosso', ['concerti grossi']),
  t('chamber-music', 'Chamber music', ['chamber works']),
  t('string-quartet', 'String quartet', ['string quartets', 'streichquartett'], { medium: true }),
  t('suite', 'Suite', ['suites']),
  t('overture', 'Overture', ['overtures', 'sinfonia', 'ouverture']),
];

export const FORMS = [
  t('prelude', 'Prelude', ['preludes', 'preludio', 'präludium']),
  t('fugue', 'Fugue', ['fugues', 'fuga', 'fugen']),
  t('toccata', 'Toccata', ['toccatas']),
  t('nocturne', 'Nocturne', ['nocturnes', 'notturno']),
  t('etude', 'Étude', ['etudes', 'études', 'study', 'studies']),
  t('ballade', 'Ballade', ['ballades', 'ballad']),
  t('waltz', 'Waltz', ['waltzes', 'walzer', 'valse']),
  t('polka', 'Polka', ['polkas']),
  t('mazurka', 'Mazurka', ['mazurkas']),
  t('polonaise', 'Polonaise', ['polonaises']),
  t('minuet', 'Minuet', ['minuets', 'menuet', 'menuetto']),
  t('scherzo', 'Scherzo', ['scherzos', 'scherzi']),
  t('march', 'March', ['marches', 'marcia', 'marsch']),
  t('dance', 'Dance', ['dances']),
  t('variations', 'Variations', ['variation', 'theme and variations']),
  t('passacaglia', 'Passacaglia', ['passacaglias']),
  t('chaconne', 'Chaconne', ['chaconnes', 'ciaccona']),
  t('duet', 'Duet', ['duets', 'duetto']),
  t('trio', 'Trio', ['trios', 'terzetto']),
];

/** Voice types. `parent` links a sub-type to its main type (a coloratura soprano is a soprano). */
export const VOICES = [
  t('soprano', 'Soprano', ['sopranos', 'sopran']),
  t('coloratura-soprano', 'Coloratura soprano', [], { parent: 'soprano' }),
  t('lyric-soprano', 'Lyric soprano', [], { parent: 'soprano' }),
  t('dramatic-soprano', 'Dramatic soprano', [], { parent: 'soprano' }),
  t('mezzo-soprano', 'Mezzo-soprano', ['mezzo', 'mezzosoprano']),
  t('contralto', 'Contralto', ['alto', 'alt']),
  t('countertenor', 'Countertenor', ['countertenors']),
  t('tenor', 'Tenor', ['tenors', 'tenore']),
  t('baritone', 'Baritone', ['bariton', 'baritono']),
  t('bass', 'Bass', ['basso', 'bass voice']),
  t('satb', 'SATB', ['mixed voices']),
  t('ssa', 'SSA'),
  t('ssaa', 'SSAA'),
  t('ttbb', 'TTBB'),
  t('mixed-choir', 'Mixed choir', ['mixed chorus']),
  t('womens-choir', "Women's choir", ['womens choir', "women's chorus", 'female choir']),
  t('mens-choir', "Men's choir", ['mens choir', "men's chorus", 'male choir']),
  t('childrens-choir', "Children's choir", ['childrens choir', 'boys choir']),
  t('solo-voice', 'Solo voice', ['voice solo']),
  t('vocal-ensemble', 'Vocal ensemble'),
];

/** Instruments and ensembles, with IMSLP tag codes (e.g. "pf", "vn", "orch"). */
export const INSTRUMENTS = [
  t('piano', 'Piano', ['pianoforte', 'klavier', 'pf']),
  t('organ', 'Organ', ['orgel', 'organo', 'org']),
  t('harpsichord', 'Harpsichord', ['cembalo', 'clavecin', 'hpd']),
  t('violin', 'Violin', ['violins', 'violino', 'violine', 'vn']),
  t('viola', 'Viola', ['va']),
  t('cello', 'Cello', ['violoncello', 'vc']),
  t('double-bass', 'Double bass', ['contrabass', 'kontrabass', 'db']),
  t('flute', 'Flute', ['flauto', 'flöte', 'fl']),
  t('oboe', 'Oboe', ['ob']),
  t('clarinet', 'Clarinet', ['klarinette', 'cl']),
  t('bassoon', 'Bassoon', ['fagott', 'fagotto', 'bn']),
  t('horn', 'Horn', ['horns', 'corno', 'hn']),
  t('trumpet', 'Trumpet', ['tromba', 'trompete', 'tpt']),
  t('trombone', 'Trombone', ['posaune', 'tbn']),
  t('harp', 'Harp', ['arpa', 'harfe', 'hp']),
  t('guitar', 'Guitar', ['chitarra', 'gitarre', 'gtr']),
  t('continuo', 'Continuo', ['basso continuo', 'bc']),
  t('voice', 'Voice', ['voices', 'v', 'vv']),
  t('choir', 'Choir', ['chorus', 'chor', 'coro', 'ch']),
  t('string-orchestra', 'String orchestra', ['strings', 'str']),
  t('chamber-orchestra', 'Chamber orchestra'),
  t('orchestra', 'Orchestra', ['symphony orchestra', 'orch']),
];

/** Style periods as catalogues label them (IMSLP "Piece Style"); never inferred from dates. */
export const PERIODS = [
  t('medieval', 'Medieval'),
  t('renaissance', 'Renaissance'),
  t('baroque', 'Baroque', ['barock', 'barocco']),
  t('classical', 'Classical', ['classic', 'klassik']),
  t('romantic', 'Romantic', ['romanticism', 'romantik']),
  t('early-20th-century', 'Early 20th century', ['20th century', 'modern']),
];

export const CONTRIBUTOR_ROLES = ['composer', 'arranger', 'transcriber', 'orchestrator', 'editor', 'harmonizer', 'adapter', 'lyricist', 'librettist', 'translator'];

export const VERSION_KINDS = [
  t('original', 'Original composition'),
  t('arrangement', 'Arrangement', ['arrangements', 'arranged']),
  t('transcription', 'Transcription', ['transcriptions', 'transcribed']),
  t('orchestration', 'Orchestration', ['orchestrations', 'orchestrated']),
  t('reduction', 'Reduction', ['piano reduction', 'reductions']),
  t('vocal-score', 'Vocal score', ['vocal scores', 'klavierauszug']),
  t('critical-edition', 'Critical edition', ['urtext']),
  t('transposition', 'Transposition', ['transposed', 'transpositions']),
  t('adaptation', 'Adaptation', ['adaptations', 'adapted']),
];

// ---------- keys ----------

const LETTERS = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11, h: 11 };
const SHARP_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];

/**
 * Parses a key name: "E-flat major", "Eb minor", "F♯ minor", "fis-moll", "Es-Dur", "D minor".
 * Returns { tonic, accidental, mode, pitchClass, label } or null. Enharmonic keys share a pitchClass.
 */
export function parseKey(text) {
  const s = String(text ?? '').trim().toLowerCase().replace(/♭/g, 'b').replace(/♯/g, '#');
  const english = /^([a-g])\s*(?:-?\s*(flat|sharp|b|#))?\s*-?\s*(major|minor|maj|min|dur|moll)$/.exec(s);
  const german = /^([a-h])(is|es|s)?\s*-?\s*(dur|moll)$/.exec(s);
  const m = english ?? german;
  if (!m) return null;
  const letter = m[1];
  const acc = m[2] ?? '';
  const delta = /^(sharp|#|is)$/.test(acc) ? 1 : /^(flat|b|es|s)$/.test(acc) ? -1 : 0;
  const mode = /^(major|maj|dur)$/.test(m[3]) ? 'major' : 'minor';
  if (german && letter === 'b' && !acc) return keyOf(10, -1, 'B', mode); // German B = B-flat
  const tonic = letter === 'h' ? 'B' : letter.toUpperCase();
  return keyOf((LETTERS[letter] + delta + 12) % 12, delta, tonic, mode);
}

function keyOf(pitchClass, delta, tonic, mode) {
  const accidental = delta === 1 ? '♯' : delta === -1 ? '♭' : '';
  return { tonic, accidental, mode, pitchClass, label: `${tonic}${accidental} ${mode}` };
}

/** Same key or an enharmonic equivalent (F♯ major = G♭ major). */
export function sameKey(a, b) {
  return Boolean(a && b && a.pitchClass === b.pitchClass && a.mode === b.mode);
}

/** Key from a MusicXML key signature (<fifths>, <mode>). A signature is not a tonal analysis. */
export function keyFromFifths(fifths, mode = 'major') {
  const isMinor = mode === 'minor';
  const majorOrder = ['C♭', 'G♭', 'D♭', 'A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F♯', 'C♯'];
  const minorOrder = ['A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F♯', 'C♯', 'G♯', 'D♯', 'A♯'];
  const name = (isMinor ? minorOrder : majorOrder)[Number(fifths) + 7];
  if (!name) return null;
  return parseKey(`${name[0]}${name[1] === '♭' ? ' flat' : name[1] === '♯' ? ' sharp' : ''} ${isMinor ? 'minor' : 'major'}`);
}

export const pitchName = (midi) => `${SHARP_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;

// ---------- matching ----------

/** All vocabulary terms of a list found in text (whole words, longest aliases first). */
export function findTerms(list, text) {
  const hay = ` ${matchKey(text)} `;
  const found = [];
  for (const term of list) {
    const aliases = term.aliases.map(matchKey).filter((a) => a.length > 0).sort((a, b) => b.length - a.length);
    const alias = aliases.find((a) => (a.length <= 2 ? false : hay.includes(` ${a} `)));
    if (alias) found.push({ term, alias });
  }
  return found;
}

/** Terms from an IMSLP "Tags" field, e.g. "operas ; vv orch ; it ; pasticcios" (codes allowed). */
export function termsFromImslpTags(tags) {
  const tokens = String(tags ?? '').split(/[;,]/).flatMap((part) => {
    const p = matchKey(part);
    return [p, ...p.split(' ')];
  }).filter(Boolean);
  const pick = (list) => list.filter((term) => term.aliases.some((a) => tokens.includes(matchKey(a)))).map((term) => term.id);
  return { genres: [...new Set([...pick(GENRES), ...pick(FORMS)])], instruments: pick(INSTRUMENTS), voices: pick(VOICES) };
}
