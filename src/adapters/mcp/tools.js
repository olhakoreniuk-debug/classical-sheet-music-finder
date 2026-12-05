// MCP tool declarations: name, description, input/output contract and the backing
// application operation. Every tool is read-only and returns either okResult
// (content + structuredContent) or errorResult (isError: true).

import {
  checkSourceHealthInput, checkSourceHealthOutput, listSourcesInput, listSourcesOutput, refInput,
  scoreAccessOutput, scoreDetailsOutput, searchScoresInput, searchScoresOutput,
} from './contracts.js';
import { errorResult } from './errors.js';
import { okResult } from './responses.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

export const TOOL_DEFINITIONS = [
  {
    name: 'search_scores',
    title: 'Search classical scores',
    description: 'Searches classical sheet music across this catalogue, IMSLP, OpenScore Lieder, Europeana and the Internet Archive (federated, de-duplicated). Pass title and composer words, e.g. "Le nozze di Figaro Mozart". Each row has a ref for get_score_details and get_score_access, an access status (pdf, digital-score, source-page, record) and its provenance. Zero results is a normal answer.',
    inputSchema: searchScoresInput,
    outputSchema: searchScoresOutput,
    run: (ops, args) => ops.searchScores(args),
  },
  {
    name: 'get_score_details',
    title: 'Score details',
    description: 'Work details for a ref from search_scores: titles, composer, catalogue number, instrumentation, parts, editions and versions with contributors, related works. Available for IMSLP and OpenScore Lieder works; other sources answer status "unsupported". Unknown refs answer "not_available".',
    inputSchema: refInput,
    outputSchema: scoreDetailsOutput,
    run: (ops, args) => ops.getScoreDetails(args),
  },
  {
    name: 'get_score_access',
    title: 'Score access',
    description: 'How a score from search_scores can be opened: pdf (a PDF the source lists), digital-score (page images or notation files), source-page (the source page only) or record (catalogue record only, or restricted). Returns the verified URL, formats, rights, restrictions and the basis of the classification. Makes no network request and never invents a download link.',
    inputSchema: refInput,
    outputSchema: scoreAccessOutput,
    run: (ops, args) => ops.getScoreAccess(args),
  },
  {
    name: 'list_sources',
    title: 'List score sources',
    description: 'The supported catalogues: code, description, website, capabilities, known limitations, and whether each is usable here (status: available, not-configured, refused or unreachable, with the reason). The local catalogue counts as available only after its dedicated database role passed the read-only check; if that has not happened yet, this call runs it (one read-only query). No other request is made.',
    inputSchema: listSourcesInput,
    outputSchema: listSourcesOutput,
    run: (ops) => ops.listSources(),
    annotations: { openWorldHint: false },
  },
  {
    name: 'check_source_health',
    title: 'Check source health',
    description: 'Read-only diagnostics: one small probe search per source (bounded, at most one check per minute; the previous answer is returned within that minute). Classifies each source as healthy, not-configured, rate-limited, timeout, unavailable or unexpected-response.',
    inputSchema: checkSourceHealthInput,
    outputSchema: checkSourceHealthOutput,
    run: (ops, args) => ops.checkSourceHealth(args),
  },
];

/** Registers the tools on an McpServer, bound to the operations. */
export function registerTools(server, operations, logger) {
  for (const tool of TOOL_DEFINITIONS) {
    server.registerTool(tool.name, {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      annotations: { ...READ_ONLY, ...tool.annotations, title: tool.title },
    }, async (args) => {
      try {
        return okResult(await tool.run(operations, args ?? {}));
      } catch (error) {
        logger.error(`MCP tool ${tool.name} failed: ${error?.name ?? 'Error'}: ${error?.message ?? error}`);
        return errorResult(error);
      }
    });
  }
}
