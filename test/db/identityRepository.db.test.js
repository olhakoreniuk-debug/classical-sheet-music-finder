// Integration tests for migration 0003 and the identity repository (ADR-0008),
// in a temporary schema. The real tables in "public" are never touched.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { LastAdminError, UserNotFoundError } from '../../src/core/errors.js';
import { createPostgresIdentityRepository } from '../../src/adapters/postgres/identityRepository.js';
import { createPostgresWorkQueries } from '../../src/adapters/postgres/catalogRepository.js';
import { createTestSchema } from './testSchema.js';

let db;
let repo;

before(async () => {
  db = await createTestSchema();
  repo = createPostgresIdentityRepository(db.pool);
});

after(async () => {
  await db?.drop();
});

beforeEach(async () => {
  await db.truncateAll();
});

const hash = (text) => createHash('sha256').update(text).digest();
const inDays = (days) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);
const google = (subject, email = `${subject}@example.org`) => ({ provider: 'google', subject, email, displayName: `User ${subject}` });

async function adminUser(subject) {
  const { user } = await repo.signInWithIdentity(google(subject));
  return repo.setUserRole(user.id, 'admin');
}

test('first sign-in creates a user with role user; identity is the subject, not the email', async () => {
  const first = await repo.signInWithIdentity(google('sub-1', 'old@example.org'));
  assert.equal(first.created, true);
  assert.equal(first.user.role, 'user');
  assert.equal(first.user.status, 'active');

  // Same subject, changed email: same account, email updated.
  const again = await repo.signInWithIdentity(google('sub-1', 'new@example.org'));
  assert.equal(again.created, false);
  assert.equal(again.user.id, first.user.id);
  assert.equal(again.user.email, 'new@example.org');

  // Different subject with the same email: a different account (no merging by email).
  const other = await repo.signInWithIdentity(google('sub-2', 'new@example.org'));
  assert.notEqual(other.user.id, first.user.id);
});

test('sessions: active lookup, expiry, revocation, and disabled users', async () => {
  const { user } = await repo.signInWithIdentity(google('s'));
  const token = hash('token-1');
  await repo.createSession({ userId: user.id, tokenHash: token, expiresAt: inDays(7) });
  assert.equal((await repo.findActiveSession(token)).user.id, user.id);

  assert.equal(await repo.revokeSession(token, 'logout'), true);
  assert.equal(await repo.findActiveSession(token), null);
  assert.equal(await repo.revokeSession(token, 'logout'), false, 'already revoked');

  // Expired sessions are not active.
  await db.pool.query(
    "INSERT INTO sessions (user_id, token_hash, created_at, expires_at) VALUES ($1, $2, now() - interval '8 days', now() - interval '1 day')",
    [user.id, hash('old')],
  );
  assert.equal(await repo.findActiveSession(hash('old')), null);

  // Disabling a user revokes their sessions and blocks new ones.
  await repo.createSession({ userId: user.id, tokenHash: hash('token-2'), expiresAt: inDays(7) });
  await adminUser('admin');
  await repo.setUserStatus(user.id, 'disabled');
  assert.equal(await repo.findActiveSession(hash('token-2')), null);
  await assert.rejects(repo.createSession({ userId: user.id, tokenHash: hash('token-3'), expiresAt: inDays(7) }), UserNotFoundError);
});

test('a role change revokes the user\'s sessions; the role is read on every lookup', async () => {
  await adminUser('root');
  const { user } = await repo.signInWithIdentity(google('u'));
  await repo.createSession({ userId: user.id, tokenHash: hash('t'), expiresAt: inDays(7) });
  const promoted = await repo.setUserRole(user.id, 'admin');
  assert.equal(promoted.role, 'admin');
  assert.equal(await repo.findActiveSession(hash('t')), null);
  const { rows } = await db.pool.query('SELECT revoked_reason FROM sessions');
  assert.deepEqual(rows, [{ revoked_reason: 'role_changed' }]);
});

test('the last active admin cannot be demoted or disabled', async () => {
  const only = await adminUser('a1');
  await assert.rejects(repo.setUserRole(only.id, 'user'), LastAdminError);
  await assert.rejects(repo.setUserStatus(only.id, 'disabled'), LastAdminError);

  const second = await adminUser('a2');
  assert.equal((await repo.setUserRole(only.id, 'user')).role, 'user');
  await assert.rejects(repo.setUserStatus(second.id, 'disabled'), LastAdminError);
  await assert.rejects(db.pool.query('DELETE FROM users WHERE id = $1', [second.id]), /last active admin/);
});

test('two admins demoting each other at the same time cannot both succeed', async () => {
  const a = await adminUser('x1');
  const b = await adminUser('x2');
  const otherPool = db.makePool({ max: 2 });
  const otherRepo = createPostgresIdentityRepository(otherPool);
  const results = await Promise.allSettled([repo.setUserRole(a.id, 'user'), otherRepo.setUserRole(b.id, 'user')]);
  await otherPool.end();
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.ok(results.find((r) => r.status === 'rejected').reason instanceof LastAdminError);
  const { rows } = await db.pool.query("SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND status = 'active'");
  assert.equal(rows[0].n, 1);
});

test('sign-in transactions are single use and expire', async () => {
  const tx = {
    provider: 'google', stateHash: hash('state'), nonce: randomBytes(16).toString('hex'),
    codeVerifier: randomBytes(32).toString('base64url'), returnTo: '/works', expiresAt: new Date(Date.now() + 600_000),
  };
  await repo.createLoginTransaction(tx);
  const consumed = await repo.consumeLoginTransaction(hash('state'));
  assert.equal(consumed.nonce, tx.nonce);
  assert.equal(consumed.returnTo, '/works');
  assert.equal(await repo.consumeLoginTransaction(hash('state')), null, 'replay is refused');

  await db.pool.query(
    "INSERT INTO oidc_login_transactions (provider, state_hash, nonce, code_verifier, return_to, created_at, expires_at) VALUES ('google', $1, $2, $3, '/', now() - interval '20 minutes', now() - interval '10 minutes')",
    [hash('expired'), tx.nonce, tx.codeVerifier],
  );
  assert.equal(await repo.consumeLoginTransaction(hash('expired')), null);

  for (const returnTo of ['//evil.example', 'https://evil.example', '/\\evil']) {
    await assert.rejects(repo.createLoginTransaction({ ...tx, stateHash: hash(returnTo), returnTo }), /check constraint/);
  }
});

test('rate limits count hits per bucket, key and window', async () => {
  const hit = () => repo.hitRateLimit({ bucket: 'auth.start', keyHash: hash('127.0.0.1'), windowSeconds: 60, limit: 2 });
  assert.deepEqual(await hit(), { allowed: true, hits: 1 });
  assert.deepEqual(await hit(), { allowed: true, hits: 2 });
  assert.deepEqual(await hit(), { allowed: false, hits: 3 });
  const other = await repo.hitRateLimit({ bucket: 'auth.start', keyHash: hash('10.0.0.1'), windowSeconds: 60, limit: 2 });
  assert.equal(other.allowed, true);
});

test('audit entries are append-only; a removed actor keeps the entry', async () => {
  const { user } = await repo.signInWithIdentity(google('aud'));
  await repo.appendAudit({ actorUserId: user.id, action: 'auth.sign_in', targetType: 'user', targetId: user.id });
  await assert.rejects(db.pool.query("UPDATE audit_log SET action = 'auth.sign_out'"), /cannot be changed/);
  await db.pool.query('DELETE FROM users WHERE id = $1', [user.id]);
  const { rows } = await db.pool.query('SELECT actor_user_id, action, target_id FROM audit_log');
  assert.deepEqual(rows, [{ actor_user_id: null, action: 'auth.sign_in', target_id: String(user.id) }]);
});

test('works get publication_status published by default; public reads list published works only', async () => {
  await db.pool.query("INSERT INTO works (source_id, source_work_id, title) SELECT id, 'a', 'Visible' FROM sources WHERE code = 'manual'");
  await db.pool.query(
    "INSERT INTO works (source_id, source_work_id, title, publication_status) SELECT id, 'b', 'Pending', 'pending' FROM sources WHERE code = 'manual'",
  );
  const queries = createPostgresWorkQueries(db.pool);
  const { works, total } = await queries.listWorks({
    titleContains: null, composerContains: null, hasCatalogueNumber: null, sourceCode: null, sort: 'title', limit: 20, offset: 0,
  });
  assert.deepEqual(works.map((w) => w.title), ['Visible']);
  assert.equal(total, 1);
  const pendingId = (await db.pool.query("SELECT id::int FROM works WHERE title = 'Pending'")).rows[0].id;
  assert.equal(await queries.getWork(pendingId), null);
});
