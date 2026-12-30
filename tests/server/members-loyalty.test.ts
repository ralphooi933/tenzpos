import { createHash, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import * as fx from './fixtures';
import { line, refundAction, resetReceipts, saleAction, shift, type Json } from './fixtures';

let db: PGlite;
let t1: string;
let owner: string;

const push = (fn: string, p: Json) => fx.push(db, t1, fn, p);
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const expire = () =>
  as(db, owner, async (tx) => (await tx.query<{ r: Json }>(`select bo_expire_points() as r`)).rows[0]!.r);
const rpc = (fn: string, p: Json) => fx.push(db, owner, fn, p);

const server = sharedServer();
beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ t1, owner } = await fx.seedPushServer(db));
  await push('sync_push_shift', { action_id: randomUUID(), shift: shift() });
  await db.exec(`
    insert into loyalty_settings (id, enabled, earn_points_per_rm, redeem_points_per_rm, min_redeem_points, expiry_months)
      values ('loyalty', true, 1, 100, 100, 12);
    insert into member_tiers (id, name, min_spend_sen, multiplier_bp) values ('silver', 'Silver', 1000, 20000);
  `);
});

const member = (id: string, phone: string, over: Json = {}): Json => ({
  action_id: randomUUID(),
  member: { id, device_id: 'T1', phone, name: `Member ${id}`, ...over },
});

const bal = (id: string) =>
  one<{ p: number; c: number; l: number; t: string | null }>(
    `select points_balance p, credit_balance_sen c, lifetime_spend_sen l, tier_id t from members where id = $1`,
    [id],
  );
const ledgerSum = (id: string) =>
  one<{ p: number; c: number }>(
    `select coalesce((select sum(points) from points_ledger where member_id = $1), 0)::int p,
            coalesce((select sum(amount_sen) from credit_ledger where member_id = $1), 0)::int c`,
    [id],
  );

/** A RM9.00 cash sale for a member; extra fields override the sale. */
const memberSale = (id: string, memberId: string, over: Json = {}) => saleAction(id, { member_id: memberId, ...over });

async function topup(memberId: string, sen: number): Promise<void> {
  await push('sync_push_member_topup', {
    action_id: randomUUID(),
    topup: { id: randomUUID(), device_id: 'T1', request_id: randomUUID(), member_id: memberId, amount_sen: sen, method: 'cash', note: '' },
  });
}

describe('members', () => {
  it('a pushed member is stored; the same phone from another id is a conflict naming the existing member', async () => {
    expect((await push('sync_push_member', member('m1', '+60123456789'))).status).toBe('ok');
    const r = await push('sync_push_member', member('m2', '+60123456789'));
    expect(r).toMatchObject({ status: 'conflict', memberId: 'm1' });
    expect(await fx.count(db, 'select * from members')).toBe(1);
  });

  it('rejects a phone that is not in the normalised form', async () => {
    await expect(push('sync_push_member', member('m1', '0123456789'))).rejects.toThrow();
  });

  it('a device can only create: an edit of an existing id, or any field beyond phone and name, is refused', async () => {
    await push('sync_push_member', member('m1', '+60123456789'));
    await expect(push('sync_push_member', member('m1', '+60123456789', { name: 'Renamed' }))).rejects.toThrow(/edited in the back office/);
    await expect(push('sync_push_member', member('m1', '+60199999999'))).rejects.toThrow(/edited in the back office/);
    await expect(push('sync_push_member', member('m2', '+60177777777', { email: 'a@b.co' }))).rejects.toThrow(/bad payload/);
    await expect(push('sync_push_member', member('m3', '+60177777777', { points_balance: 99 }))).rejects.toThrow(/bad payload/);
    await expect(push('sync_push_member', member('m4', '+60177777777', { name: '   ' }))).rejects.toThrow(/bad payload/);
    expect((await one<{ name: string }>(`select name from members where id = 'm1'`)).name).toBe('Member m1');
  });

  it('balances cannot be written by an API caller', async () => {
    await push('sync_push_member', member('m1', '+60123456789'));
    await expect(
      as(db, owner, (tx) => tx.query(`update members set points_balance = 500 where id = 'm1'`)),
    ).rejects.toThrow();
    await expect(
      as(db, owner, (tx) => tx.query(`insert into points_ledger (id, member_id, request_id, kind, points) values ('x', 'm1', 'x', 'adjust', 5)`)),
    ).rejects.toThrow();
  });

  it('the member reaches the tablet through sync_pull', async () => {
    await push('sync_push_member', member('m1', '+60123456789'));
    const r = (await as(db, t1, async (tx) => (await tx.query<{ r: Json }>(`select sync_pull(0) as r`)).rows[0]!.r)) as { changes: Array<{ table_name?: string; table?: string }> };
    const tables = JSON.stringify(r);
    expect(tables).toContain('members');
  });
});

describe('earning and the ledger', () => {
  beforeEach(async () => {
    await push('sync_push_member', member('m1', '+60123456789'));
  });

  it('earns floor(net x rate) points, and the balance is the ledger sum', async () => {
    expect((await push('sync_push_sale', memberSale('s1', 'm1'))).status).toBe('ok');
    expect(await bal('m1')).toMatchObject({ p: 9, l: 900 });
    expect(await ledgerSum('m1')).toMatchObject({ p: 9 });
    expect((await one<{ points_earned: number }>(`select points_earned from sales where id = 's1'`)).points_earned).toBe(9);
  });

  it('the server decides the earn, whatever the tablet sent', async () => {
    await push('sync_push_sale', memberSale('s1', 'm1', { points_earned: 5000 }));
    expect((await bal('m1')).p).toBe(9);
  });

  it('a sale with no member earns nothing and writes no ledger', async () => {
    await push('sync_push_sale', saleAction('s1'));
    expect(await fx.count(db, 'select * from points_ledger')).toBe(0);
  });

  it('upgrades the tier when lifetime spend reaches the threshold, with the multiplier applying after', async () => {
    await push('sync_push_sale', memberSale('s1', 'm1'));
    expect((await bal('m1')).t).toBeNull();
    await push('sync_push_sale', memberSale('s2', 'm1'));
    expect((await bal('m1')).t).toBe('silver');
    await push('sync_push_sale', memberSale('s3', 'm1'));
    // 9 + 9, then 2x on the third.
    expect((await bal('m1')).p).toBe(9 + 9 + 18);
  });

  it('replaying the same action does not earn twice', async () => {
    const a = memberSale('s1', 'm1');
    await push('sync_push_sale', a);
    expect((await push('sync_push_sale', a)).status).toBe('duplicate');
    expect((await bal('m1')).p).toBe(9);
  });

  it('rejects a sale for an unknown member', async () => {
    await expect(push('sync_push_sale', memberSale('s1', 'nobody'))).rejects.toThrow();
    expect(await fx.count(db, 'select * from sales')).toBe(0);
  });
});

describe('redeeming points', () => {
  beforeEach(async () => {
    await push('sync_push_member', member('m1', '+60123456789'));
    await rpc('bo_member_points_adjust', { member_id: 'm1', points: 300, note: 'seed', request_id: 'seed1' });
  });

  /** 100 points = RM1.00 off a RM9.00 sale: lines carry the discount, total is RM8.00. */
  const redeemSale = (id: string, points: number) => {
    const off = points; // 100 points per RM1 → sen = points
    const a = memberSale(id, 'm1', {
      points_redeemed: points,
      points_discount_sen: off,
      total_before_rounding_sen: 900 - off,
      total_sen: 900 - off,
      tendered_sen: 1000,
      change_sen: 100 + off,
    });
    a.lines = [
      line(id, 0, { cart_discount_sen: off / 2, net_sen: 450 - off / 2 }),
      line(id, 1, { cart_discount_sen: off / 2, net_sen: 450 - off / 2 }),
    ];
    return a;
  };

  it('takes the points off and gives the discount; earn counts the net', async () => {
    expect((await push('sync_push_sale', redeemSale('s1', 100))).status).toBe('ok');
    // 300 - 100 redeemed + floor(800/100) earned
    expect((await bal('m1')).p).toBe(300 - 100 + 8);
    expect((await ledgerSum('m1')).p).toBe(300 - 100 + 8);
  });

  const short = async () => (await db.query<{ d: Json }>(`select detail d from owner_flags where kind = 'loyalty_short' order by id`)).rows.map((x) => x.d);

  it('keeps a redemption larger than the balance, takes what is there and says how much was short', async () => {
    expect((await push('sync_push_sale', redeemSale('s1', 400))).status).toBe('ok');
    // 300 points were there; floor(500 / 100) earned on what was paid.
    expect((await bal('m1')).p).toBe(5);
    expect((await ledgerSum('m1')).p).toBe(5);
    expect(await short()).toMatchObject([{ points_short: 100 }]);
  });

  it('keeps one below the minimum or with a discount that does not match the points, and says so', async () => {
    await push('sync_push_sale', redeemSale('s1', 50));
    const bad = redeemSale('s2', 100);
    (bad.sale as Json).points_discount_sen = 90;
    (bad.sale as Json).total_before_rounding_sen = 810;
    (bad.sale as Json).total_sen = 810;
    (bad.sale as Json).change_sen = 190;
    bad.lines = (bad.lines as Json[]).map((l) => ({ ...l, cart_discount_sen: 45, net_sen: 405 }));
    await push('sync_push_sale', bad);
    expect((await short()).map((x) => x.problems)).toEqual([['below_minimum'], ['points_value']]);
  });

  it('a voided sale gives the redeemed points back', async () => {
    await push('sync_push_sale', redeemSale('s1', 100));
    const v = refundAction('r1', 's1', [['s1-l0', 1], ['s1-l1', 1]], { is_void: true, total_before_rounding_sen: 800, total_sen: 800 });
    for (const rl of v.refund_lines as Json[]) rl.net_sen = 400;
    await push('sync_push_refund', v);
    expect((await ledgerSum('m1')).p).toBe((await bal('m1')).p);
    expect((await one<{ n: number }>(`select count(*)::int n from points_ledger where kind = 'restore'`)).n).toBe(1);
  });
});

describe('store credit', () => {
  beforeEach(async () => {
    await push('sync_push_member', member('m1', '+60123456789'));
  });

  const creditSale = (id: string) => memberSale(id, 'm1', { payment_method: 'credit', credit_used_sen: 900, tendered_sen: null, change_sen: null });

  it('a top-up adds credit and the balance is the ledger sum', async () => {
    await topup('m1', 2000);
    expect(await bal('m1')).toMatchObject({ c: 2000 });
    expect((await ledgerSum('m1')).c).toBe(2000);
  });

  it('pays a whole sale', async () => {
    await topup('m1', 2000);
    expect((await push('sync_push_sale', creditSale('s1'))).status).toBe('ok');
    expect((await bal('m1')).c).toBe(1100);
  });

  it('keeps a sale that would overdraw the credit, takes what is there and says so', async () => {
    await topup('m1', 500);
    expect((await push('sync_push_sale', creditSale('s1'))).status).toBe('ok');
    expect((await bal('m1')).c).toBe(0);
    expect((await ledgerSum('m1')).c).toBe(0);
    expect((await db.query<{ d: Json }>(`select detail d from owner_flags where kind = 'loyalty_short'`)).rows.map((x) => x.d)).toMatchObject([{ credit_short_sen: 400 }]);
  });

  it('rejects credit with no member', async () => {
    await expect(
      push('sync_push_sale', saleAction('s1', { payment_method: 'credit', credit_used_sen: 900, tendered_sen: null, change_sen: null })),
    ).rejects.toThrow();
  });

  it('a top-up replayed by request id adds once', async () => {
    const a = {
      action_id: randomUUID(),
      topup: { id: 'tp1', device_id: 'T1', request_id: 'rq1', member_id: 'm1', amount_sen: 700, method: 'cash', note: '' },
    };
    await push('sync_push_member_topup', a);
    await push('sync_push_member_topup', a);
    expect((await bal('m1')).c).toBe(700);
  });

  it('a refund can go back to store credit, and a sale without a member cannot', async () => {
    await push('sync_push_sale', memberSale('s1', 'm1'));
    await push('sync_push_refund', refundAction('r1', 's1', [['s1-l0', 1]], { method: 'credit' }));
    expect((await bal('m1')).c).toBe(450);
    await push('sync_push_sale', saleAction('s2'));
    await expect(push('sync_push_refund', refundAction('r2', 's2', [['s2-l0', 1]], { method: 'credit' }))).rejects.toThrow();
  });

  it('the owner can adjust credit down but never below zero', async () => {
    await topup('m1', 300);
    await rpc('bo_member_credit', { member_id: 'm1', amount_sen: -100, kind: 'adjust', request_id: 'a1' });
    expect((await bal('m1')).c).toBe(200);
    await expect(rpc('bo_member_credit', { member_id: 'm1', amount_sen: -500, kind: 'adjust', request_id: 'a2' })).rejects.toThrow();
  });
});

describe('refund reversal, expiry and the summary', () => {
  beforeEach(async () => {
    await push('sync_push_member', member('m1', '+60123456789'));
    await push('sync_push_sale', memberSale('s1', 'm1'));
  });

  it('a refund takes back the points earned on the refunded lines', async () => {
    await push('sync_push_refund', refundAction('r1', 's1', [['s1-l0', 1]]));
    // 9 earned; half the net refunded → floor(9 x 450/900) = 4 back.
    expect((await bal('m1')).p).toBe(5);
    await push('sync_push_refund', refundAction('r2', 's1', [['s1-l1', 1]]));
    expect((await bal('m1')).p).toBe(0);
    expect((await ledgerSum('m1')).p).toBe(0);
  });

  it('expires points past their date, once per day', async () => {
    // A sale made long ago: its points expired a year after the sale.
    await push('sync_push_sale', memberSale('s0', 'm1', { created_at: '2024-01-01T03:00:00.000Z' }));
    expect(await expire()).toMatchObject({ points: 9 });
    expect((await bal('m1')).p).toBe(9);
    expect(await expire()).toMatchObject({ points: 0 });
  });

  it('only an owner may use the back-office members functions', async () => {
    await expect(as(db, t1, (tx) => tx.query(`select bo_expire_points()`))).rejects.toThrow();
  });

  it('summarises members for the dashboard', async () => {
    const r = (await as(db, owner, async (tx) => (await tx.query<{ r: Json }>(`select bo_members_summary(now() - interval '7 days') as r`)).rows[0]!.r)) as Json;
    expect(r).toMatchObject({ total: 1, pointsOutstanding: 9 });
  });
});

describe('what a counter sees of a member', () => {
  const pull = () =>
    as(db, t1, async (tx) => (await tx.query<{ r: { changes: Array<{ table: string; row: Json }> } }>(`select sync_pull(0) as r`)).rows[0]!.r.changes);

  beforeEach(async () => {
    await push('sync_push_member', member('m1', '+60123456789'));
    await db.exec(`update members set email = 'a@b.co', birthday = '1990-01-01', notes = 'allergic', marketing_consent = true where id = 'm1'`);
  });

  it('is only id, name, masked phone, tier and balances', async () => {
    const row = (await pull()).filter((c) => c.table === 'members').map((c) => c.row)[0]!;
    expect(Object.keys(row).sort()).toEqual(['active', 'credit_balance_sen', 'id', 'name', 'phone_mask', 'points_balance', 'tier_id']);
    expect(row.phone_mask).toBe('012-***-6789');
    expect(JSON.stringify(row)).not.toMatch(/123456789|a@b\.co|allergic/);
  });

  it('a pull payload holds no phone hash, no salt and no full phone number', async () => {
    const salt = (await one<{ phone_salt: string }>(`select phone_salt from loyalty_settings`)).phone_salt;
    const hash = (await one<{ phone_hash: string }>(`select phone_hash from members where id = 'm1'`)).phone_hash;
    const changes = await pull();
    expect(changes.some((c) => c.table === 'members')).toBe(true);
    const settings = changes.find((c) => c.table === 'loyalty_settings')!;
    expect(settings.row).not.toHaveProperty('phone_salt');
    const wire = JSON.stringify(changes);
    expect(wire).not.toContain(salt);
    expect(wire).not.toContain(hash);
    expect(wire).not.toMatch(/phone_hash|phone_salt|60123456789|0123456789/);
    // The same holds for a paged pull and for the one-member lookup.
    const paged = (await as(db, t1, async (tx) => (await tx.query<{ r: Json }>(`select sync_pull(0, 1) as r`)).rows[0]!.r));
    expect(JSON.stringify(paged)).not.toMatch(/phone_hash|phone_salt|60123456789/);
    const hit = (await as(db, t1, async (tx) => (await tx.query<{ r: Json }>(`select member_lookup('+60123456789') as r`)).rows[0]!.r)) as Json;
    expect(JSON.stringify(hit)).not.toMatch(/phone_hash|phone_salt|60123456789/);
  });

  it('the server still hashes the phone (sha256 of salt:phone) to keep one member per number', async () => {
    const r = await one<{ phone_hash: string }>(`select phone_hash from members where id = 'm1'`);
    const salt = (await one<{ phone_salt: string }>(`select phone_salt from loyalty_settings`)).phone_salt;
    expect(r.phone_hash).toBe(createHash('sha256').update(`${salt}:+60123456789`).digest('hex'));
  });

  it('member_lookup answers one member for a full number, nothing for a stranger, and refuses a malformed one', async () => {
    const hit = (await as(db, t1, async (tx) => (await tx.query<{ r: Json }>(`select member_lookup('+60123456789') as r`)).rows[0]!.r)) as Json;
    expect(hit).toMatchObject({ id: 'm1', phone_mask: '012-***-6789' });
    expect(hit).not.toHaveProperty('phone');
    expect(hit).not.toHaveProperty('email');
    expect((await as(db, t1, async (tx) => (await tx.query<{ r: Json | null }>(`select member_lookup('+60199999999') as r`)).rows[0]!.r))).toBeNull();
    await expect(as(db, t1, (tx) => tx.query(`select member_lookup('0123456789')`))).rejects.toThrow(/bad phone/);
  });

  it('a back-office phone change refreshes the mask and hash', async () => {
    await db.exec(`update members set phone = '+60187654321' where id = 'm1'`);
    const r = await one<{ phone_mask: string }>(`select phone_mask from members where id = 'm1'`);
    expect(r.phone_mask).toBe('018-***-4321');
  });
});

describe('request ids and top-up methods', () => {
  beforeEach(async () => {
    await push('sync_push_member', member('m1', '+60123456789'));
  });
  const topupAction = (over: Json = {}) => ({
    action_id: randomUUID(),
    topup: { id: randomUUID(), device_id: 'T1', request_id: 'rq', member_id: 'm1', amount_sen: 500, method: 'cash', note: '', ...over },
  });

  it('refuses a top-up method that is missing, unknown or credit itself', async () => {
    for (const method of [null, 'bitcoin', 'credit', '']) {
      await expect(push('sync_push_member_topup', topupAction({ method, request_id: `r-${method}` })), String(method)).rejects.toThrow();
    }
    expect(await fx.count(db, 'select * from credit_ledger')).toBe(0);
  });

  it('a top-up request id reused with a different payload is refused; the same payload is a no-op', async () => {
    await push('sync_push_member_topup', topupAction());
    await push('sync_push_member_topup', topupAction({ id: randomUUID() }));
    expect((await bal('m1')).c).toBe(500);
    await expect(push('sync_push_member_topup', topupAction({ id: randomUUID(), amount_sen: 900 }))).rejects.toThrow(/request id reused/);
    await expect(push('sync_push_member_topup', topupAction({ id: randomUUID(), method: 'card' }))).rejects.toThrow(/request id reused/);
  });

  it('back-office points and credit requests are checked the same way', async () => {
    await rpc('bo_member_points_adjust', { member_id: 'm1', points: 10, note: 'a', request_id: 'x1' });
    await rpc('bo_member_points_adjust', { member_id: 'm1', points: 10, note: 'a', request_id: 'x1' });
    expect((await bal('m1')).p).toBe(10);
    await expect(rpc('bo_member_points_adjust', { member_id: 'm1', points: 20, note: 'a', request_id: 'x1' })).rejects.toThrow(/request id reused/);
    await expect(rpc('bo_member_points_adjust', { member_id: 'm1', points: 10, note: 'b', request_id: 'x1' })).rejects.toThrow(/request id reused/);
    await rpc('bo_member_credit', { member_id: 'm1', amount_sen: 300, kind: 'topup', method: 'cash', request_id: 'y1' });
    await rpc('bo_member_credit', { member_id: 'm1', amount_sen: 300, kind: 'topup', method: 'cash', request_id: 'y1' });
    expect((await bal('m1')).c).toBe(300);
    await expect(rpc('bo_member_credit', { member_id: 'm1', amount_sen: 300, kind: 'topup', method: 'card', request_id: 'y1' })).rejects.toThrow(/request id reused/);
    await expect(rpc('bo_member_credit', { member_id: 'm1', amount_sen: 300, kind: 'topup', method: 'gold', request_id: 'y2' })).rejects.toThrow(/payment method/);
    await expect(rpc('bo_member_credit', { member_id: 'm1', amount_sen: 300, kind: 'topup', request_id: 'y3' })).rejects.toThrow(/payment method/);
    await expect(rpc('bo_member_credit', { member_id: 'm1', amount_sen: -100, kind: 'adjust', method: 'cash', request_id: 'y4' })).rejects.toThrow(/payment method/);
  });
});

describe('points owed after a refund', () => {
  beforeEach(async () => {
    await push('sync_push_member', member('m1', '+60123456789'));
    await push('sync_push_sale', memberSale('s1', 'm1')); // 9 points
    await rpc('bo_member_points_adjust', { member_id: 'm1', points: -9, note: 'spent', request_id: 'sp' }); // the member spends them
  });

  it('the full reversal is taken: the balance goes negative instead of losing the reversal', async () => {
    await push('sync_push_refund', refundAction('r1', 's1', [['s1-l0', 1], ['s1-l1', 1]]));
    expect((await bal('m1')).p).toBe(-9);
    expect((await ledgerSum('m1')).p).toBe(-9);
  });

  it('while points are owed nothing can be redeemed or taken off, and new earnings pay the debt down', async () => {
    await push('sync_push_refund', refundAction('r1', 's1', [['s1-l0', 1], ['s1-l1', 1]]));
    await expect(rpc('bo_member_points_adjust', { member_id: 'm1', points: -1, note: '', request_id: 'z' })).rejects.toThrow(/not enough points/);
    await push('sync_push_sale', memberSale('s2', 'm1'));
    expect((await bal('m1')).p).toBe(0);
  });

  it('the dashboard summary reports points owed apart from points outstanding', async () => {
    await push('sync_push_refund', refundAction('r1', 's1', [['s1-l0', 1], ['s1-l1', 1]]));
    const r = (await as(db, owner, async (tx) => (await tx.query<{ r: Json }>(`select bo_members_summary(now() - interval '7 days') as r`)).rows[0]!.r)) as Json;
    expect(r).toMatchObject({ pointsOutstanding: 0, pointsOwed: 9 });
  });
});

describe('first-in-first-out expiry', () => {
  beforeEach(async () => {
    await push('sync_push_member', member('m1', '+60123456789'));
    // An old sale (its 9 points expired in 2025) and a current one (9 points).
    await push('sync_push_sale', memberSale('s0', 'm1', { created_at: '2024-01-01T03:00:00.000Z' }));
    await push('sync_push_sale', memberSale('s1', 'm1'));
  });

  it('points used since go against the oldest lot first, so nothing expires if they used the old ones', async () => {
    await rpc('bo_member_points_adjust', { member_id: 'm1', points: -9, note: 'used', request_id: 'u1' });
    expect(await expire()).toMatchObject({ points: 0 });
    expect((await bal('m1')).p).toBe(9);
  });

  it('uses up part of the old lot, and expires what is left of it', async () => {
    await rpc('bo_member_points_adjust', { member_id: 'm1', points: -4, note: 'used', request_id: 'u1' });
    expect(await expire()).toMatchObject({ points: 5 });
    expect((await bal('m1')).p).toBe(9);
  });

  it('a positive adjustment is a lot that never expires, and a second run finds nothing', async () => {
    await rpc('bo_member_points_adjust', { member_id: 'm1', points: 50, note: 'gift', request_id: 'g1' });
    expect(await expire()).toMatchObject({ points: 9 });
    expect(await expire()).toMatchObject({ points: 0 });
    expect((await bal('m1')).p).toBe(18 + 50 - 9);
  });

  it('the scheduled function runs every shop and cannot be called by an API role', async () => {
    expect((await one<{ n: number }>(`select app.run_points_expiry() as n`)).n).toBeGreaterThan(0);
    expect((await bal('m1')).p).toBe(9);
    await expect(as(db, owner, (tx) => tx.query(`select app.run_points_expiry()`))).rejects.toThrow();
  });
});

describe('server-owned loyalty columns', () => {
  it('no API role can change a sale\'s loyalty figures afterwards', async () => {
    await push('sync_push_member', member('m1', '+60123456789'));
    await push('sync_push_sale', memberSale('s1', 'm1'));
    for (const set of ['points_earned = 999', 'points_redeemed = 5', 'credit_used_sen = 10', "member_id = null", 'points_discount_sen = 1']) {
      await expect(as(db, owner, (tx) => tx.query(`update sales set ${set} where id = 's1'`)), set).rejects.toThrow();
    }
    expect((await one<{ points_earned: number }>(`select points_earned from sales where id = 's1'`)).points_earned).toBe(9);
  });

  it('a forged earn on the insert is replaced by the server figure', async () => {
    await push('sync_push_member', member('m1', '+60123456789'));
    await push('sync_push_sale', memberSale('s1', 'm1', { points_earned: 100000 }));
    expect((await bal('m1')).p).toBe(9);
  });

  it('the ledgers, balances and phone hash have no write privilege for API roles', async () => {
    await push('sync_push_member', member('m1', '+60123456789'));
    for (const sql of [
      `update members set phone_hash = 'x' where id = 'm1'`,
      `update members set credit_balance_sen = 1 where id = 'm1'`,
      `update members set lifetime_spend_sen = 1 where id = 'm1'`,
      `update members set tier_id = null where id = 'm1'`,
      `delete from points_ledger`,
      `insert into credit_ledger (id, member_id, request_id, kind, amount_sen) values ('q', 'm1', 'q', 'topup', 5)`,
    ]) {
      await expect(as(db, owner, (tx) => tx.query(sql)), sql).rejects.toThrow();
    }
  });
});
