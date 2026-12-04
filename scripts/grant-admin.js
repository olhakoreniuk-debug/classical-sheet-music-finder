// npm run user:grant-admin -- --user-id 4
// npm run user:grant-admin -- --google-sub 1234567890
// npm run user:grant-admin -- --user-id 4 --revoke
//
// Grants (or with --revoke removes) the admin role (ADR-0008 R-11). Run by the
// operator with database access; there is no API path that grants admin. The
// user must have signed in once. The change revokes the user's sessions, is
// recorded in the audit log, and the last active admin cannot be revoked.
//
// Exit codes: 0 done (or nothing to change), 1 failed, 2 usage error.

import { parseArgs } from 'node:util';
import { createPool, resolveDbConfig } from '../src/adapters/postgres/db.js';
import { createPostgresIdentityRepository } from '../src/adapters/postgres/identityRepository.js';
import { setAdminRole } from '../src/core/auth/adminRole.js';
import { LastAdminError, UserNotFoundError } from '../src/core/errors.js';

const USAGE = 'Usage: npm run user:grant-admin -- (--user-id <id> | --google-sub <subject>) [--revoke]';

function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { 'user-id': { type: 'string' }, 'google-sub': { type: 'string' }, revoke: { type: 'boolean', default: false } },
    strict: true,
  });
  const byId = values['user-id'] !== undefined;
  const bySub = values['google-sub'] !== undefined;
  if (byId === bySub) throw new Error('Give exactly one of --user-id or --google-sub.');
  if (byId && !/^[1-9]\d{0,15}$/.test(values['user-id'])) throw new Error('--user-id must be a positive integer.');
  if (bySub && !/^[\x21-\x7E]{1,255}$/.test(values['google-sub'])) throw new Error('--google-sub is not a valid subject.');
  return {
    who: byId ? { userId: Number(values['user-id']) } : { provider: 'google', subject: values['google-sub'] },
    role: values.revoke ? 'user' : 'admin',
  };
}

async function main() {
  let options;
  try {
    options = parseOptions(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    return 2;
  }

  const pool = createPool(resolveDbConfig(process.env, 'direct'), { max: 1 });
  try {
    const { user, changed } = await setAdminRole({ identityRepository: createPostgresIdentityRepository(pool) }, options.who, options.role);
    const name = `${user.displayName} (user ${user.id})`;
    if (!changed) console.log(`${name} already has the role ${user.role}. Nothing changed.`);
    else console.log(`${name} now has the role ${user.role}. Their sessions were ended; the change is in the audit log.`);
    return 0;
  } catch (error) {
    if (error instanceof UserNotFoundError) console.error('No such user. The person must sign in with Google once before becoming an admin.');
    else if (error instanceof LastAdminError) console.error(error.message);
    else console.error(`Failed: ${error.message}`);
    return 1;
  } finally {
    await pool.end();
  }
}

process.exitCode = await main();
