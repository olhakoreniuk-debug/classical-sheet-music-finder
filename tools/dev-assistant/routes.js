// Contract-versus-implementation check: builds the real Express app with stub
// use cases (no database, no network), then requests every operation that
// openapi.yaml marks as implemented, public and GET. An operation is unrouted
// when the app answers with its generic "no such API resource" 404 or a 405.
// Sign-in routes are skipped: they need the identity adapters.

import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { loadContract } from '../../src/web/contract.js';
import { createApp } from '../../src/web/createApp.js';
import { createIdempotencyStore } from '../../src/web/idempotency.js';

const fail = async () => { throw new Error('stub'); };

export async function probeRoutes(contractUrl) {
  const doc = parse(await readFile(contractUrl, 'utf8'));
  const app = createApp({
    useCases: { listWorks: fail, getWork: fail, createWork: fail, listSources: fail, searchCatalogues: fail, georgioSearch: fail, georgioChat: fail },
    contract: await loadContract(contractUrl),
    idempotency: createIdempotencyStore(),
    config: { writesEnabled: false, allowedOrigins: [] },
    logger: { error() {} },
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const unrouted = [];
  const skipped = [];
  let implemented = 0;
  try {
    for (const [path, item] of Object.entries(doc.paths ?? {})) {
      const op = item.get;
      if (!op || op['x-implementation-status'] !== 'implemented' || op['x-required-role'] !== 'guest') continue;
      if (path.startsWith('/auth/')) { skipped.push(path); continue; }
      implemented += 1;
      const response = await fetch(`${base}${path.replace(/\{[^}]+\}/g, '1')}`);
      const body = await response.json().catch(() => ({}));
      if (response.status === 405 || (response.status === 404 && /no such API resource/i.test(body.detail ?? ''))) unrouted.push(`GET ${path} (${op.operationId}) -> ${response.status}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return { implemented, unrouted, skipped };
}
