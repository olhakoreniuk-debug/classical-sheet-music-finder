// Standard MCP tool errors. A failed tool call is answered with `isError: true`,
// a short text and a structured { error: { code, message, retryable } }. Raw
// exception messages never reach the client (they may hold URLs or internals);
// they go to stderr only. Protocol-level errors (unknown tool, malformed request)
// and invalid arguments are handled by the MCP SDK itself.

import { ScoreOperationError } from '../../core/scores/scoreOperations.js';

const SAFE_MESSAGES = {
  INVALID_ARGUMENT: 'The arguments are not valid for this tool.',
  RATE_LIMITED: 'Too many requests; try again shortly.',
  SOURCE_TIMEOUT: 'A score source did not answer in time.',
  SOURCE_UNAVAILABLE: 'A score source is unavailable.',
  INTERNAL_ERROR: 'The request could not be completed.',
};

/** Maps any error to the standard error payload. */
export function toToolError(error) {
  if (error instanceof ScoreOperationError) {
    return { code: error.code, message: error.message || SAFE_MESSAGES[error.code] || SAFE_MESSAGES.INTERNAL_ERROR, retryable: error.retryable };
  }
  if (error?.searchTimeout || error?.name === 'TimeoutError') return { code: 'SOURCE_TIMEOUT', message: SAFE_MESSAGES.SOURCE_TIMEOUT, retryable: true };
  return { code: 'INTERNAL_ERROR', message: SAFE_MESSAGES.INTERNAL_ERROR, retryable: false };
}

/** The CallToolResult for an error. */
export function errorResult(error) {
  const payload = toToolError(error);
  return {
    isError: true,
    content: [{ type: 'text', text: `Error ${payload.code}: ${payload.message}${payload.retryable ? ' (retryable)' : ''}` }],
    structuredContent: { error: payload },
  };
}
