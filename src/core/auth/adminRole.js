// Use cases for the operator's command line (ADR-0008 R-11): grant or revoke
// the admin role. There is deliberately no API path that grants `admin`.
// Revoking is refused for the last active admin (LastAdminError, enforced by
// the database as well). Every change is recorded in the audit log.

import { UserNotFoundError } from '../errors.js';

/**
 * @param {{ identityRepository: import('../ports.js').IdentityRepository }} deps
 * @param {{ userId?: number, provider?: string, subject?: string }} who  a user id, or an external identity
 * @param {'admin' | 'user'} role
 * @returns {Promise<{ user: import('../ports.js').User, changed: boolean }>}
 */
export async function setAdminRole({ identityRepository }, who, role) {
  const user = who.userId !== undefined
    ? await identityRepository.getUser(who.userId)
    : await identityRepository.findUserByIdentity(who.provider, who.subject);
  if (!user || user.status === 'deleted') throw new UserNotFoundError(who.userId ?? `${who.provider}:${who.subject}`);
  if (user.role === role) return { user, changed: false };

  const updated = await identityRepository.setUserRole(user.id, role);
  await identityRepository.appendAudit({
    actorUserId: null, // the operator, not an application user
    action: role === 'admin' ? 'user.grant_admin' : 'user.revoke_admin',
    targetType: 'user',
    targetId: user.id,
    details: { via: 'cli' },
  });
  return { user: updated, changed: true };
}
