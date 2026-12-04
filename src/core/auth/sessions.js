// Use cases: the application's own server-side sessions (ADR-0008, D-10).
//
// A session token is random (from the TokenGenerator port), given to the
// browser once in an HttpOnly cookie, and stored only as a hash. Sessions end
// 7 days after sign-in and can be revoked at any time. Every lookup reads the
// user's current status and role, so disabling an account or changing a role
// applies on the next request.

export const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * @typedef {object} SessionDeps
 * @property {import('../ports.js').IdentityRepository} identityRepository
 * @property {import('../ports.js').SecretHasher} hashSecret
 * @property {() => string} generateToken  cryptographically random, URL-safe
 * @property {() => number} [now]
 */

/** @param {SessionDeps} deps @returns {Promise<{ token: string, expiresAt: Date }>} */
export async function createSession({ identityRepository, hashSecret, generateToken, now = Date.now }, userId) {
  const token = generateToken();
  const expiresAt = new Date(now() + SESSION_LIFETIME_MS);
  await identityRepository.createSession({ userId, tokenHash: hashSecret(token), expiresAt });
  return { token, expiresAt };
}

/**
 * The actor for a request: the signed-in user, or null for a guest (no,
 * expired, revoked or unknown token, or a user who is no longer active).
 * @param {SessionDeps} deps
 * @param {string | undefined} token
 * @returns {Promise<{ user: import('../ports.js').User, sessionId: number } | null>}
 */
export async function resolveSession({ identityRepository, hashSecret }, token) {
  if (typeof token !== 'string' || token.length < 32 || token.length > 128) return null;
  const session = await identityRepository.findActiveSession(hashSecret(token));
  return session ? { user: session.user, sessionId: session.sessionId } : null;
}

/** Revokes the session behind this token, if any. Safe to call without a session. */
export async function endSession({ identityRepository, hashSecret }, token, reason = 'logout') {
  if (typeof token !== 'string' || token.length < 32 || token.length > 128) return false;
  return identityRepository.revokeSession(hashSecret(token), reason);
}

/** Revokes every session of the user and records it. */
export async function endAllSessions({ identityRepository }, user) {
  const revoked = await identityRepository.revokeUserSessions(user.id, 'logout_all');
  await identityRepository.appendAudit({
    actorUserId: user.id, action: 'auth.logout_all', targetType: 'user', targetId: user.id, details: { revoked },
  });
  return revoked;
}

/** Minimal session information for clients (openapi.yaml: SessionInfo). Never contains tokens. */
export function toSessionInfo(actor) {
  return {
    user: actor ? { id: actor.user.id, displayName: actor.user.displayName, role: actor.user.role } : null,
  };
}
