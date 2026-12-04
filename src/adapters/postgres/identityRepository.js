// PostgreSQL implementation of the IdentityRepository port (ADR-0008):
// users and external identities, sessions, sign-in transactions, rate limits
// and the audit log. Secrets arrive already hashed; nothing here sees a token.

import { LastAdminError, UserNotFoundError } from '../../core/errors.js';
import { withTransaction } from './db.js';

const USER_COLUMNS = 'id, display_name, email, role, status, created_at, last_login_at';
const ROLES = new Set(['user', 'admin']);
const SETTABLE_STATUSES = new Set(['active', 'disabled']);

function toId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id)) throw new RangeError(`id ${value} is too large`);
  return id;
}

/** Database row -> domain User. */
export function toUser(row) {
  return {
    id: toId(row.id),
    displayName: row.display_name,
    email: row.email,
    role: row.role,
    status: row.status,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

function assertHash(value, name) {
  if (!Buffer.isBuffer(value) || value.length !== 32) throw new TypeError(`${name} must be a 32-byte hash`);
}

function assertUserId(userId) {
  if (!Number.isSafeInteger(userId) || userId < 1) throw new TypeError(`userId must be a positive integer, got ${userId}`);
}

/** The database trigger is the guarantee; this maps its error to the core's. */
function isLastAdminViolation(error) {
  return error?.code === '23514' && error?.constraint === 'users_last_active_admin';
}

/** Display names are required by the schema; fall back to a neutral one. */
function cleanDisplayName(name) {
  const trimmed = typeof name === 'string' ? name.trim().slice(0, 100) : '';
  return trimmed === '' ? 'Musician' : trimmed;
}

/** @returns {import('../../core/ports.js').IdentityRepository} */
export function createPostgresIdentityRepository(pool) {
  async function updateUser(userId, setSql, value, revokeReason) {
    assertUserId(userId);
    try {
      return await withTransaction(pool, async (client) => {
        const { rows } = await client.query(
          `UPDATE users SET ${setSql} = $2, updated_at = now() WHERE id = $1 AND status <> 'deleted' RETURNING ${USER_COLUMNS}`,
          [userId, value],
        );
        if (rows.length === 0) throw new UserNotFoundError(userId);
        await client.query(
          `UPDATE sessions SET revoked_at = now(), revoked_reason = $2 WHERE user_id = $1 AND revoked_at IS NULL`,
          [userId, revokeReason],
        );
        return toUser(rows[0]);
      });
    } catch (error) {
      if (isLastAdminViolation(error)) throw new LastAdminError();
      throw error;
    }
  }

  return {
    async signInWithIdentity({ provider, subject, email, displayName }) {
      if (typeof provider !== 'string' || typeof subject !== 'string' || subject === '') {
        throw new TypeError('provider and subject are required');
      }
      return withTransaction(pool, async (client) => {
        const existing = await client.query(
          `SELECT u.id FROM user_identities i JOIN users u ON u.id = i.user_id
           WHERE i.provider = $1 AND i.subject = $2 FOR UPDATE OF i`,
          [provider, subject],
        );
        if (existing.rows.length > 0) {
          const userId = existing.rows[0].id;
          await client.query('UPDATE user_identities SET last_used_at = now() WHERE provider = $1 AND subject = $2', [provider, subject]);
          // Email is contact data and may change at the provider; the identity does not.
          const { rows } = await client.query(
            `UPDATE users SET email = $2, last_login_at = now(), updated_at = now() WHERE id = $1 RETURNING ${USER_COLUMNS}`,
            [userId, email ?? null],
          );
          return { user: toUser(rows[0]), created: false };
        }
        const created = await client.query(
          `INSERT INTO users (display_name, email, role, last_login_at) VALUES ($1, $2, 'user', now())
           RETURNING ${USER_COLUMNS}`,
          [cleanDisplayName(displayName), email ?? null],
        );
        // A concurrent first sign-in with the same identity fails here on the
        // unique key and rolls back the user row, so no orphan account remains.
        await client.query('INSERT INTO user_identities (user_id, provider, subject) VALUES ($1, $2, $3)', [
          created.rows[0].id, provider, subject,
        ]);
        return { user: toUser(created.rows[0]), created: true };
      });
    },

    async getUser(userId) {
      assertUserId(userId);
      const { rows } = await pool.query(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [userId]);
      return rows.length === 0 ? null : toUser(rows[0]);
    },

    async findUserByIdentity(provider, subject) {
      const { rows } = await pool.query(
        `SELECT ${USER_COLUMNS.split(', ').map((c) => `u.${c}`).join(', ')}
         FROM user_identities i JOIN users u ON u.id = i.user_id WHERE i.provider = $1 AND i.subject = $2`,
        [provider, subject],
      );
      return rows.length === 0 ? null : toUser(rows[0]);
    },

    async listUsers({ limit, offset }) {
      const page = await pool.query(
        `SELECT ${USER_COLUMNS} FROM users WHERE status <> 'deleted' ORDER BY id LIMIT $1 OFFSET $2`,
        [limit, offset],
      );
      const count = await pool.query("SELECT count(*)::bigint AS total FROM users WHERE status <> 'deleted'");
      return { users: page.rows.map(toUser), total: toId(count.rows[0].total) };
    },

    async createSession({ userId, tokenHash, expiresAt }) {
      assertUserId(userId);
      assertHash(tokenHash, 'tokenHash');
      const { rows } = await pool.query(
        `INSERT INTO sessions (user_id, token_hash, expires_at)
         SELECT id, $2, $3 FROM users WHERE id = $1 AND status = 'active'
         RETURNING id`,
        [userId, tokenHash, expiresAt],
      );
      if (rows.length === 0) throw new UserNotFoundError(userId);
      return { id: toId(rows[0].id) };
    },

    async findActiveSession(tokenHash) {
      assertHash(tokenHash, 'tokenHash');
      // The user row is read with every session lookup, so revocation,
      // disabling and role changes apply on the next request (ADR-0008 D-10).
      const { rows } = await pool.query(
        `SELECT s.id AS session_id, s.expires_at, ${USER_COLUMNS.split(', ').map((c) => `u.${c}`).join(', ')}
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.status = 'active'`,
        [tokenHash],
      );
      if (rows.length === 0) return null;
      return { sessionId: toId(rows[0].session_id), expiresAt: rows[0].expires_at, user: toUser(rows[0]) };
    },

    async revokeSession(tokenHash, reason) {
      assertHash(tokenHash, 'tokenHash');
      const { rowCount } = await pool.query(
        'UPDATE sessions SET revoked_at = now(), revoked_reason = $2 WHERE token_hash = $1 AND revoked_at IS NULL',
        [tokenHash, reason],
      );
      return rowCount === 1;
    },

    async revokeUserSessions(userId, reason) {
      assertUserId(userId);
      const { rowCount } = await pool.query(
        'UPDATE sessions SET revoked_at = now(), revoked_reason = $2 WHERE user_id = $1 AND revoked_at IS NULL',
        [userId, reason],
      );
      return rowCount;
    },

    async setUserRole(userId, role) {
      if (!ROLES.has(role)) throw new TypeError(`role must be user or admin, got ${role}`);
      return updateUser(userId, 'role', role, 'role_changed');
    },

    async setUserStatus(userId, status) {
      if (!SETTABLE_STATUSES.has(status)) throw new TypeError(`status must be active or disabled, got ${status}`);
      return updateUser(userId, 'status', status, status === 'disabled' ? 'user_disabled' : 'user_enabled');
    },

    async createLoginTransaction({ provider, stateHash, nonce, codeVerifier, returnTo, expiresAt }) {
      assertHash(stateHash, 'stateHash');
      const { rows } = await pool.query(
        `INSERT INTO oidc_login_transactions (provider, state_hash, nonce, code_verifier, return_to, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [provider, stateHash, nonce, codeVerifier, returnTo, expiresAt],
      );
      return { id: toId(rows[0].id) };
    },

    async consumeLoginTransaction(stateHash) {
      assertHash(stateHash, 'stateHash');
      // One atomic statement: a replayed or concurrent callback gets nothing.
      const { rows } = await pool.query(
        `UPDATE oidc_login_transactions SET consumed_at = now()
         WHERE state_hash = $1 AND consumed_at IS NULL AND expires_at > now()
         RETURNING provider, nonce, code_verifier, return_to`,
        [stateHash],
      );
      if (rows.length === 0) return null;
      return { provider: rows[0].provider, nonce: rows[0].nonce, codeVerifier: rows[0].code_verifier, returnTo: rows[0].return_to };
    },

    async hitRateLimit({ bucket, keyHash, windowSeconds, limit }) {
      assertHash(keyHash, 'keyHash');
      if (!Number.isInteger(windowSeconds) || windowSeconds < 1) throw new TypeError('windowSeconds must be a positive integer');
      if (!Number.isInteger(limit) || limit < 1) throw new TypeError('limit must be a positive integer');
      const { rows } = await pool.query(
        `INSERT INTO auth_rate_limits (bucket, key_hash, window_start, hits)
         VALUES ($1, $2, to_timestamp(floor(extract(epoch FROM now()) / $3) * $3), 1)
         ON CONFLICT (bucket, key_hash, window_start) DO UPDATE SET hits = auth_rate_limits.hits + 1
         RETURNING hits`,
        [bucket, keyHash, windowSeconds],
      );
      return { allowed: rows[0].hits <= limit, hits: rows[0].hits };
    },

    async appendAudit({ actorUserId, action, targetType = null, targetId = null, details = {} }) {
      await pool.query(
        `INSERT INTO audit_log (actor_user_id, action, target_type, target_id, details) VALUES ($1, $2, $3, $4, $5)`,
        [actorUserId, action, targetType, targetId === null ? null : String(targetId), JSON.stringify(details)],
      );
    },

    async pruneExpired() {
      const transactions = await pool.query("DELETE FROM oidc_login_transactions WHERE expires_at < now() - interval '1 day'");
      const sessions = await pool.query("DELETE FROM sessions WHERE expires_at < now() - interval '30 days'");
      const rateLimits = await pool.query("DELETE FROM auth_rate_limits WHERE window_start < now() - interval '1 day'");
      return { transactions: transactions.rowCount, sessions: sessions.rowCount, rateLimits: rateLimits.rowCount };
    },
  };
}
