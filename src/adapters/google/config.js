// Google sign-in settings from the environment (.env, never committed).
// Error messages name a missing variable but never print a value.

const REQUIRED = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'OIDC_REDIRECT_URI'];

/**
 * @returns {{ clientId: string, clientSecret: string, redirectUri: string } | null}
 *   null when Google sign-in is not configured (all three variables empty)
 */
export function readGoogleConfig(env = process.env) {
  const values = Object.fromEntries(REQUIRED.map((name) => [name, env[name]?.trim() ?? '']));
  const missing = REQUIRED.filter((name) => values[name] === '');
  if (missing.length === REQUIRED.length) return null;
  if (missing.length > 0) throw new Error(`Incomplete Google sign-in configuration: set ${missing.join(', ')}. See .env.example.`);

  let redirect;
  try {
    redirect = new URL(values.OIDC_REDIRECT_URI);
  } catch {
    throw new Error('OIDC_REDIRECT_URI must be an absolute URL.');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname);
  if (redirect.protocol !== 'https:' && !(redirect.protocol === 'http:' && loopback)) {
    throw new Error('OIDC_REDIRECT_URI must use https (http is allowed only for localhost).');
  }
  return {
    clientId: values.GOOGLE_CLIENT_ID,
    clientSecret: values.GOOGLE_CLIENT_SECRET,
    redirectUri: redirect.toString(),
  };
}
