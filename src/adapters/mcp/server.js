// Classical Sheet Music MCP server: builds an McpServer (official MCP SDK v2) with
// the read-only tools, resources and prompts, bound to the score operations.
// Transport-independent: scripts/serve-mcp.js serves it over stdio; tests connect a
// real MCP client to it.

import { McpServer } from '@modelcontextprotocol/server';
import { registerPrompts } from './prompts.js';
import { registerResources } from './resources.js';
import { registerTools } from './tools.js';

export const SERVER_INFO = { name: 'classical-sheet-music', title: 'Classical Sheet Music MCP', version: '0.1.0' };

const INSTRUCTIONS = 'Read-only tools for finding classical sheet music. Search with search_scores (title and composer words), '
  + 'then use the returned ref with get_score_details and get_score_access. Report only what the tools return: never invent '
  + 'editions, composers or download links. Read scores://help for access classifications and limits.';

/**
 * @param {ReturnType<import('../../core/scores/scoreOperations.js').createScoreOperations>} operations
 * @param {{ logger?: { error: Function } }} [options]  logger must not write to stdout (stdio transport)
 */
export function createMcpServer(operations, { logger = { error: (m) => process.stderr.write(`${m}\n`) } } = {}) {
  const server = new McpServer(SERVER_INFO, { capabilities: { tools: {}, resources: {}, prompts: {} }, instructions: INSTRUCTIONS });
  registerTools(server, operations, logger);
  registerResources(server, operations);
  registerPrompts(server);
  return server;
}
