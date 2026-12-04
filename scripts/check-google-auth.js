// npm run auth:check — checks the local Google sign-in configuration without
// printing any secret: settings present and well-formed, redirect URI suitable
// for local development, its origin allowed for state-changing requests, and
// Google's discovery document reachable (an authorization URL can be built).

import { readGoogleConfig } from '../src/adapters/google/config.js';
import { createGoogleIdentityProvider } from '../src/adapters/google/googleIdentityProvider.js';

function mask(value) {
  return value.length <= 12 ? '***' : `${value.slice(0, 6)}…${value.slice(-26)}`;
}

async function main() {
  const config = readGoogleConfig(process.env);
  if (!config) {
    console.log('Google sign-in is not configured (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, OIDC_REDIRECT_URI are empty).');
    console.log('Run: mise exec -- npm run auth:setup');
    return 1;
  }
  const problems = [];
  const redirect = new URL(config.redirectUri);
  console.log(`Client ID:     ${mask(config.clientId)}`);
  console.log('Client secret: set (not shown)');
  console.log(`Redirect URI:  ${config.redirectUri}`);

  if (redirect.pathname !== '/api/v1/auth/google/callback') problems.push('The redirect URI path must be /api/v1/auth/google/callback.');
  if (redirect.hostname === '127.0.0.1') problems.push('Use http://localhost:5173 (not 127.0.0.1) so the cookies and the redirect share one host.');
  const allowed = (process.env.API_ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim());
  if (!allowed.includes(redirect.origin)) problems.push(`Add ${redirect.origin} to API_ALLOWED_ORIGINS (needed for sign-out).`);

  try {
    const { authorizationUrl } = await createGoogleIdentityProvider(config).beginLogin();
    console.log(`Discovery:     ok (${authorizationUrl.origin}${authorizationUrl.pathname})`);
  } catch (error) {
    problems.push(`Google discovery failed: ${error.message}`);
  }

  if (problems.length) {
    console.log('\nProblems:');
    for (const problem of problems) console.log(`- ${problem}`);
    return 1;
  }
  console.log(`\nReady. Restart the API, open ${redirect.origin}/api/v1/auth/google/start?returnTo=/ and sign in.`);
  return 0;
}

process.exitCode = await main().catch((error) => {
  console.error(`Check failed: ${error.message}`);
  return 1;
});
