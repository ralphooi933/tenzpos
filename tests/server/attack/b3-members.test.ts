import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from '../harness';
import * as fx from '../fixtures';
import { line, refundAction, resetReceipts, saleAction, shift, type Json } from '../fixtures';

/* Attack: points, erasure, lookups, discounts with nothing behind them. Each test asserts the CORRECT behaviour. */
let db: PGlite;
let t1: string;
let t2: string;
let owner: string;
const server = sharedServer();
const push = (fn: string, p: Json, who = t1) => fx.push(db, who, fn, p);
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const flags = async (id: string) =>
  (await db.query<{ kind: string }>(`select kind from owner_flags where record_id = $1`, [id])).rows.map((r) => r.kind);
const points = async (id: string) => (await one<{ p: number }>(`select points_balance p from members where id = $1`, [id])).p;
const add = (id: string, phone: string, name = `Member ${id}`) =>
  push('sync_push_member', { action_id: randomUUID(), member: { id, device_id: 'T1', phone, name } });

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ t1, t2, owner } = await fx.seedPushServer(db));
  await push('sync_push_shift', { action_id: randomUUID(), shift: shift() });
  await db.exec(`insert into loyalty_settings (id, enabled, earn_points_per_rm, redeem_points_per_rm, min_redeem_points, expiry_months)
                 values ('loyalty', true, 1, 100, 100, 12)`);
  await add('m1', '+60123456789', 'Zulaikha Unik');
});

/** RM9.00 of goods, `off` sen taken off as the named discount, spread over the two lines. */
function discounted(id: string, off: number, field: string, over: Json = {}): Json {
  const a = Math.ceil(off / 2);
  const b = off - a;
  const p = saleAction(id, {
    [field]: off, total_before_rounding_sen: 900 - off, total_sen: 900 - off, tendered_sen: 900 - off, change_sen: 0, ...over,
  });
  p.lines = [line(id, 0, { cart_discount_sen: a, net_sen: 450 - a }), line(id, 1, { cart_discount_sen: b, net_sen: 450 - b })];
  return p;
}
const redeemSale = (id: string, pts: number, sen: number) =>
  discounted(id, sen, 'points_discount_sen', { member_id: 'm1', points_redeemed: pts });

describe('a sale that already happened is kept (and flagged), as a voucher conflict is', () => {
  beforeEach(async () => {
    await db.exec(`insert into points_ledger (id, member_id, request_id, kind, points) values ('g1', 'm1', 'g1', 'adjust', 500)`);
  });
  it('two offline tablets spend the same points', async () => {
    await push('sync_push_sale', redeemSale('s1', 500, 500));
    const p = redeemSale('s2', 500, 500);
    await push('sync_push_sale', p).catch(() => undefined);
    expect(await fx.count(db, `select 1 from sales where id = 's2'`)).toBe(1);
    expect((await flags('s2')).length).toBeGreaterThan(0);
  });
  it('the owner changed the points rate while the tablet was offline', async () => {
    await db.exec(`update loyalty_settings set redeem_points_per_rm = 200`);
    await push('sync_push_sale', redeemSale('s3', 500, 500)).catch(() => undefined);
    expect(await fx.count(db, `select 1 from sales where id = 's3'`)).toBe(1);
  });
  it('a replay redeems once, and an overdraw never leaves a negative balance', async () => {
    const p = redeemSale('s4', 500, 500);
    await push('sync_push_sale', p);
    await push('sync_push_sale', p);
    expect(await points('m1')).toBe(4); // 500 - 500 + 4 earned on RM4.00
    await push('sync_push_sale', redeemSale('s5', 500, 500)).catch(() => undefined);
    expect(await points('m1')).toBeGreaterThanOrEqual(0);
  });
});

describe('discounts with nothing behind them are flagged', () => {
  it('a voucher discount with no voucher code', async () => {
    await push('sync_push_sale', discounted('d1', 800, 'voucher_discount_sen'));
    expect((await flags('d1')).length).toBeGreaterThan(0);
  });
  it('a promotion discount with no promotion named', async () => {
    await push('sync_push_sale', discounted('d2', 800, 'promotion_discount_sen'));
    expect((await flags('d2')).length).toBeGreaterThan(0);
  });
  it('a voucher worth RM1.00 used for RM8.00 off', async () => {
    await db.exec(`insert into vouchers (id, code, kind, min_spend_sen, max_uses) values ('vc1', 'ONE', '{"type":"amount","sen":100}', 0, 5)`);
    await push('sync_push_sale', discounted('d3', 800, 'voucher_discount_sen', { voucher_code: 'ONE' }));
    expect((await flags('d3')).length).toBeGreaterThan(0);
  });
  it('a voucher used below its minimum spend', async () => {
    await db.exec(`insert into vouchers (id, code, kind, min_spend_sen, max_uses) values ('vc2', 'BIG', '{"type":"amount","sen":800}', 10000, 5)`);
    await push('sync_push_sale', discounted('d4', 800, 'voucher_discount_sen', { voucher_code: 'BIG' }));
    expect((await flags('d4')).length).toBeGreaterThan(0);
  });
  it('a voucher used twice by two tablets is kept once and flagged once', async () => {
    await db.exec(`insert into vouchers (id, code, kind, min_spend_sen, max_uses) values ('vc3', 'ONCE', '{"type":"amount","sen":100}', 0, 1)`);
    const a = await push('sync_push_sale', discounted('d5', 100, 'voucher_discount_sen', { voucher_code: 'ONCE' }));
    const b = await push('sync_push_sale', discounted('d6', 100, 'voucher_discount_sen', { voucher_code: 'once ' }));
    expect([a.voucherStatus, b.voucherStatus]).toEqual(['confirmed', 'conflict']);
    expect(await flags('d6')).toContain('voucher_conflict');
    expect((await one<{ n: number }>(`select used_count n from vouchers where id = 'vc3'`)).n).toBe(1);
  });
});

describe('refunds, voids and points', () => {
  it('a void must take back every unit: one that names no line is refused or changes nothing', async () => {
    await db.exec(`insert into points_ledger (id, member_id, request_id, kind, points) values ('g2', 'm1', 'g2', 'adjust', 500)`);
    await push('sync_push_sale', redeemSale('v1', 500, 500));
    const p = refundAction('r1', 'v1', [], { is_void: true });
    await push('sync_push_refund', p).catch(() => undefined);
    // RM4.00 was taken and nothing went back, so the sale cannot be void.
    const status = (await one<{ s: string }>(`select status s from sales where id = 'v1'`)).s;
    const flagged = [...(await flags('r1')), ...(await flags('v1'))];
    expect({ status, flagged, points: await points('m1') }).toEqual({ status: 'completed', flagged: [], points: 4 });
  });
  it('points spent on a sale come back when the whole sale is refunded', async () => {
    await db.exec(`insert into points_ledger (id, member_id, request_id, kind, points) values ('g3', 'm1', 'g3', 'adjust', 500)`);
    await push('sync_push_sale', redeemSale('v2', 500, 500));
    const p = refundAction('r2', 'v2', [['v2-l0', 1], ['v2-l1', 1]]);
    (p.refund as Json).total_before_rounding_sen = 400;
    (p.refund as Json).total_sen = 400;
    (p.refund_lines as Json[]).forEach((l) => { l.net_sen = 200; });
    await push('sync_push_refund', fx.approve({ action_id: p.action_id, refund: p.refund, refund_lines: p.refund_lines, movements: p.movements }, 'refund', 'own1'));
    expect(await points('m1')).toBe(500);
  });
  it('buying and refunding does not stop old points expiring', async () => {
    await db.exec(`insert into points_ledger (id, member_id, request_id, kind, points, expires_at, created_at)
                   values ('old', 'm1', 'old', 'earn', 9, now() - interval '1 hour', now() - interval '1 year')`);
    await push('sync_push_sale', saleAction('e1', { member_id: 'm1', created_at: new Date().toISOString() }));
    await push('sync_push_refund', refundAction('r3', 'e1', [['e1-l0', 1], ['e1-l1', 1]]));
    expect(await points('m1')).toBe(9);
    await as(db, owner, (tx) => tx.query(`select bo_expire_points()`));
    expect(await points('m1')).toBe(0);
  });
  it('partial refunds take back exactly what was earned', async () => {
    await push('sync_push_sale', saleAction('p1', { member_id: 'm1' }));
    expect(await points('m1')).toBe(9);
    await push('sync_push_refund', refundAction('r4', 'p1', [['p1-l0', 1]]));
    await push('sync_push_refund', refundAction('r5', 'p1', [['p1-l1', 1]]));
    expect(await points('m1')).toBe(0);
  });
});

describe('privacy', () => {
  it('erasing a member leaves the name and phone nowhere in the shop', async () => {
    // Exactly what the counter's cash top-up writes (src/counter/services/members.ts topUpCredit).
    await push('sync_push_cash', fx.cashAction('c1', { kind: 'cash_in', sen: 900, reason: 'Store credit top-up: Zulaikha Unik' }));
    await push('sync_push_member_topup', { action_id: randomUUID(), topup: { id: 'tp1', device_id: 'T1', request_id: 'tp1', member_id: 'm1', amount_sen: 900, method: 'cash', note: '' } });
    await push('sync_push_sale', saleAction('x1', { member_id: 'm1', payment_method: 'credit', credit_used_sen: 900, tendered_sen: null, change_sen: null }));
    await as(db, owner, (tx) => tx.query(`select bo_erase_member('m1')`));
    const tables = await db.query<{ t: string }>(`select format('%I.%I', schemaname, tablename) t from pg_tables where schemaname in ('public','app')`);
    const left: string[] = [];
    for (const { t } of tables.rows) {
      const n = await fx.count(db, `select 1 from ${t} x where x::text ilike '%Zulaikha%' or x::text like '%123456789%'`);
      if (n > 0) left.push(t);
    }
    expect(left).toEqual([]);
  });
  it('a tablet cannot try every number behind a masked phone', async () => {
    const mask = (await one<{ m: string }>(`select phone_mask m from members where id = 'm1'`)).m; // 012-***-6789
    let found: string | null = null;
    for (let i = 0; i < 1000 && !found; i++) {
      const phone = `+60${mask.slice(1, 3)}${String(i).padStart(3, '0')}${mask.slice(-4)}`;
      const r = await as(db, t1, async (tx) => (await tx.query<{ r: Json | null }>(`select member_lookup($1) r`, [phone])).rows[0]!.r).catch(() => null);
      if (r) found = phone;
    }
    expect(found).toBeNull();
  });
  // Decided: the counter never switches a member back on, it says so and the back office decides.
  it('signing up a switched-off member tells the tablet, and leaves the member off', async () => {
    await db.exec(`update members set active = false where id = 'm1'`);
    const r = await add('m9', '+60123456789', 'Zulaikha');
    const id = r.memberId as string;
    expect((await one<{ a: boolean }>(`select active a from members where id = $1`, [id])).a).toBe(false);
    expect(r.inactive).toBe(true);
  });
  it('anon, and a tablet, read no member rows directly', async () => {
    for (const who of [null, t1, t2]) {
      const n = await as(db, who, async (tx) => (await tx.query(`select id from members`)).rows.length).catch(() => 0);
      expect(n).toBe(0);
    }
  });
});

describe('top-ups', () => {
  it('a counter top-up records who took it', async () => {
    const r = await db.query<{ column_name: string }>(`select column_name from information_schema.columns where table_name = 'credit_ledger' and column_name like '%staff%'`);
    expect(r.rows.length).toBeGreaterThan(0);
  });
});
