import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, as, sharedServer } from './harness';

type Json = Record<string, unknown>;
interface Change {
  seq: number;
  table: string;
  id: string;
  op: 'upsert' | 'delete';
  row: Json | null;
}
interface Page {
  changes: Change[];
  cursor: number;
  hasMore: boolean;
}

let db: PGlite;
let owner: string;
let t1: string;

const T0 = '2026-11-21T03:00:00.000Z';

async function rpc<T>(user: string, sql: string, params: unknown[] = []): Promise<T> {
  return as(db, user, async (tx) => (await tx.query<{ r: T }>(sql, params)).rows[0]!.r);
}

const pull = (after: number, limit?: number) =>
  limit === undefined
    ? rpc<Page>(t1, 'select sync_pull($1::bigint) as r', [after])
    : rpc<Page>(t1, 'select sync_pull($1::bigint, $2::int) as r', [after, limit]);

/** Pages until hasMore is false and returns the final state per table:id. */
async function pullAll(limit: number): Promise<Map<string, Change>> {
  const state = new Map<string, Change>();
  let cursor = 0;
  for (let i = 0; i < 50; i++) {
    const page = await pull(cursor, limit);
    for (const c of page.changes) state.set(`${c.table}:${c.id}`, c);
    cursor = page.cursor;
    if (!page.hasMore) return state;
  }
  throw new Error('did not finish paging');
}

const server1 = sharedServer();
beforeEach(async () => {
  db = server1();
  owner = await addUser(db, 'owner');
  t1 = await addUser(db, 'device', 'T1');
  await db.exec(`
    insert into categories (id, name) values ('c1', 'Bread');
    insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1');
    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen) values
      ('vA', 'A', 'i1', 'c1', 'A', 450, 200),
      ('vB', 'B', 'i1', 'c1', 'B', 500, 200),
      ('vC', 'C', 'i1', 'c1', 'C', 600, 200);
    insert into vouchers (id, code, kind, max_uses) values ('vo1', 'HELLO', '{"type":"amount","sen":100}', 5);
    update variants set price_sen = 460 where id = 'vA';
    update variants set price_sen = 470 where id = 'vA';
    delete from variants where id = 'vB';
  `);
});

describe('sync_pull', () => {
  it('returns each row once at its latest state, deletes included', async () => {
    const maxSeq = (await db.query<{ m: number }>('select max(seq)::int as m from change_log')).rows[0]!.m;
    const page = await pull(0);
    expect(page.hasMore).toBe(false);
    expect(page.cursor).toBe(maxSeq);
    const byKey = new Map(page.changes.map((c) => [`${c.table}:${c.id}`, c]));
    expect(page.changes.filter((c) => c.table === 'variants' && c.id === 'vA')).toHaveLength(1);
    expect(byKey.get('variants:vA')).toMatchObject({ op: 'upsert', row: { id: 'vA', price_sen: 470 } });
    expect(byKey.get('variants:vC')).toMatchObject({ op: 'upsert', row: { id: 'vC' } });
    expect(byKey.get('variants:vB')).toMatchObject({ op: 'delete', row: null });
    expect(byKey.get('vouchers:vo1')).toMatchObject({ op: 'upsert', row: { code: 'HELLO' } });
    const seqs = page.changes.map((c) => c.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });

  it('pages with p_limit 2 to the same final set', async () => {
    const whole = new Map((await pull(0)).changes.map((c) => [`${c.table}:${c.id}`, c]));
    const paged = await pullAll(2);
    expect([...paged.keys()].sort()).toEqual([...whole.keys()].sort());
    for (const [k, c] of whole) {
      expect(paged.get(k)).toMatchObject({ op: c.op, row: c.row });
    }
    expect((await pull(0, 2)).hasMore).toBe(true);
  });

  it('returns nothing, with the same cursor, when there are no new writes', async () => {
    const first = await pull(0);
    expect(await pull(first.cursor)).toMatchObject({ changes: [], cursor: first.cursor, hasMore: false });
  });

  it('includes staff pins and pre-orders created by the owner', async () => {
    const { cursor } = await pull(0);
    await db.exec(`insert into staff (id, name, role, pin) values ('s9', 'Sam', 'staff', '{"hash":"x"}')`);
    // By the server itself: nobody signed in writes this table directly.
    await db.query(
      `insert into preorders (id, device_id, customer_name, phone, pickup_at, notes, status, lines, sale_id, version, created_at, updated_at, staff_id)
       values ('po9', 'T1', 'Aisyah', '0123', $1, '', 'open', '[]'::jsonb, 'ps9', 1, $1, $1, 's9')`,
      [T0],
    );
    const page = await pull(cursor);
    const byKey = new Map(page.changes.map((c) => [`${c.table}:${c.id}`, c]));
    expect(byKey.get('staff:s9')?.row).toMatchObject({ pin: { hash: 'x' } });
    expect(byKey.get('preorders:po9')).toMatchObject({ op: 'upsert', row: { customer_name: 'Aisyah' } });
  });

  it('is only for devices', async () => {
    await expect(as(db, owner, (tx) => tx.query('select sync_pull(0)'))).rejects.toThrow('rejected: not a device');
  });

  it('caps the page at 1000 rows', async () => {
    await db.exec(`insert into categories (id, name) select 'cat' || g, 'x' from generate_series(1, 1100) g`);
    const page = await pull(0, 5000);
    // 1000 log rows are read; repeated writes to one row collapse to one change.
    const thousandth = (await db.query<{ seq: number }>('select seq::int as seq from change_log order by seq offset 999 limit 1')).rows[0]!.seq;
    expect(page.cursor).toBe(thousandth);
    expect(page.changes.length).toBeLessThanOrEqual(1000);
    expect(page.hasMore).toBe(true);
  });
});

describe('sync_bootstrap', () => {
  it('returns device id, latest seq, server time and receiptMaxSeq 0 before any sale', async () => {
    const latest = (await db.query<{ m: number }>('select max(seq)::int as m from change_log')).rows[0]!.m;
    const r = await rpc<Json>(t1, 'select sync_bootstrap() as r');
    expect(r).toMatchObject({ deviceId: 'T1', receiptMaxSeq: 0, latestSeq: latest });
    expect(Number.isNaN(Date.parse(r.serverTime as string))).toBe(false);
  });

  it('reports receiptMaxSeq 12 after a pushed sale T1-000012', async () => {
    await db.exec(`insert into staff (id, name, role, pin) values ('stf1', 'Staff', 'staff', '{}'); update staff set role_id = (select r.id from shop_roles r where r.shop_id = staff.shop_id and r.preset = 'manager') where role = 'staff'`);
    await rpc(t1, 'select sync_push_shift($1::jsonb) as r', [
      JSON.stringify({
        action_id: randomUUID(),
        shift: {
          id: 'sh1', device_id: 'T1', opened_at: '2026-11-21T01:00:00.000Z', opened_by: 'stf1',
          opening_float_sen: 0, closed_at: null, closed_by: null, counted_cash_sen: null,
          expected_cash_sen: null, edited_by: null,
        },
      }),
    ]);
    await rpc(t1, 'select sync_push_sale($1::jsonb) as r', [
      JSON.stringify({
        action_id: randomUUID(),
        sale: {
          id: 's1', device_id: 'T1', request_id: 'req-s1', receipt_no: 'T1-000012', shift_id: 'sh1',
          staff_id: 'stf1', created_at: T0, source: 'counter', preorder_id: null, payment_method: 'cash',
          // No lines, so every total is 0 (the server checks the arithmetic).
          tendered_sen: 0, change_sen: 0, subtotal_sen: 0, promotion_discount_sen: 0,
          voucher_discount_sen: 0, manual_discount_sen: 0, sst_sen: 0, total_before_rounding_sen: 0,
          rounding_adjustment_sen: 0, total_sen: 0, voucher_code: null, voucher_status: 'none',
          applied_promotion_ids: [], cart_promotion_id: null, manual_discount_reasons: [], status: 'completed',
        },
        lines: [],
        movements: [],
      }),
    ]);
    const r = await rpc<Json>(t1, 'select sync_bootstrap() as r');
    expect(r.receiptMaxSeq).toBe(12);
  });

  it('is rejected for the owner', async () => {
    await expect(as(db, owner, (tx) => tx.query('select sync_bootstrap()'))).rejects.toThrow(
      'rejected: not a device',
    );
  });
});
