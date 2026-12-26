import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { quickAddMember, searchMembers, topUpCredit } from '../../../src/counter/services/members';
import { completeSale } from '../../../src/counter/services/sales';
import { closeShift, openShift } from '../../../src/counter/services/shift';
import { pullChanges } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { addUser, sharedServer } from '../../server/harness';
import { testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

type T = ReturnType<typeof testDeps>;
const sharedPg = sharedServer();

describe('two counters and the server: members', () => {
  let server: PGlite;
  let a: T;
  let b: T;
  let userA: string;
  let userB: string;
  let staffA: string;
  let staffB: string;

  beforeEach(async () => {
    server = sharedPg();
    a = { ...testDeps(), newId: () => randomUUID() } as T;
    b = { ...testDeps(), newId: () => randomUUID() } as T;
    staffA = (await seedDemo(a)).staffIds[0]!;
    staffB = (await seedDemo(b)).staffIds[0]!;
    await b.db.settings.update('settings', { deviceId: 'T2' });
    userA = await addUser(server, 'device', 'T1');
    userB = await addUser(server, 'device', 'T2');
    await seedServerFromDexie(server, a.db);
    await server.exec(`insert into loyalty_settings (id, enabled, earn_points_per_rm, redeem_points_per_rm, min_redeem_points) values ('loyalty', true, 1, 100, 100)`);
    for (const [d, u] of [[a, userA], [b, userB]] as const) await pullChanges(d, pgliteTransport(server, u));
    await openShift(a, staffA, 10000);
    await openShift(b, staffB, 10000);
  });

  const cart = (memberId: string) => ({
    lines: [{ lineId: 'l1', variantId: 'cake6', qty: 1, manualDiscount: null }],
    cartManualDiscount: null,
    voucherCode: null,
    paymentMethod: 'card' as const,
    memberId,
  });

  it('both add the same phone offline; the server keeps one member and both tablets end up pointing at it', async () => {
    const ma = (await quickAddMember(a, { name: 'Aisyah', phone: '012-345 6789' })).member;
    const mb = (await quickAddMember(b, { name: 'Aisyah (B)', phone: '0123456789' })).member;
    // Neither tablet knows the other's member: no hash or salt on the tablet to match them by; the server merges them at sync.
    expect(ma).not.toHaveProperty('phoneHash');
    expect(await a.db.members.get(ma.id)).toMatchObject({ phone: '+60123456789' });
    expect(JSON.stringify(await a.db.loyaltySettings.toArray())).not.toMatch(/salt/i);
    await completeSale(a, { requestId: 'sa', staffId: staffA, cart: cart(ma.id), tenderedSen: null });
    await completeSale(b, { requestId: 'sb', staffId: staffB, cart: cart(mb.id), tenderedSen: null });
    await topUpCredit(b, { memberId: mb.id, amountSen: 2000, method: 'card', staffId: staffB, requestId: 'tb' });

    // The server allows one open shift: this tablet's closes before the other's is sent.
    await closeShift(a, staffA, 10000);
    expect((await pushOutbox(a, pgliteTransport(server, userA), 'T1')).problems).toBe(0);
    expect((await pushOutbox(b, pgliteTransport(server, userB), 'T2')).problems).toBe(0);

    const members = await server.query<{ id: string; name: string }>(`select id, name from members`);
    expect(members.rows).toEqual([{ id: ma.id, name: 'Aisyah' }]);
    expect((await b.db.sales.get((await b.db.sales.toArray())[0]!.id))!.memberId).toBe(ma.id);
    const totals = await server.query<{ p: number; c: number; pl: number; cl: number }>(
      `select points_balance p, credit_balance_sen c,
              (select sum(points) from points_ledger)::int pl, (select sum(amount_sen) from credit_ledger)::int cl from members`,
    );
    expect(totals.rows[0]).toMatchObject({ c: 2000, cl: 2000 });
    expect(totals.rows[0]!.p).toBe(totals.rows[0]!.pl);
    expect(totals.rows[0]!.p).toBeGreaterThan(0);
    expect(await b.db.members.get(mb.id)).toBeUndefined();

    // Both tablets pull the server's member: balances and mask, nothing else. The synced member keeps no full phone.
    expect((await a.db.members.get(ma.id))!.phone).toBeUndefined();
    await server.exec(`update members set email = 'a@b.co', birthday = '1990-01-01', notes = 'allergic', marketing_consent = true`);
    await server.exec(`update members set name = 'Aisyah R'`);
    for (const [d, u] of [[a, userA], [b, userB]] as const) {
      await pullChanges(d, pgliteTransport(server, u));
      const row = (await d.db.members.get(ma.id))!;
      expect(row).toMatchObject({ name: 'Aisyah R', phoneMask: '012-***-6789', creditBalanceSen: 2000 });
      expect(JSON.stringify(row)).not.toMatch(/a@b\.co|allergic|1990|marketing|123456789/);
      expect(row.phone).toBeUndefined();
      expect(JSON.stringify([await d.db.members.toArray(), await d.db.loyaltySettings.toArray()])).not.toMatch(/phoneHash|phoneSalt|phone_hash|phone_salt/);
      // A full number is not matched on the tablet any more; name and the last four digits are.
      expect(await searchMembers(d, '0123456789')).toEqual([]);
      expect((await searchMembers(d, '6789')).map((m) => m.id)).toEqual([ma.id]);
    }
  });
});
