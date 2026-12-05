// MCP protocol tests: the official MCP client talks to a real server process over a
// real stdio transport. The deterministic server (test/fixtures/mcp-test-server.mjs)
// uses the real MCP adapter and score operations with fake sources (no network);
// the security test starts the production entry point (scripts/serve-mcp.js) itself.
// Every structuredContent is validated against the output schema from tools/list.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07', '2026-07-28'];

async function connect(script, env = {}) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [script], cwd: ROOT, env: { ...process.env, ...env }, stderr: 'pipe' });
  const stderr = [];
  transport.stderr?.on('data', (d) => stderr.push(String(d)));
  const client = new Client({ name: 'mcp-test', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport, stderr };
}

let session;
let schemas;
const ajv = new Ajv2020({ strict: false, allErrors: true });

before(async () => {
  session = await connect('test/fixtures/mcp-test-server.mjs');
  schemas = Object.fromEntries((await session.client.listTools()).tools.map((t) => [t.name, ajv.compile(t.outputSchema)]));
});
after(async () => { await session?.client.close(); });

/** Calls a tool and, for successful calls, validates structuredContent against its published output schema. */
async function call(name, args, client = session.client) {
  const result = await client.callTool({ name, arguments: args });
  if (!result.isError) {
    assert.ok(result.structuredContent, `${name}: structuredContent`);
    assert.ok(schemas[name](result.structuredContent), `${name}: ${JSON.stringify(schemas[name].errors)}`);
    assert.equal(result.content[0].type, 'text');
  }
  return result;
}

// ---------- connection ----------

test('1-2: initializes over stdio and negotiates a supported protocol version', () => {
  const version = session.client.getNegotiatedProtocolVersion();
  assert.ok(SUPPORTED.includes(version), version);
  assert.deepEqual(session.client.getServerVersion(), { name: 'classical-sheet-music', title: 'Classical Sheet Music MCP', version: '0.1.0' });
  const caps = session.client.getServerCapabilities();
  assert.ok(caps.tools && caps.resources && caps.prompts);
  assert.match(session.client.getInstructions() ?? '', /Read-only tools/);
});

test('3-5: tools/list publishes 5 read-only tools with input and output schemas', async () => {
  const { tools } = await session.client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ['search_scores', 'get_score_details', 'get_score_access', 'list_sources', 'check_source_health']);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object', tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name}: no unknown arguments`);
    assert.equal(tool.outputSchema.type, 'object', tool.name);
    assert.deepEqual(tool.outputSchema.required?.slice(0, 4), ['result_version', 'tool', 'status', 'headline'], `${tool.name}: shared envelope`);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
  }
  const search = tools[0].inputSchema;
  assert.deepEqual(search.required, ['query']);
  assert.deepEqual([search.properties.query.minLength, search.properties.query.maxLength], [1, 200]);
  assert.deepEqual(search.properties.sources.items.enum, ['local', 'imslp', 'openscore-lieder', 'europeana', 'internet-archive']);
  assert.deepEqual([search.properties.limit.maximum, search.properties.page.maximum], [20, 50]);
  assert.deepEqual(tools[1].inputSchema.required, ['ref']);
});

// ---------- tools ----------

test('6, 13-14: search_scores finds Le nozze di Figaro with provenance, access and merged sources', async () => {
  const result = await call('search_scores', { query: 'Le nozze di Figaro Mozart' });
  const s = result.structuredContent;
  assert.deepEqual([s.result_version, s.tool, s.status], [1, 'search_scores', 'ok']);
  const [first, ...rest] = s.rows;
  assert.equal(first.ref, 'local:work:7', 'the local work (imported from IMSLP) first');
  assert.deepEqual(first.alsoAt.map((a) => a.source), ['imslp'], 'the live IMSLP hit is merged, not repeated');
  assert.equal(first.access.status, 'source-page');
  const pdf = rest.find((r) => r.access.status === 'pdf');
  assert.equal(pdf.access.url, 'https://archive.org/download/B33881625/b33881625.pdf');
  assert.equal(pdf.composer, null, 'creators without roles are not called the composer');
  assert.deepEqual(pdf.creators, ['Mozart, Wolfgang Amadeus', 'Da Ponte, Lorenzo']);
  assert.equal(rest.find((r) => /marriage/i.test(r.title)).access.status, 'record');
  assert.equal(s.sources.find((x) => x.source === 'europeana').status, 'not-configured');
  assert.match(result.content[0].text, /\[local:work:7\] Le nozze di Figaro, K\.492/);
  // Zero results is a normal answer, not an error.
  const none = await call('search_scores', { query: 'Nonexistent Work Xyzzy', sources: ['imslp'] });
  assert.equal(none.isError, undefined);
  assert.deepEqual([none.structuredContent.status, none.structuredContent.rows.length], ['ok', 0]);
});

test('7: get_score_details reads the IMSLP work page of a result (editions first, unknowns listed)', async () => {
  const result = await call('get_score_details', { ref: 'local:work:7' });
  const s = result.structuredContent;
  assert.equal(s.status, 'ok');
  assert.deepEqual(s.detailsFrom, { source: 'imslp', pageUrl: 'https://imslp.org/wiki/Le_nozze_di_Figaro,_K.492_(Mozart,_Wolfgang_Amadeus)' });
  assert.deepEqual(s.details.versions.map((v) => v.kind), ['vocal-score', 'full-score', 'recording'], 'score editions before recordings');
  assert.ok(s.details.unknown.includes('key'));
  assert.match(result.content[0].text, /2 score edition\(s\) or version\(s\), 1 recording\(s\)/);
  // A source without work-page metadata, and an unknown ref.
  const ia = (await call('search_scores', { query: 'Le nozze di Figaro', sources: ['internet-archive'] })).structuredContent.rows[0];
  assert.equal((await call('get_score_details', { ref: ia.ref })).structuredContent.status, 'unsupported');
  assert.equal((await call('get_score_details', { ref: 'imslp:999' })).structuredContent.status, 'not_available');
  assert.equal((await call('get_score_details', { ref: 'local:work:99' })).structuredContent.status, 'not_available');
});

test('8: get_score_access reports verified links, rights and restrictions, and never invents a PDF', async () => {
  const rows = (await call('search_scores', { query: 'Le nozze di Figaro', sources: ['internet-archive'] })).structuredContent.rows;
  const pdf = (await call('get_score_access', { ref: rows[0].ref })).structuredContent.access;
  assert.deepEqual([pdf.status, pdf.url, pdf.pdfOrigin, pdf.basis], ['pdf', 'https://archive.org/download/B33881625/b33881625.pdf', 'PDF (original upload)', 'source metadata']);
  assert.match(pdf.rights, /Public Domain Mark/);
  const record = (await call('get_score_access', { ref: rows[1].ref })).structuredContent.access;
  assert.equal(record.status, 'record');
  assert.ok(record.restrictions.some((r) => /lending library/.test(r)));
  assert.deepEqual(record.files, []);
  const local = (await call('get_score_access', { ref: 'local:work:7' })).structuredContent.access;
  assert.equal(local.status, 'source-page', 'a catalogue page stays a catalogue page');
  assert.equal(local.url, 'https://imslp.org/wiki/Le_nozze_di_Figaro,_K.492_(Mozart,_Wolfgang_Amadeus)');
});

test('9-10: list_sources and check_source_health (bounded, cached within a minute)', async () => {
  const sources = (await call('list_sources', {})).structuredContent;
  assert.deepEqual(sources.rows.map((r) => [r.code, r.kind, r.configured]), [['local', 'local', true], ['imslp', 'external', true], ['openscore-lieder', 'external', true], ['europeana', 'external', false], ['internet-archive', 'external', true]]);
  assert.equal(sources.accessStatuses.length, 4);
  const health = (await call('check_source_health', {})).structuredContent;
  assert.equal(health.cached, false);
  assert.deepEqual(Object.fromEntries(health.rows.map((r) => [r.source, r.health])), {
    local: 'healthy', imslp: 'unexpected-response', 'openscore-lieder': 'unexpected-response', europeana: 'not-configured', 'internet-archive': 'unexpected-response',
  });
  assert.equal((await call('check_source_health', {})).structuredContent.cached, true, 'no second round of requests within a minute');
});

test('11-12: resources and prompts are discoverable and readable', async () => {
  const { resources } = await session.client.listResources();
  assert.deepEqual(resources.map((r) => [r.uri, r.mimeType]), [['scores://sources', 'application/json'], ['scores://help', 'text/markdown']]);
  const sources = JSON.parse((await session.client.readResource({ uri: 'scores://sources' })).contents[0].text);
  assert.equal(sources.rows.length, 5);
  const help = (await session.client.readResource({ uri: 'scores://help' })).contents[0].text;
  for (const topic of ['## Pagination', '## Result references', '## Access classifications', '## PDF verification', '## Known limitations']) assert.ok(help.includes(topic), topic);

  const { prompts } = await session.client.listPrompts();
  assert.deepEqual(prompts.map((p) => p.name), ['find-classical-score', 'find-vocal-score', 'find-opera-score', 'compare-editions', 'verify-pdf-access']);
  assert.deepEqual(prompts[0].arguments.map((a) => [a.name, a.required]), [['work', true], ['composer', false], ['edition', false]]);
  const prompt = await session.client.getPrompt({ name: 'find-vocal-score', arguments: { work: 'Le nozze di Figaro', composer: 'Mozart' } });
  const text = prompt.messages[0].content.text;
  assert.match(text, /^# Find a vocal score/);
  assert.match(text, /## Request\n\nFind the vocal score of Le nozze di Figaro by Mozart\./);
  assert.doesNotMatch(text, /https?:\/\//, 'no catalogue results or links in a prompt');
});

// ---------- errors ----------

test('15-16: invalid arguments are tool errors (isError: true) from input validation', async () => {
  for (const args of [{ query: '' }, { query: 'x'.repeat(201) }, { query: 'x', sources: ['spotify'] }, { query: 'x', limit: 99 }, { query: 'x', page: 0 }, { query: 'x', extra: 1 }, {}]) {
    const result = await session.client.callTool({ name: 'search_scores', arguments: args });
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, /Input validation error/);
  }
  for (const ref of ['', 'https://evil.example/x', '../etc/passwd', 'imslp:abc']) {
    assert.equal((await session.client.callTool({ name: 'get_score_access', arguments: { ref } })).isError, true, ref);
  }
  await assert.rejects(session.client.callTool({ name: 'delete_catalogue', arguments: {} }), /not found/i, 'an unknown tool is a protocol error');
});

test('17-18: unknown records, source timeouts, rate limits and crashes are reported per source, safely', async () => {
  assert.equal((await call('get_score_access', { ref: 'internet-archive:12345' })).structuredContent.status, 'not_available');
  const timeout = (await call('search_scores', { query: 'timeout', sources: ['imslp'] })).structuredContent;
  assert.equal(timeout.sources.find((x) => x.source === 'imslp').status, 'timeout');
  const busy = (await call('search_scores', { query: 'busy', sources: ['imslp'] })).structuredContent;
  assert.equal(busy.sources.find((x) => x.source === 'imslp').status, 'busy');
  const crash = await call('search_scores', { query: 'crash', sources: ['imslp'] });
  assert.equal(crash.structuredContent.sources.find((x) => x.source === 'imslp').status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(crash), /hunter2|postgres:\/\//, 'internal error text never reaches the client');
  assert.match(session.stderr.join(''), /Search source imslp failed/, 'it is logged on stderr instead');
});

test('15: the per-process call limit answers a standard tool error', async () => {
  const limited = await connect('test/fixtures/mcp-test-server.mjs', { MCP_TEST_CALLS_PER_MINUTE: '2' });
  try {
    await limited.client.callTool({ name: 'search_scores', arguments: { query: 'figaro' } });
    await limited.client.callTool({ name: 'search_scores', arguments: { query: 'figaro' } });
    const third = await limited.client.callTool({ name: 'search_scores', arguments: { query: 'figaro' } });
    assert.equal(third.isError, true);
    assert.deepEqual(third.structuredContent, { error: { code: 'RATE_LIMITED', message: 'Too many requests: at most 2 per 60 s. Try again shortly.', retryable: true } });
    assert.match(third.content[0].text, /^Error RATE_LIMITED/);
  } finally {
    await limited.client.close();
  }
});

// ---------- the production entry point ----------

test('19: scripts/serve-mcp.js exposes no secret (keys and database credentials in its environment)', async () => {
  const secrets = { EUROPEANA_API_KEY: 'test-europeana-key-0123456789', DATABASE_URL: 'postgresql://mcpuser:s3cretPassw0rd@127.0.0.1:1/catalogue', GEORGIO_LLM_API_KEY: 'gsk_testkey0123456789abcdef' };
  const real = await connect('scripts/serve-mcp.js', secrets);
  try {
    const everything = JSON.stringify([
      await real.client.listTools(), await real.client.listResources(), await real.client.listPrompts(),
      await real.client.readResource({ uri: 'scores://sources' }), await real.client.readResource({ uri: 'scores://help' }),
      await real.client.callTool({ name: 'list_sources', arguments: {} }), real.stderr.join(''),
    ]);
    for (const value of Object.values(secrets)) assert.ok(!everything.includes(value), value);
    assert.ok(!everything.includes('s3cretPassw0rd'));
    const listed = JSON.parse((await real.client.readResource({ uri: 'scores://sources' })).contents[0].text);
    assert.equal(listed.rows.find((r) => r.code === 'europeana').configured, true, 'configured is reported; the key is not');
  } finally {
    await real.client.close();
  }
});

test('20: graceful shutdown: closing the client ends the server process', async () => {
  const s = await connect('scripts/serve-mcp.js', { DATABASE_URL: '', POSTGRES_PASSWORD: '' });
  const pid = s.transport.pid;
  assert.ok(pid);
  await s.client.close();
  const deadline = Date.now() + 5000;
  let alive = true;
  while (alive && Date.now() < deadline) {
    try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 100)); } catch { alive = false; }
  }
  assert.equal(alive, false, 'the server exited');
  assert.match(s.stderr.join(''), /shutting down \(stdin closed\)/);
  assert.doesNotMatch(s.stderr.join(''), /Error:|uncaught/i);
});
