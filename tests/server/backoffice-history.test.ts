import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, as, sharedServer } from './harness';
import { count, one, preorder as preorderPayload, preorderAction, push, refundAction, saleAction, seedPushServer, shift, shiftAction, type Json, purgeProof } from './fixtures';
import { resetFixtureSeq, seedRefund, seedSale } from '../backoffice/reportFixtures';

/*
 * History deletion must not damage what it should keep. The cutoff used here is
 * 2026-11-20 00:00 MYT (2026-11-19T16:00Z). "Old" means before it, "new" on or after it.
 */

const BEFORE = '2026-11-20';
const CONFIRM = `DELETE HISTORY BEFORE ${BEFORE}`;
const OLD = '2026-11-18T03:00:00.000Z';
const NEW = '2026-11-21T03:00:00.000Z';

describe('bo_delete_history', () => {
  let db: PGlite;
  let owner: string;
  let t1: string;
  const server = sharedServer({ supabaseDefaults: true });

  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    ({ owner, t1 } = await seedPushServer(db));
    await db.exec(`
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen)
        values ('v2', 'LOAF-2', 'i1', 'c1', 'Half', 250, 100);
      insert into device_status (device_id, reported_at, pending_actions, problems)
        values ('T1', now(), 0, 0), ('T2', now(), 0, 0);
    `);
    await fixture();
  });

  const shiftRow = (id: string, openedAt: string, closedAt: string | null) =>
    db.query(
      `insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen)
       values ($1, 'T1', $2, 'stf1', 10000, $3, $4, $5)`,
      [id, openedAt, closedAt, closedAt ? 'stf1' : null, closedAt ? 10000 : null],
    );
  const cash = (id: string, shiftId: string) =>
    db.query(
      `insert into cash_movements (id, device_id, shift_id, kind, sen, reason, staff_id, created_at)
       values ($1, 'T1', $2, 'cash_out', 100, 'milk', 'stf1', $3)`,
      [id, shiftId, OLD],
    );
  const move = (id: string, variant: string, type: string, qty: number, at: string) =>
    db.query(
      `insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id)
       values ($1, 'T1', $2, $3, $4, $5, 'stf1')`,
      [id, variant, type, qty, at],
    );
  const preorder = (id: string, status: string, saleId: string) =>
    db.query(
      `insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id)
       values ($1, 'T1', 'A', '0', $2, $3, '[{"variant_id":"v1","qty":1,"item_name":"Loaf","variant_name":"Whole"}]', $4, 1, $2, $2, 'stf1')`,
      [id, OLD, status, saleId],
    );

  async function fixture(): Promise<void> {
    await shiftRow('shOld', '2026-11-18T01:00:00Z', '2026-11-18T11:00:00Z');
    await shiftRow('shRef', '2026-11-19T01:00:00Z', '2026-11-19T11:00:00Z');
    await shiftRow('shOpen', '2026-11-21T01:00:00Z', null);
    await cash('cmOld', 'shOld');
    await cash('cmOpen', 'shOpen');

    // Two old sales; one refunded (before the cutoff, so it goes with its sale).
    await seedSale(db, { id: 'sOld1', at: OLD, shiftId: 'shOld', lines: [{}, { variantId: 'v2' }] });
    await seedSale(db, { id: 'sOld2', at: OLD, shiftId: 'shOld' });
    await seedRefund(db, { id: 'rOld', saleId: 'sOld2', at: '2026-11-18T05:00:00Z', lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
    // An old sale refunded after the cutoff: it stays whole, and so does the shift it was made in.
    await seedSale(db, { id: 'sRefLater', at: '2026-11-19T03:00:00Z', shiftId: 'shRef', lines: [{}, { variantId: 'v2' }] });
    await seedRefund(db, { id: 'rLate', saleId: 'sRefLater', at: NEW, lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
    // A new sale in the open shift.
    await seedSale(db, { id: 'sNew', at: NEW, shiftId: 'shOpen' });
    // Pre-orders: an open one (its payment sale is old and must stay), a collected one and a cancelled one.
    await seedSale(db, { id: 'sPreOpen', at: '2026-11-17T03:00:00Z', source: 'preorder' });
    await seedSale(db, { id: 'sPreColl', at: '2026-11-17T03:00:00Z', source: 'preorder' });
    await seedSale(db, { id: 'sPreCanc', at: '2026-11-17T03:00:00Z', source: 'preorder' });
    await preorder('poOpen', 'open', 'sPreOpen');
    await preorder('poReady', 'ready', 'sPreOpen2');
    await seedSale(db, { id: 'sPreOpen2', at: '2026-11-17T04:00:00Z', source: 'preorder' });
    await preorder('poColl', 'collected', 'sPreColl');
    await preorder('poCanc', 'cancelled', 'sPreCanc');

    // Stock: v1 has old movements summing to +17 and a new one; v2 sums to 0 (no carry-forward needed).
    await move('m1', 'v1', 'supplier_in', 20, '2026-11-10T01:00:00Z');
    await move('m2', 'v1', 'sale', -2, OLD);
    await move('m3', 'v1', 'adjustment', -1, '2026-11-19T01:00:00Z');
    await move('m4', 'v1', 'sale', -1, NEW);
    await move('m5', 'v2', 'supplier_in', 5, OLD);
    await move('m6', 'v2', 'disposal', -5, OLD);
    await move('m7', 'v1c', 'supplier_in', 4, OLD);
  }

  const purge = (over: Json = {}, user: string | null = owner): Promise<Json> =>
    as(db, user, async (tx) =>
      (await tx.query<{ r: Json }>(`select bo_delete_history($1::jsonb) as r`, [
        JSON.stringify(purgeProof({ request_id: 'req-1', before_date: BEFORE, confirm: CONFIRM, staff_id: 'own1', ...over })),
      ])).rows[0]!.r,
    );
  const ids = async (table: string): Promise<string[]> =>
    (await db.query<{ id: string }>(`select id from ${table} order by id`)).rows.map((r) => r.id);
  const onHand = async (): Promise<Record<string, number>> =>
    Object.fromEntries(
      (await db.query<{ variant_id: string; on_hand: number }>(`select variant_id, on_hand from stock_levels order by variant_id`)).rows.map(
        (r) => [r.variant_id, r.on_hand],
      ),
    );
  const snapshot = async () => ({
    sales: await ids('sales'), refunds: await ids('refunds'), movements: await ids('stock_movements'),
    shifts: await ids('shifts'), preorders: await ids('preorders'), history: await ids('history_purges'),
    lines: await count(db, `select 1 from sale_lines`),
  });

  describe('a purge', () => {
    it('deletes old sales with their lines, refunds and refund lines, and keeps the rest', async () => {
      const before = await onHand();
      const r = await purge();
      expect(r.status).toBe('ok');
      // Gone: sOld1, sOld2 (and rOld), the collected and cancelled pre-orders' sales.
      // Kept: the sale refunded after the cutoff, the new sale, the open pre-orders' sales.
      expect(await ids('sales')).toEqual(['sNew', 'sPreOpen', 'sPreOpen2', 'sRefLater']);
      expect(await ids('refunds')).toEqual(['rLate']);
      expect(await count(db, `select 1 from refund_lines where refund_id = 'rOld'`)).toBe(0);
      expect(await count(db, `select 1 from refund_lines where refund_id = 'rLate'`)).toBe(1);
      expect(await count(db, `select 1 from sale_lines where sale_id = 'sRefLater'`)).toBe(2);
      expect(await count(db, `select 1 from sale_lines where sale_id in ('sOld1', 'sOld2', 'sPreColl', 'sPreCanc')`)).toBe(0);
      expect(await count(db, `select 1 from sale_lines where sale_id in ('sNew', 'sPreOpen', 'sPreOpen2')`)).toBe(3);
      expect(r.counts).toMatchObject({ sales: 4, refunds: 1, refund_lines: 1, preorders: 2 });
      expect(await onHand()).toEqual(before);
    });

    it('keeps open pre-orders and deletes finished ones, logging the delete for the tablets', async () => {
      await db.exec(`delete from change_log`);
      await purge();
      expect(await ids('preorders')).toEqual(['poOpen', 'poReady']);
      for (const id of ['poColl', 'poCanc']) {
        expect(await count(db, `select 1 from change_log where table_name = 'preorders' and row_id = '${id}' and op = 'delete'`)).toBe(1);
      }
    });

    it('keeps on-hand stock identical through one carry-forward adjustment per non-zero variant', async () => {
      const before = await onHand();
      expect(before).toEqual({ v1: 16, v1c: 4, v2: 0 });
      await purge();
      expect(await onHand()).toEqual(before);
      const adj = (await db.query<{ id: string; variant_id: string; qty: number; device_id: string; staff_id: string; reason: string; request_id: string; created_at: string }>(
        `select id, variant_id, qty, device_id, staff_id, reason, request_id, created_at from stock_movements where type = 'adjustment' order by variant_id`,
      )).rows;
      expect(adj).toHaveLength(2);
      expect(adj[0]).toMatchObject({
        variant_id: 'v1', qty: 17, device_id: 'BO', staff_id: 'own1', request_id: 'purge:req-1:v1',
        reason: `Balance carried forward after history deletion before ${BEFORE}`,
      });
      expect(new Date(adj[0]!.created_at).toISOString()).toBe('2026-11-19T16:00:00.000Z');
      expect(adj[1]).toMatchObject({ variant_id: 'v1c', qty: 4 });
      // Kept: the new sale's movement. Deleted: every older one.
      expect((await ids('stock_movements')).sort()).toEqual(['m4', 'purge:req-1:v1', 'purge:req-1:v1c']);
    });

    it('keeps items, settings, sync actions and flags; the open shift stays; old shifts go unless a kept sale uses them', async () => {
      await db.exec(`insert into settings (id) values ('settings')`);
      await db.exec(`insert into owner_flags (kind, device_id, record_id) values ('auto_closed_shift', 'T1', 'x')`);
      await db.exec(`insert into sync_actions (action_id, device_id, kind, payload_hash, result)
                     values (gen_random_uuid(), 'T1', 'sync_push_sale', 'h', '{"status":"ok"}')`);
      const catalog = await count(db, `select 1 from items`) + (await count(db, `select 1 from variants`));
      const r = await purge();
      expect(await ids('shifts')).toEqual(['shOpen', 'shRef']);
      expect(await ids('cash_movements')).toEqual(['cmOpen']);
      expect(r.counts).toMatchObject({ shifts: 1, cash_movements: 1 });
      expect(await count(db, `select 1 from settings`)).toBe(1);
      expect(await count(db, `select 1 from owner_flags`)).toBe(1);
      expect(await count(db, `select 1 from sync_actions`)).toBe(1);
      expect(await count(db, `select 1 from items`) + (await count(db, `select 1 from variants`))).toBe(catalog);
      expect(await count(db, `select 1 from staff`)).toBe(2);
    });

    it('records the purge in history_purges and the change log', async () => {
      await db.exec(`delete from change_log`);
      const r = await purge();
      const row = await one<{ id: string; before_date: string; counts: Json }>(db, `select id, before_date::text, counts from history_purges`);
      expect(row).toMatchObject({ id: 'req-1', before_date: BEFORE });
      expect(row.counts).toEqual(r.counts);
      expect(await count(db, `select 1 from change_log where table_name = 'history_purges' and row_id = 'req-1' and op = 'upsert'`)).toBe(1);
    });

    it('gives duplicate for a replay by request_id and deletes nothing more', async () => {
      await purge();
      await seedSale(db, { id: 'sLater', at: OLD, shiftId: 'shOpen' });
      expect(await purge()).toEqual({ status: 'duplicate' });
      expect(await ids('sales')).toContain('sLater');
    });

    it('a late replay of an old sync_push_sale returns duplicate and does not bring the sale back', async () => {
      await db.exec(`delete from refund_lines; delete from refunds; delete from sale_lines; delete from sales; delete from stock_movements;`);
      await db.exec(`delete from preorders; delete from cash_movements; delete from shifts;`);
      await push(db, t1, 'sync_push_shift', shiftAction(shift('sh1')));
      const sale = saleAction('lateS', { created_at: OLD });
      expect((await push(db, t1, 'sync_push_sale', sale)).status).toBe('ok');
      expect(await ids('sales')).toEqual(['lateS']);
      await purge();
      expect(await ids('sales')).toEqual([]);
      expect(await push(db, t1, 'sync_push_sale', sale)).toMatchObject({ status: 'duplicate' });
      expect(await ids('sales')).toEqual([]);
    });

    it('passes with no devices at all', async () => {
      await db.exec(`delete from app_users where role = 'device'`);
      expect((await purge()).status).toBe('ok');
    });

    it('ignores a revoked device that never reported', async () => {
      await db.exec(`delete from device_status`);
      await addUser(db, 'device', 'T3');
      await db.exec(`update app_users set revoked_at = now() where device_id in ('T1', 'T2', 'T3')`);
      expect((await purge()).status).toBe('ok');
    });
  });

  describe('rejections delete nothing', () => {
    const rejects = async (over: Json, reason: string, user: string | null = owner): Promise<void> => {
      const before = await snapshot();
      const stock = await onHand();
      await expect(purge(over, user)).rejects.toThrow(`rejected: ${reason}`);
      expect(await snapshot()).toEqual(before);
      expect(await onHand()).toEqual(stock);
    };

    it('wrong confirmation text', async () => {
      await rejects({ confirm: 'delete history before 2026-11-20' }, 'confirmation text');
      await rejects({ confirm: `${CONFIRM} ` }, 'confirmation text');
      await rejects({ confirm: 'DELETE HISTORY BEFORE 2026-11-19' }, 'confirmation text');
      await rejects({ confirm: undefined }, 'confirmation text');
    });

    it('a before_date of today, the future, or not a date', async () => {
      const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
      await rejects({ before_date: today, confirm: `DELETE HISTORY BEFORE ${today}` }, 'bad date');
      await rejects({ before_date: '2099-01-01', confirm: 'DELETE HISTORY BEFORE 2099-01-01' }, 'bad date');
      await rejects({ before_date: '2026-02-30', confirm: 'DELETE HISTORY BEFORE 2026-02-30' }, 'bad date');
      await rejects({ before_date: 'yesterday', confirm: 'DELETE HISTORY BEFORE yesterday' }, 'bad date');
      await rejects({ before_date: null }, 'bad date');
    });

    it('a staff id that is not an active owner', async () => {
      await rejects({ staff_id: 'stf1' }, 'approver not owner');
      await rejects({ staff_id: 'nobody' }, 'approver not owner');
      await db.exec(`insert into staff (id, name, role, pin, active) values ('own2', 'Old', 'owner', '{}', false)`);
      await rejects({ staff_id: 'own2' }, 'approver not owner');
    });

    it('a device user', async () => {
      await rejects({}, 'not owner', t1);
    });

    it('a device that never reported', async () => {
      await db.exec(`delete from device_status where device_id = 'T2'`);
      await rejects({}, 'device not synced');
    });

    it('a device with pending actions', async () => {
      await db.exec(`update device_status set pending_actions = 2 where device_id = 'T1'`);
      await rejects({}, 'device not synced');
    });

    it('a device with problems', async () => {
      await db.exec(`update device_status set problems = 1 where device_id = 'T1'`);
      await rejects({}, 'device not synced');
    });

    it('a report older than 15 minutes', async () => {
      await db.exec(`update device_status set reported_at = now() - interval '16 minutes' where device_id = 'T2'`);
      await rejects({}, 'device not synced');
    });

    it('a report 14 minutes old is fresh enough', async () => {
      await db.exec(`update device_status set reported_at = now() - interval '14 minutes' where device_id = 'T2'`);
      expect((await purge()).status).toBe('ok');
    });

    it('a missing request id', async () => {
      await rejects({ request_id: undefined }, 'bad payload');
    });
  });

  describe('an action that arrives for a purged sale', () => {
    const flags = () => db.query<{ kind: string; device_id: string; record_id: string; detail: Json }>(`select kind, device_id, record_id, detail from owner_flags order by id`).then((r) => r.rows);

    it('a refund is answered rejected: sale purged, and kept for the owner as a flag holding the payload', async () => {
      await purge();
      const refund = refundAction('rx', 'sOld1', [['sOld1-l0', 1]]);
      expect(await push(db, t1, 'sync_push_refund', refund)).toEqual({ status: 'rejected', reason: 'sale purged' });
      expect(await count(db, `select 1 from refunds where id = 'rx'`)).toBe(0);
      const f = await flags();
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ kind: 'refund_after_purge', device_id: 'T1', record_id: 'sOld1' });
      expect(f[0]!.detail).toMatchObject({ action: 'refund', payload: { refund: { id: 'rx', sale_id: 'sOld1' } } });
      // A replay of the same action is the same answer and no second flag.
      expect(await push(db, t1, 'sync_push_refund', refund)).toEqual({ status: 'rejected', reason: 'sale purged' });
      expect(await flags()).toHaveLength(1);
    });

    it('a pre-order for a purged sale is flagged and rejected too', async () => {
      await purge();
      const r = await push(db, t1, 'sync_push_preorder', preorderAction(preorderPayload({ id: 'poLate', sale_id: 'sOld1' })));
      expect(r).toEqual({ status: 'rejected', reason: 'sale purged' });
      expect(await count(db, `select 1 from preorders where id = 'poLate'`)).toBe(0);
      expect(await flags()).toMatchObject([{ kind: 'refund_after_purge', record_id: 'sOld1', detail: { action: 'preorder' } }]);
    });

    it('a refund of a sale that never existed is still just a rejection, with no flag', async () => {
      await purge();
      await expect(push(db, t1, 'sync_push_refund', refundAction('rn', 'nope', [['nope-l0', 1]]))).rejects.toThrow('rejected: sale missing');
      expect(await flags()).toHaveLength(0);
    });

    it('a refund of a kept sale is not answered as purged and raises no flag', async () => {
      await purge();
      const r = await push(db, t1, 'sync_push_refund', refundAction('rk', 'sRefLater', [['sRefLater-l1', 1]])).catch((e: Error) => ({ status: e.message }));
      expect(r).not.toMatchObject({ reason: 'sale purged' });
      // (The fixture's refund names no shift of the server and puts back another loaf, which is said.)
      expect((await flags()).map((f) => f.kind)).not.toContain('refund_after_purge');
    });
  });

  it('is not readable or writable by a device, and the owner can only read history_purges', async () => {
    await purge();
    expect(await as(db, owner, async (tx) => (await tx.query(`select * from history_purges`)).rows.length)).toBe(1);
    await expect(as(db, owner, (tx) => tx.query(`delete from history_purges`))).rejects.toThrow();
    expect(await as(db, t1, async (tx) => (await tx.query(`select * from history_purges`)).rows.length).catch(() => 0)).toBe(0);
  });

  it('is in the pull list: a tablet receives the purge row', async () => {
    await purge();
    const page = await as(db, t1, async (tx) => (await tx.query<{ r: { changes: Array<{ table: string; id: string; row: Json }> } }>(`select sync_pull(0, 1000) as r`)).rows[0]!.r);
    const c = page.changes.find((x) => x.table === 'history_purges');
    expect(c).toMatchObject({ id: 'req-1', row: { before_date: BEFORE } });
  });
});
