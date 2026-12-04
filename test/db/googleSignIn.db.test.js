// Google sign-in end to end, without Google: the real Google adapter
// (openid-client), the core sign-in use cases and the PostgreSQL identity
// repository (temporary schema), against a local fake OpenID provider.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createGoogleIdentityProvider } from '../../src/adapters/google/googleIdentityProvider.js';
import { createPostgresIdentityRepository } from '../../src/adapters/postgres/identityRepository.js';
import { hashSecret } from '../../src/adapters/crypto/secretHasher.js';
import { completeSignIn, startSignIn } from '../../src/core/auth/signIn.js';
import { SignInFailedError } from '../../src/core/errors.js';
import { startFakeOidcProvider } from '../support/fakeOidcProvider.js';
import { createTestSchema } from './testSchema.js';

const CLIENT_ID = 'test-client.apps.example';
const CLIENT_SECRET = 'test-client-secret-value';
const REDIRECT_URI = 'http://localhost:5173/api/v1/auth/google/callback';

let db;
let fake;
let deps;

before(async () => {
  db = await createTestSchema();
  fake = await startFakeOidcProvider({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  deps = {
    identityProvider: createGoogleIdentityProvider({
      clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUri: REDIRECT_URI,
      issuer: fake.issuer, allowInsecureHttp: true,
    }),
    identityRepository: createPostgresIdentityRepository(db.pool),
    hashSecret,
  };
});

after(async () => {
  await fake?.close();
  await db?.drop();
});

beforeEach(async () => {
  await db.truncateAll();
});

/** Start, let the fake provider approve, return what the callback would receive. */
async function begin(options = {}, returnTo = '/works') {
  const started = await startSignIn(deps, { returnTo });
  return { started, callbackQuery: fake.approve(started.authorizationUrl, options) };
}

async function rejectsWith(promise, reason) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof SignInFailedError, `expected SignInFailedError, got ${error}`);
    assert.equal(error.reason, reason);
    assert.equal(error.message, 'Sign-in failed.');
    return true;
  });
}

test('the authorization URL uses code flow with PKCE S256, state and nonce; only the state hash is stored', async () => {
  const { authorizationUrl, state } = await startSignIn(deps, { returnTo: '/works?q=lied' });
  const params = authorizationUrl.searchParams;
  assert.equal(authorizationUrl.origin + authorizationUrl.pathname, `${fake.issuer}/authorize`);
  assert.equal(params.get('response_type'), 'code');
  assert.equal(params.get('client_id'), CLIENT_ID);
  assert.equal(params.get('redirect_uri'), REDIRECT_URI);
  assert.equal(params.get('scope'), 'openid email profile');
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.ok(params.get('code_challenge') && params.get('nonce'));
  assert.equal(params.get('state'), state);
  assert.equal(params.get('client_secret'), null, 'the secret never goes to the browser');

  const { rows } = await db.pool.query('SELECT state_hash, return_to FROM oidc_login_transactions');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].state_hash, hashSecret(state));
  assert.equal(rows[0].return_to, '/works?q=lied');
});

test('a successful sign-in creates a user with role user, audits it and signs the same subject in again', async () => {
  const { started, callbackQuery } = await begin();
  const result = await completeSignIn(deps, { callbackQuery, cookieState: started.state });
  assert.equal(result.created, true);
  assert.equal(result.user.role, 'user');
  assert.equal(result.user.email, 'singer@example.org');
  assert.equal(result.user.displayName, 'Test Singer');
  assert.equal(result.returnTo, '/works');
  assert.equal(fake.tokenRequests.at(-1).client_secret, CLIENT_SECRET, 'the secret is sent only server to server');

  const second = await begin({ claims: { email: 'changed@example.org' } });
  const again = await completeSignIn(deps, { callbackQuery: second.callbackQuery, cookieState: second.started.state });
  assert.equal(again.created, false);
  assert.equal(again.user.id, result.user.id);
  const audit = await db.pool.query('SELECT action FROM audit_log ORDER BY id');
  assert.deepEqual(audit.rows.map((r) => r.action), ['auth.sign_up', 'auth.sign_in']);
});

test('a replayed callback is refused (single-use transaction)', async () => {
  const { started, callbackQuery } = await begin();
  await completeSignIn(deps, { callbackQuery, cookieState: started.state });
  await rejectsWith(completeSignIn(deps, { callbackQuery, cookieState: started.state }), 'transaction_not_found');
});

test('a missing or different state cookie is refused (login CSRF)', async () => {
  const { callbackQuery } = await begin();
  await rejectsWith(completeSignIn(deps, { callbackQuery, cookieState: undefined }), 'state_mismatch');
  await rejectsWith(completeSignIn(deps, { callbackQuery, cookieState: 'another-browser' }), 'state_mismatch');
});

test('ID tokens with a wrong nonce, audience or issuer, expired, wrongly signed or unsigned are rejected', async () => {
  const cases = [
    { claims: { nonce: 'not-the-nonce' } },
    { claims: { aud: 'someone-else' } },
    { claims: { iss: 'https://evil.example' } },
    { claims: { exp: Math.floor(Date.now() / 1000) - 3600, iat: Math.floor(Date.now() / 1000) - 7200 } },
    { signWithWrongKey: true },
    { unsigned: true },
  ];
  for (const options of cases) {
    const { started, callbackQuery } = await begin(options);
    const outcome = await completeSignIn(deps, { callbackQuery, cookieState: started.state }).then(
      () => 'accepted',
      (error) => (error instanceof SignInFailedError ? error.reason : `other: ${error}`),
    );
    assert.equal(outcome, 'token_rejected', `case ${JSON.stringify(options)}`);
  }
  assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n, 0);
});

test('an ID token issued too long ago is rejected', async () => {
  const old = Math.floor(Date.now() / 1000) - 3600;
  const { started, callbackQuery } = await begin({ claims: { iat: old, exp: old + 7200 } });
  await rejectsWith(completeSignIn(deps, { callbackQuery, cookieState: started.state }), 'token_rejected');
});

test('an unverified Google email is refused', async () => {
  const { started, callbackQuery } = await begin({ claims: { email_verified: false } });
  await rejectsWith(completeSignIn(deps, { callbackQuery, cookieState: started.state }), 'email_not_verified');
});

test('a provider error (e.g. cancelled consent) and a disabled account are refused', async () => {
  const started = await startSignIn(deps, {});
  await rejectsWith(
    completeSignIn(deps, { callbackQuery: new URLSearchParams({ error: 'access_denied', state: started.state }), cookieState: started.state }),
    'provider_error',
  );

  const first = await begin();
  const { user } = await completeSignIn(deps, { callbackQuery: first.callbackQuery, cookieState: first.started.state });
  await db.pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [user.id]);
  const second = await begin();
  await rejectsWith(completeSignIn(deps, { callbackQuery: second.callbackQuery, cookieState: second.started.state }), 'account_disabled');
});

test('unsafe return paths are replaced by /', async () => {
  for (const returnTo of ['https://evil.example/', '//evil.example', '/\\evil.example', 'works', '/a\u0000b']) {
    const { started, callbackQuery } = await begin({}, returnTo);
    const result = await completeSignIn(deps, { callbackQuery, cookieState: started.state });
    assert.equal(result.returnTo, '/', returnTo);
  }
});

test('no Google token or client secret is stored anywhere in the database', async () => {
  const { started, callbackQuery } = await begin();
  await completeSignIn(deps, { callbackQuery, cookieState: started.state });
  const tables = ['users', 'user_identities', 'sessions', 'oidc_login_transactions', 'auth_rate_limits', 'audit_log'];
  const dump = [];
  for (const table of tables) {
    const { rows } = await db.pool.query(`SELECT * FROM ${table}`);
    dump.push(JSON.stringify(rows));
  }
  const everything = dump.join('\n');
  for (const secret of [...fake.issuedSecrets, CLIENT_SECRET, callbackQuery.get('code')]) {
    assert.ok(!everything.includes(secret), 'a token, code or secret was stored');
  }
});
