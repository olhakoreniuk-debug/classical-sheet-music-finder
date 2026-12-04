// Authentication over HTTP (ADR-0008, openapi.yaml 2.0.0): the real Express
// app, core use cases, Google adapter (openid-client) and PostgreSQL identity
// repository on a temporary schema, against the local fake OpenID provider.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { generateToken, hashSecret } from '../../src/adapters/crypto/secretHasher.js';
import { createGoogleIdentityProvider } from '../../src/adapters/google/googleIdentityProvider.js';
import { createPostgresSourceQueries, createPostgresWorkCommands, createPostgresWorkQueries } from '../../src/adapters/postgres/catalogRepository.js';
import { createPostgresIdentityRepository } from '../../src/adapters/postgres/identityRepository.js';
import { setAdminRole } from '../../src/core/auth/adminRole.js';
import { createWork } from '../../src/core/catalog/createWork.js';
import { getWork } from '../../src/core/catalog/getWork.js';
import { listSources } from '../../src/core/catalog/listSources.js';
import { listWorks } from '../../src/core/catalog/listWorks.js';
import { LastAdminError, UserNotFoundError } from '../../src/core/errors.js';
import { OIDC_COOKIE, RATE_LIMITS, SESSION_COOKIE } from '../../src/web/auth.js';
import { loadContract } from '../../src/web/contract.js';
import { createApp } from '../../src/web/createApp.js';
import { createIdempotencyStore } from '../../src/web/idempotency.js';
import { startFakeOidcProvider } from '../support/fakeOidcProvider.js';
import { createTestSchema } from './testSchema.js';

const CLIENT_ID = 'test-client.apps.example';
const CLIENT_SECRET = 'test-client-secret-value';
const REDIRECT_URI = 'http://localhost:5173/api/v1/auth/google/callback';

let db;
let fake;
let server;
let base;
let origin;
let contract;
let identityRepository;
const logged = [];
const config = { writesEnabled: false, allowedOrigins: [] };

before(async () => {
  db = await createTestSchema();
  fake = await startFakeOidcProvider({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  contract = await loadContract(new URL('../../openapi.yaml', import.meta.url));
  identityRepository = createPostgresIdentityRepository(db.pool);
  const ports = {
    workQueries: createPostgresWorkQueries(db.pool),
    workCommands: createPostgresWorkCommands(db.pool),
    sourceQueries: createPostgresSourceQueries(db.pool),
  };
  const app = createApp({
    useCases: {
      listWorks: (c) => listWorks(ports, c), getWork: (id) => getWork(ports, id),
      createWork: (input) => createWork(ports, input), listSources: () => listSources(ports),
    },
    contract,
    idempotency: createIdempotencyStore(),
    config,
    logger: { error: (message) => logged.push(String(message)) },
    auth: {
      sessionDeps: { identityRepository, hashSecret, generateToken },
      identityProvider: createGoogleIdentityProvider({
        clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUri: REDIRECT_URI, issuer: fake.issuer, allowInsecureHttp: true,
      }),
    },
  });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${server.address().port}`;
  base = `${origin}/api/v1`;
  config.allowedOrigins.push(origin);
});

after(async () => {
  await new Promise((resolve) => server?.close(resolve));
  await fake?.close();
  await db?.drop();
});

beforeEach(async () => {
  await db.truncateAll();
  logged.length = 0;
});

/** Parses Set-Cookie headers into { name: { value, attributes } }. */
function cookiesOf(response) {
  const result = {};
  for (const header of response.headers.getSetCookie()) {
    const [pair, ...attributes] = header.split(';').map((p) => p.trim());
    const index = pair.indexOf('=');
    result[pair.slice(0, index)] = { value: decodeURIComponent(pair.slice(index + 1)), attributes: attributes.map((a) => a.toLowerCase()) };
  }
  return result;
}

async function call(path, { cookie, ...init } = {}) {
  const headers = { ...(init.headers ?? {}), ...(cookie ? { Cookie: cookie } : {}) };
  return fetch(`${base}${path}`, { redirect: 'manual', ...init, headers });
}

async function problemOf(response, status) {
  assert.equal(response.status, status);
  assert.match(response.headers.get('content-type'), /^application\/problem\+json/);
  const body = await response.json();
  assert.deepEqual(contract.validateResponse('Problem', body), []);
  return body;
}

/** Full sign-in through the fake provider; returns the session cookie header value. */
async function signIn({ claims = {}, returnTo = '/works' } = {}) {
  const start = await call(`/auth/google/start?returnTo=${encodeURIComponent(returnTo)}`);
  assert.equal(start.status, 302);
  const state = cookiesOf(start)[OIDC_COOKIE].value;
  const query = fake.approve(new URL(start.headers.get('location')), { claims });
  const callback = await call(`/auth/google/callback?${query}`, { cookie: `${OIDC_COOKIE}=${state}` });
  return { callback, query, state, session: cookiesOf(callback)[SESSION_COOKIE] };
}

test('sign-in start: redirect to the provider with a short-lived, browser-bound state cookie', async () => {
  const response = await call('/auth/google/start?returnTo=/works');
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const location = new URL(response.headers.get('location'));
  assert.equal(`${location.origin}${location.pathname}`, `${fake.issuer}/authorize`);
  const cookie = cookiesOf(response)[OIDC_COOKIE];
  assert.equal(cookie.value, location.searchParams.get('state'));
  for (const attribute of ['httponly', 'secure', 'samesite=lax', 'path=/', 'max-age=600']) assert.ok(cookie.attributes.includes(attribute), attribute);
  assert.ok(!cookie.attributes.some((a) => a.startsWith('domain=')), '__Host- cookies have no Domain');

  assert.equal((await problemOf(await call('/auth/google/start?returnTo=//evil.example'), 400)).errors[0].field, 'returnTo');
  assert.equal((await problemOf(await call('/auth/google/start?x=1'), 400)).errors[0].code, 'unknown_parameter');
});

test('successful sign-in: session cookie, state cookie cleared, redirect, and safe session info', async () => {
  const { callback, session } = await signIn();
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get('location'), '/works');
  const cleared = cookiesOf(callback)[OIDC_COOKIE];
  assert.ok(cleared.attributes.some((a) => a.startsWith('expires=thu, 01 jan 1970')), 'state cookie cleared');
  for (const attribute of ['httponly', 'secure', 'samesite=lax', 'path=/', 'max-age=604800']) assert.ok(session.attributes.includes(attribute), attribute);

  const response = await call('/auth/session', { cookie: `${SESSION_COOKIE}=${session.value}` });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const body = await response.json();
  assert.deepEqual(contract.validateResponse('SessionInfo', body), []);
  assert.deepEqual(Object.keys(body.user).sort(), ['displayName', 'id', 'role']);
  assert.equal(body.user.role, 'user');
  assert.ok(!JSON.stringify(body).includes(session.value), 'no token in the body');

  const { rows } = await db.pool.query('SELECT token_hash FROM sessions');
  assert.deepEqual(rows[0].token_hash, hashSecret(session.value), 'only the hash is stored');
});

test('guests get user null; unknown query parameters are rejected', async () => {
  const response = await call('/auth/session');
  assert.deepEqual(await response.json(), { user: null });
  await problemOf(await call('/auth/session?x=1'), 400);
});

test('callback replay and a missing state cookie fail with the generic redirect and no session', async () => {
  const { query, state } = await signIn();
  const replay = await call(`/auth/google/callback?${query}`, { cookie: `${OIDC_COOKIE}=${state}` });
  assert.equal(replay.headers.get('location'), '/login?error=sign-in-failed');
  assert.equal(cookiesOf(replay)[SESSION_COOKIE], undefined);

  const start = await call('/auth/google/start');
  const fresh = fake.approve(new URL(start.headers.get('location')));
  const noCookie = await call(`/auth/google/callback?${fresh}`);
  assert.equal(noCookie.headers.get('location'), '/login?error=sign-in-failed');
  assert.equal(cookiesOf(noCookie)[SESSION_COOKIE], undefined);
  assert.ok(logged.some((line) => line.includes('state_mismatch')));
});

test('logout requires an allowed Origin (CSRF) and ends the session', async () => {
  const { session } = await signIn();
  const cookie = `${SESSION_COOKIE}=${session.value}`;
  await problemOf(await call('/auth/logout', { method: 'POST', cookie }), 403);
  await problemOf(await call('/auth/logout', { method: 'POST', cookie, headers: { Origin: 'https://evil.example' } }), 403);
  assert.notEqual((await (await call('/auth/session', { cookie })).json()).user, null, 'still signed in after refused logouts');

  const out = await call('/auth/logout', { method: 'POST', cookie, headers: { Origin: origin } });
  assert.equal(out.status, 204);
  assert.ok(cookiesOf(out)[SESSION_COOKIE].attributes.some((a) => a.startsWith('expires=thu, 01 jan 1970')));
  assert.deepEqual(await (await call('/auth/session', { cookie })).json(), { user: null });
  assert.equal((await call('/auth/logout', { method: 'POST', headers: { Origin: origin } })).status, 204, 'logout without a session');
});

test('logout-all ends every session of the user; guests get 401', async () => {
  const first = await signIn();
  const second = await signIn();
  const out = await call('/auth/logout-all', { method: 'POST', cookie: `${SESSION_COOKIE}=${first.session.value}`, headers: { Origin: origin } });
  assert.equal(out.status, 204);
  for (const { session } of [first, second]) {
    assert.deepEqual(await (await call('/auth/session', { cookie: `${SESSION_COOKIE}=${session.value}` })).json(), { user: null });
  }
  const guest = await problemOf(await call('/auth/logout-all', { method: 'POST', headers: { Origin: origin } }), 401);
  assert.equal(guest.type, 'https://classical-sheet-music-finder.local/problems/authentication-required');
});

test('expired and revoked sessions are guests; the stale cookie is cleared', async () => {
  const { session } = await signIn();
  const cookie = `${SESSION_COOKIE}=${session.value}`;
  await db.pool.query("UPDATE sessions SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day'");
  const expired = await call('/auth/session', { cookie });
  assert.deepEqual(await expired.json(), { user: null });
  assert.ok(cookiesOf(expired)[SESSION_COOKIE].attributes.some((a) => a.startsWith('expires=thu, 01 jan 1970')));

  const again = await signIn();
  await identityRepository.revokeUserSessions((await identityRepository.findActiveSession(hashSecret(again.session.value))).user.id, 'test');
  assert.deepEqual(await (await call('/auth/session', { cookie: `${SESSION_COOKIE}=${again.session.value}` })).json(), { user: null });
});

test('status and role are read on every request: disabling and role changes apply at once', async () => {
  const admin = await signIn({ claims: { sub: 'admin-sub' } });
  const adminId = (await (await call('/auth/session', { cookie: `${SESSION_COOKIE}=${admin.session.value}` })).json()).user.id;
  await setAdminRole({ identityRepository }, { userId: adminId }, 'admin'); // revokes the admin's old session

  const user = await signIn({ claims: { sub: 'user-sub' } });
  const cookie = `${SESSION_COOKIE}=${user.session.value}`;
  const userId = (await (await call('/auth/session', { cookie })).json()).user.id;
  await db.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [userId]); // even without revoking sessions
  assert.deepEqual(await (await call('/auth/session', { cookie })).json(), { user: null });

  const relogin = await signIn({ claims: { sub: 'user-sub' } });
  assert.equal(relogin.callback.headers.get('location'), '/login?error=sign-in-failed', 'a disabled account cannot sign in');
});

test('sign-in endpoints are rate-limited per client with 429 and Retry-After', async () => {
  let response;
  for (let i = 0; i <= RATE_LIMITS.start.limit; i += 1) response = await call('/auth/google/start');
  const problem = await problemOf(response, 429);
  assert.equal(problem.type, 'https://classical-sheet-music-finder.local/problems/rate-limited');
  assert.equal(response.headers.get('retry-after'), String(RATE_LIMITS.start.windowSeconds));
});

test('no token, code or secret appears in logs or responses', async () => {
  const { callback, query, state, session } = await signIn();
  await call(`/auth/google/callback?${query}`, { cookie: `${OIDC_COOKIE}=${state}` }); // replay: logged failure
  const secrets = [...fake.issuedSecrets, CLIENT_SECRET, query.get('code'), state, session.value];
  const logText = logged.join('\n');
  for (const secret of secrets) assert.ok(!logText.includes(secret), 'secret in logs');
  assert.ok(!callback.headers.get('location').includes(query.get('code')));
});

test('the admin CLI use case: grant by Google subject, audit, last-admin protection', async () => {
  await signIn({ claims: { sub: 'cli-sub' } });
  const { user, changed } = await setAdminRole({ identityRepository }, { provider: 'google', subject: 'cli-sub' }, 'admin');
  assert.equal(changed, true);
  assert.equal(user.role, 'admin');
  assert.equal((await setAdminRole({ identityRepository }, { userId: user.id }, 'admin')).changed, false);
  await assert.rejects(setAdminRole({ identityRepository }, { userId: user.id }, 'user'), LastAdminError);
  await assert.rejects(setAdminRole({ identityRepository }, { provider: 'google', subject: 'nobody' }, 'admin'), UserNotFoundError);
  const { rows } = await db.pool.query("SELECT action, actor_user_id, details FROM audit_log WHERE action LIKE 'user.%'");
  assert.deepEqual(rows, [{ action: 'user.grant_admin', actor_user_id: null, details: { via: 'cli' } }]);
});

test('the catalogue still works for guests and signed-in users alike', async () => {
  const guest = await call('/works');
  const { session } = await signIn();
  const user = await call('/works', { cookie: `${SESSION_COOKIE}=${session.value}` });
  assert.equal(guest.status, 200);
  assert.deepEqual(await user.json(), await guest.json());
});
