// Offline tests: return-path safety and the Google configuration reader.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readGoogleConfig } from '../src/adapters/google/config.js';
import { safeReturnTo } from '../src/core/auth/signIn.js';

test('safeReturnTo keeps relative paths and replaces everything else with /', () => {
  for (const ok of ['/', '/works', '/works?q=lied&composer=schubert', '/works/3#top']) assert.equal(safeReturnTo(ok), ok);
  for (const bad of [undefined, '', 'works', 'https://evil.example', '//evil.example', '/\\evil', '/a\\b', '/a\nb', `/${'x'.repeat(2000)}`]) {
    assert.equal(safeReturnTo(bad), '/', String(bad).slice(0, 30));
  }
});

test('readGoogleConfig: unset means sign-in is off; partial or unsafe settings fail without printing values', () => {
  assert.equal(readGoogleConfig({}), null);
  const secret = 'super-secret-value';
  assert.throws(() => readGoogleConfig({ GOOGLE_CLIENT_SECRET: secret }), (error) => {
    assert.match(error.message, /GOOGLE_CLIENT_ID, OIDC_REDIRECT_URI/);
    assert.ok(!error.message.includes(secret));
    return true;
  });
  const base = { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: secret };
  assert.throws(() => readGoogleConfig({ ...base, OIDC_REDIRECT_URI: 'http://example.org/cb' }), /https/);
  assert.deepEqual(readGoogleConfig({ ...base, OIDC_REDIRECT_URI: 'http://localhost:5173/api/v1/auth/google/callback' }), {
    clientId: 'id', clientSecret: secret, redirectUri: 'http://localhost:5173/api/v1/auth/google/callback',
  });
});
