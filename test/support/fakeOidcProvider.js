// A minimal fake OpenID Connect provider for tests (never contacts Google).
// Serves discovery, a JWKS and a token endpoint on 127.0.0.1. It checks the
// client secret, redirect URI and PKCE verifier like a real provider, and
// signs RS256 ID tokens with its own key. Tests can override claims, sign with
// a wrong key or send an unsigned token to exercise the validation.

import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import http from 'node:http';

const base64url = (input) => Buffer.from(input).toString('base64url');

function signJwt(header, payload, privateKey) {
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  if (header.alg === 'none') return `${signingInput}.`;
  const signature = createSign('RSA-SHA256').update(signingInput).sign(privateKey);
  return `${signingInput}.${signature.toString('base64url')}`;
}

export async function startFakeOidcProvider({ clientId, clientSecret }) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { privateKey: wrongKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const codes = new Map();
  const tokenRequests = [];
  const issuedSecrets = []; // every access token and ID token handed out, to prove none is stored
  let issuer = '';

  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url, issuer);
    if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
      return send(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post'],
        scopes_supported: ['openid', 'email', 'profile'],
      });
    }
    if (req.method === 'GET' && url.pathname === '/jwks') return send(200, { keys: [jwk] });
    if (req.method === 'POST' && url.pathname === '/token') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const form = new URLSearchParams(raw);
      tokenRequests.push(Object.fromEntries(form));
      const grant = codes.get(form.get('code'));
      codes.delete(form.get('code')); // authorization codes are single use
      if (!grant || form.get('grant_type') !== 'authorization_code') return send(400, { error: 'invalid_grant' });
      if (form.get('client_id') !== clientId || form.get('client_secret') !== clientSecret) return send(401, { error: 'invalid_client' });
      if (form.get('redirect_uri') !== grant.redirectUri) return send(400, { error: 'invalid_grant' });
      const verifier = form.get('code_verifier') ?? '';
      if (createHash('sha256').update(verifier).digest('base64url') !== grant.codeChallenge) return send(400, { error: 'invalid_grant' });

      const nowSeconds = Math.floor(Date.now() / 1000);
      const claims = {
        iss: issuer, aud: clientId, azp: clientId, sub: 'google-sub-1',
        email: 'singer@example.org', email_verified: true, name: 'Test Singer',
        nonce: grant.nonce, iat: nowSeconds, exp: nowSeconds + 3600,
        ...grant.claims,
      };
      const header = grant.unsigned ? { alg: 'none', typ: 'JWT' } : { alg: 'RS256', typ: 'JWT', kid: 'test-key' };
      const idToken = signJwt(header, claims, grant.signWithWrongKey ? wrongKey : privateKey);
      const accessToken = `fake-access-${randomBytes(12).toString('hex')}`;
      issuedSecrets.push(idToken, accessToken);
      return send(200, { access_token: accessToken, token_type: 'Bearer', expires_in: 3600, id_token: idToken });
    }
    send(404, { error: 'not_found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${server.address().port}`;

  return {
    issuer,
    tokenRequests,
    issuedSecrets,
    /**
     * Simulates the user approving at the provider: reads state, nonce and
     * the PKCE challenge from the authorization URL and returns the callback query.
     */
    approve(authorizationUrl, { claims = {}, signWithWrongKey = false, unsigned = false, state } = {}) {
      const code = randomBytes(16).toString('hex');
      codes.set(code, {
        nonce: authorizationUrl.searchParams.get('nonce'),
        codeChallenge: authorizationUrl.searchParams.get('code_challenge'),
        redirectUri: authorizationUrl.searchParams.get('redirect_uri'),
        claims, signWithWrongKey, unsigned,
      });
      return new URLSearchParams({ code, state: state ?? authorizationUrl.searchParams.get('state') });
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
