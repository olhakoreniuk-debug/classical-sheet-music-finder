// 007 Georgio agent loop: observe -> decide -> call one tool -> evaluate -> repeat,
// bounded by MAX_STEPS and a time budget. The policy (decideNext) is
// deterministic and only uses the six Georgio tools; a model-based policy could
// replace it later behind the same interface. Nothing is imported or written.
//
// Policy, in order:
//   1. search the request (search_scores);
//   2. if nothing was found, reformulate ONCE (keywords only, or composer + genre);
//   3. inspect a promising result whose details were not read (get_work_metadata);
//   4. follow a related-work link (reused in / borrows from) that a source states AND that concerns the
//      request (its evidence contains the requested words): by its page URL, or
//      by searching its title when the source gives no URL;
//   5. stop: success (a work or part match with details, nothing left to verify),
//      no more useful actions, step limit or time budget.
// No call is repeated; IMSLP rate limits are respected by the adapters ("busy"
// is recorded as an observation and the call is not retried).

import { criteriaFrom, evaluateCriteria, linkRelated, locateInRecord } from './deepSearch.js';
import { createGeorgioTools } from './tools.js';
import { matchKey } from '../search/searchCatalogues.js';

export const AGENT_LIMITS = { maxSteps: 6, timeBudgetMs: 45_000, maxInspections: 2 };

const significantWords = (text) => matchKey(text).split(' ').filter((w) => w.length > 2);
const containsAll = (text, words) => words.length > 0 && words.every((w) => ` ${matchKey(text)} `.includes(` ${w} `));
const callKey = (tool, input) => `${tool}|${JSON.stringify(input)}`;

/** Alternative wording after an empty search, or null. */
export function reformulate(interpretation, triedQueries) {
  const options = [
    interpretation.title ?? (interpretation.keywords.length ? interpretation.keywords.join(' ') : null),
    [interpretation.composer, ...interpretation.genres.map((g) => g.replace(/-/g, ' '))].filter(Boolean).join(' ') || null,
  ];
  return options.find((q) => q && !triedQueries.has(matchKey(q))) ?? null;
}

/**
 * The next action for the current state, or a stop decision.
 * @returns {{ tool: string, input: object, reason: string } | { stop: string, reason: string }}
 */
export function decideNext(state) {
  const { results, interpretation, done, searches, inspections, limits } = state;
  if (searches === 0) return { tool: 'search_scores', input: { query: state.query, sources: state.sources, filters: state.filters }, reason: 'Start with the request as asked.' };

  if (results.length === 0) {
    if (state.reformulated) return { stop: 'no-more-actions', reason: 'Nothing found, also after rephrasing.' };
    const query = reformulate(interpretation, state.triedQueries);
    if (query) return { tool: 'search_scores', input: { query, sources: state.sources, filters: state.filters }, reason: `Nothing found; trying once with different wording: "${query}".`, reformulation: true };
    return { stop: 'no-more-actions', reason: 'Nothing found and no other wording to try.' };
  }

  const words = significantWords(interpretation.title ?? interpretation.keywords.join(' '));

  // Inspect a promising result whose details are missing.
  if (inspections < limits.maxInspections) {
    const candidate = results.find((r) => !r.details && r.pageUrl && ['imslp', 'openscore-lieder'].includes(r.source)
      && !done.has(callKey('get_work_metadata', { source: r.source, pageUrl: r.pageUrl })));
    if (candidate) {
      return { tool: 'get_work_metadata', input: { source: candidate.source, pageUrl: candidate.pageUrl }, reason: `Read the details of "${candidate.title}" to check it against the request.` };
    }
  }

  // Follow a stated link that concerns the request and is not yet among the results.
  for (const result of results) {
    for (const link of result.details?.relatedWorks ?? []) {
      if (link.foundInResults || !['reused-in', 'borrows-from'].includes(link.relation)) continue;
      const relevant = link.evidence.some((e) => containsAll(e.excerpt, words)) || result.matchType === 'part';
      if (!relevant) continue;
      if (link.relation !== 'reused-in' && result.matchType === 'part') continue; // a part's parent is already this result
      const action = link.pageUrl && result.source !== 'local'
        ? { tool: 'get_work_metadata', input: { source: result.source, pageUrl: link.pageUrl } }
        : { tool: 'search_scores', input: { query: link.title, sources: [result.source] } };
      if (!done.has(callKey(action.tool, action.input))) {
        return { ...action, reason: `"${result.title}" is ${link.relation.replace('-', ' ')} "${link.title}" according to the source; verify that work.`, followsLinkOf: result };
      }
    }
  }

  const success = results.some((r) => r.details && (r.matchType === 'work' || r.matchType === 'part'));
  return success
    ? { stop: 'success', reason: 'Found the requested work or the work that contains it, with details; nothing left to verify.' }
    : { stop: 'no-more-actions', reason: 'No further useful action within the limits.' };
}

function summarize(tool, output) {
  if (output == null) return 'nothing returned';
  if (tool === 'search_scores') {
    const kinds = output.results.map((r) => `${r.title} (${r.matchType})`);
    return `${output.results.length} result(s)${kinds.length ? `: ${kinds.slice(0, 4).join('; ')}` : ''}`;
  }
  if (tool === 'get_work_metadata') return `${output.title}: ${output.parts.length} part(s), ${output.versions.length} version(s), ${output.relatedWorks.length} related work(s)`;
  return 'done';
}

/**
 * @param {Parameters<typeof createGeorgioTools>[0]} deps
 * @param {{ q: string, sources?: string[], filters?: object }} request
 * @param {{ limits?: Partial<typeof AGENT_LIMITS>, now?: () => number, onProgress?: (p: { stage: string, detail: string }) => void }} [options]
 */
export async function runGeorgioAgent(deps, { q, sources, filters = {} }, options = {}) {
  const limits = { ...AGENT_LIMITS, ...options.limits };
  const now = options.now ?? Date.now;
  const tools = createGeorgioTools(deps);
  const startedAt = now();
  const interpretation = criteriaFrom(q, filters);
  const state = {
    query: q, sources, filters, interpretation, limits,
    results: [], sourceStatuses: [], notes: [], done: new Set(), triedQueries: new Set(),
    searches: 0, inspections: 0, reformulated: false,
  };
  const steps = [];
  let stopReason = null;
  let stopNote = null;

  if (!interpretation.searchText) {
    return { query: q, interpretation, results: [], sources: [], notes: ['Please name a work, composer, catalogue number or contributor to search for.'], agent: { steps, stopReason: 'needs-input', maxSteps: limits.maxSteps, timeBudgetMs: limits.timeBudgetMs } };
  }

  while (!stopReason) {
    if (steps.length >= limits.maxSteps) { stopReason = 'step-limit'; stopNote = `Stopped after ${limits.maxSteps} steps.`; break; }
    if (now() - startedAt >= limits.timeBudgetMs) { stopReason = 'time-budget'; stopNote = 'Stopped: time budget used.'; break; }

    const decision = decideNext(state);
    if (decision.stop) { stopReason = decision.stop; stopNote = decision.reason; break; }

    const key = callKey(decision.tool, decision.input);
    state.done.add(key);
    // Real progress for the UI: reported just before the tool actually runs.
    options.onProgress?.({
      stage: decision.tool === 'search_scores' ? (decision.followsLinkOf ? 'investigating-related' : 'searching') : 'examining',
      detail: decision.reason,
    });
    const t0 = now();
    let observation;
    try {
      const output = await tools.call(decision.tool, decision.input);
      observation = summarize(decision.tool, output);
      absorb(state, decision, output);
    } catch (error) {
      observation = error?.name === 'SourceBusyError' ? 'source busy (rate limit); not retried' : `failed: ${error?.message ?? error}`;
    }
    steps.push({ step: steps.length + 1, tool: decision.tool, input: decision.input, reason: decision.reason, observation, durationMs: now() - t0 });
  }

  linkRelated(state.results);
  return {
    query: q,
    interpretation,
    results: state.results,
    sources: state.sourceStatuses,
    notes: [...new Set(state.notes)],
    agent: { steps, stopReason, stopNote, maxSteps: limits.maxSteps, timeBudgetMs: limits.timeBudgetMs },
  };

  /** Evaluate a tool's output and merge it into the state (observe). */
  function absorb(s, decision, output) {
    if (decision.tool === 'search_scores') {
      s.searches += 1;
      s.triedQueries.add(matchKey(decision.input.query));
      if (output.interpretation?.searchText) s.triedQueries.add(matchKey(output.interpretation.searchText));
      if (decision.reformulation) s.reformulated = true;
      if (s.sourceStatuses.length === 0) s.sourceStatuses = output.sources;
      s.notes.push(...output.notes);
      const words = significantWords(s.interpretation.title ?? s.interpretation.keywords.join(' '));
      for (const result of output.results) {
        if (s.results.some((r) => r.pageUrl && r.pageUrl === result.pageUrl)) continue;
        // Results of a follow-up search are re-located against the ORIGINAL request.
        if (decision.followsLinkOf && result.details) Object.assign(result, locateInRecord(result.details, words));
        s.results.push(result);
      }
      linkRelated(s.results);
      return;
    }
    if (decision.tool === 'get_work_metadata' && output) {
      s.inspections += 1;
      const words = significantWords(s.interpretation.title ?? s.interpretation.keywords.join(' '));
      let result = s.results.find((r) => r.pageUrl === output.pageUrl || r.pageUrl === decision.input.pageUrl);
      if (!result) {
        result = {
          source: decision.input.source, title: output.title, composer: output.composer, catalogueNumber: output.catalogueNumber,
          pageUrl: output.pageUrl, workId: null, licence: null, attribution: null, files: [], filesListed: false, alsoAt: [],
          matchType: null, matchedParts: [], mentions: [], criteria: [], details: null, calculated: null,
        };
        s.results.push(result);
      }
      result.details = output;
      const located = locateInRecord(output, words);
      Object.assign(result, located, { matchType: located.matchType ?? 'search-hit' });
      result.criteria = evaluateCriteria(s.interpretation, output, result.calculated);
      linkRelated(s.results);
    }
  }
}
