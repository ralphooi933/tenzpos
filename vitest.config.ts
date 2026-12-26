import { defineConfig } from 'vitest/config';

// `npm run test:fast` (TEST_FAST=1) skips every PGlite-backed file: the server and back-office
// projects and the counter sync files that boot a database. Run it before each commit;
// run the full `npm test` before handing work over.
const FAST = process.env.TEST_FAST === '1';
const counterPglite = [
  'tests/counter/sync/backup.test.ts',
  'tests/counter/sync/boPreorder.test.ts',
  'tests/counter/sync/eventSync.test.ts',
  'tests/counter/sync/offlineDay.test.ts',
  'tests/counter/sync/problems.test.ts',
  'tests/counter/sync/pull.test.ts',
  'tests/counter/sync/push.test.ts',
  'tests/counter/sync/scheduler.test.ts',
  'tests/counter/ui/sync.test.tsx',
];

const allProjects = [
      {
        test: {
          name: 'domain',
          environment: 'node',
          include: ['tests/domain/**/*.test.ts', 'tests/shared/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'shared-ui',
          environment: 'jsdom',
          include: ['tests/shared/**/*.test.tsx'],
          setupFiles: ['tests/setup-dom.ts'],
        },
      },
      {
        test: {
          name: 'site',
          environment: 'node',
          include: ['tests/site/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'report',
          environment: 'node',
          include: ['tests/report/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'billing',
          environment: 'node',
          include: ['tests/billing/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'counter',
          environment: 'jsdom',
          include: ['tests/counter/**/*.test.{ts,tsx}'],
          exclude: FAST ? counterPglite : [],
          setupFiles: ['tests/setup-dom.ts'],
          testTimeout: 20_000,
          // PGlite-backed sync tests boot a server in beforeEach, which a loaded full run can slow past 10 s.
          hookTimeout: 30_000,
        },
      },
      {
        test: {
          name: 'backoffice',
          environment: 'jsdom',
          include: ['tests/backoffice/**/*.test.{ts,tsx}'],
          setupFiles: ['tests/setup-dom.ts'],
          testTimeout: 20_000,
          hookTimeout: 30_000,
        },
      },
      {
        // Solo mode: the on-device server (PGlite on IndexedDB). Not part of the fast set.
        test: {
          name: 'solo',
          environment: 'jsdom',
          include: ['tests/solo/**/*.test.{ts,tsx}'],
          setupFiles: ['tests/setup-dom.ts'],
          testTimeout: 180_000,
          hookTimeout: 180_000,
        },
      },
      {
        test: {
          name: 'server',
          environment: 'node',
          include: ['tests/server/**/*.test.ts'],
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
];

export default defineConfig({
  test: {
    // Each PGlite-backed file holds a full Postgres (WASM) in memory; one worker per core
    // (12) exhausts an 8 GB machine and crashes forks. Three keeps the full run stable.
    // The fast set has no PGlite, so it can use more workers.
    maxWorkers: FAST ? 4 : 3,
    projects: FAST
      ? allProjects.filter((p) => p.test.name === 'domain' || p.test.name === 'shared-ui' || p.test.name === 'report' || p.test.name === 'billing' || p.test.name === 'site' || p.test.name === 'counter')
      : allProjects,
  },
});
