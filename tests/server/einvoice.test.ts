import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, addUser, as, sharedServer } from './harness';
import * as fx from './fixtures';
import { line, refundAction, resetReceipts, saleAction, shift, type Json } from './fixtures';

/*
 * The e-invoice export's server side: consolidated and individual invoices, credit notes, the export log, personal data,
 * tenancy and permissions. (Amounts against the sales report: tests/backoffice/services/einvoice.test.ts.)
 */

let db: PGlite;
let owner: string;
let t1: string;
let t2: string;
const server = sharedServer();

const rpc = <T = any>(user: string, sql: string, params: unknown[] = []) =>
  as(db, user, async (tx) => (await tx.query<{ r: T }>(sql, params)).rows[0]!.r);
const preview = (user = owner, month = '2026-11-01') => rpc(user, `select bo_einvoice_preview($1::date) as r`, [month]);
const doExport = (again = false, user = owner, month = '2026-11-01') =>
  rpc(user, `select bo_einvoice_export($1::date, null, $2) as r`, [month, again]);
const saveBuyer = (p: Json, user = owner) => rpc(user, `select bo_einvoice_buyer_save($1::jsonb) as r`, [JSON.stringify(p)]);
const saveSettings = (p: Json, user = owner) => rpc(user, `select bo_einvoice_settings_save($1::jsonb) as r`, [JSON.stringify(p)]);
const push = (user: string, fn: string, p: Json) => fx.push(db, user, fn, p);
const sale = async (id: string, over: Json = {}, buyer?: Json) => {
  const a = saleAction(id, over);
  await push(t1, 'sync_push_sale', buyer ? { ...a, buyer: { ...buyer, device_id: 'T1' } } : a);
};

const SUPPLIER = {
  supplier_name: 'Roti Sdn Bhd', tin: 'C1111111111', reg_type: 'BRN', reg_no: '202001000001', msic_code: '10711',
  business_activity: 'Bakery', address1: '1 Jalan Satu', city: 'Ipoh', postcode: '30000', state_code: '08', phone: '+6055550000',
};
const BUYER = {
  name: 'Encik Secretname', tin: 'IG22222222222', id_type: 'NRIC', id_no: '881122334455', email: 'secret@buyer.example',
  phone: '+60177778888', address1: '99 Jalan Rahsia', city: 'Taiping', postcode: '34000', state_code: '08',
};
const SECRETS = ['Secretname', 'IG22222222222', '881122334455', 'secret@buyer.example', '60177778888', 'Jalan Rahsia', 'Taiping', '34000'];

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ owner, t1, t2 } = await fx.seedPushServer(db));
  await push(t1, 'sync_push_shift', { action_id: randomUUID(), shift: shift() });
  await saveSettings(SUPPLIER);
});

describe('documents', () => {
  it('makes one invoice per buyer and one consolidated invoice whose lines are runs of receipt numbers', async () => {
    for (const id of ['a', 'b', 'c']) await sale(id);
    await sale('d', {}, BUYER);
    await sale('e');
    const p = await preview();
    expect(p.problems).toEqual([]);
    expect(p.documents.map((d: any) => [d.kind, d.no, d.payableSen])).toEqual([
      ['consolidated', 'CONS-202611-MAIN', 3600],
      ['invoice', 'T1-000004', 900],
    ]);
    const cons = p.documents[0];
    expect(cons.lines.map((l: any) => [l.description, l.netSen, l.classification])).toEqual([
      ['Receipts T1-000001 to T1-000003', 2700, '004'],
      ['Receipt T1-000005', 900, '004'],
    ]);
    expect(cons.receipts.map((r: any) => r.receiptNo)).toEqual(['T1-000001', 'T1-000002', 'T1-000003', 'T1-000005']);
    expect(p.documents[1].buyer).toMatchObject({ name: 'Encik Secretname', id_no: '881122334455' });
    expect(p.report.netSen).toBe(4500);
  });

  it('splits a run of receipts by SST rate', async () => {
    await sale('a');
    await push(t1, 'sync_push_sale', {
      ...saleAction('m', { sst_sen: 27, total_before_rounding_sen: 927, rounding_adjustment_sen: -2, total_sen: 925, change_sen: 75 }),
      lines: [line('m', 0, { sst_rate_bp: 600, sst_sen: 27 }), line('m', 1)],
    });
    const d = (await preview()).documents[0];
    expect(d.lines.map((l: any) => [l.sstRateBp, l.netSen, l.sstSen])).toEqual([[0, 1350, 0], [600, 450, 27]]);
    expect(d).toMatchObject({ netSen: 1800, sstSen: 27, roundingSen: -2, payableSen: 1825 });
  });

  it('gives a partial refund of a consolidated sale a credit note that names the consolidated invoice', async () => {
    await sale('a');
    await sale('b');
    await doExport();
    // Refunded in December, after November was exported.
    await push(t1, 'sync_push_refund', refundAction('r1', 'a', [['a-l0', 1]], { created_at: '2026-12-02T03:00:00.000Z' }));
    const p = await preview(owner, '2026-12-01');
    expect(p.documents).toHaveLength(1);
    expect(p.documents[0]).toMatchObject({
      kind: 'credit_note', no: 'CN-T1-000001-1', payableSen: 450, netSen: 450, buyer: null,
      original: { no: 'CONS-202611-MAIN', kind: 'consolidated', exported: true, receiptNo: 'T1-000001' },
    });
    expect(p.warnings.join(' ')).not.toContain('has not been exported');
    expect(p.report.netSen).toBe(-450);
    // Without the November export the note still names it, and says so.
    await db.query(`delete from einvoice_exports`);
    const q = await preview(owner, '2026-12-01');
    expect(q.documents[0].original).toMatchObject({ no: 'CONS-202611-MAIN', exported: false });
    expect(q.warnings.join(' ')).toContain('has not been exported');
  });

  it('gives a refund and a void of an invoiced sale credit notes naming the invoice, with the buyer', async () => {
    await sale('a', {}, BUYER);
    await push(t1, 'sync_push_refund', refundAction('r1', 'a', [['a-l0', 1]]));
    await push(t1, 'sync_push_refund', refundAction('r2', 'a', [['a-l1', 1]], { is_void: false, created_at: '2026-11-22T03:00:00.000Z' }));
    const p = await preview();
    expect(p.documents.map((d: any) => [d.kind, d.no, d.payableSen])).toEqual([
      ['invoice', 'T1-000001', 900], ['credit_note', 'CN-T1-000001-1', 450], ['credit_note', 'CN-T1-000001-2', 450],
    ]);
    expect(p.documents[1].original).toMatchObject({ no: 'T1-000001', kind: 'invoice' });
    expect(p.documents[1].buyer.tin).toBe('IG22222222222');
    expect(p.report.netSen).toBe(0);
  });
});

describe('buyer details', () => {
  it('arrive with the sale, and unusable ones never refuse it but stop the export until fixed', async () => {
    await sale('a', {}, { name: 'x'.repeat(900), id_type: 'WHAT', id_no: '1', state_code: '99', country_code: 'Malaysia' });
    const p = await preview();
    expect(p.problems).toEqual([{ saleId: 'a', where: 'Receipt T1-000001', message: expect.stringContaining('ID type and number missing') }]);
    await expect(doExport()).rejects.toThrow('cannot export');
    await saveBuyer({ sale_id: 'a', ...BUYER });
    expect((await preview()).problems).toEqual([]);
    await doExport();
  });

  it('are checked when saved in the back office, and frozen once the sale is exported', async () => {
    await sale('a');
    await expect(saveBuyer({ sale_id: 'a', ...BUYER, id_no: '123' })).rejects.toThrow('12 digits');
    await expect(saveBuyer({ sale_id: 'a', ...BUYER, tin: '!!' })).rejects.toThrow('TIN');
    await expect(saveBuyer({ sale_id: 'a', ...BUYER, name: ' ' })).rejects.toThrow('buyer name');
    await expect(saveBuyer({ sale_id: 'nope', ...BUYER })).rejects.toThrow('unknown sale');
    await saveBuyer({ sale_id: 'a', ...BUYER });
    await saveBuyer({ sale_id: 'a', ...BUYER, city: 'Kampar' });
    await saveBuyer({ sale_id: 'a', remove: true });
    await doExport();
    await expect(saveBuyer({ sale_id: 'a', ...BUYER })).rejects.toThrow('already exported');
    await expect(saveBuyer({ sale_id: 'a', remove: true })).rejects.toThrow('already exported');
  });

  it('never reach a tablet, the change log or the audit trail (which has masked numbers only)', async () => {
    await sale('a', {}, BUYER);
    await sale('b');
    await saveBuyer({ sale_id: 'b', ...BUYER });
    await doExport();
    for (const t of [t1, t2]) {
      const pulled = JSON.stringify(await rpc(t, `select sync_pull(0, 1000) as r`));
      for (const s of SECRETS) expect(pulled).not.toContain(s);
    }
    const stored = (await db.query<{ t: string }>(`
      select coalesce((select string_agg(to_jsonb(a)::text, '') from audit_log a), '')
          || coalesce((select string_agg(to_jsonb(c)::text, '') from change_log c), '')
          || coalesce((select string_agg(to_jsonb(s)::text, '') from sync_actions s), '')
          || coalesce((select string_agg(to_jsonb(s)::text, '') from sales s), '')
          || coalesce((select string_agg(to_jsonb(f)::text, '') from owner_flags f), '') as t`)).rows[0]!.t;
    for (const s of SECRETS) expect(stored).not.toContain(s);
    expect(stored).toContain('****2222');
    expect(stored).toContain('****4455');
    expect(stored).toContain('einvoice.export');
    // No API role reads the table, tablet or owner.
    for (const u of [t1, owner]) await expect(as(db, u, (tx) => tx.query('select * from sale_buyers'))).rejects.toThrow('permission denied');
    await expect(rpc(t2, `select bo_einvoice_buyer('a') as r`)).rejects.toThrow();
  });

  it('go when the sales history is cleaned up, with the export items', async () => {
    await sale('a', {}, BUYER);
    await doExport();
    await db.query(`update app_users set revoked_at = now()`);
    await rpc(owner, `select bo_delete_history($1::jsonb) as r`, [
      JSON.stringify(fx.purgeProof({ request_id: 'p1', staff_id: 'own1', before_date: '2026-12-01', confirm: 'DELETE HISTORY BEFORE 2026-12-01' })),
    ]);
    for (const t of ['sales', 'sale_buyers', 'einvoice_export_items'])
      expect([t, await fx.count(db, `select * from ${t}`)]).toEqual([t, 0]);
    // The log of what was exported stays.
    expect(await fx.count(db, 'select * from einvoice_exports')).toBe(1);
  });
});

describe('the export log', () => {
  it('asks before exporting the same sale twice, and shows what changed', async () => {
    await sale('a');
    const first = await doExport();
    expect(first.documents[0]).toMatchObject({ status: 'new' });
    let p = await preview();
    expect(p.exported).toMatchObject({ receipts: 1, lastBy: expect.stringContaining('@') });
    expect(p.documents[0]).toMatchObject({ status: 'unchanged', newReceipts: 0 });
    await expect(doExport()).rejects.toThrow('already exported');
    // A tablet that was offline syncs another November sale.
    await sale('b');
    p = await preview();
    expect(p.documents[0]).toMatchObject({ status: 'changed', previousPayableSen: 900, payableSen: 1800, newReceipts: 1 });
    await doExport(true);
    // A buyer added to the new sale's month moves nothing that was exported.
    await sale('c');
    await saveBuyer({ sale_id: 'c', ...BUYER });
    p = await preview();
    expect(p.documents.map((d: any) => [d.kind, d.status])).toEqual([['consolidated', 'unchanged'], ['invoice', 'new']]);
    const h = await rpc(owner, `select bo_einvoice_history() as r`);
    expect(h).toHaveLength(2);
    expect(h[0]).toMatchObject({ month: '2026-11', documents: 1, netSen: 1800 });
  });

  it('never gives a late refund the number another credit note went out with', async () => {
    await sale('a', {}, BUYER);
    await push(t1, 'sync_push_refund', refundAction('r2', 'a', [['a-l0', 1]], { created_at: '2026-11-22T03:00:00.000Z' }));
    await doExport();
    // Made earlier on the other line, synced only now.
    await push(t1, 'sync_push_refund', refundAction('r1', 'a', [['a-l1', 1]], { created_at: '2026-11-21T03:00:00.000Z' }));
    const p = await preview();
    const notes = p.documents.filter((d: any) => d.kind === 'credit_note').map((d: any) => [d.refundId, d.no, d.status]);
    expect(notes).toEqual([['r1', 'CN-T1-000001-1A', 'new'], ['r2', 'CN-T1-000001-1', 'unchanged']]);
  });

  it('lists a document that is gone since the last export', async () => {
    await sale('a');
    await doExport();
    await db.query(`update sales set business_date = '2026-10-31', created_at = '2026-10-31T03:00:00Z' where id = 'a'`);
    const p = await preview();
    expect(p.documents).toEqual([]);
    expect(p.removed).toEqual([{ key: expect.stringContaining('cons:'), no: 'CONS-202611-MAIN', payableSen: 900 }]);
    await expect(doExport(true)).rejects.toThrow('nothing to export');
  });

  it('refuses an export while the shop details are incomplete', async () => {
    await saveSettings({ ...SUPPLIER, tin: '', msic_code: '' });
    await sale('a');
    const p = await preview();
    expect(p.problems).toEqual([{ saleId: null, where: 'Your business details', message: 'Missing: TIN, MSIC code' }]);
    await expect(doExport()).rejects.toThrow('Your business details');
    expect(await fx.count(db, 'select * from einvoice_exports')).toBe(0);
  });

  it('works for a lapsed shop, which cannot change settings or buyers', async () => {
    await sale('a');
    await db.query(`update shops set plan = 'starter', plan_status = 'canceled', trial_ends_at = null, current_period_end = now() - interval '30 days'`);
    expect((await doExport()).documents).toHaveLength(1);
    await expect(saveSettings(SUPPLIER)).rejects.toThrow('shop_read_only');
    await expect(saveBuyer({ sale_id: 'a', ...BUYER })).rejects.toThrow('shop_read_only');
    await expect(rpc(owner, `select bo_einvoice_outlet_save($1::jsonb) as r`,
      [JSON.stringify({ outlet_id: randomUUID(), address1: '' })])).rejects.toThrow();
  });
});

describe('settings', () => {
  it('checks the formats it is sure of and audits changes', async () => {
    await expect(saveSettings({ ...SUPPLIER, msic_code: '123' })).rejects.toThrow('MSIC');
    await expect(saveSettings({ ...SUPPLIER, postcode: '1' })).rejects.toThrow();
    await expect(saveSettings({ ...SUPPLIER, reg_type: 'NRIC', reg_no: '12' })).rejects.toThrow('12 digits');
    await expect(saveSettings({ ...SUPPLIER, state_code: '17' })).rejects.toThrow('state');
    await saveSettings({ ...SUPPLIER, reg_type: 'NRIC', reg_no: '881122334455' });
    const a = (await db.query<{ after: Json }>(`select after from audit_log where action = 'einvoice.settings' order by at desc, id desc limit 1`)).rows[0]!.after;
    expect(a).toMatchObject({ reg_no: '****4455', reg_type: 'NRIC' });
  });

  it('lets an outlet have its own address', async () => {
    const outlet = (await db.query<{ id: string }>(`select id from outlets where is_default`)).rows[0]!.id;
    await rpc(owner, `select bo_einvoice_outlet_save($1::jsonb) as r`, [JSON.stringify({
      outlet_id: outlet, address1: '2 Jalan Cawangan', city: 'Kampar', postcode: '31900', state_code: '08',
    })]);
    await sale('a');
    const p = await preview();
    expect(p.suppliers[outlet]).toMatchObject({ address1: '2 Jalan Cawangan', city: 'Kampar', tin: 'C1111111111', phone: '+6055550000' });
  });
});

describe('tenancy and permissions', () => {
  it('shows another shop nothing', async () => {
    await sale('a', {}, BUYER);
    await doExport();
    const other = await addShop(db, 'Second');
    const them = await addUser(db, 'owner', undefined, other);
    expect((await preview(them)).documents).toEqual([]);
    expect(await rpc(them, `select bo_einvoice_history() as r`)).toEqual([]);
    expect(await rpc(them, `select bo_einvoice_sales('2026-11-01', 'T1') as r`)).toEqual([]);
    await expect(rpc(them, `select bo_einvoice_buyer('a') as r`)).rejects.toThrow('unknown sale');
    await expect(saveBuyer({ sale_id: 'a', ...BUYER }, them)).rejects.toThrow('unknown sale');
    expect((await rpc(them, `select bo_einvoice_settings() as r`)).supplier).toBeNull();
    const mine = (await db.query<{ id: string }>(`select id from outlets where shop_id <> $1`, [other])).rows[0]!.id;
    await expect(rpc(them, `select bo_einvoice_preview('2026-11-01', $1) as r`, [mine])).rejects.toThrow();
  });

  it('needs the einvoice permission, which the Manager role has', async () => {
    await sale('a');
    const manager = await addUser(db, 'manager');
    await expect(preview(manager)).resolves.toBeTruthy();
    await db.query(`update shop_members set role_id = (select id from shop_roles where preset = 'cashier' limit 1) where user_id = $1`, [manager]);
    for (const sql of [
      `select bo_einvoice_preview('2026-11-01') as r`, `select bo_einvoice_export('2026-11-01') as r`, `select bo_einvoice_settings() as r`,
      `select bo_einvoice_history() as r`, `select bo_einvoice_sales('2026-11-01') as r`, `select bo_einvoice_buyer('a') as r`,
    ]) await expect(rpc(manager, sql)).rejects.toThrow('no permission');
    await expect(saveSettings(SUPPLIER, manager)).rejects.toThrow('no permission');
    await expect(saveBuyer({ sale_id: 'a', ...BUYER }, manager)).rejects.toThrow('no permission');
    await expect(preview(t1)).rejects.toThrow();
  });
});
