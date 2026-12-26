// `npm run cap:sync:local`: build, then cap sync with cleartext on, for a debug build that talks to a
// local http:// Supabase. Cross-platform (sets the env var from node, no cross-env needed).
import { spawnSync } from 'node:child_process';

const env = { ...process.env, CAP_ALLOW_CLEARTEXT: '1' };
for (const args of [['run', 'build'], ['exec', '--', 'cap', 'sync', 'android']]) {
  const r = spawnSync('npm', args, { stdio: 'inherit', env, shell: true });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
