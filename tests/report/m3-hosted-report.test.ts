// Attack round 3, hosted service: many shops share one Resend account.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { runScheduled, runTest } from '../../supabase/functions/_shared/report/run.ts';
import { fullDay } from './fixture.ts';
import { deliveredRows, makeWorld } from './fakeRun.ts';

const NOW = '2026-11-27T14:00:00Z'; // 22:00 in Malaysia

describe('m3: daily report with more than one shop', () => {
  it('H1: the second shop of the evening really gets its email', async () => {
    const a = makeWorld({ now: NOW, emails: ['a@shop-a.test'] });
    const b = makeWorld({ now: NOW, emails: ['b@shop-b.test'] });
    for (const w of [a, b]) deliveredRows(w.world, '2026-11-20', '2026-11-26');
    b.world.snapshots.set('2026-11-27', { ...fullDay, date: '2026-11-27', business: { ...fullDay.business, name: 'Shop B' }, summary: { ...fullDay.summary, date: '2026-11-27' } });
    // One RESEND_API_KEY for the server, so Resend remembers idempotency keys across shops.
    b.world.idem = a.world.idem;
    expect(await runScheduled(a.deps)).toMatchObject([{ status: 'sent' }]);
    const out = await runScheduled(b.deps);
    const accepted = [...a.world.idem.values()].map((v) => JSON.parse(v.body).to[0]);
    expect({ accepted, reason: out[0]!.reason }).toEqual({ accepted: ['a@shop-a.test', 'b@shop-b.test'], reason: undefined });
  });

  it('H2: a trial shop cannot send test reports to any address without end', async () => {
    const { world, deps } = makeWorld({ now: NOW, emails: ['stranger@victim.test'] });
    for (let i = 0; i < 25; i++) await runTest(deps, randomUUID()).catch(() => undefined);
    expect(world.sends.length).toBeLessThan(25);
  });
});
