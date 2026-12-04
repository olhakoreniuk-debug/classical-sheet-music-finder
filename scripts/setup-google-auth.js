// npm run auth:setup — writes the Google sign-in settings to the local .env.
//
// Run it yourself in an interactive terminal. The client secret is read with
// hidden input and written only to .env (which must be git-ignored); nothing
// secret is printed. Other lines of .env are kept as they are.
//
// Sets: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, OIDC_REDIRECT_URI, and adds the
// app's origin to API_ALLOWED_ORIGINS (needed for sign-out, ADR-0003/0008).

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';

const ENV_PATH = new URL('../.env', import.meta.url);
const DEFAULT_REDIRECT = 'http://localhost:5173/api/v1/auth/google/callback';

function assertEnvIgnored() {
  try {
    execFileSync('git', ['check-ignore', '-q', '.env'], { cwd: new URL('..', import.meta.url) });
  } catch {
    throw new Error('.env is not ignored by git. Refusing to write secrets to it.');
  }
}

async function askVisible(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** Reads a line without echoing it (shows * per character). */
function askHidden(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) return reject(new Error('Run this command in an interactive terminal.'));
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stdout.write('\n');
          return resolve(value.trim());
        }
        if (char === '\u0003') {
          stdin.setRawMode(false);
          stdout.write('\n');
          process.exit(130);
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
        } else {
          value += char;
          stdout.write('*');
        }
      }
    };
    stdin.on('data', onData);
  });
}

/** Sets KEY=value in the .env text, replacing an existing line or appending one. */
function upsert(lines, key, value) {
  const index = lines.findIndex((line) => line.startsWith(`${key}=`));
  if (index >= 0) lines[index] = `${key}=${value}`;
  else lines.push(`${key}=${value}`);
}

async function main() {
  assertEnvIgnored();
  console.log('Google sign-in setup. Values are written only to .env and are not displayed.\n');

  const clientId = await askVisible('OAuth client ID (ends with .apps.googleusercontent.com): ');
  if (!/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(clientId)) {
    throw new Error('That does not look like a Google OAuth client ID.');
  }
  const clientSecret = await askHidden('OAuth client secret (hidden): ');
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(clientSecret)) throw new Error('That does not look like a Google OAuth client secret.');
  const redirect = (await askVisible(`Redirect URI [${DEFAULT_REDIRECT}]: `)) || DEFAULT_REDIRECT;
  const redirectUrl = new URL(redirect);

  const text = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, 'utf8') : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.length ? text.replace(/(\r?\n)+$/, '').split(/\r?\n/) : [];

  upsert(lines, 'GOOGLE_CLIENT_ID', clientId);
  upsert(lines, 'GOOGLE_CLIENT_SECRET', clientSecret);
  upsert(lines, 'OIDC_REDIRECT_URI', redirectUrl.toString());
  const originsLine = lines.find((line) => line.startsWith('API_ALLOWED_ORIGINS='));
  const origins = new Set((originsLine?.slice('API_ALLOWED_ORIGINS='.length) ?? '').split(',').map((o) => o.trim()).filter(Boolean));
  origins.add(redirectUrl.origin);
  upsert(lines, 'API_ALLOWED_ORIGINS', [...origins].join(','));

  writeFileSync(ENV_PATH, `${lines.join(eol)}${eol}`, { encoding: 'utf8' });
  console.log('\nSaved to .env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, OIDC_REDIRECT_URI, API_ALLOWED_ORIGINS.');
  console.log('Next: mise exec -- npm run auth:check, then restart mise exec -- npm run api.');
}

main().catch((error) => {
  console.error(`Setup failed: ${error.message}`);
  process.exitCode = 1;
});
