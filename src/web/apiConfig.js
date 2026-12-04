// Reads the HTTP server configuration from environment variables.
// Values are never echoed in error messages.
//
//   API_HOST             default 127.0.0.1 (loopback only, ADR-0003); 0.0.0.0 in the container
//   API_PORT or PORT     API_PORT wins; PORT is what Railway provides; default 3000
//   API_WRITES_ENABLED   'true' to allow POST /works (default: disabled)
//   API_ALLOWED_ORIGINS  extra origins allowed to write, comma-separated
//                        (production: the public https origin)
//   TRUST_PROXY          number of reverse proxies in front of the app (Railway: 1);
//                        unset or 0 = none. Needed for the client IP (rate limits).
//   FRONTEND_DIST_DIR    directory with the built React app to serve; unset = API only

function readPort(text, name) {
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65_535) throw new Error(`Invalid ${name}: must be 1-65535.`);
  return port;
}

export function readApiConfig(env) {
  const host = env.API_HOST?.trim() || '127.0.0.1';
  const apiPort = env.API_PORT?.trim();
  const platformPort = env.PORT?.trim();
  const port = apiPort ? readPort(apiPort, 'API_PORT') : platformPort ? readPort(platformPort, 'PORT') : 3000;

  const trustText = env.TRUST_PROXY?.trim() || '0';
  if (!/^\d{1,2}$/.test(trustText)) throw new Error('Invalid TRUST_PROXY: must be the number of proxies (0-99).');
  const trustProxy = Number(trustText);

  const own = [`http://${host}:${port}`, `http://localhost:${port}`, `http://127.0.0.1:${port}`];
  const extra = (env.API_ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean);
  return {
    host,
    port,
    trustProxy,
    frontendDir: env.FRONTEND_DIST_DIR?.trim() || null,
    writesEnabled: env.API_WRITES_ENABLED?.trim().toLowerCase() === 'true',
    allowedOrigins: [...new Set([...own, ...extra])],
  };
}
