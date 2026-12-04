// Production serving: platform configuration, health check, React app and API
// on one origin, and client addresses behind a reverse proxy.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import { readApiConfig } from '../src/web/apiConfig.js';
import { rateLimit } from '../src/web/auth.js';
import { loadContract } from '../src/web/contract.js';
import { createApp } from '../src/web/createApp.js';
import { createIdempotencyStore } from '../src/web/idempotency.js';

// ---------- readApiConfig ----------

test('readApiConfig keeps local defaults', () => {
  const config = readApiConfig({});
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3000);
  assert.equal(config.trustProxy, 0);
  assert.equal(config.frontendDir, null);
  assert.equal(config.writesEnabled, false);
});

test('readApiConfig uses the platform PORT, but API_PORT wins', () => {
  assert.equal(readApiConfig({ PORT: '8080' }).port, 8080);
  assert.equal(readApiConfig({ PORT: '8080', API_PORT: '3001' }).port, 3001);
  assert.throws(() => readApiConfig({ PORT: 'abc' }), /Invalid PORT/);
});

test('readApiConfig reads the proxy count, frontend directory and public origin', () => {
  const config = readApiConfig({
    API_HOST: '0.0.0.0', TRUST_PROXY: '1', FRONTEND_DIST_DIR: '/app/frontend/dist',
    API_ALLOWED_ORIGINS: 'https://example.up.railway.app',
  });
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.trustProxy, 1);
  assert.equal(config.frontendDir, '/app/frontend/dist');
  assert.ok(config.allowedOrigins.includes('https://example.up.railway.app'));
  assert.throws(() => readApiConfig({ TRUST_PROXY: 'true' }), /Invalid TRUST_PROXY/);
});

// ---------- one origin: health check, React app, API ----------

let server;
let base;
let dist;

before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'csmf-dist-'));
  await mkdir(join(dist, 'assets'));
  await writeFile(join(dist, 'index.html'), '<!doctype html><div id="root"></div>');
  await writeFile(join(dist, 'assets', 'app-abc123.js'), 'console.log(1)');
  const app = createApp({
    useCases: {
      listWorks: async () => ({ data: [], page: { total: 0, limit: 20, offset: 0 } }),
      getWork: async () => { throw new Error('unused'); },
      createWork: async () => { throw new Error('unused'); },
      listSources: async () => [],
    },
    contract: await loadContract(new URL('../openapi.yaml', import.meta.url)),
    idempotency: createIdempotencyStore(),
    config: { writesEnabled: false, allowedOrigins: [], trustProxy: 1, frontendDir: dist },
    logger: { error() {} },
  });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server?.close(resolve));
  await rm(dist, { recursive: true, force: true });
});

test('GET /healthz answers without touching the database', async () => {
  const response = await fetch(`${base}/healthz`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('the React app is served for / and for client-side routes, never cached', async () => {
  for (const path of ['/', '/works/42', '/login']) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.equal(response.headers.get('cache-control'), 'no-cache');
    assert.match(await response.text(), /id="root"/);
  }
});

test('hashed assets are cached long-term', async () => {
  const response = await fetch(`${base}/assets/app-abc123.js`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
});

test('the API still works and unknown /api paths get Problem Details, not the app', async () => {
  const works = await fetch(`${base}/api/v1/works`);
  assert.equal(works.status, 200);
  assert.match(works.headers.get('content-type'), /application\/json/);
  for (const path of ['/api/v1/nope', '/api', '/api/v2/works']) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 404, path);
    assert.match(response.headers.get('content-type'), /application\/problem\+json/, path);
  }
});

// ---------- rate limits behind a proxy ----------

async function rateLimitKeys(trustProxy, forwardedFor) {
  const keys = [];
  const app = express();
  app.set('trust proxy', trustProxy);
  app.get('/', rateLimit(
    { identityRepository: { hitRateLimit: async ({ keyHash }) => { keys.push(keyHash); return { allowed: true }; } }, hashSecret: (s) => s },
    { bucket: 'test', windowSeconds: 60, limit: 10 },
  ), (_req, res) => res.end());
  const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    for (const ip of forwardedFor) await fetch(`http://127.0.0.1:${srv.address().port}/`, { headers: { 'X-Forwarded-For': ip } });
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
  return keys;
}

test('behind one trusted proxy, each client address gets its own rate-limit key', async () => {
  const keys = await rateLimitKeys(1, ['203.0.113.7', '198.51.100.9']);
  assert.deepEqual(keys, ['test|203.0.113.7', 'test|198.51.100.9']);
});

test('without a trusted proxy, X-Forwarded-For is ignored (cannot be spoofed)', async () => {
  const keys = await rateLimitKeys(0, ['203.0.113.7', '198.51.100.9']);
  assert.equal(new Set(keys).size, 1);
  assert.doesNotMatch(keys[0], /203\.0\.113\.7/);
});
