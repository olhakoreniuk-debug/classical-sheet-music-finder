// 007 Georgio tools: stable, model-independent operations an AI agent (or an
// MCP server) can call. Each tool has a name, a description, a JSON Schema for
// its input and a handler. Tools only read; none imports or writes data.
// The reasoning layer (if a model is ever added) stays outside this module.

import { deepSearch } from './deepSearch.js';
import { SEARCH_SOURCES } from '../search/searchCatalogues.js';

const SOURCE_LIST = { type: 'array', items: { enum: SEARCH_SOURCES }, uniqueItems: true };
const DETAIL_SOURCES = ['imslp', 'openscore-lieder'];

/**
 * @param {Parameters<typeof deepSearch>[0]} deps  the same dependencies as deepSearch
 */
export function createGeorgioTools(deps) {
  const work = async ({ source, pageUrl }) => {
    if (!DETAIL_SOURCES.includes(source) || !deps.workDetails[source]) throw new TypeError(`source must be one of ${DETAIL_SOURCES.join(', ')}`);
    return deps.workDetails[source].getWork({ pageUrl });
  };
  const run = (q, sources, filters) => deepSearch(deps, { q, sources, filters });

  const tools = [
    {
      name: 'search_scores',
      description: 'Musicological search across the local catalogue, IMSLP and OpenScore Lieder. Accepts natural language ("soprano arias by Vivaldi") and optional filters. Read-only.',
      inputSchema: {
        type: 'object', required: ['query'], additionalProperties: false,
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200 },
          sources: SOURCE_LIST,
          filters: {
            type: 'object', additionalProperties: false,
            properties: { composer: { type: 'string' }, genre: { type: 'string' }, voice: { type: 'string' }, instrument: { type: 'string' }, key: { type: 'string' }, period: { type: 'string' }, language: { type: 'string' } },
          },
        },
      },
      handler: ({ query, sources, filters }) => run(query, sources, filters),
    },
    {
      name: 'search_movements',
      description: 'Finds a movement, aria or song and the larger works (opera, cycle, oratorio) that contain it, even without its own catalogue page.',
      inputSchema: { type: 'object', required: ['title'], additionalProperties: false, properties: { title: { type: 'string', minLength: 1, maxLength: 200 }, composer: { type: 'string' } } },
      handler: async ({ title, composer }) => {
        const response = await run(composer ? `"${title}" by ${composer}` : `"${title}"`);
        return { ...response, results: response.results.filter((r) => r.matchType === 'part' || r.matchType === 'mention' || r.matchType === 'work') };
      },
    },
    {
      name: 'get_work_metadata',
      description: 'Structured metadata of one work page (IMSLP or OpenScore Lieder): titles, composer, attribution notes, catalogue number, genres, instrumentation, parts, versions with contributors, related works, evidence.',
      inputSchema: { type: 'object', required: ['source', 'pageUrl'], additionalProperties: false, properties: { source: { enum: DETAIL_SOURCES }, pageUrl: { type: 'string', format: 'uri' } } },
      handler: work,
    },
    {
      name: 'get_parent_work',
      description: 'Collections and works a work belongs to or is related to (collection, borrowed from, reused in), with the evidence from the source.',
      inputSchema: { type: 'object', required: ['source', 'pageUrl'], additionalProperties: false, properties: { source: { enum: DETAIL_SOURCES }, pageUrl: { type: 'string', format: 'uri' } } },
      handler: async (args) => (await work(args))?.relatedWorks ?? null,
    },
    {
      name: 'get_available_editions',
      description: 'Editions, arrangements, transcriptions and other versions listed by the source, each with contributors (arranger, editor ...), files and licence. Distinct versions are never merged.',
      inputSchema: { type: 'object', required: ['source', 'pageUrl'], additionalProperties: false, properties: { source: { enum: DETAIL_SOURCES }, pageUrl: { type: 'string', format: 'uri' } } },
      handler: async (args) => (await work(args))?.versions ?? null,
    },
    {
      name: 'analyze_musicxml_metadata',
      description: 'Calculates key signatures and the notated range of each part from a MusicXML file (allowed hosts only). Calculated values, not catalogue data.',
      inputSchema: { type: 'object', required: ['url'], additionalProperties: false, properties: { url: { type: 'string', format: 'uri' } } },
      handler: async ({ url }) => {
        if (!deps.musicXml) throw new TypeError('MusicXML analysis is not configured.');
        return deps.musicXml.analyze({ url });
      },
    },
  ];

  return {
    list: () => tools.map(({ handler, ...definition }) => definition),
    async call(name, args = {}) {
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new TypeError(`Unknown tool: ${name}`);
      return tool.handler(args);
    },
  };
}
