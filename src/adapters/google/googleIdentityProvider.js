// Google OpenID Connect as an IdentityProvider (ADR-0008, D-4: openid-client).
//
// Authorization Code Flow with PKCE (S256), state and nonce. openid-client
// discovers Google's endpoints and keys and validates the ID token: issuer,
// audience (client id), azp, expiry and issued-at (with clock tolerance), nonce
// and state, and (explicitly enabled below) the signature against the JWKS.
// This adapter adds a freshness check on `iat`.
// Tokens are used only inside completeLogin() and then discarded: no access or
// refresh token is stored, returned or logged.

import * as oidc from 'openid-client';

export const GOOGLE_ISSUER = 'https://accounts.google.com';
export const CLOCK_TOLERANCE_SECONDS = 60;
export const MAX_ID_TOKEN_AGE_SECONDS = 5 * 60;

/**
 * @param {object} config
 * @param {string} config.clientId
 * @param {string} config.clientSecret
 * @param {string} config.redirectUri         registered exactly in Google Cloud Console
 * @param {string} [config.issuer]            a different issuer only for tests
 * @param {boolean} [config.allowInsecureHttp] tests only (a local fake provider on http)
 * @param {() => number} [config.now]
 * @returns {import('../../core/ports.js').IdentityProvider}
 */
export function createGoogleIdentityProvider({
  clientId,
  clientSecret,
  redirectUri,
  issuer = GOOGLE_ISSUER,
  allowInsecureHttp = false,
  now = Date.now,
}) {
  if (!clientId || !clientSecret || !redirectUri) throw new TypeError('clientId, clientSecret and redirectUri are required');

  // Discovery happens on first use (not at server start) and is retried after a failure.
  let configPromise = null;
  function getConfig() {
    configPromise ??= oidc
      .discovery(
        new URL(issuer),
        clientId,
        { client_secret: clientSecret, [oidc.clockTolerance]: CLOCK_TOLERANCE_SECONDS },
        oidc.ClientSecretPost(clientSecret),
        {
          // By default (OIDC Core 3.1.3.7) an ID token received directly from
          // the token endpoint over TLS is not signature-checked. ADR-0008
          // requires the signature check, so it is always enabled here: the
          // token is verified against the provider's published keys (JWKS).
          execute: [oidc.enableNonRepudiationChecks, ...(allowInsecureHttp ? [oidc.allowInsecureRequests] : [])],
        },
      )
      .catch((error) => {
        configPromise = null;
        throw error;
      });
    return configPromise;
  }

  return {
    id: 'google',

    async beginLogin() {
      const config = await getConfig();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const codeVerifier = oidc.randomPKCECodeVerifier();
      const authorizationUrl = oidc.buildAuthorizationUrl(config, {
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        code_challenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
        code_challenge_method: 'S256',
        state,
        nonce,
        prompt: 'select_account',
      });
      return { authorizationUrl, state, nonce, codeVerifier };
    },

    async completeLogin({ callbackQuery, state, nonce, codeVerifier }) {
      const config = await getConfig();
      const currentUrl = new URL(redirectUri);
      currentUrl.search = callbackQuery.toString();
      const tokens = await oidc.authorizationCodeGrant(config, currentUrl, {
        pkceCodeVerifier: codeVerifier,
        expectedState: state,
        expectedNonce: nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims || typeof claims.sub !== 'string' || claims.sub === '') throw new Error('ID token without subject');
      if (typeof claims.iat !== 'number' || now() / 1000 - claims.iat > MAX_ID_TOKEN_AGE_SECONDS + CLOCK_TOLERANCE_SECONDS) {
        throw new Error('ID token is too old');
      }
      // Only the identity leaves this function; `tokens` is dropped here.
      return {
        subject: claims.sub,
        email: typeof claims.email === 'string' ? claims.email : null,
        emailVerified: claims.email_verified === true,
        displayName: typeof claims.name === 'string' ? claims.name : null,
      };
    },
  };
}
