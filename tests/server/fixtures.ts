import { randomUUID } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';
import { createHash, createHmac } from 'node:crypto';
import { approvalAmount, makeApprovalProof } from '../../src/counter/sync/approval';
import { addUser, as, DEFAULT_SHOP } from './harness';

/*
 * Push payload builders and query helpers shared by the server push tests. Every builder returns
 * an internally consistent payload (totals add up), so a test changes only what it is about.
 */

export type Json = Record<string, unknown>;

/** The approval key the tests give a staff member (the server holds it in staff_approval_keys). */
export const testKey = (staffId: string): Buffer => createHash('sha256').update(`test-approval-key:${staffId}`).digest();

/** Gives staff members their test approval keys on the server. */
export async function enrollKeys(db: PGlite, ...ids: string[]): Promise<void> {
  for (const id of ids) {
    await db.query(
      `insert into staff_approval_keys (shop_id, staff_id, key) values ($1, $2, decode($3, 'hex')) on conflict (shop_id, staff_id) do update set key = excluded.key`,
      [DEFAULT_SHOP, id, testKey(id).toString('hex')],
    );
  }
}

/** Adds the approval proof of `approver` for this action (kind, amount and action id are bound into it). */
export function approve(p: Json, kind: string, approver: string, ts: number = Date.now(), scope: { shopId: string; deviceId: string } = { shopId: DEFAULT_SHOP, deviceId: 'T1' }): Json {
  const proof = makeApprovalProof(testKey(approver), kind, scope, p.action_id as string, approvalAmount(kind, p), approver, ts);
  return { ...p, approval_proof: { device_id: 'T1', approver_id: proof.approverId, ts: proof.ts, mac: proof.mac } };
}

export const T0 = '2026-11-21T03:00:00.000Z';

let receipt = 0;
/** Restarts the receipt numbers handed out by saleAction (call in beforeEach). */
export function resetReceipts(): void {
  receipt = 0;
}

/** bo_delete_history's payload with the owner's PIN proof (the test approval key of its staff_id). */
export function purgeProof<T extends Json>(p: T): T & { proof: string } {
  const staff = p.staff_id as string;
  const proof = createHmac('sha256', testKey(staff)).update(`tzpurge|${p.request_id as string}|${p.before_date as string}|${staff}`).digest('hex');
  return { ...p, proof };
}

/** A hosted server makes a tablet only of a login pairing made: mark a hand-made test login as one. */
export async function markPaired(db: PGlite, userId: string, shop = DEFAULT_SHOP): Promise<void> {
  await db.query(
    `insert into app.device_pairings (shop_id, device_id, kind, created_by, user_id, used_at) values ($1, 'TEST', 'device', $2, $2, now())`,
    [shop, userId],
  );
}

export async function push(db: PGlite, user: string, fn: string, p: Json): Promise<Json> {
  return as(db, user, async (tx) => {
    const r = await tx.query<{ r: Json }>(`select ${fn}($1::jsonb) as r`, [JSON.stringify(p)]);
    return r.rows[0]!.r;
  });
}

export async function count(db: PGlite, sql: string, params: unknown[] = []): Promise<number> {
  const r = await db.query<{ n: number }>(`select count(*)::int as n from (${sql}) q`, params);
  return r.rows[0]!.n;
}

export async function one<T>(db: PGlite, sql: string, params: unknown[] = []): Promise<T> {
  return (await db.query<T>(sql, params)).rows[0]!;
}

export const shift = (id = 'sh1', over: Json = {}): Json => ({
  id,
  device_id: 'T1',
  opened_at: '2026-11-21T01:00:00.000Z',
  opened_by: 'stf1',
  opening_float_sen: 10000,
  closed_at: null,
  closed_by: null,
  counted_cash_sen: null,
  expected_cash_sen: null,
  edited_by: null,
  ...over,
});

export const movement = (id: string, over: Json = {}): Json => ({
  id,
  device_id: 'T1',
  variant_id: 'v1',
  type: 'sale',
  qty: -1,
  unit_cost_sen: 200,
  created_at: T0,
  request_id: null,
  staff_id: 'stf1',
  ref_id: null,
  supplier_name: null,
  reason: null,
  ...over,
});

export const line = (saleId: string, i: number, over: Json = {}): Json => ({
  id: `${saleId}-l${i}`,
  device_id: 'T1',
  sale_id: saleId,
  line_index: i,
  item_name: 'Loaf',
  variant_name: 'Whole',
  manual_discount_reason: null,
  line_id: `ln${i}`,
  variant_id: 'v1',
  qty: 1,
  unit_price_sen: 450,
  unit_cost_sen: 200,
  gross_sen: 450,
  promotion_id: null,
  promotion_discount_sen: 0,
  manual_discount_sen: 0,
  cart_discount_sen: 0,
  net_sen: 450,
  sst_rate_bp: 0,
  sst_sen: 0,
  ...over,
});

/** A cash sale of two RM4.50 loaves: RM9.00, RM10.00 tendered, RM1.00 change. */
export function saleAction(id: string, over: Json = {}): Json {
  receipt += 1;
  return {
    action_id: randomUUID(),
    sale: {
      id,
      device_id: 'T1',
      request_id: `req-${id}`,
      receipt_no: `T1-${String(receipt).padStart(6, '0')}`,
      shift_id: 'sh1',
      staff_id: 'stf1',
      created_at: T0,
      source: 'counter',
      preorder_id: null,
      payment_method: 'cash',
      tendered_sen: 1000,
      change_sen: 100,
      subtotal_sen: 900,
      promotion_discount_sen: 0,
      voucher_discount_sen: 0,
      manual_discount_sen: 0,
      sst_sen: 0,
      total_before_rounding_sen: 900,
      rounding_adjustment_sen: 0,
      total_sen: 900,
      voucher_code: null,
      voucher_status: 'none',
      applied_promotion_ids: [],
      cart_promotion_id: null,
      manual_discount_reasons: [],
      status: 'completed',
      ...over,
    },
    lines: [line(id, 0), line(id, 1)],
    movements: [movement(`${id}-m0`, { ref_id: id }), movement(`${id}-m1`, { ref_id: id })],
  };
}

/** A cash refund of RM4.50 per unit of the fixture's sale lines (restocked). */
export function refundAction(id: string, saleId: string, lines: Array<[string, number]>, over: Json = {}): Json {
  const tbr = lines.reduce((a, [, qty]) => a + 450 * qty, 0);
  const a = refundBody(id, saleId, lines, over, tbr);
  const by = (a.refund as Json).approved_by;
  return typeof by === 'string' ? approve(a, 'refund', by) : a;
}

function refundBody(id: string, saleId: string, lines: Array<[string, number]>, over: Json, tbr: number): Json {
  return {
    action_id: randomUUID(),
    refund: {
      id,
      device_id: 'T1',
      request_id: `req-${id}`,
      sale_id: saleId,
      shift_id: 'sh1',
      staff_id: 'stf1',
      approved_by: 'own1',
      reason: 'stale',
      method: 'cash',
      is_void: false,
      total_before_rounding_sen: tbr,
      rounding_adjustment_sen: 0,
      total_sen: tbr,
      created_at: T0,
      ...over,
    },
    refund_lines: lines.map(([saleLineId, qty]) => ({
      device_id: 'T1',
      sale_line_id: saleLineId,
      qty,
      net_sen: 450 * qty,
      sst_sen: 0,
      cost_sen: 200 * qty,
      restock: true,
    })),
    movements: lines.map(([saleLineId, qty], i) =>
      movement(`${id}-m${i}`, { type: 'refund_return', qty, ref_id: id, reason: saleLineId }),
    ),
  };
}

export const stockAction = (movements: Json[]): Json => ({ action_id: randomUUID(), movements });

export const cashAction = (id: string, over: Json = {}): Json => ({
  action_id: randomUUID(),
  movement: {
    id, device_id: 'T1', request_id: `req-${id}`, shift_id: 'sh1', kind: 'cash_out',
    sen: 500, reason: 'milk', staff_id: 'stf1', created_at: T0, ...over,
  },
});

export const shiftAction = (s: Json, baseVersion?: number | null): Json =>
  baseVersion === undefined ? { action_id: randomUUID(), shift: s } : { action_id: randomUUID(), shift: s, base_version: baseVersion };

export const preorder = (over: Json = {}): Json => ({
  id: 'po1',
  device_id: 'T1',
  customer_name: 'Aisyah',
  phone: '0123',
  pickup_at: '2026-11-22T02:00:00.000Z',
  notes: '',
  status: 'open',
  lines: [{ variant_id: 'v1', qty: 2, item_name: 'Loaf', variant_name: 'Whole' }],
  sale_id: 'ps1',
  version: 1,
  created_at: T0,
  updated_at: T0,
  staff_id: 'stf1',
  ...over,
});

export const preorderAction = (p: Json, movements: Json[] = []): Json => ({ action_id: randomUUID(), preorder: p, movements });

/** The users and catalog every push test starts from (shift sh1 is opened by the caller). */
export async function seedPushServer(db: PGlite): Promise<{ owner: string; t1: string; t2: string }> {
  const owner = await addUser(db, 'owner');
  const t1 = await addUser(db, 'device', 'T1');
  const t2 = await addUser(db, 'device', 'T2');
  await db.exec(`
    insert into categories (id, name) values ('c1', 'Bread');
    insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1');
    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen)
      values ('v1', 'LOAF-1', 'i1', 'c1', 'Whole', 450, 200);
    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, is_clearance, clearance_of_variant_id)
      values ('v1c', 'LOAF-1-C', 'i1', 'c1', 'Whole (clearance)', 200, 200, true, 'v1');
    insert into staff (id, name, role, pin) values ('own1', 'Owner', 'owner', '{}'), ('stf1', 'Staff', 'staff', '{}');
    -- stf1 holds the Manager role, so the tests written before roles keep their meaning; the permission tests use their own staff.
    update staff set role_id = (select r.id from shop_roles r where r.shop_id = staff.shop_id and r.preset = 'manager') where id = 'stf1';
  `);
  await enrollKeys(db, 'own1', 'stf1');
  return { owner, t1, t2 };
}
