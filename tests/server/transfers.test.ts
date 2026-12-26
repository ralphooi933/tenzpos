import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import * as fx from './fixtures';
import { resetReceipts, saleAction, shift, shiftAction, type Json } from './fixtures';

/*
 * Stock transfers between outlets (stage 4d): the documents, the stock they move, the shortage, cancelling, retries, permission,
 * tenant walls, reports staying neutral, and what a tablet pulls.
 * Fixtures: v1 (loaf, cost RM2.00), vflour (weighed per kg, RM12.50/kg).
 */
let db: PGlite;
let owner: string;
let t1: string;
let t2: string;
let A: string;
let B: string;
const server = sharedServer({ supabaseDefaults: true });
const rows = async <T = Json>(sql: string, params: unknown[] = []): Promise<T[]> => (await db.query<T>(sql, params)).rows;
const one = <T = Json>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const call = <T = Json>(fn: string, p: unknown, user = owner): Promise<T> =>
  as(db, user, async (tx) => (await tx.query<{ r: T }>(`select ${fn}($1::jsonb) as r`, [JSON.stringify(p)])).rows[0]!.r);
const fail = (fn: string, p: unknown, user = owner): Promise<string> => call(fn, p, user).then(() => 'did not fail', (e: Error) => e.message);
const ago = (ms = 1000) => new Date(Date.now() - ms).toISOString();

type Head = {
  id: string; label: string; status: string; transferStatus: string; version: number; duplicate?: boolean;
  overConfirmed?: boolean; shortLines?: number; goodsReturned?: boolean;
};
const draft = (over: Json = {}, user = owner) =>
  call<Head>('bo_transfer_save', { request_id: randomUUID(), from_outlet_id: A, to_outlet_id: B, remark: '', lines: [{ variant_id: 'v1', qty: 8 }], ...over }, user);
const send = (id: string, over: Json = {}, user = owner) => call<Head>('bo_transfer_send', { id, request_id: randomUUID(), ...over }, user);
const sent = async (over: Json = {}) => {
  const t = await draft(over);
  await send(t.id);
  return t;
};
const lineIds = async (id: string) =>
  rows<{ id: string; variant_id: string; qty: number }>(`select id, variant_id, qty from stock_transfer_lines where transfer_id = $1 order by line_no`, [id]);
const receive = async (id: string, qtys: number[] | null, over: Json = {}, user = owner) => {
  const ls = await lineIds(id);
  return call<Head>('bo_transfer_receive', { id, request_id: randomUUID(), lines: ls.map((l, i) => ({ line_id: l.id, qty: qtys ? qtys[i] : l.qty })), ...over }, user);
};
const cancel = (id: string, over: Json = {}, user = owner) => call<Head>('bo_transfer_cancel', { id, request_id: randomUUID(), reason: 'Changed my mind', ...over }, user);
const onHand = async (outlet: string, v = 'v1') =>
  (await one<{ n: number }>(`select coalesce(sum(qty), 0)::int as n from stock_movements where outlet_id = $1 and variant_id = $2`, [outlet, v])).n;
const inTransit = async (v = 'v1') => (await one<{ n: number }>(`select coalesce(sum(qty), 0)::int as n from stock_in_transit where variant_id = $1`, [v])).n;
/** Every outlet's on-hand plus what is on the road: the shop's whole stock of a variant. */
const whole = async (v = 'v1') => (await onHand(A, v)) + (await onHand(B, v)) + (await inTransit(v));
const stock = (variant: string, outlet: string, qty: number) =>
  db.query(
    `insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at, staff_id, outlet_id) values ($1, 'BO', $2, 'adjustment', $3, 200, now(), 'own1', $4)`,
    [randomUUID(), variant, qty, outlet],
  );

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ owner, t1, t2 } = await fx.seedPushServer(db));
  await db.exec(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, sold_by) values ('vflour', 'FLOUR-KG', 'i1', 'c1', 'Flour (kg)', 1800, 1250, 'kg')`);
  A = (await rows<{ id: string }>(`select id from outlets where is_default`))[0]!.id;
  B = (await call<{ id: string }>('bo_save_outlet', { name: 'Mall branch', code: 'MALL' })).id;
  await stock('v1', A, 20);
  await stock('v1', B, 5);
  await stock('vflour', A, 10000);
});

describe('a request id that is used again', () => {
  it('gives the transfer back for the same contents, even after it changed, and refuses other contents', async () => {
    const body = { request_id: randomUUID(), from_outlet_id: A, to_outlet_id: B, remark: '', lines: [{ variant_id: 'v1', qty: 8 }] };
    const a = await call<Head>('bo_transfer_save', body);
    await call('bo_transfer_save', { ...body, id: a.id, remark: 'Changed' });
    expect(await call<Head>('bo_transfer_save', body)).toMatchObject({ id: a.id, duplicate: true });
    expect(await fail('bo_transfer_save', { ...body, lines: [{ variant_id: 'v1', qty: 9 }] })).toContain('request id reused');
    expect(await fail('bo_transfer_save', { ...body, from_outlet_id: B, to_outlet_id: A })).toContain('request id reused');
    await as(db, owner, (tx) => tx.query(`select bo_move_device('T2', $1::uuid)`, [A]));
    await as(db, owner, (tx) => tx.query(`select bo_set_outlet_active($1::uuid, false)`, [B]));
    expect(await call<Head>('bo_transfer_save', body)).toMatchObject({ id: a.id, duplicate: true });
  });
});

describe('documents', () => {
  it('are numbered TR-0001 and up per shop, kept as drafts with a remark, and editable until sent', async () => {
    const a = await draft({ remark: 'Weekend stock' });
    const b = await draft();
    expect([a.label, b.label, a.status]).toEqual(['TR-0001', 'TR-0002', 'draft']);
    await call('bo_transfer_save', { id: a.id, from_outlet_id: A, to_outlet_id: B, remark: 'Changed', lines: [{ variant_id: 'v1', qty: 3 }, { variant_id: 'vflour', qty: 2500 }] });
    expect(await rows(`select remark, status from stock_transfers where id = $1`, [a.id])).toEqual([{ remark: 'Changed', status: 'draft' }]);
    expect((await lineIds(a.id)).map((l) => [l.variant_id, l.qty])).toEqual([['v1', 3], ['vflour', 2500]]);
    expect(await onHand(A)).toBe(20); // a draft moves nothing
    await send(a.id);
    expect(await fail('bo_transfer_save', { id: a.id, from_outlet_id: A, to_outlet_id: B, lines: [{ variant_id: 'v1', qty: 1 }] })).toContain('only a draft');
  });

  it('a retried create gives the same transfer, and a failed create does not use up a number', async () => {
    const req = randomUUID();
    const a = await draft({ request_id: req });
    const again = await draft({ request_id: req });
    expect(again).toMatchObject({ id: a.id, duplicate: true });
    expect(await fail('bo_transfer_save', { request_id: randomUUID(), from_outlet_id: A, to_outlet_id: B, lines: [{ variant_id: 'nope', qty: 1 }] })).toContain('unknown item');
    expect((await draft()).label).toBe('TR-0002');
  });

  it('are unique when many are created at once', async () => {
    const made = await Promise.all(Array.from({ length: 6 }, () => draft()));
    expect(made.map((m) => m.label).sort()).toEqual(['TR-0001', 'TR-0002', 'TR-0003', 'TR-0004', 'TR-0005', 'TR-0006']);
  });

  it('refuse the same outlet twice, a missing outlet, a duplicate or unknown item, a bad quantity and a payload that is not an object', async () => {
    const lines = [{ variant_id: 'v1', qty: 1 }];
    expect(await fail('bo_transfer_save', { request_id: 'r1', from_outlet_id: A, to_outlet_id: A, lines })).toContain('must be different');
    expect(await fail('bo_transfer_save', { request_id: 'r2', to_outlet_id: B, lines })).toContain('goods come from');
    expect(await fail('bo_transfer_save', { request_id: 'r3', from_outlet_id: A, lines })).toContain('goods go to');
    expect(await fail('bo_transfer_save', { request_id: 'r4', from_outlet_id: A, to_outlet_id: B, lines: [] })).toContain('at least one');
    expect(await fail('bo_transfer_save', { request_id: 'r5', from_outlet_id: A, to_outlet_id: B, lines: [{ variant_id: 'v1', qty: 1 }, { variant_id: 'v1', qty: 2 }] })).toContain('twice');
    expect(await fail('bo_transfer_save', { request_id: 'r6', from_outlet_id: A, to_outlet_id: B, lines: [{ variant_id: 'v1', qty: 0 }] })).toContain('bad payload');
    expect(await fail('bo_transfer_save', { request_id: 'r7', from_outlet_id: A, to_outlet_id: B, lines: [{ variant_id: 'v1', qty: 1.5 }] })).toContain('bad payload');
    expect(await fail('bo_transfer_save', { request_id: 'r8', from_outlet_id: A, to_outlet_id: B, lines: [{ variant_id: 'v1', qty: 1, kind: 'ingredient' }] })).toContain('finished goods');
    expect(await fail('bo_transfer_save', [1])).toContain('bad payload');
  });

  it('refuse an outlet of another shop, an unknown one, and a switched-off one', async () => {
    const other = await addShop(db, 'Other');
    const [alien] = await rows<{ id: string }>(`select id from outlets where shop_id = $1`, [other]);
    const lines = [{ variant_id: 'v1', qty: 1 }];
    expect(await fail('bo_transfer_save', { request_id: 'x1', from_outlet_id: A, to_outlet_id: alien!.id, lines })).toContain('unknown outlet');
    expect(await fail('bo_transfer_save', { request_id: 'x2', from_outlet_id: randomUUID(), to_outlet_id: B, lines })).toContain('unknown outlet');
    expect(await fail('bo_transfer_save', { request_id: 'x3', from_outlet_id: 'not-a-uuid', to_outlet_id: B, lines })).toContain('unknown outlet');
    const t = await draft();
    await as(db, owner, (tx) => tx.query(`select bo_set_outlet_active($1, false)`, [B]));
    expect(await fail('bo_transfer_save', { request_id: 'x4', from_outlet_id: A, to_outlet_id: B, lines })).toContain('switched off');
    // A draft written before B was switched off cannot be sent to it either.
    expect(await fail('bo_transfer_send', { id: t.id, request_id: 'x5' })).toContain('switched off');
    expect(await onHand(A)).toBe(20);
  });
});

describe('the shop total through every state', () => {
  it('draft, sent, received: on-hand plus in-transit never changes, and the stock sits where it should', async () => {
    const t = await draft();
    expect([await onHand(A), await onHand(B), await inTransit(), await whole()]).toEqual([20, 5, 0, 25]);
    await send(t.id);
    expect([await onHand(A), await onHand(B), await inTransit(), await whole()]).toEqual([12, 5, 8, 25]);
    // the in-transit view says where the goods are going
    expect(await rows(`select from_outlet_id, to_outlet_id, qty from stock_in_transit where variant_id = 'v1'`)).toEqual([{ from_outlet_id: A, to_outlet_id: B, qty: 8 }]);
    // stock_levels (the shop on-hand) drops while the goods travel; the in-transit view makes it whole
    expect((await one<{ on_hand: number }>(`select on_hand from stock_levels where variant_id = 'v1'`)).on_hand + (await inTransit())).toBe(25);
    await receive(t.id, null);
    expect([await onHand(A), await onHand(B), await inTransit(), await whole()]).toEqual([12, 13, 0, 25]);
  });

  it('sent then cancelled returns to the source; the total is whole at every step', async () => {
    const t = await sent();
    expect(await whole()).toBe(25);
    const r = await cancel(t.id);
    expect(r).toMatchObject({ transferStatus: 'cancelled', goodsReturned: true });
    expect([await onHand(A), await onHand(B), await inTransit(), await whole()]).toEqual([20, 5, 0, 25]);
    expect(await rows(`select type, qty, outlet_id from stock_movements where ref_id = $1 order by type`, [t.id])).toEqual([
      { type: 'transfer_out', qty: -8, outlet_id: A },
      { type: 'transfer_return', qty: 8, outlet_id: A },
    ]);
  });

  it('a short receipt writes the shortage off with its own movement type; the whole stock drops by exactly that', async () => {
    const t = await sent();
    const r = await receive(t.id, [6]);
    expect(r).toMatchObject({ transferStatus: 'received', shortLines: 1 });
    expect([await onHand(A), await onHand(B), await inTransit(), await whole()]).toEqual([12, 11, 0, 23]);
    expect(await rows(`select type, qty, outlet_id, unit_cost_sen from stock_movements where ref_id = $1 order by type`, [t.id])).toEqual([
      { type: 'transfer_in', qty: 8, outlet_id: B, unit_cost_sen: 200 },
      { type: 'transfer_loss', qty: -2, outlet_id: B, unit_cost_sen: 200 },
      { type: 'transfer_out', qty: -8, outlet_id: A, unit_cost_sen: 200 },
    ]);
    expect(await one(`select status, loss_sen from stock_transfers where id = $1`, [t.id])).toEqual({ status: 'received', loss_sen: 400 });
    expect(await one(`select qty, qty_received, qty_short from stock_transfer_lines where transfer_id = $1`, [t.id])).toEqual({ qty: 8, qty_received: 6, qty_short: 2 });
  });

  it('nothing arriving at all writes the whole line off', async () => {
    const t = await sent();
    await receive(t.id, [0]);
    expect([await onHand(A), await onHand(B), await whole()]).toEqual([12, 5, 17]);
    expect((await one<{ loss_sen: number }>(`select loss_sen from stock_transfers where id = $1`, [t.id])).loss_sen).toBe(1600);
  });

  it('weighed variants move in grams and the shortage is valued once, rounded half up', async () => {
    const t = await draft({ lines: [{ variant_id: 'vflour', qty: 2500 }, { variant_id: 'v1', qty: 1 }] });
    await send(t.id);
    expect(await onHand(A, 'vflour')).toBe(7500);
    expect(await whole('vflour')).toBe(10000);
    await receive(t.id, [2000, 1]);
    expect(await onHand(B, 'vflour')).toBe(2000);
    expect(await whole('vflour')).toBe(9500);
    // 500 g at RM12.50/kg = 625 sen
    expect((await one<{ loss_sen: number }>(`select loss_sen from stock_transfers where id = $1`, [t.id])).loss_sen).toBe(625);
  });
});

describe('sending', () => {
  it('more than the source has on hand needs explicit confirmation, and is recorded', async () => {
    const t = await draft({ lines: [{ variant_id: 'v1', qty: 25 }] });
    const msg = await fail('bo_transfer_send', { id: t.id, request_id: 'try-1' });
    expect(msg).toContain('more than on hand at');
    expect(msg).toContain('20 on hand, sending 25');
    expect(msg).toContain('Confirm to send anyway');
    expect(await onHand(A)).toBe(20);
    expect(await one(`select status from stock_transfers where id = $1`, [t.id])).toEqual({ status: 'draft' });
    const ok = await send(t.id, { confirm_insufficient: true });
    expect(ok).toMatchObject({ transferStatus: 'sent', overConfirmed: true });
    expect(await onHand(A)).toBe(-5);
    expect(await one(`select send_over_confirmed from stock_transfers where id = $1`, [t.id])).toEqual({ send_over_confirmed: true });
    expect(await one(`select over_qty from stock_transfer_lines where transfer_id = $1`, [t.id])).toEqual({ over_qty: 5 });
    const a = await rows<{ after: Json }>(`select after from audit_log where action = 'stock_transfer.send' and entity_id = $1`, [t.id]);
    expect(a[0]!.after).toMatchObject({ over_confirmed: true });
  });

  it('is judged on the source outlet\'s stock, not the shop\'s: the other outlet\'s stock does not help', async () => {
    const t = await draft({ from_outlet_id: B, to_outlet_id: A, lines: [{ variant_id: 'v1', qty: 6 }] }); // B holds 5, the shop 25
    expect(await fail('bo_transfer_send', { id: t.id, request_id: 'r' })).toContain('5 on hand, sending 6');
  });

  it('a switched-off item cannot be sent, and a sent transfer cannot be sent again', async () => {
    const t = await draft();
    await db.exec(`update variants set active = false where id = 'v1'`);
    expect(await fail('bo_transfer_send', { id: t.id, request_id: 'r' })).toContain('switched off');
    await db.exec(`update variants set active = true where id = 'v1'`);
    await send(t.id);
    expect(await fail('bo_transfer_send', { id: t.id, request_id: 'another' })).toContain('only a draft');
  });

  it('a retry with the same request id changes nothing more', async () => {
    const t = await draft();
    const req = randomUUID();
    const first = await call<Head>('bo_transfer_send', { id: t.id, request_id: req });
    const again = await call<Head>('bo_transfer_send', { id: t.id, request_id: req });
    expect([first.status, again.status]).toEqual(['ok', 'duplicate']);
    expect(await onHand(A)).toBe(12);
    expect(await rows(`select 1 from stock_movements where ref_id = $1`, [t.id])).toHaveLength(1);
  });

  it('two sends at once of the same stock cannot both pass without confirmation', async () => {
    const a = await draft({ lines: [{ variant_id: 'v1', qty: 15 }] });
    const b = await draft({ lines: [{ variant_id: 'v1', qty: 15 }] });
    const r = await Promise.allSettled([send(a.id), send(b.id)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await onHand(A)).toBe(5);
  });
});

describe('receiving', () => {
  it('more than was sent is refused; every item must be accounted for; items of other transfers are not accepted', async () => {
    const t = await sent({ lines: [{ variant_id: 'v1', qty: 8 }, { variant_id: 'vflour', qty: 1000 }] });
    const [l1, l2] = await lineIds(t.id);
    const body = (lines: Json[]) => ({ id: t.id, request_id: randomUUID(), lines });
    expect(await fail('bo_transfer_receive', body([{ line_id: l1!.id, qty: 9 }, { line_id: l2!.id, qty: 1000 }]))).toContain('more than was sent');
    expect(await fail('bo_transfer_receive', body([{ line_id: l1!.id, qty: 8 }]))).toContain('every item');
    expect(await fail('bo_transfer_receive', body([{ line_id: l1!.id, qty: 8 }, { line_id: l1!.id, qty: 8 }]))).toContain('listed twice');
    const other = await sent();
    const [foreign] = await lineIds(other.id);
    expect(await fail('bo_transfer_receive', body([{ line_id: l1!.id, qty: 8 }, { line_id: foreign!.id, qty: 8 }]))).toContain('not on this transfer');
    expect(await fail('bo_transfer_receive', body([{ line_id: l1!.id, qty: -1 }, { line_id: l2!.id, qty: 1 }]))).toContain('bad payload');
    expect(await fail('bo_transfer_receive', { id: t.id, request_id: 'r', lines: [] })).toContain('choose what arrived');
    expect(await onHand(B)).toBe(5);
    expect(await inTransit()).toBe(16);
  });

  it('a draft or cancelled transfer cannot be received, a received one cannot be received again', async () => {
    const d = await draft();
    const [dl] = await lineIds(d.id);
    expect(await fail('bo_transfer_receive', { id: d.id, request_id: 'r', lines: [{ line_id: dl!.id, qty: 8 }] })).toContain('send the transfer before');
    const t = await sent();
    await receive(t.id, null);
    expect(await fail('bo_transfer_receive', { id: t.id, request_id: randomUUID(), lines: [{ line_id: (await lineIds(t.id))[0]!.id, qty: 8 }] })).toContain('already received');
    const c = await sent();
    await cancel(c.id);
    expect(await fail('bo_transfer_receive', { id: c.id, request_id: 'r', lines: [{ line_id: (await lineIds(c.id))[0]!.id, qty: 8 }] })).toContain('cancelled transfer cannot be received');
  });

  it('two people receiving at once: one wins, the other is told it was already received, and the stock moves once', async () => {
    const t = await sent();
    const [l] = await lineIds(t.id);
    const go = (qty: number) => call<Head>('bo_transfer_receive', { id: t.id, request_id: randomUUID(), lines: [{ line_id: l!.id, qty }] });
    const r = await Promise.allSettled([go(8), go(5)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const lost = r.find((x) => x.status === 'rejected') as PromiseRejectedResult;
    expect(String(lost.reason)).toContain('already received');
    expect(await rows(`select qty from stock_movements where ref_id = $1 and type = 'transfer_in'`, [t.id])).toEqual([{ qty: 8 }]);
    expect(await inTransit()).toBe(0);
  });

  it('a retry with the same request id gives back the first result; the same id with other quantities is refused', async () => {
    const t = await sent();
    const [l] = await lineIds(t.id);
    const req = randomUUID();
    const body = (qty: number) => ({ id: t.id, request_id: req, note: 'box torn', lines: [{ line_id: l!.id, qty }] });
    const first = await call<Head>('bo_transfer_receive', body(6));
    const again = await call<Head>('bo_transfer_receive', body(6));
    expect([first.status, again.status]).toEqual(['ok', 'duplicate']);
    expect(await fail('bo_transfer_receive', body(7))).toContain('request id reused');
    expect(await onHand(B)).toBe(11);
    expect(await rows(`select 1 from stock_movements where ref_id = $1 and type = 'transfer_loss'`, [t.id])).toHaveLength(1);
    expect(await one(`select receive_note from stock_transfers where id = $1`, [t.id])).toEqual({ receive_note: 'box torn' });
  });

  it('refuses to receive at a switched-off outlet', async () => {
    const t = await sent();
    await as(db, owner, (tx) => tx.query(`select bo_set_outlet_active($1, false)`, [B]));
    expect(await fail('bo_transfer_receive', { id: t.id, request_id: 'r', lines: [{ line_id: (await lineIds(t.id))[0]!.id, qty: 8 }] })).toContain('switched off');
    expect(await inTransit()).toBe(8);
  });
});

describe('cancelling', () => {
  it('a draft is dropped with no stock moved; a received transfer cannot be cancelled; cancelling twice is told so', async () => {
    const d = await draft();
    expect(await cancel(d.id)).toMatchObject({ transferStatus: 'cancelled', goodsReturned: false });
    expect(await rows(`select 1 from stock_movements where ref_id = $1`, [d.id])).toHaveLength(0);
    expect(await fail('bo_transfer_cancel', { id: d.id, request_id: 'again' })).toContain('already cancelled');
    const r = await sent();
    await receive(r.id, null);
    expect(await fail('bo_transfer_cancel', { id: r.id, request_id: 'r' })).toContain('received transfer cannot be cancelled');
  });

  it('a retried cancel does not return the goods twice', async () => {
    const t = await sent();
    const req = randomUUID();
    await call('bo_transfer_cancel', { id: t.id, request_id: req });
    expect(await call<Head>('bo_transfer_cancel', { id: t.id, request_id: req })).toMatchObject({ status: 'duplicate' });
    expect(await onHand(A)).toBe(20);
  });

  it('keeps the document: transfers are never deleted and a final one never changes', async () => {
    const t = await sent();
    await receive(t.id, null);
    await expect(db.query(`delete from stock_transfers where id = $1`, [t.id])).rejects.toThrow(/never deleted/);
    await expect(db.query(`update stock_transfers set remark = 'x' where id = $1`, [t.id])).rejects.toThrow(/cannot change/);
    await expect(db.query(`update stock_transfer_lines set qty = 99 where transfer_id = $1`, [t.id])).rejects.toThrow(/only a draft|cannot be edited/);
    await expect(db.query(`update stock_transfers set status = 'draft' where id = $1`, [t.id])).rejects.toThrow();
  });
});

describe('audit', () => {
  it('writes a row for create, send, receive and cancel', async () => {
    const t = await draft();
    await send(t.id);
    await receive(t.id, [6]);
    const c = await sent();
    await cancel(c.id);
    const a = await rows<{ action: string; actor_label: string }>(`select action, actor_label from audit_log where action like 'stock_transfer.%' order by at, id`);
    expect(a.map((x) => x.action)).toEqual([
      'stock_transfer.create', 'stock_transfer.send', 'stock_transfer.receive',
      'stock_transfer.create', 'stock_transfer.send', 'stock_transfer.cancel',
    ]);
    expect(a[0]!.actor_label).toContain('@');
    expect((await rows<{ after: Json }>(`select after from audit_log where action = 'stock_transfer.receive'`))[0]!.after).toMatchObject({ transfer: 'TR-0001', short_lines: 1, loss_sen: 400 });
  });
});

describe('permission', () => {
  let limited: string;
  let stocker: string;
  beforeEach(async () => {
    await db.exec(`
      insert into shop_roles (id, shop_id, name, permissions, max_discount_pct) values
        ('nostock', '${DEFAULT_SHOP}', 'No stock', array['catalog', 'purchasing'], 0),
        ('stockonly', '${DEFAULT_SHOP}', 'Stock only', array['stock'], 0);`);
    limited = await addUser(db, 'manager');
    stocker = await addUser(db, 'manager');
    await db.query(`update shop_members set role_id = 'nostock' where user_id = $1`, [limited]);
    await db.query(`update shop_members set role_id = 'stockonly' where user_id = $1`, [stocker]);
  });

  it('every RPC refuses a manager without the stock permission, a tablet and an anonymous caller', async () => {
    const t = await sent();
    const [l] = await lineIds(t.id);
    const attempts: Array<[string, Json]> = [
      ['bo_transfer_save', { request_id: randomUUID(), from_outlet_id: A, to_outlet_id: B, lines: [{ variant_id: 'v1', qty: 1 }] }],
      ['bo_transfer_send', { id: t.id, request_id: randomUUID() }],
      ['bo_transfer_receive', { id: t.id, request_id: randomUUID(), lines: [{ line_id: l!.id, qty: 1 }] }],
      ['bo_transfer_cancel', { id: t.id, request_id: randomUUID() }],
    ];
    for (const [fn, body] of attempts) {
      expect(await fail(fn, body, limited), fn).toContain('no permission (stock)');
      expect(await fail(fn, body, t1), fn).toContain('rejected: not owner');
      await expect(as(db, null, (tx) => tx.query(`select ${fn}($1::jsonb)`, [JSON.stringify(body)])), fn).rejects.toThrow(/permission denied/);
    }
    expect(await inTransit()).toBe(8);
    expect(await onHand(B)).toBe(5);
  });

  it('a manager with only the stock permission can run the whole flow; the tables are readable only with it', async () => {
    const t = await draft({}, stocker);
    await send(t.id, {}, stocker);
    await receive(t.id, [7], {}, stocker);
    expect(await one(`select status from stock_transfers where id = $1`, [t.id])).toEqual({ status: 'received' });
    for (const tbl of ['stock_transfers', 'stock_transfer_lines']) {
      expect((await as(db, limited, (tx) => tx.query(`select * from ${tbl}`))).rows, tbl).toHaveLength(0);
      expect((await as(db, stocker, (tx) => tx.query(`select * from ${tbl}`))).rows.length, tbl).toBeGreaterThanOrEqual(1);
    }
    expect((await as(db, limited, (tx) => tx.query(`select * from stock_in_transit`))).rows).toHaveLength(0);
    await expect(as(db, stocker, (tx) => tx.query(`select * from transfer_counters`))).rejects.toThrow(/permission denied/);
  });

  it('nobody writes the tables directly', async () => {
    await expect(as(db, owner, (tx) => tx.query(`insert into stock_transfers (from_outlet_id, to_outlet_id, transfer_no) values ('${A}', '${B}', 99)`))).rejects.toThrow(/permission denied/);
    await expect(as(db, owner, (tx) => tx.query(`update stock_transfers set remark = 'x'`))).rejects.toThrow(/permission denied/);
    await expect(as(db, owner, (tx) => tx.query(`delete from stock_transfer_lines`))).rejects.toThrow(/permission denied/);
  });

  it('a tablet cannot push a transfer movement', async () => {
    const m = fx.movement('trx-1', { type: 'transfer_in', qty: 5, device_id: 'T1' });
    await expect(fx.push(db, t1, 'sync_push_stock', fx.stockAction([m]))).rejects.toThrow();
    expect(await rows(`select 1 from stock_movements where id = 'trx-1'`)).toHaveLength(0);
  });
});

describe('tenant isolation', () => {
  let other: string;
  let o2: string;
  let oA: string;
  let oB: string;
  beforeEach(async () => {
    other = await addShop(db, 'Other');
    o2 = await addUser(db, 'owner', undefined, other);
    oA = (await rows<{ id: string }>(`select id from outlets where shop_id = $1`, [other]))[0]!.id;
    oB = (await call<{ id: string }>('bo_save_outlet', { name: 'Their second', code: 'TWO' }, o2)).id;
    await db.exec(`insert into categories (shop_id, id, name) values ('${other}', 'oc', 'C'); insert into items (shop_id, id, name, category_id) values ('${other}', 'oi', 'I', 'oc');
                   insert into variants (shop_id, id, sku, item_id, category_id, name, price_sen, cost_sen) values ('${other}', 'ov', 'OV', 'oi', 'oc', 'V', 100, 50)`);
  });

  it('another shop\'s owner sees none of it and cannot act on it', async () => {
    const t = await sent();
    for (const tbl of ['stock_transfers', 'stock_transfer_lines', 'stock_in_transit']) {
      expect((await as(db, o2, (tx) => tx.query(`select * from ${tbl}`))).rows, tbl).toHaveLength(0);
    }
    const [l] = await lineIds(t.id);
    expect(await fail('bo_transfer_send', { id: t.id, request_id: 'r' }, o2)).toContain('unknown transfer');
    expect(await fail('bo_transfer_receive', { id: t.id, request_id: 'r', lines: [{ line_id: l!.id, qty: 1 }] }, o2)).toContain('unknown transfer');
    expect(await fail('bo_transfer_cancel', { id: t.id, request_id: 'r' }, o2)).toContain('unknown transfer');
    expect(await fail('bo_transfer_save', { id: t.id, from_outlet_id: oA, to_outlet_id: oB, lines: [{ variant_id: 'ov', qty: 1 }] }, o2)).toContain('unknown transfer');
    expect(await fail('bo_transfer_save', { request_id: 'r', from_outlet_id: oA, to_outlet_id: oB, lines: [{ variant_id: 'v1', qty: 1 }] }, o2)).toContain('unknown item');
    expect(await fail('bo_transfer_save', { request_id: 'r', from_outlet_id: A, to_outlet_id: oB, lines: [{ variant_id: 'ov', qty: 1 }] }, o2)).toContain('unknown outlet');
    expect(await inTransit()).toBe(8);
  });

  it('each shop numbers its own transfers, and a transfer is stamped with the caller\'s shop', async () => {
    await draft();
    const first = await call<Head>('bo_transfer_save', { request_id: 'r', from_outlet_id: oA, to_outlet_id: oB, lines: [{ variant_id: 'ov', qty: 1 }] }, o2);
    expect(first.label).toBe('TR-0001');
    expect(await one(`select shop_id from stock_transfers where id = $1`, [first.id])).toEqual({ shop_id: other });
    expect(await one(`select shop_id, last_no from transfer_counters where shop_id = $1`, [DEFAULT_SHOP])).toEqual({ shop_id: DEFAULT_SHOP, last_no: 1 });
  });

  it('a transfer cannot point at another shop\'s outlet or item, even by direct insert', async () => {
    const t = await draft();
    await expect(db.query(`insert into stock_transfers (shop_id, transfer_no, from_outlet_id, to_outlet_id) values ('${DEFAULT_SHOP}', 77, '${A}', '${oA}')`)).rejects.toThrow(/foreign key|violates/);
    await expect(db.query(`insert into stock_transfer_lines (shop_id, transfer_id, line_no, variant_id, qty) values ('${DEFAULT_SHOP}', '${t.id}', 9, 'ov', 1)`)).rejects.toThrow(/foreign key|violates|only a draft/);
  });
});

describe('a shop that lapsed is read-only', () => {
  it('refuses the RPCs', async () => {
    await db.query(`update shops set plan = 'starter', plan_status = 'canceled', trial_ends_at = null, current_period_end = now() - interval '30 days' where id = $1`, [DEFAULT_SHOP]);
    const code = await call('bo_transfer_save', { request_id: 'r', from_outlet_id: A, to_outlet_id: B, lines: [{ variant_id: 'v1', qty: 1 }] }).then(
      () => null,
      (e: Error & { code?: string }) => e.code,
    );
    expect(code).toBe('PT402');
  });
});

describe('reports stay neutral', () => {
  const kl = `(now() at time zone 'Asia/Kuala_Lumpur')::date`;
  type Snap = { stock: { wastage: Json[]; stockIns: Json[]; markdowns: Json[] }; summary: Json; detail: { stockMovements: Array<{ type: string }> } };
  const snap = async () => (await one<{ r: Snap }>(`select report_snapshot($1, ${kl}) as r`, [DEFAULT_SHOP])).r;
  const reports = async () =>
    as(db, owner, async (tx) => {
      const s = await tx.query<{ r: Json }>(`select bo_sales_summary(${kl} - 1, ${kl} + 1, null) as r`);
      const d = await tx.query<{ r: Json }>(`select bo_dashboard(${kl}, ${kl}, '00:00', '23:59', null) as r`);
      return JSON.stringify([s.rows[0]!.r, d.rows[0]!.r]);
    });

  async function ringSale() {
    await fx.push(db, t1, 'sync_push_shift', shiftAction(shift('sh1', { opened_at: ago(60_000) })));
    await fx.push(db, t1, 'sync_push_sale', saleAction('s1', { created_at: ago(30_000) }));
  }

  it('transfers move no sales, purchases or profit; only the written-off shortage shows, as wastage', async () => {
    await ringSale();
    await stock('v1', A, 10); // the sale took two off the shelf
    const before = await reports();
    const s0 = await snap();
    expect(s0.stock.wastage).toEqual([]);
    expect(Number((s0.summary as { salesSen: number }).salesSen)).toBeGreaterThan(0);

    const full = await sent();
    await receive(full.id, [8]);
    const short = await sent({ lines: [{ variant_id: 'v1', qty: 4 }] });
    await receive(short.id, [1]);
    const back = await sent();
    await cancel(back.id);

    expect(await reports()).toBe(before);
    const s1 = await snap();
    expect(s1.summary).toEqual(s0.summary);
    expect(s1.stock.stockIns).toEqual(s0.stock.stockIns);
    expect(s1.stock.markdowns).toEqual([]);
    expect(s1.stock.wastage).toHaveLength(1);
    expect(s1.stock.wastage[0]).toMatchObject({ qty: 3, costSen: 600 });
  });

  it('the day\'s stock movement list names the transfer movements by their own types', async () => {
    const t = await sent();
    await receive(t.id, [6]);
    const types = (await snap()).detail.stockMovements.map((m) => m.type);
    expect(types).toEqual(expect.arrayContaining(['transfer_in', 'transfer_loss', 'transfer_out']));
  });
});

describe('what a tablet pulls', () => {
  type Pull = { changes: Array<{ table: string; row: { type: string; qty: number; variant_id: string } }>; openingStock?: Array<{ variant_id: string; on_hand: number }> };
  const pull = (user: string) => as(db, user, async (tx) => (await tx.query<{ r: Pull }>(`select sync_pull(0, 500) as r`)).rows[0]!.r);

  it('the source tablet gets the transfer_out row, the destination tablet the arrival and the loss; neither gets the other outlet\'s rows', async () => {
    await as(db, owner, (tx) => tx.query(`select bo_move_device('T2', $1::uuid)`, [B]));
    const t = await sent();
    await receive(t.id, [6]);
    const mine = async (u: string) => (await pull(u)).changes.filter((c) => c.table === 'stock_movements').map((c) => [c.row.type, c.row.qty]);
    const src = await mine(t1);
    const dst = await mine(t2);
    expect(src).toContainEqual(['transfer_out', -8]);
    expect(src.some(([ty]) => ty === 'transfer_in' || ty === 'transfer_loss')).toBe(false);
    expect(dst).toContainEqual(['transfer_in', 8]);
    expect(dst).toContainEqual(['transfer_loss', -2]);
    expect(dst.some(([ty]) => ty === 'transfer_out')).toBe(false);
  });

  it('a cancelled transfer returns the goods on the source tablet too', async () => {
    const t = await sent();
    await cancel(t.id);
    const r = (await pull(t1)).changes.filter((c) => c.table === 'stock_movements').map((c) => [c.row.type, c.row.qty]);
    expect(r).toEqual(expect.arrayContaining([['transfer_out', -8], ['transfer_return', 8]]));
  });

  it('a tablet moved to the outlet is told an opening stock that does not count the transfers it also receives as rows', async () => {
    const t = await sent();
    await receive(t.id, [6]);
    await as(db, owner, (tx) => tx.query(`select bo_move_device('T2', $1::uuid)`, [B]));
    const r = await pull(t2);
    const opening = r.openingStock?.find((o) => o.variant_id === 'v1')?.on_hand ?? 0;
    const rowsSum = r.changes.filter((c) => c.table === 'stock_movements' && c.row.variant_id === 'v1').reduce((s, c) => s + c.row.qty, 0);
    expect(opening + rowsSum).toBe(await onHand(B)); // 5 (an adjustment, sent as a row) + 8 - 2
  });
});
