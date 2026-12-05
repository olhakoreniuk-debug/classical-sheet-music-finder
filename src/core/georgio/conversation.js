// 007 Georgio conversation layer (one turn at a time; stateless on the server).
//
//   user message ─► understand (language model → validated intent, or built-in rules)
//                ─► merge with the conversation's constraints (only what changed)
//                ─► decide: ask / search with the existing agent loop / find a result's scores
//                ─► explain (language model, from the verified results only; or a template)
//
// The language model never calls tools and never supplies results: it returns
// JSON that is validated against allowlists, and its explanation may only refer
// to results by number (URLs are stripped). The conversation state travels with
// the client (bounded and re-validated every turn), so nothing is stored on the
// server and no conversation can leak to another user.

import { runGeorgioAgent } from './agentLoop.js';
import { createGeorgioTools } from './tools.js';
import { interpretQuery } from '../music/interpretQuery.js';
import { FORMS, GENRES, INSTRUMENTS, PERIODS, VOICES, parseKey } from '../music/vocabulary.js';
import { SEARCH_SOURCES, cleanText, matchKey } from '../search/searchCatalogues.js';

/**
 * Why the language model could not be used. Categories (safe to log and to show):
 *   not-configured   no key on the server          quota           local daily/minute cap
 *   bad-request      HTTP 400/413/422 (invalid or unsupported request, e.g. a schema the provider rejects)
 *   auth             HTTP 401 (missing or invalid key)            forbidden       HTTP 403
 *   model-not-found  HTTP 404 (model or endpoint)                 rate-limited    HTTP 429
 *   timeout          our deadline or HTTP 408                     network         DNS/connection failure
 *   provider-error   HTTP 5xx                                     unavailable     any other HTTP status
 *   bad-response     not JSON / no content                        truncated       cut off at max_completion_tokens
 *   schema-mismatch  JSON that does not match the requested schema
 * `status` is the HTTP status; `code` the provider's error identifier (e.g. "invalid_api_key"), never its message.
 */
export class LanguageModelError extends Error {
  constructor(reason, retryAfter = null, status = null, code = null) {
    super(`Language model ${reason}${status ? ` (HTTP ${status})` : ''}${code ? ` [${code}]` : ''}`);
    this.name = 'LanguageModelError';
    this.reason = reason;
    this.retryAfter = retryAfter;
    this.status = status;
    this.code = code;
  }
}

/** One log line with safe facts only: no key, header, prompt, conversation or response body. */
export function languageModelLogLine(model, stage, error, fallback) {
  const reason = error instanceof LanguageModelError ? error.reason : 'bad-response';
  const facts = [
    `stage=${stage}`, `provider=${model?.provider ?? 'unknown'}`, `model=${model?.name ?? 'unknown'}`,
    `category=${reason}`, error?.status ? `status=${error.status}` : null, error?.code ? `code=${error.code}` : null,
    // The JSON path and types that failed validation, e.g. "/clarificationOptions: expected array, got null".
    typeof error?.detail === 'string' && /^\/[A-Za-z0-9_/]*(: [a-z0-9 ,]+)?$/.test(error.detail) ? `field="${error.detail}"` : null,
    `fallback=${fallback}`,
  ].filter(Boolean);
  return `Georgio language model failed: ${facts.join(' ')}`;
}

// Completion budgets. gpt-oss reasoning tokens count towards max_completion_tokens (Groq docs), so the
// budget covers reasoning plus the JSON; a budget that runs out mid-answer fails as truncated output.
// Only generated tokens are billed, so a higher ceiling costs nothing when it is not used.
export const MODEL_TOKENS = { intent: 1600, explanation: 1200 };

export const CHAT_LIMITS = { maxMessageLength: 1000, maxHistory: 8, maxHistoryText: 600, maxLastResults: 6, maxAsked: 5, shownResults: 6 };

const GENRE_IDS = [...GENRES, ...FORMS].map((t) => t.id);
const VOICE_IDS = VOICES.map((t) => t.id);
const PERIOD_IDS = PERIODS.map((t) => t.id);
const INSTRUMENT_IDS = INSTRUMENTS.map((t) => t.id);
export const LANGUAGES = ['Italian', 'German', 'French', 'English', 'Latin', 'Spanish', 'Russian', 'Czech', 'Polish'];
export const CHARACTERS = ['dramatic', 'lyrical', 'virtuosic', 'tender', 'joyful', 'melancholic', 'heroic', 'sacred', 'comic', 'pastoral'];
const DIFFICULTIES = ['easy', 'moderate', 'advanced'];
const VERSION_KINDS = ['original', 'arrangement', 'transcription', 'vocal-score', 'reduction'];
const LIST_KEYS = ['genres', 'voices', 'periods', 'instruments', 'character'];
const TEXT_KEYS = ['title', 'workTitle', 'composer', 'catalogueNumber'];
export const CONSTRAINT_KEYS = [...TEXT_KEYS, ...LIST_KEYS, 'language', 'key', 'difficulty', 'versionKind', 'freeScoresOnly'];

export const emptyConstraints = () => ({
  title: null, workTitle: null, composer: null, catalogueNumber: null,
  genres: [], voices: [], periods: [], instruments: [], character: [],
  language: null, key: null, difficulty: null, versionKind: null, freeScoresOnly: false,
});

// ---------- validation (nothing from the client or the model is trusted) ----------

const text = (value, max = 100) => (typeof value === 'string' ? cleanText(value)?.slice(0, max) ?? null : null);
const pick = (value, allowed, max = 5) => (Array.isArray(value) ? [...new Set(value.filter((v) => allowed.includes(v)))].slice(0, max) : []);
const oneOf = (value, allowed) => (allowed.includes(value) ? value : null);
const language = (value) => LANGUAGES.find((l) => l.toLowerCase() === String(value ?? '').trim().toLowerCase()) ?? null;

export function sanitizeConstraints(raw = {}) {
  const c = raw && typeof raw === 'object' ? raw : {};
  return {
    title: text(c.title), workTitle: text(c.workTitle), composer: text(c.composer), catalogueNumber: text(c.catalogueNumber, 40),
    genres: pick(c.genres, GENRE_IDS), voices: pick(c.voices, VOICE_IDS), periods: pick(c.periods, PERIOD_IDS),
    instruments: pick(c.instruments, INSTRUMENT_IDS), character: pick(c.character, CHARACTERS, 3),
    language: language(c.language), key: c.key ? parseKey(c.key)?.label ?? null : null,
    difficulty: oneOf(c.difficulty, DIFFICULTIES), versionKind: oneOf(c.versionKind, VERSION_KINDS),
    freeScoresOnly: c.freeScoresOnly === true,
  };
}

const httpUrl = (value) => (typeof value === 'string' && /^https:\/\/[^\s]+$/.test(value) && value.length <= 500 ? value : null);

export function sanitizeState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    constraints: sanitizeConstraints(s.constraints),
    lastResults: (Array.isArray(s.lastResults) ? s.lastResults : []).slice(0, CHAT_LIMITS.maxLastResults).map((r, i) => ({
      ref: i + 1,
      title: text(r?.title, 200) ?? '(untitled)',
      composer: text(r?.composer),
      source: oneOf(r?.source, SEARCH_SOURCES) ?? 'imslp',
      pageUrl: httpUrl(r?.pageUrl),
      workId: Number.isInteger(r?.workId) ? r.workId : null,
    })),
    history: (Array.isArray(s.history) ? s.history : []).slice(-CHAT_LIMITS.maxHistory)
      .filter((h) => (h?.role === 'user' || h?.role === 'georgio') && typeof h.text === 'string')
      .map((h) => ({ role: h.role, text: h.text.slice(0, CHAT_LIMITS.maxHistoryText) })),
    asked: (Array.isArray(s.asked) ? s.asked : []).filter((q) => typeof q === 'string').slice(-CHAT_LIMITS.maxAsked).map((q) => q.slice(0, 200)),
    // Georgio asked which earlier result the user means; the next message answers it.
    pending: s.pending === 'choose-result' ? 'choose-result' : null,
  };
}

// ---------- understanding ----------

const nullable = (schema) => ({ ...schema, type: [schema.type, 'null'] });
const SET_PROPERTIES = {
  title: nullable({ type: 'string' }), workTitle: nullable({ type: 'string' }), composer: nullable({ type: 'string' }), catalogueNumber: nullable({ type: 'string' }),
  genres: nullable({ type: 'array', items: { type: 'string', enum: GENRE_IDS } }),
  voices: nullable({ type: 'array', items: { type: 'string', enum: VOICE_IDS } }),
  periods: nullable({ type: 'array', items: { type: 'string', enum: PERIOD_IDS } }),
  instruments: nullable({ type: 'array', items: { type: 'string', enum: INSTRUMENT_IDS } }),
  character: nullable({ type: 'array', items: { type: 'string', enum: CHARACTERS } }),
  language: nullable({ type: 'string' }), key: nullable({ type: 'string' }),
  difficulty: nullable({ type: 'string' }), versionKind: nullable({ type: 'string' }), freeScoresOnly: nullable({ type: 'boolean' }),
};

/** Strict JSON schema the model must answer with (Groq structured outputs). */
export const INTENT_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['action', 'set', 'clear', 'resultRef', 'clarifyingQuestion', 'clarificationOptions', 'clarificationBlocking', 'reply'],
  properties: {
    action: { type: 'string', enum: ['search', 'clarify', 'score_for_result', 'answer'] },
    set: { type: 'object', additionalProperties: false, required: Object.keys(SET_PROPERTIES), properties: SET_PROPERTIES },
    clear: { type: 'array', items: { type: 'string', enum: CONSTRAINT_KEYS } },
    resultRef: { type: ['integer', 'null'] },
    clarifyingQuestion: { type: ['string', 'null'] },
    clarificationOptions: { type: 'array', items: { type: 'string' } },
    clarificationBlocking: { type: 'boolean' },
    reply: { type: ['string', 'null'] },
  },
};

export const UNDERSTAND_SYSTEM = `You are the request interpreter of 007 Georgio, a classical sheet music research agent.
Turn the user's latest message into search constraints. You never answer with works or facts yourself.
Return JSON only, matching the schema:
- action: "search" (find music), "score_for_result" (the user wants the score/edition of an earlier result),
  "clarify" (only if nothing useful can be searched), "answer" (greetings or questions that need no search).
- set: an object that ALWAYS contains ALL ${Object.keys(SET_PROPERTIES).length} keys: ${Object.keys(SET_PROPERTIES).join(', ')}. Never leave a key out.
  Give a value only for the constraints this message adds or changes; put null for every other key (null means
  unchanged). For list fields return the complete new list (previous items plus new ones), or null if unchanged.
  Earlier constraints stay in force.
  genres/voices/periods/instruments/character must use the allowed ids. "lyric soprano" -> voices ["soprano","lyric-soprano"].
  language: an English language name ("Italian"). difficulty: easy | moderate | advanced. versionKind: original |
  arrangement | transcription | vocal-score | reduction. title = a work, aria, movement or song title;
  workTitle = the larger work (opera, oratorio, cycle). freeScoresOnly: true if the user wants free scores.
- clear: an ARRAY, always: constraint names the user explicitly drops ("any period" -> ["periods"]); [] if none. Never null.
- resultRef: number of the earlier result the user refers to (1-based), or null if unclear.
- clarifyingQuestion: one short question only if it would materially improve the search and was not asked before;
  otherwise null.
- clarificationOptions: an ARRAY, always: 2-4 short answers to clarifyingQuestion, or [] when there is no question.
  Never null, even when clarifyingQuestion is null.
- clarificationBlocking: true only if searching now is pointless; otherwise false (never null).
- reply: a one-sentence answer for action "answer", else null. Never invent works, composers, sources or links.
Only these fields may be null: resultRef, clarifyingQuestion, reply and the fields inside "set".`;

/** Merges a validated intent into the constraints; returns the new constraints and the changed keys. */
export function applyIntent(previous, intent) {
  const next = { ...previous };
  const changed = new Set();
  const set = sanitizeConstraints({ ...previous, ...Object.fromEntries(Object.entries(intent.set ?? {}).filter(([, v]) => v !== null && v !== undefined)) });
  for (const key of CONSTRAINT_KEYS) {
    if (intent.set?.[key] === null || intent.set?.[key] === undefined) continue;
    if (JSON.stringify(set[key]) !== JSON.stringify(previous[key])) { next[key] = set[key]; changed.add(key); }
  }
  for (const key of intent.clear ?? []) {
    if (!CONSTRAINT_KEYS.includes(key)) continue;
    const empty = emptyConstraints()[key];
    if (JSON.stringify(next[key]) !== JSON.stringify(empty)) { next[key] = empty; changed.add(key); }
  }
  return { constraints: next, changed: [...changed] };
}

/** Validates the model's JSON (shape and allowlists); throws bad-response if unusable. */
export function validateIntent(raw, lastResults) {
  if (!raw || typeof raw !== 'object' || !['search', 'clarify', 'score_for_result', 'answer'].includes(raw.action)) {
    throw new LanguageModelError('bad-response');
  }
  const ref = Number.isInteger(raw.resultRef) && raw.resultRef >= 1 && raw.resultRef <= lastResults.length ? raw.resultRef : null;
  const strip = (s, max) => text(typeof s === 'string' ? s.replace(/https?:\/\/\S+/g, '') : null, max);
  return {
    action: raw.action,
    set: raw.set && typeof raw.set === 'object' ? raw.set : {},
    clear: Array.isArray(raw.clear) ? raw.clear.filter((k) => CONSTRAINT_KEYS.includes(k)) : [],
    resultRef: ref,
    clarifyingQuestion: strip(raw.clarifyingQuestion, 200),
    clarificationOptions: (Array.isArray(raw.clarificationOptions) ? raw.clarificationOptions : []).map((o) => strip(o, 60)).filter(Boolean).slice(0, 4),
    clarificationBlocking: raw.clarificationBlocking === true,
    reply: strip(raw.reply, 400),
  };
}

const CHAT_FILLER = new Set(('i im i\'m am looking look need want would like prefer preferably maybe perhaps something anything some more less '
  + 'rather quite very bit little please can could you find me show give search also too instead rather than one it its that this these those '
  + 'one ones piece pieces work works music score scores sheet please thanks thank hello hi kind type sort available difficult difficulty '
  + 'moderately moderate easy easier harder advanced demanding free freely public domain accessible original version arranged arrangement').split(' '));

/** Built-in understanding without a model (also the fallback when the model is unavailable). */
export function interpretWithRules(message, state) {
  const q = interpretQuery(message);
  const lower = matchKey(message);
  const words = ` ${lower} `;
  const set = {};
  if (q.composer) set.composer = q.composer;
  if (q.catalogueNumber) set.catalogueNumber = q.catalogueNumber;
  if (q.key) set.key = q.key.label;
  const merge = (key, values) => { if (values.length) set[key] = [...new Set([...(state.constraints[key] ?? []), ...values])]; };
  merge('genres', q.genres);
  merge('voices', q.voices);
  merge('periods', q.periods);
  merge('instruments', q.instruments);
  merge('character', CHARACTERS.filter((c) => words.includes(` ${c} `) || (c === 'virtuosic' && words.includes(' virtuoso '))));
  const lang = LANGUAGES.find((l) => words.includes(` ${l.toLowerCase()} `));
  if (lang) set.language = lang;
  if (/\b(easy|easier|simple|beginner)\b/.test(lower)) set.difficulty = 'easy';
  else if (/\b(moderate|moderately|intermediate|medium)\b/.test(lower)) set.difficulty = 'moderate';
  else if (/\b(difficult|demanding|advanced|virtuoso|hard)\b/.test(lower)) set.difficulty = 'advanced';
  if (/\b(free|freely|public domain)\b/.test(lower)) set.freeScoresOnly = true;
  if (/\b(arrangement|arranged)\b/.test(lower)) set.versionKind = 'arrangement';
  else if (q.versionKinds.includes('vocal-score')) set.versionKind = 'vocal-score';

  // The words left once the composer, catalogue number and known vocabulary are taken out name
  // the work: "Find the vocal score of Mozart's Le nozze di Figaro" -> "Le nozze di Figaro".
  // (Until 05/12/2026 they were dropped whenever a composer was recognized, and Georgio
  // searched for every work by Mozart.)
  const notTitle = new Set([...CHAT_FILLER, ...CHARACTERS, ...LANGUAGES.map((l) => l.toLowerCase()), 'virtuoso',
    // references to earlier results ("the score of the first one")
    'first', '1st', 'second', '2nd', 'third', '3rd', 'last', 'previous', 'earlier', 'above', 'result', 'results', 'edition', 'editions', 'download', 'complete', 'full']);
  const titleWords = new Set(q.keywords.filter((w) => !notTitle.has(w)));
  const namesWork = [...titleWords].some((w) => w.length >= 3);
  const workTitle = namesWork
    ? cleanText(message.split(/\s+/).filter((token) => matchKey(token).split(' ').some((k) => titleWords.has(k))).join(' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N})]+$/gu, ''))
    : null;

  // "the score of the first one" refers to an earlier result; a request that names a new work does not.
  const scoreRequest = !q.title && !namesWork && /\b(original|full|complete) (score|version|edition)|\b(score|edition|sheet music|download) (of|for) (it|this|that|the (first|second|third))|\bfind (its|the) (score|original)/.test(lower);
  const ordinal = /\b(first|1st|one)\b/.test(lower) ? 1 : /\b(second|2nd|two)\b/.test(lower) ? 2 : /\b(third|3rd|three)\b/.test(lower) ? 3 : null;
  if (scoreRequest) return { action: 'score_for_result', set, clear: [], resultRef: ordinal && ordinal <= state.lastResults.length ? ordinal : null, clarifyingQuestion: null, clarificationOptions: [], clarificationBlocking: false, reply: null };

  const recognized = Object.keys(set).length > 0;
  if (q.title) set.title = q.title;
  else if (namesWork && recognized) set.title = workTitle;
  // Nothing else recognized: the whole message is the title ("Sposa son disprezzata").
  else if (namesWork) set.title = cleanText(message.replace(/[?!.]+$/, ''));
  return { action: 'search', set, clear: [], resultRef: null, clarifyingQuestion: null, clarificationOptions: [], clarificationBlocking: false, reply: null };
}

async function understand(deps, message, state) {
  if (!deps.languageModel?.available) return { intent: interpretWithRules(message, state), by: 'rules', status: 'not-configured' };
  try {
    const raw = await deps.languageModel.completeJson({
      system: UNDERSTAND_SYSTEM,
      schemaName: 'georgio_intent',
      schema: INTENT_SCHEMA,
      messages: [
        ...state.history.map((h) => ({ role: h.role === 'user' ? 'user' : 'assistant', content: h.text })),
        { role: 'user', content: JSON.stringify({ currentConstraints: state.constraints, earlierResults: state.lastResults.map(({ ref, title, composer }) => ({ ref, title, composer })), questionsAlreadyAsked: state.asked, message }) },
      ],
      maxTokens: MODEL_TOKENS.intent,
    });
    return { intent: validateIntent(raw, state.lastResults), by: 'language-model', status: 'used' };
  } catch (error) {
    const reason = error instanceof LanguageModelError ? error.reason : 'bad-response';
    deps.logger?.error?.(languageModelLogLine(deps.languageModel, 'intent', error, 'built-in rules'));
    return { intent: interpretWithRules(message, state), by: 'rules', status: reason };
  }
}

// ---------- searching ----------

const label = (list, id) => list.find((t) => t.id === id)?.label ?? id;
export const hasSearchable = (c) => Boolean(c.title || c.workTitle || c.composer || c.catalogueNumber || c.genres.length || c.voices.length || c.periods.length);

/** Constraints -> the existing agent's query and filters. */
export function planSearch(c) {
  const baseVoice = c.voices.find((v) => !VOICES.find((t) => t.id === v)?.parent) ?? c.voices[0];
  const by = c.composer ? ` by ${c.composer}` : '';
  let subject;
  if (c.title) subject = `"${c.title}"`;
  else if (c.workTitle) subject = `"${c.workTitle}"`;
  else {
    // "Aria by Vivaldi" is how the existing interpreter reads composer + genre best.
    subject = [c.catalogueNumber, ...c.genres.map((g) => label([...GENRES, ...FORMS], g))].filter(Boolean).join(' ')
      || (c.composer ? 'works' : [baseVoice && label(VOICES, baseVoice), ...c.periods.map((p) => label(PERIODS, p))].filter(Boolean).join(' '));
  }
  // A requested edition type ("vocal score") is checked against the editions; it never excludes a result.
  if (c.versionKind === 'vocal-score') subject = `${subject} vocal score`;
  const filters = Object.fromEntries(Object.entries({
    genre: c.title ? null : c.genres[0], voice: baseVoice, period: c.periods[0], key: c.key, language: c.language,
    instrument: c.instruments[0],
  }).filter(([, v]) => v));
  return { q: cleanText(`${subject}${by}`) ?? '', filters };
}

/** What the sources cannot establish, said plainly instead of guessed. */
function limitationNotes(c) {
  const notes = [];
  if (c.character.length) notes.push(`The sources do not document musical character (${c.character.join(', ')}), so Georgio cannot filter by it; judge it from the scores.`);
  if (c.difficulty) notes.push('The sources do not rate difficulty, so Georgio cannot filter by it.');
  if (c.voices.some((v) => VOICES.find((t) => t.id === v)?.parent)) notes.push('Voice sub-types (e.g. lyric soprano) are rarely stated by the sources; results are matched on the main voice type where stated.');
  if (c.freeScoresOnly) notes.push('All sources searched publish freely accessible scores; on IMSLP the licence is stated per file.');
  return notes;
}

// ---------- explaining ----------

export const EXPLAIN_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['message', 'highlights'],
  properties: {
    message: { type: 'string' },
    highlights: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['ref', 'why'], properties: { ref: { type: 'integer' }, why: { type: 'string' } } } },
  },
};

export const EXPLAIN_SYSTEM = `You are 007 Georgio, a knowledgeable, friendly classical music research assistant.
Explain the search results to the user in at most 120 words. Use ONLY the facts in the JSON you are given;
refer to results by their number. Say clearly when something is unknown or not documented. Preserve attribution
notes (e.g. a pasticcio, a reused aria) exactly. Never add works, composers, keys, voice types, difficulty, links or URLs.
"creatorsWithoutRoles" are NOT necessarily composers: never call any of them the composer. Use "access" exactly:
"pdf" = a PDF the source reports, "digital-score" = a digitised copy to view at the institution, "source-page" = the
institution's catalogue page (digital notation not confirmed), "record" = an archival record only, no notation online. Never call a record or a viewer a download.
When "accessNote" is given, it is the exact meaning of "access" for that result: use it. A documentType that says
"contents not verified" means the requested work is NOT confirmed to be inside: say so. You search sheet music only:
recordings, videos and books about music are excluded on purpose (say so if the user asks for a recording).
Return JSON matching the schema: "message" is your explanation (a string); "highlights" is an ARRAY, always, of
{ "ref": result number, "why": short reason } for the most relevant results, or [] if none stands out. Never null.`;

/** Compact, verified facts about the results: the only thing the model sees. */
export function evidenceForModel(results) {
  return results.map((r, i) => ({
    ref: i + 1, title: r.title, composer: r.composer, source: r.source, match: r.matchType,
    containsRequestedPiece: r.matchedParts.map((p) => `${p.kind ?? 'part'}: ${p.title}${p.character ? ` (${p.character})` : ''}`),
    sourceNotes: r.mentions.slice(0, 1).map((m) => m.excerpt.slice(0, 300)),
    attribution: r.details?.attributionNote ?? null,
    related: (r.details?.relatedWorks ?? []).slice(0, 4).map((w) => `${w.relation}: ${w.title}`),
    criteria: r.criteria.map((c) => `${c.criterion}: ${c.status}`),
    period: r.details?.period ?? null, language: r.details?.language ?? null,
    arrangements: (r.details?.versions ?? []).filter((v) => v.kind === 'arrangement').slice(0, 3).map((v) => v.label ?? v.contributors.map((c) => c.name).join(', ')),
    // Record details from sources such as Europeana (absent otherwise).
    ...(r.access ? { access: r.access.status, accessNote: accessText(r), institution: r.institution ?? null, documentType: r.documentType ?? null, date: r.date ?? null, rights: r.licence ?? null } : {}),
    ...(r.creators?.length ? { creatorsWithoutRoles: r.creators } : {}),
  }));
}

const ACCESS_TEXT = { pdf: 'a PDF is available', 'digital-score': 'a digitised score can be viewed at the institution', 'source-page': "only the institution's catalogue page (digital notation not confirmed)", record: 'archival record only, no digital notation online' };
// The Internet Archive holds the scans itself; a "record" there is a lending-library (borrow-only) or restricted item.
const IA_ACCESS_TEXT = {
  pdf: 'a PDF listed in the Internet Archive item can be downloaded',
  'digital-score': 'the scanned pages can be viewed at the Internet Archive (no open PDF)',
  'source-page': 'only the Internet Archive item page (no download verified)',
  record: 'catalogue record only: the scan is restricted (lending library), so no download is offered',
};

// Georgio finds notation only. Asked for a recording, it says so (sources such as the
// Internet Archive hold many recordings; they are filtered out on purpose, not missing).
const RECORDING_REQUEST = /\b(recordings?|audio|mp3|listen(ing)?|videos?|cds?)\b/i;
export const RECORDING_NOTE = 'I search sheet music only: recordings and videos (the Internet Archive holds many) are left out on purpose, so none of these results is a recording.';

/** What the access status means for this result, in words. */
export function accessText(r) {
  return (r.source === 'internet-archive' ? IA_ACCESS_TEXT : ACCESS_TEXT)[r.access.status];
}

export function templateExplanation(results, constraints) {
  if (results.length === 0) return hasSearchable(constraints) ? 'I could not find matching works in the selected sources. Try a title, a composer or fewer requirements.' : 'Tell me a work, composer, voice type, genre or period to start.';
  const lines = results.slice(0, 3).map((r, i) => {
    const part = r.matchedParts[0];
    const how = part ? `contains the ${part.kind ?? 'piece'} "${part.title}"${part.character ? ` (${part.character})` : ''}`
      : r.matchType === 'mention' ? 'its source notes mention your request' : r.matchType === 'work' ? 'matches your request' : 'came up in the catalogue search';
    const record = r.access
      ? ` [${[r.documentType, r.institution].filter(Boolean).join(', ')}${r.documentType || r.institution ? '; ' : ''}${accessText(r)}${r.creators?.length ? `; creators listed without roles: ${r.creators.join(', ')}` : ''}]`
      : '';
    return `${i + 1}. ${r.title}${r.composer ? ` (${r.composer})` : ''}: ${how}${record}.`;
  });
  return `I found ${results.length} result${results.length === 1 ? '' : 's'}.\n${lines.join('\n')}`;
}

async function explain(deps, results, constraints, status) {
  if (status !== 'used' || !deps.languageModel?.available || results.length === 0) return { text: templateExplanation(results, constraints), highlights: [] };
  try {
    const raw = await deps.languageModel.completeJson({
      system: EXPLAIN_SYSTEM, schemaName: 'georgio_explanation', schema: EXPLAIN_SCHEMA, maxTokens: MODEL_TOKENS.explanation,
      messages: [{ role: 'user', content: JSON.stringify({ request: constraints, results: evidenceForModel(results) }) }],
    });
    const message = text(String(raw?.message ?? '').replace(/https?:\/\/\S+/g, ''), 1200);
    if (!message) throw new LanguageModelError('bad-response');
    const highlights = (Array.isArray(raw.highlights) ? raw.highlights : [])
      .filter((h) => Number.isInteger(h?.ref) && h.ref >= 1 && h.ref <= results.length && typeof h.why === 'string')
      .slice(0, 6).map((h) => ({ ref: h.ref, why: text(h.why.replace(/https?:\/\/\S+/g, ''), 200) }));
    return { text: message, highlights };
  } catch (error) {
    deps.logger?.error?.(languageModelLogLine(deps.languageModel, 'explanation', error, 'template explanation'));
    return { text: templateExplanation(results, constraints), highlights: [] };
  }
}

// ---------- one turn ----------

/**
 * @param {Parameters<typeof runGeorgioAgent>[0] & { languageModel?: { available: boolean, name: string, completeJson: Function } }} deps
 * @param {{ message: string, state?: object, sources?: string[] }} request
 * @param {{ onProgress?: (p: { stage: string, detail?: string }) => void, agentOptions?: object }} [options]
 */
export async function runConversationTurn(deps, { message, state: rawState, sources }, options = {}) {
  const progress = options.onProgress ?? (() => {});
  const state = sanitizeState(rawState);
  const userText = String(message ?? '').trim().slice(0, CHAT_LIMITS.maxMessageLength);

  progress({ stage: 'understanding', detail: 'Understanding your request' });
  const { intent, by, status } = await understand(deps, userText, state);
  // Answer to "which of the earlier results?": "the first one", "2. Merope", or a title.
  // Choosing a result does not change the search constraints.
  const chosenRef = state.pending === 'choose-result' ? intent.resultRef ?? chosenResult(userText, state.lastResults) : null;
  const { constraints, changed } = chosenRef ? { constraints: state.constraints, changed: [] } : applyIntent(state.constraints, intent);
  const base = { understoodBy: by, languageModel: { model: deps.languageModel?.available ? deps.languageModel.name : null, status }, constraints, changes: changed };
  const finish = ({ reply, clarification = null, results = [], agent = null, notes = [], highlights = [], pending = null }) => {
    const asked = clarification ? [...state.asked, clarification.question] : state.asked;
    const nextState = {
      constraints,
      lastResults: results.length ? results.slice(0, CHAT_LIMITS.maxLastResults).map((r, i) => ({ ref: i + 1, title: r.title, composer: r.composer, source: r.source, pageUrl: r.pageUrl, workId: r.workId })) : state.lastResults,
      history: [...state.history, { role: 'user', text: userText }, { role: 'georgio', text: reply }].slice(-CHAT_LIMITS.maxHistory)
        .map((h) => ({ ...h, text: h.text.slice(0, CHAT_LIMITS.maxHistoryText) })),
      asked: asked.slice(-CHAT_LIMITS.maxAsked),
      pending,
    };
    return { ...base, reply, highlights, clarification, notes, results, agent, state: nextState };
  };

  if (chosenRef) return finish(await scoresFor(deps, state.lastResults[chosenRef - 1], progress));

  if (intent.action === 'answer' && intent.reply) return finish({ reply: intent.reply });

  // "Can you find the original score?" -> which result? Ask only if it is really ambiguous.
  if (intent.action === 'score_for_result') {
    const ref = intent.resultRef ?? (state.lastResults.length === 1 ? 1 : null);
    if (!ref) {
      if (state.lastResults.length === 0) return finish({ reply: 'Which work do you mean? Tell me its title and I will look for its scores.', clarification: { question: 'Which work do you mean?', options: [], blocking: true } });
      return finish({
        reply: 'Which of the earlier results do you mean?',
        clarification: { question: 'Which of the earlier results do you mean?', options: state.lastResults.slice(0, 4).map((r) => `${r.ref}. ${r.title}`), blocking: true },
        pending: 'choose-result',
      });
    }
    return finish(await scoresFor(deps, state.lastResults[ref - 1], progress));
  }

  const question = intent.clarifyingQuestion && !state.asked.includes(intent.clarifyingQuestion)
    ? { question: intent.clarifyingQuestion, options: intent.clarificationOptions, blocking: intent.clarificationBlocking && !hasSearchable(constraints) }
    : null;
  if (!hasSearchable(constraints)) {
    return finish({
      reply: question?.question ?? 'Tell me a little more: a title, composer, voice type, genre or period?',
      clarification: question ? { ...question, blocking: true } : { question: 'What should I look for?', options: ['A soprano aria', 'A choral work', 'A song (Lied)'], blocking: true },
    });
  }

  // Without a title, work or composer the catalogues can only match genre words in titles.
  const generic = !constraints.title && !constraints.workTitle && !constraints.composer && !constraints.catalogueNumber;
  // Asked at most once, and only if Georgio has not asked anything yet (no pestering).
  const clarification = question ?? (generic && state.asked.length === 0 ? { question: GENERIC_QUESTION, options: [], blocking: false } : null);
  const plan = planSearch(constraints);
  const run = await runGeorgioAgent(deps, { q: plan.q, sources, filters: plan.filters }, { ...options.agentOptions, onProgress: progress });
  progress({ stage: 'comparing', detail: 'Comparing results' });
  const results = run.results.slice(0, CHAT_LIMITS.shownResults);
  progress({ stage: 'preparing', detail: 'Preparing findings' });
  const explanation = await explain(deps, results, constraints, status);
  return finish({
    reply: RECORDING_REQUEST.test(message) ? `${explanation.text}\n${RECORDING_NOTE}` : explanation.text,
    highlights: explanation.highlights,
    clarification,
    results,
    agent: run.agent,
    notes: [...limitationNotes(constraints), ...(generic ? [GENERIC_NOTE] : []), ...run.notes],
  });
}

const GENERIC_QUESTION = 'Do you have a composer or a work in mind? That makes the search much more precise.';
const GENERIC_NOTE = 'Without a title, work or composer, the catalogues can only be searched for genre words in titles, so these results are broad.';

/** "the first one", "2. Merope", "Merope" -> 1-based result number, or null. */
export function chosenResult(message, lastResults) {
  const m = matchKey(message);
  const number = /^\s*(\d)\b/.exec(message)?.[1] ?? (/\b(first|1st)\b/.test(m) ? 1 : /\b(second|2nd)\b/.test(m) ? 2 : /\b(third|3rd)\b/.test(m) ? 3 : null);
  if (number && Number(number) >= 1 && Number(number) <= lastResults.length) return Number(number);
  const byTitle = lastResults.find((r) => matchKey(r.title).split(' ').filter((w) => w.length > 3).some((w) => ` ${m} `.includes(` ${w} `)));
  return byTitle?.ref ?? null;
}

/** Versions of an earlier result: originals/editions kept apart from arrangements. */
async function scoresFor(deps, target, progress) {
  if (target.source === 'local' || !target.pageUrl || !['imslp', 'openscore-lieder'].includes(target.source)) {
    return { reply: `"${target.title}" is in this catalogue; its page links to the source where the scores are kept.` };
  }
  progress({ stage: 'examining', detail: `Examining "${target.title}"` });
  const tools = createGeorgioTools(deps);
  const step = { step: 1, tool: 'get_work_metadata', input: { source: target.source, pageUrl: target.pageUrl }, reason: `Read the editions of "${target.title}".` };
  const t0 = Date.now();
  let record = null;
  try {
    record = await tools.call('get_work_metadata', step.input);
    step.observation = record ? `${record.versions.length} version(s)` : 'nothing returned';
  } catch (error) {
    step.observation = error?.name === 'SourceBusyError' ? 'source busy (rate limit); not retried' : 'failed';
  }
  const agent = { steps: [{ ...step, durationMs: Date.now() - t0 }], stopReason: record ? 'success' : 'no-more-actions', stopNote: null, maxSteps: 1, timeBudgetMs: 30_000 };
  if (!record) return { reply: `I could not read the editions of "${target.title}" just now. Its page: open the source link below.`, agent };
  const originals = record.versions.filter((v) => ['full-score', 'edition', 'vocal-score', 'parts', 'selection'].includes(v.kind) && !v.contributors.some((c) => c.role === 'arranger'));
  const arrangements = record.versions.filter((v) => v.kind === 'arrangement' || v.contributors.some((c) => c.role === 'arranger'));
  const result = {
    source: target.source, title: record.title, composer: record.composer, catalogueNumber: record.catalogueNumber, pageUrl: record.pageUrl, workId: null,
    licence: null, attribution: null, files: record.versions.flatMap((v) => v.files.filter((f) => f.url)).slice(0, 4), filesListed: target.source !== 'imslp', alsoAt: [],
    matchType: 'work', matchedParts: [], mentions: [], criteria: [], details: record, calculated: null,
  };
  const reply = `For "${record.title}"${record.composer ? ` (${record.composer})` : ''} the source lists ${originals.length} score${originals.length === 1 ? '' : 's'} or edition${originals.length === 1 ? '' : 's'} of the work itself`
    + `${arrangements.length ? ` and ${arrangements.length} arrangement${arrangements.length === 1 ? '' : 's'} (kept separate)` : ''}.`
    + `${record.attributionNote ? ` Note: ${record.attributionNote}` : ''} The files are on the source page.`;
  return { reply, results: [result], agent };
}
