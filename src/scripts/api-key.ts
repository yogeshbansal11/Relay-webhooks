import { pool } from '../db/pool';
import { createApiKey, listApiKeys, revokeApiKey } from '../modules/api-keys/api-keys.service';

/**
 * Manage API keys from the terminal:
 *   npm run api-key -- create "shop backend"
 *   npm run api-key -- list
 *   npm run api-key -- revoke <id>
 *
 * There's deliberately no HTTP route to create keys: you'd need a key to call it.
 * Whoever can run this script already has access to the database.
 */
async function main() {
  const [command, arg] = process.argv.slice(2);

  if (command === 'create' && arg) {
    const { key, row } = await createApiKey(pool, arg);
    console.log(`Created API key "${row.name}" (id ${row.id})\n`);
    console.log(`  ${key}\n`);
    console.log('Copy it now: it is not stored anywhere and cannot be shown again.');
    console.log('Use it as:  Authorization: Bearer <key>');
  } else if (command === 'list') {
    const rows = await listApiKeys(pool);
    if (rows.length === 0) console.log('No API keys yet. Create one with: npm run api-key -- create "my app"');
    for (const row of rows) {
      const status = row.revoked_at ? 'REVOKED' : 'active';
      const lastUsed = row.last_used_at?.toISOString() ?? 'never';
      console.log(`${row.id}  ${row.key_prefix}...  ${status.padEnd(7)}  last used: ${lastUsed}  ${row.name}`);
    }
  } else if (command === 'revoke' && arg) {
    const revoked = await revokeApiKey(pool, arg);
    console.log(revoked ? 'Revoked. (A running API may accept it for up to 30 more seconds.)' : 'No active key with that id.');
  } else {
    console.log('Usage:\n  npm run api-key -- create "<name>"\n  npm run api-key -- list\n  npm run api-key -- revoke <id>');
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
