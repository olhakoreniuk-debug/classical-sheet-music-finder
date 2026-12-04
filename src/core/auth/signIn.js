// Use cases: start and complete sign-in with an external identity provider
// (ADR-0008). Provider-neutral: Google is one IdentityProvider adapter.
//
// Flow binding: the provider's `state` is stored only as a hash, in a
// single-use transaction that expires after 10 minutes. The same `state` is
// also given to the browser in a short-lived cookie (set by the HTTP layer);
// the callback must present both, so a sign-in started in another browser
// (login CSRF) or replayed callback is refused.
//
// Session creation is a separate step; this module returns the signed-in user.

import { SignInFailedError } from '../errors.js';

export const LOGIN_TRANSACTION_TTL_MS = 10 * 60 * 1000;

/**
 * A relative path inside this application, or '/'. Rejects absolute URLs,
 * protocol-relative '//host', backslash tricks and control characters, so the
 * post-sign-in redirect can never leave the site (open-redirect protection).
 */
export function safeReturnTo(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2000) return '/';
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/';
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return '/';
  return value;
}

/**
 * @param {{ identityProvider: import('../ports.js').IdentityProvider,
 *           identityRepository: import('../ports.js').IdentityRepository,
 *           hashSecret: import('../ports.js').SecretHasher,
 *           now?: () => number }} deps
 * @param {{ returnTo?: string }} input
 * @returns {Promise<{ authorizationUrl: URL, state: string, expiresAt: Date }>}
 *   `state` is for the short-lived browser cookie; it is never logged
 */
export async function startSignIn({ identityProvider, identityRepository, hashSecret, now = Date.now }, { returnTo } = {}) {
  const { authorizationUrl, state, nonce, codeVerifier } = await identityProvider.beginLogin();
  const expiresAt = new Date(now() + LOGIN_TRANSACTION_TTL_MS);
  await identityRepository.createLoginTransaction({
    provider: identityProvider.id,
    stateHash: hashSecret(state),
    nonce,
    codeVerifier,
    returnTo: safeReturnTo(returnTo),
    expiresAt,
  });
  return { authorizationUrl, state, expiresAt };
}

/**
 * @param {{ identityProvider: import('../ports.js').IdentityProvider,
 *           identityRepository: import('../ports.js').IdentityRepository,
 *           hashSecret: import('../ports.js').SecretHasher }} deps
 * @param {{ callbackQuery: URLSearchParams, cookieState: string | undefined }} input
 * @returns {Promise<{ user: import('../ports.js').User, created: boolean, returnTo: string }>}
 * @throws {SignInFailedError} for every failure, with an internal reason code
 */
export async function completeSignIn({ identityProvider, identityRepository, hashSecret }, { callbackQuery, cookieState }) {
  if (callbackQuery.has('error')) throw new SignInFailedError('provider_error');

  const state = callbackQuery.get('state');
  if (!state || !cookieState || state !== cookieState) throw new SignInFailedError('state_mismatch');

  // Single use: a replayed or concurrent callback finds nothing.
  const transaction = await identityRepository.consumeLoginTransaction(hashSecret(state));
  if (!transaction || transaction.provider !== identityProvider.id) throw new SignInFailedError('transaction_not_found');

  let identity;
  try {
    identity = await identityProvider.completeLogin({
      callbackQuery,
      state,
      nonce: transaction.nonce,
      codeVerifier: transaction.codeVerifier,
    });
  } catch (error) {
    const failure = new SignInFailedError('token_rejected');
    failure.cause = error; // for server-side diagnostics; never sent to clients
    throw failure;
  }

  if (identity.emailVerified !== true) throw new SignInFailedError('email_not_verified');

  const { user, created } = await identityRepository.signInWithIdentity({
    provider: identityProvider.id,
    subject: identity.subject,
    email: identity.email,
    displayName: identity.displayName ?? identity.email?.split('@')[0] ?? 'Musician',
  });
  if (user.status !== 'active') throw new SignInFailedError('account_disabled');

  await identityRepository.appendAudit({
    actorUserId: user.id,
    action: created ? 'auth.sign_up' : 'auth.sign_in',
    targetType: 'user',
    targetId: user.id,
    details: { provider: identityProvider.id },
  });
  return { user, created, returnTo: transaction.returnTo };
}
