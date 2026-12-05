// MCP prompts: the music-research playbooks in docs/mcp-playbooks/, exposed through
// the protocol (prompts/list, prompts/get). Each prompt is the playbook text plus the
// caller's request. The playbooks contain no catalogue results.

import { readFileSync } from 'node:fs';
import * as z from 'zod';

const PLAYBOOK_DIR = new URL('../../../docs/mcp-playbooks/', import.meta.url);
const arg = (description) => z.string().trim().min(1).max(200).describe(description);
const optional = (description) => z.string().trim().max(200).optional().describe(description);

export const PROMPT_DEFINITIONS = [
  {
    name: 'find-classical-score', file: 'find-classical-score.md', title: 'Find a classical score',
    description: 'Find a score of a work with search_scores, check details and access, answer with verified links only.',
    args: { work: arg('The work, e.g. "Le nozze di Figaro".'), composer: optional('The composer, e.g. "Mozart".'), edition: optional('Wanted edition, e.g. "vocal score".') },
    request: ({ work, composer, edition }) => `Find ${edition ? `the ${edition} of ` : 'a score of '}${work}${composer ? ` by ${composer}` : ''}.`,
  },
  {
    name: 'find-vocal-score', file: 'find-vocal-score.md', title: 'Find a vocal score',
    description: 'Find a vocal score (voices with piano reduction), distinguishing it from full scores, parts and anthologies.',
    args: { work: arg('The work, e.g. "Le nozze di Figaro".'), composer: arg('The composer, e.g. "Mozart".') },
    request: ({ work, composer }) => `Find the vocal score of ${work} by ${composer}.`,
  },
  {
    name: 'find-opera-score', file: 'find-opera-score.md', title: 'Find an opera score',
    description: 'Find scores of an opera, separating the whole opera from overtures and single arias.',
    args: { opera: arg('The opera, e.g. "Giulio Cesare".'), composer: arg('The composer, e.g. "Handel".') },
    request: ({ opera, composer }) => `Find scores of the opera ${opera} by ${composer}.`,
  },
  {
    name: 'compare-editions', file: 'compare-editions.md', title: 'Compare editions',
    description: 'Compare the editions of a work using only what the sources state (no compare tool yet).',
    args: { work: arg('The work.'), composer: optional('The composer.') },
    request: ({ work, composer }) => `Compare the available editions of ${work}${composer ? ` by ${composer}` : ''}.`,
  },
  {
    name: 'verify-pdf-access', file: 'verify-pdf-access.md', title: 'Verify PDF access',
    description: 'Check whether a search result really offers a PDF, and report rights and restrictions.',
    args: { ref: arg('A ref from search_scores, e.g. "internet-archive:4".') },
    request: ({ ref }) => `Verify the PDF access of result ${ref}.`,
  },
];

/** Registers the prompts on an McpServer. Playbooks are read once, when the server is built. */
export function registerPrompts(server) {
  for (const prompt of PROMPT_DEFINITIONS) {
    const playbook = readFileSync(new URL(prompt.file, PLAYBOOK_DIR), 'utf8');
    server.registerPrompt(prompt.name, { title: prompt.title, description: prompt.description, argsSchema: z.object(prompt.args) }, (args) => ({
      description: prompt.description,
      messages: [{ role: 'user', content: { type: 'text', text: `${playbook}\n## Request\n\n${prompt.request(args)}\n` } }],
    }));
  }
}
