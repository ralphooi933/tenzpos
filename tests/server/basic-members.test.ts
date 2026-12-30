import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import * as fx from './fixtures';
import { resetReceipts, saleAction, shift, type Json } from './fixtures';

let db: PGlite;
let t1: string;
let owner: string;
const server = sharedServer();
const push = (fn: string, p: Json) => fx.push(db, t1, fn, p);
const add = (id: string, phone: string) =>
  push('sync_push_member', { action_id: randomUUID(), member: { id, device_id: 'T1', phone, name: 'Zulaikha Unik' } });
const lookup = (phone: string) =>
  as(db, t1, async (tx) => (await tx.query<{ r: Json | null }>(`select member_lookup($1) r`, [phone])).rows[0]!.r);
const topup = (id: string, over: Json = {}) =>
  push('sync_push_member_topup', {
    action_id: randomUUID(),
    topup: { id, device_id: 'T1', request_id: id, member_id: 'm1', amount_sen: 900, method: 'cash', note: '', ...over },
  });
const kinds = async (record: string) =>
  (await db.query<{ kind: string }>(`select kind from owner_flags where record_id = $1 order by kind`, [record])).rows.map((r) => r.kind);

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ t1, owner } = await fx.seedPushServer(db));
  await push('sync_push_shift', { action_id: randomUUID(), shift: shift() });
  await add('m1', '+60123456789');
});

describe('basic members fixes', () => {
  it('a top-up keeps who took it, and flags one with no known seller or no cash record', async () => {
    await push('sync_push_cash', fx.cashAction('c1', { kind: 'cash_in', sen: 900, reason: 'Store credit top-up', request_id: 'tp1:cash' }));
    await topup('tp1', { staff_id: 'own1' });
    expect(await kinds('tp1')).toEqual([]);
    expect((await fx.one<{ s: string }>(db, `select staff_id s from credit_ledger where id = 'tp1'`)).s).toBe('own1');
    await topup('tp2', { staff_id: 'ghost' });
    expect(await kinds('tp2')).toEqual(['topup_no_cash', 'topup_not_permitted']);
    expect(await fx.count(db, `select 1 from credit_ledger where member_id = 'm1'`)).toBe(2);
  });

  it('a switched-off number stays off, and the lookup says only that', async () => {
    await db.exec(`update members set active = false where id = 'm1'`);
    expect(await add('m9', '+60123456789')).toMatchObject({ memberId: 'm1', inactive: true });
    expect((await fx.one<{ a: boolean }>(db, `select active a from members where id = 'm1'`)).a).toBe(false);
    expect(await kinds('m1')).toEqual(['member_switched_off']);
    expect(await lookup('+60123456789')).toEqual({ inactive: true });
  });

  it('the 61st lookup in an hour is refused and the owner is told once', async () => {
    for (let i = 0; i < 60; i++) await lookup(`+6019000${String(i).padStart(4, '0')}`);
    await expect(lookup('+60123456789')).rejects.toThrow(/too many phone lookups/);
    expect(await fx.count(db, `select 1 from owner_flags where kind = 'member_lookup_limit'`)).toBe(1);
  });

  it('erasing takes the name out of an old top-up cash record and its audit row, and the log stays append-only', async () => {
    await push('sync_push_cash', fx.cashAction('c1', { kind: 'cash_in', sen: 900, reason: 'Store credit top-up: Zulaikha Unik' }));
    await as(db, owner, (tx) => tx.query(`select bo_erase_member('m1')`));
    expect((await fx.one<{ r: string }>(db, `select reason r from cash_movements`)).r).toBe('Store credit top-up');
    expect(await fx.count(db, `select 1 from audit_log a where a::text like '%Zulaikha%'`)).toBe(0);
    await expect(db.query(`update audit_log set after = null`)).rejects.toThrow(/append-only/);
  });

  it('a late sale of a counted item is flagged once, and one made after the count is not', async () => {
    const outlet = (await fx.one<{ id: string }>(db, `select id from outlets where is_default`)).id;
    const call = <T>(fn: string, p: Json) => fx.push(db, owner, fn, p) as unknown as Promise<T>;
    const t = await call<{ id: string }>('bo_stocktake_save', { request_id: randomUUID(), outlet_id: outlet });
    const doc = await call<{ lines: Array<{ id: string; variantId: string }> }>('bo_stocktake_get', { id: t.id, reveal: true });
    await call('bo_stocktake_count', { id: t.id, lines: doc.lines.map((l) => ({ line_id: l.id, counted_qty: 5 })) });
    for (const [id, ms] of [['early', -60_000], ['after', 1000]] as const) {
      const at = new Date(Date.now() + ms).toISOString();
      const p = saleAction(id, { created_at: at });
      (p.movements as Json[]).forEach((m) => { m.created_at = at; });
      await push('sync_push_sale', p);
    }
    expect((await kinds('early')).filter((k) => k === 'stock_after_count')).toHaveLength(1);
    expect(await kinds('after')).not.toContain('stock_after_count');
  });
});
