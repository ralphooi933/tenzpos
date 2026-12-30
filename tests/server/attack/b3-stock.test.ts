import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, as, DEFAULT_SHOP, sharedServer } from '../harness';
import * as fx from '../fixtures';
import { movement, refundAction, resetReceipts, saleAction, shift, type Json } from '../fixtures';
import { planMemberImport, changeCredit, type BoMember } from '../../../src/backoffice/services/members';
import type { BoDeps } from '../../../src/backoffice/deps';

/* Attack: stock, and the back office's member tools. Each test asserts the CORRECT behaviour. */
let db: PGlite;
let t1: string;
let owner: string;
let manager: string;
const server = sharedServer();
const push = (fn: string, p: Json) => fx.push(db, t1, fn, p);
const onHand = async () => (await fx.one<{ n: number }>(db, `select coalesce(sum(qty),0)::int n from stock_movements where variant_id = 'v1'`)).n;
const flags = async (id: string) => fx.count(db, `select 1 from owner_flags where record_id = $1`, [id]);

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ t1, owner } = await fx.seedPushServer(db));
  manager = await addUser(db, 'manager');
  await push('sync_push_shift', { action_id: randomUUID(), shift: shift() });
  await push('sync_push_stock', fx.stockAction([movement('in1', { type: 'baked_in', qty: 100, request_id: 'in1' })]));
});

const tryAs = (who: string, sql: string) =>
  as(db, who, async (tx) => (await tx.query(sql)).affectedRows ?? 0).then((n) => ({ n, err: '' }), (e: Error) => ({ n: 0, err: e.message }));

describe('the stock ledger', () => {
  describe('a manager whose role has reports but not stock', () => {
    beforeEach(async () => {
      await db.exec(`insert into shop_roles (id, name, permissions) values ('rep', 'Reports only', '{reports}')`);
      await as(db, owner, (tx) => tx.query(`select bo_set_member_role($1, $2, 'rep')`, [DEFAULT_SHOP, manager]));
      const r = await as(db, manager, async (tx) => (await tx.query<{ s: boolean }>(`select app.has_bo_permission('stock') s`)).rows[0]!.s);
      expect(r).toBe(false);
    });
    it('cannot add stock', async () => {
      await tryAs(manager, `insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id) values ('zz','BO','v1','adjustment',700,now(),'BO')`);
      expect(await onHand()).toBe(100);
    });
    it('cannot rewrite a stock movement', async () => {
      await tryAs(manager, `update stock_movements set qty = 1 where id = 'in1'`);
      expect(await onHand()).toBe(100);
    });
    it('cannot delete a stock movement', async () => {
      await tryAs(manager, `delete from stock_movements where id = 'in1'`);
      expect(await onHand()).toBe(100);
    });
  });
  it('nobody can rewrite or delete stock history through the API without a trace', async () => {
    const before = await fx.count(db, `select 1 from audit_log`);
    await tryAs(owner, `update stock_movements set qty = 5 where id = 'in1'`);
    await tryAs(owner, `delete from stock_movements where id = 'in1'`);
    const after = await fx.count(db, `select 1 from audit_log`);
    expect((await onHand()) === 100 || after > before).toBe(true);
  });
  it('a sale whose goods never leave stock is flagged', async () => {
    const p = saleAction('s1');
    p.movements = [];
    await push('sync_push_sale', p);
    expect(await onHand() === 98 || (await flags('s1')) > 0).toBe(true);
  });
  it('a refund of one loaf cannot put 500 loaves into stock unnoticed', async () => {
    await push('sync_push_sale', saleAction('s2'));
    const p = refundAction('r2', 's2', [['s2-l0', 1]]);
    (p.movements as Json[])[0]!.qty = 500;
    const ok = await push('sync_push_refund', p).then(() => true, () => false);
    expect(!ok || (await flags('r2')) + (await flags('s2')) > 0).toBe(true);
  });
  it('a stock delivery synced late does not put an old cost over a newer one', async () => {
    const at = (h: number) => new Date(Date.UTC(2026, 10, 21, h)).toISOString();
    await push('sync_push_stock', fx.stockAction([movement('n', { type: 'supplier_in', qty: 5, unit_cost_sen: 300, supplier_name: 'A', request_id: 'n', created_at: at(9) })]));
    await push('sync_push_stock', fx.stockAction([movement('o', { type: 'supplier_in', qty: 5, unit_cost_sen: 210, supplier_name: 'A', request_id: 'o', created_at: at(2) })]));
    expect((await fx.one<{ c: number }>(db, `select cost_sen c from variants where id = 'v1'`)).c).toBe(300);
  });
  it('a stock-take stays right when a tablet sends an earlier sale after it was posted', async () => {
    const call = <T>(fn: string, p: Json) => fx.push(db, owner, fn, p) as unknown as Promise<T>;
    const outlet = (await fx.one<{ id: string }>(db, `select id from outlets where is_default`)).id;
    // 100 on the server. An offline tablet sold 2 a minute ago, so 98 are on the shelf and 98 are counted.
    const t = await call<{ id: string }>('bo_stocktake_save', { request_id: randomUUID(), outlet_id: outlet });
    const doc = () => call<{ version: number; lines: Array<{ id: string; variantId: string }> }>('bo_stocktake_get', { id: t.id, reveal: true });
    const l = (await doc()).lines.find((x) => x.variantId === 'v1')!;
    await call('bo_stocktake_count', { id: t.id, lines: [{ line_id: l.id, counted_qty: 98 }] });
    await call('bo_stocktake_post', { id: t.id, request_id: randomUUID(), confirm: true, base_version: (await doc()).version });
    expect(await onHand()).toBe(98);
    const p = saleAction('late', { created_at: new Date(Date.now() - 60_000).toISOString() });
    await push('sync_push_sale', p);
    expect(await onHand() === 98 || (await flags('late')) > 0).toBe(true);
  });
  it('a replayed sale and a replayed stock-in move stock once; a device cannot send an adjustment', async () => {
    const p = saleAction('s3');
    await push('sync_push_sale', p);
    await push('sync_push_sale', p);
    expect(await onHand()).toBe(98);
    await expect(push('sync_push_stock', fx.stockAction([movement('bad', { type: 'adjustment', qty: 50 })]))).rejects.toThrow(/rejected/);
    await expect(push('sync_push_stock', fx.stockAction([movement('bad2', { type: 'disposal', qty: 50 })]))).rejects.toThrow(/rejected/);
  });
});

describe('back-office member tools', () => {
  const m: BoMember = {
    id: 'm1', phone: '+60123456789', name: 'Aisyah', email: 'a@b.co', birthday: '1990-05-31', notes: 'n', tierId: null, pointsBalance: 0,
    creditBalanceSen: 0, lifetimeSpendSen: 0, joinedOn: '2026-01-01', marketingConsent: true, active: false,
  };
  it('importing a file of phones and names keeps the email and birthday already on file', () => {
    const plan = planMemberImport('phone,name\r\n0123456789,Aisyah R\r\n', [m]);
    expect(plan.rows[0]!.input).toMatchObject({ email: 'a@b.co', birthday: '1990-05-31', notes: 'n', marketingConsent: true });
  });
  it('importing a file does not switch a switched-off member back on', () => {
    const plan = planMemberImport('phone,name\r\n0123456789,Aisyah R\r\n', [m]);
    expect(plan.rows[0]!.input!.active).toBe(false);
  });
  it('a top-up tried again after a lost answer is added once', async () => {
    await db.exec(`insert into members (id, phone, name) values ('m1', '+60123456789', 'Aisyah')`);
    let lost = true;
    const deps = {
      newId: () => randomUUID(),
      gw: {
        rpc: async (fn: string, a: { p: Json }) => {
          const r = await fx.push(db, owner, fn, a.p);
          if (lost) { lost = false; throw new Error('network'); }
          return r;
        },
      },
    } as unknown as BoDeps;
    // The same open form both times: the screen holds its id and sends it with the save.
    await changeCredit(deps, 'm1', 5000, 'topup', '', 'cash', 'form-1').catch(() => undefined);
    await expect(changeCredit(deps, 'm1', 5000, 'topup', '', 'cash', 'form-1')).rejects.toThrow('already saved'); // the owner taps "Apply credit" again
    expect((await fx.one<{ c: number }>(db, `select credit_balance_sen c from members where id = 'm1'`)).c).toBe(5000);
  });
});
