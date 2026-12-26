import { describe, expect, it } from 'vitest';
import { updateReadiness } from '../../../src/counter/sync/updateGate';

describe('updateReadiness', () => {
  it('is safe only when pending 0, problems 0 and the last sync is idle (not syncing, offline, error or signin)', () => {
    expect(updateReadiness({ pending: 0, problems: 0, state: 'idle' }).safe).toBe(true);
    expect(updateReadiness({ pending: 0, problems: 0, state: 'syncing' }).safe).toBe(false);
    expect(updateReadiness({ pending: 1, problems: 0, state: 'idle' }).safe).toBe(false);
    expect(updateReadiness({ pending: 0, problems: 1, state: 'idle' }).safe).toBe(false);
    for (const state of ['offline', 'error', 'signin'] as const) {
      expect(updateReadiness({ pending: 0, problems: 0, state }).safe).toBe(false);
    }
  });

  it('reason names the count', () => {
    expect(updateReadiness({ pending: 3, problems: 0, state: 'idle' }).reason).toBe(
      '3 records not synced, sync or export a backup first',
    );
    expect(updateReadiness({ pending: 1, problems: 0, state: 'idle' }).reason).toBe(
      '1 record not synced, sync or export a backup first',
    );
    expect(updateReadiness({ pending: 2, problems: 2, state: 'idle' }).reason).toContain('4 records');
  });

  it('asks to wait while a sync is running', () => {
    expect(updateReadiness({ pending: 0, problems: 0, state: 'syncing' }).reason).toBe(
      'A sync is running, wait for it to finish',
    );
  });

  it('says what is wrong when the last sync did not finish, and that all is well otherwise', () => {
    expect(updateReadiness({ pending: 0, problems: 0, state: 'offline' }).reason).toBe(
      'The last sync did not finish, connect and sync first',
    );
    expect(updateReadiness({ pending: 0, problems: 0, state: 'idle' }).reason).toBe('Everything is synced');
  });
});
