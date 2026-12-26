// Runs the fast test set (no PGlite): `npm run test:fast`. Extra args pass through to vitest.
import { spawnSync } from 'node:child_process';
const r = spawnSync('npx', ['vitest', 'run', ...process.argv.slice(2)], {
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, TEST_FAST: '1' },
});
process.exit(r.status ?? 1);
