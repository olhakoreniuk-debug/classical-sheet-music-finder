// Deterministic MusicXML analysis (no model calls): parts, key signatures and
// the notated range of vocal parts. Results are CALCULATED from the score and
// labelled as such; a key signature is not a tonal analysis (modulations,
// modal or chromatic music are not detected).

import { keyFromFifths, pitchName } from './vocabulary.js';

const STEP = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const VOCAL = /\b(voice|vocal|voce|stimme|singstimme|soprano|sopran|mezzo|alto|contralto|tenor|tenore|baritone|bariton|bass|basso|canto|cantus)\b/i;

const tag = (xml, name) => new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml)?.[1]?.trim() ?? null;

/**
 * @param {string} xml  a MusicXML (score-partwise) document
 * @returns {{
 *   parts: { id: string, name: string, vocal: boolean, range: { lowest: string, highest: string, lowestMidi: number, highestMidi: number } | null }[],
 *   keySignatures: { label: string, fifths: number, mode: string | null }[],
 *   basis: 'calculated', caveat: string,
 * }}
 */
export function analyzeMusicXml(xml) {
  const names = new Map();
  for (const m of xml.matchAll(/<score-part\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/score-part>/g)) {
    names.set(m[1], (tag(m[2], 'part-name') ?? tag(m[2], 'part-abbreviation') ?? m[1]).replace(/\s+/g, ' '));
  }

  const keySignatures = [];
  const seenKeys = new Set();
  const parts = [];
  for (const m of xml.matchAll(/<part\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/part>/g)) {
    const [, id, body] = m;
    for (const k of body.matchAll(/<key(?:\s[^>]*)?>([\s\S]*?)<\/key>/g)) {
      const fifths = Number(tag(k[1], 'fifths'));
      const mode = tag(k[1], 'mode');
      const key = Number.isInteger(fifths) ? keyFromFifths(fifths, mode === 'minor' ? 'minor' : 'major') : null;
      const id2 = `${fifths}|${mode}`;
      if (key && !seenKeys.has(id2)) {
        seenKeys.add(id2);
        // Without <mode>, the signature only gives the major key or its relative minor.
        keySignatures.push({ label: mode ? key.label : `${key.label} (or relative minor)`, fifths, mode });
      }
    }
    let low = Infinity;
    let high = -Infinity;
    for (const n of body.matchAll(/<note(?:\s[^>]*)?>([\s\S]*?)<\/note>/g)) {
      const pitch = tag(n[1], 'pitch');
      if (!pitch) continue; // rests and unpitched notes
      const step = tag(pitch, 'step');
      const octave = Number(tag(pitch, 'octave'));
      const alter = Number(tag(pitch, 'alter') ?? 0);
      if (!(step in STEP) || !Number.isInteger(octave)) continue;
      const midi = (octave + 1) * 12 + STEP[step] + Math.round(alter);
      low = Math.min(low, midi);
      high = Math.max(high, midi);
    }
    const name = names.get(id) ?? id;
    const vocal = VOCAL.test(name) || /<lyric[\s>]/.test(body);
    parts.push({
      id, name, vocal,
      range: Number.isFinite(low) ? { lowest: pitchName(low), highest: pitchName(high), lowestMidi: low, highestMidi: high } : null,
    });
  }
  return {
    parts,
    keySignatures,
    basis: 'calculated',
    caveat: 'Calculated from the notated score: key signatures are not a tonal analysis, and a range says nothing about a particular singer.',
  };
}
