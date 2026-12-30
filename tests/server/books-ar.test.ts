// Customer accounts (bookkeeping B3): invoices, receipts, credit notes, write-offs, statements, and that what the ledger says
// customers owe is always what the unpaid invoices add up to.
import { purgeProof } from './fixtures';
import { beforeEach, describe, expect, it } from 'vitest';
import { as, balance, booksShop, dayOf, DEFAULT_SHOP, enable, postAll, push, q, randomUUID, read, unbalanced, write, type BooksShop } from './books-kit';
import { TERMS_VERSION } from '../../src/shared/terms';
import { addAuthUser, addShop, addUser, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
let s: BooksShop;
beforeEach(async () => {
  s = await booksShop(server());
  await s.db.query(`insert into settings (shop_id, id) values ($1, 'settings') on conflict do nothing`, [DEFAULT_SHOP]);
  await s.db.query(`update settings set business_name = 'Kedai Aina', sst_enabled = true, sst_rate_bp = 600, sst_no = 'S-1' where shop_id = $1`, [DEFAULT_SHOP]);
});

const ar = (p: Record<string, unknown>, user = s.owner): Promise<any> => push(s.db, user, 'bo_ar_write', p);
const look = (p: Record<string, unknown>, user = s.owner): Promise<any> => push(s.db, user, 'bo_ar', p);
const customer = async (over: Record<string, unknown> = {}, user = s.owner) =>
  (await ar({ op: 'customer_save', request_id: randomUUID(), name: 'Syarikat Maju', terms_days: 30, ...over }, user)).id as string;
const line = (price = 10000, over: Record<string, unknown> = {}) => ({ description: 'Cakes', qty_milli: 1000, unit_price_sen: price, ...over });
const draft = async (customerId: string, price = 10000, user = s.owner, over: Record<string, unknown> = {}) =>
  (await ar({ op: 'invoice_save', request_id: randomUUID(), customer_id: customerId, terms_days: 30, lines: [line(price)], ...over }, user)).id as string;
const invoice = async (customerId: string, price = 10000, days = 0, user = s.owner) => {
  const id = await draft(customerId, price, user);
  return ar({ op: 'invoice_issue', id, version: 2, date: dayOf(days) }, user);
};
const pay = (customerId: string, sen: number, allocations: Array<[string, number]> = [], over: Record<string, unknown> = {}, user = s.owner) =>
  ar({ op: 'receipt', request_id: randomUUID(), customer_id: customerId, date: dayOf(0), method: 'bank_transfer', amount_sen: sen,
       allocations: allocations.map(([invoice_id, n]) => ({ invoice_id, sen: n })), ...over }, user);
const detail = (id: string) => look({ op: 'customer', id });
const check = async (days = 0) => (await read(s, { op: 'check', from: dayOf(60), to: dayOf(days) })).rows
  .filter((r: any) => r.key === 'receivables' || r.key === 'customer_advances');
/** The books and the unpaid invoices agree, and every entry balances. */
async function agrees() {
  expect(await postAll(s)).toBe(0);
  for (const row of await check()) expect(row, row.key).toMatchObject({ diffSen: 0 });
  expect(await unbalanced(s)).toEqual([]);
}
async function manager(): Promise<string> {
  return addUser(s.db, 'manager');
}

describe('invoices', () => {
  beforeEach(() => enable(s));

  it('numbers without gaps, charges SST as the shop is set, and books receivables', async () => {
    const c = await customer({ address: '1 Jalan Satu' });
    const first = await invoice(c, 10000);
    // A draft that is thrown away takes no number.
    await ar({ op: 'invoice_delete', id: await draft(c) });
    const second = await invoice(c, 2500);
    expect([first.number, second.number]).toEqual(['INV-000001', 'INV-000002']);
    expect(first).toMatchObject({ status: 'issued', subtotalSen: 10000, sstSen: 600, totalSen: 10600, issueDate: dayOf(0),
      seller: { name: 'Kedai Aina', sstNo: 'S-1' }, buyer: { name: 'Syarikat Maju', address: '1 Jalan Satu' } });
    await agrees();
    expect(await balance(s, 'receivables')).toBe(10600 + 2650);
    expect(await balance(s, 'sales')).toBe(-12500);
    expect(await balance(s, 'sst')).toBe(-750);
    expect((await look({ op: 'overview' })).customers[0]).toMatchObject({ owedSen: 13250, overdueSen: 0 });
  });

  it('does not make a second draft, number or credit note when a request is sent twice', async () => {
    const c = await customer();
    const request = randomUUID();
    const p = { op: 'invoice_save', request_id: request, customer_id: c, terms_days: 7, lines: [line()] };
    const a = await ar(p);
    expect(await ar(p)).toEqual(a);
    const issue = { op: 'invoice_issue', id: a.id, version: 2 };
    expect((await ar(issue)).number).toBe('INV-000001');
    expect((await ar(issue)).number).toBe('INV-000001');
    const cn = { op: 'credit_note', request_id: randomUUID(), invoice_id: a.id, amount_sen: 100, reason: 'x' };
    expect(await ar(cn)).toEqual(await ar(cn));
    expect((await look({ op: 'invoice', id: a.id })).settledSen).toBe(100);
    await agrees();
  });

  it('cannot be edited or deleted once issued, by anyone', async () => {
    const c = await customer();
    const i = await invoice(c);
    await expect(ar({ op: 'invoice_delete', id: i.id })).rejects.toThrow(/cancelled, not deleted/);
    await expect(ar({ op: 'invoice_save', id: i.id, version: i.version, customer_id: c, terms_days: 30, lines: [line(1)] })).rejects.toThrow(/only a draft/);
    await expect(s.db.query(`update ar_invoices set total_sen = 1 where id = $1`, [i.id])).rejects.toThrow(/never edited/);
    await expect(s.db.query(`delete from ar_invoices where id = $1`, [i.id])).rejects.toThrow(/never edited/);
    await expect(s.db.query(`update ar_invoice_lines set amount_sen = 1`)).rejects.toThrow(/never edited/);
    await expect(as(s.db, s.owner, (tx) => tx.query(`select * from ar_customers`))).rejects.toThrow(/permission denied/);
  });

  it('is cancelled by a credit note, and part credit notes give back exactly the SST', async () => {
    const c = await customer();
    const a = await invoice(c, 3333);
    await ar({ op: 'invoice_cancel', request_id: randomUUID(), invoice_id: a.id, reason: 'wrong customer' });
    expect((await look({ op: 'invoice', id: a.id }))).toMatchObject({ status: 'cancelled', owedSen: 0, creditNotes: [{ number: 'CN-000001', totalSen: 3533 }] });
    const b = await invoice(c, 3333);
    for (const sen of [1000, 1000, 1533]) await ar({ op: 'credit_note', request_id: randomUUID(), invoice_id: b.id, amount_sen: sen, reason: 'returns' });
    const done = await look({ op: 'invoice', id: b.id });
    expect(done.creditNotes.reduce((n: number, x: any) => n + x.sstSen, 0)).toBe(200);
    expect(done.settledSen).toBe(3533);
    await expect(ar({ op: 'credit_note', request_id: randomUUID(), invoice_id: b.id, amount_sen: 1, reason: 'more' })).rejects.toThrow(/more than is still owed/);
    await agrees();
    expect(await balance(s, 'receivables')).toBe(0);
    expect(await balance(s, 'sst')).toBe(0);
  });

  it('refuses a stopped account, a changed SST rate, a locked month and a future date', async () => {
    const c = await customer();
    const id = await draft(c);
    await expect(ar({ op: 'invoice_issue', id, version: 2, date: dayOf(-2) })).rejects.toThrow(/future/);
    await s.db.query(`update settings set sst_rate_bp = 800 where shop_id = $1`, [DEFAULT_SHOP]);
    await expect(ar({ op: 'invoice_issue', id, version: 2 })).rejects.toThrow(/SST setting changed/);
    await s.db.query(`update settings set sst_rate_bp = 600 where shop_id = $1`, [DEFAULT_SHOP]);
    const before = new Date(`${dayOf(0).slice(0, 7)}-01T00:00:00Z`);
    before.setUTCDate(0);
    const month = `${before.toISOString().slice(0, 7)}-01`;
    await write(s, { op: 'lock', month, reason: 'checked' });
    await expect(ar({ op: 'invoice_issue', id, version: 2, date: `${month.slice(0, 7)}-15` })).rejects.toThrow(/locked/);
    await ar({ op: 'customer_save', id: c, version: 1, name: 'Syarikat Maju', terms_days: 30, active: false });
    await expect(ar({ op: 'invoice_issue', id, version: 2 })).rejects.toThrow(/stopped/);
    await expect(draft(c)).rejects.toThrow(/stopped/);
  });

  it('holds the credit limit: only the owner may go over it', async () => {
    const c = await customer({ credit_limit_sen: 20000 });
    await invoice(c, 10000);
    const m = await manager();
    const id = await draft(c, 10000, m);
    await expect(ar({ op: 'invoice_issue', id, version: 2 }, m)).rejects.toThrow(/over the credit limit of RM 200.00/);
    await expect(ar({ op: 'invoice_issue', id, version: 2, over_limit: true }, m)).rejects.toThrow(/over the credit limit/);
    await expect(ar({ op: 'invoice_issue', id, version: 2 })).rejects.toThrow(/over the credit limit/);
    expect((await ar({ op: 'invoice_issue', id, version: 2, over_limit: true })).status).toBe('issued');
  });
});

describe('payments', () => {
  beforeEach(() => enable(s));

  it('settles several invoices in part, holds the rest as paid in advance, and applies it later', async () => {
    const c = await customer();
    const a = await invoice(c, 10000, 3);
    const b = await invoice(c, 5000, 2);
    const r = await pay(c, 20000, [[a.id, 10600], [b.id, 1000]]);
    expect(r.number).toBe('RCT-000001');
    let d = await detail(c);
    expect(d).toMatchObject({ owedSen: 4300, advanceSen: 8400 });
    await agrees();
    await ar({ op: 'apply', request_id: randomUUID(), receipt_id: r.id, invoice_id: b.id, sen: 4300 });
    d = await detail(c);
    expect(d).toMatchObject({ owedSen: 0, advanceSen: 4100 });
    await agrees();
    expect(await balance(s, 'bank')).toBe(20000);
    expect(await balance(s, 'customer_advances')).toBe(-4100);
  });

  it('never settles more than is owed, and a repeat adds nothing', async () => {
    const c = await customer();
    const a = await invoice(c);
    await expect(pay(c, 20000, [[a.id, 10601]])).rejects.toThrow(/more than is still owed/);
    await expect(pay(c, 500, [[a.id, 600]])).rejects.toThrow(/more is set against/);
    const other = await customer({ name: 'Other' });
    await expect(pay(other, 100, [[a.id, 100]])).rejects.toThrow(/not one of this customer/);
    expect(await q(s, `select 1 from ar_receipts`)).toEqual([]);
    const request = randomUUID();
    const first = await pay(c, 6000, [[a.id, 6000]], { request_id: request });
    expect(await pay(c, 6000, [[a.id, 6000]], { request_id: request })).toEqual(first);
    await expect(pay(c, 7000, [], { request_id: request })).rejects.toThrow(/other figures/);
    await expect(pay(c, 6000, [[a.id, 6000]])).rejects.toThrow(/more than is still owed/);
    // The database itself refuses, whatever wrote it.
    await expect(s.db.query(`update ar_invoices set settled_sen = total_sen + 1 where id = $1`, [a.id])).rejects.toThrow(/ar_invoices_not_oversettled/);
    await expect(s.db.query(`update ar_receipts set used_sen = amount_sen + 1`)).rejects.toThrow(/ar_receipts_not_overused/);
    expect((await detail(c)).owedSen).toBe(4600);
    await agrees();
  });

  it('can be taken off an invoice or cancelled, which puts the debt back', async () => {
    const c = await customer();
    const a = await invoice(c);
    // Cash that never went into the drawer (books-drawer.test.ts has the drawer's side).
    const r = await pay(c, 10600, [[a.id, 10600]], { method: 'cash', kept_apart: true });
    await agrees();
    expect(await balance(s, 'petty_cash')).toBe(10600);
    await expect(ar({ op: 'invoice_cancel', request_id: randomUUID(), invoice_id: a.id, reason: 'x' })).rejects.toThrow(/paid or written off/);
    const used = (await detail(c)).receipts[0].used[0];
    await ar({ op: 'unapply', allocation_id: used.id });
    await ar({ op: 'unapply', allocation_id: used.id });
    expect(await detail(c)).toMatchObject({ owedSen: 10600, advanceSen: 10600 });
    await agrees();
    await ar({ op: 'receipt_cancel', receipt_id: r.id, reason: 'cheque bounced' });
    await ar({ op: 'receipt_cancel', receipt_id: r.id, reason: 'cheque bounced' });
    expect(await detail(c)).toMatchObject({ owedSen: 10600, advanceSen: 0 });
    await agrees();
    expect(await balance(s, 'petty_cash')).toBe(0);
    expect(await balance(s, 'receivables')).toBe(10600);
  });

  it('keeps the person who entered a document from taking it back, unless the owner', async () => {
    const m = await manager();
    const c = await customer({}, m);
    const a = await invoice(c, 10000, 0, m);
    const r = await pay(c, 100, [[a.id, 100]], {}, m);
    await expect(ar({ op: 'receipt_cancel', receipt_id: r.id, reason: 'x' }, m)).rejects.toThrow(/you entered this/);
    await expect(ar({ op: 'credit_note', request_id: randomUUID(), invoice_id: a.id, amount_sen: 100, reason: 'x' }, m)).rejects.toThrow(/you entered this/);
    const used = (await detail(c)).receipts[0].used[0];
    await expect(ar({ op: 'unapply', allocation_id: used.id }, m)).rejects.toThrow(/you entered this/);
    const second = await manager();
    await ar({ op: 'receipt_cancel', receipt_id: r.id, reason: 'mistake' }, second);
    await ar({ op: 'credit_note', request_id: randomUUID(), invoice_id: a.id, amount_sen: 100, reason: 'x' });
  });

  it('writes off a bad debt by the owner only, with a reason, and can take it back', async () => {
    const c = await customer();
    const a = await invoice(c);
    const m = await manager();
    const p = { op: 'writeoff', request_id: randomUUID(), invoice_id: a.id, reason: 'closed down' };
    await expect(ar(p, m)).rejects.toThrow(/only the shop owner/);
    await expect(ar({ ...p, reason: ' ' })).rejects.toThrow(/reason required/);
    const w = await ar(p);
    expect(await ar(p)).toEqual(w);
    await agrees();
    expect(await balance(s, 'bad_debts')).toBe(10600);
    expect((await detail(c)).owedSen).toBe(0);
    await ar({ op: 'writeoff_undo', writeoff_id: w.id });
    await agrees();
    expect(await balance(s, 'bad_debts')).toBe(0);
    expect((await detail(c)).owedSen).toBe(10600);
  });
});

describe('statements, aging and the books check', () => {
  it('ages what is unpaid and states any period with a running balance', async () => {
    await enable(s);
    const c = await customer({ terms_days: 0 });
    const old = await invoice(c, 10000, 75);
    await invoice(c, 1000, 40);
    await invoice(c, 2000, 0);
    await pay(c, 600, [[old.id, 600]], { date: dayOf(10) });
    expect((await detail(c)).aging).toEqual({ current: 2120, d30: 1060, d60: 10000, d90: 0, over90: 0 });
    const aged = (await look({ op: 'statement', id: c, from: dayOf(50), to: dayOf(1) }));
    expect(aged.openingSen).toBe(10600);
    expect(aged.rows.map((r: any) => [r.ref, r.balanceSen])).toEqual([['INV-000002', 11660], ['RCT-000001', 11060]]);
    expect(aged.closingSen).toBe(11060);
    expect(aged.aging).toEqual({ current: 0, d30: 1060, d60: 10000, d90: 0, over90: 0 });
    await agrees();
    // The check holds for a day in the past too.
    for (const row of await check(20)) expect(row).toMatchObject({ diffSen: 0 });
  });

  it('carries invoices from before the books started into the opening balances', async () => {
    const c = await customer();
    const old = await invoice(c, 10000, 30);
    await enable(s, 10);
    expect((await read(s, { op: 'opening' })).suggest.receivables).toBe(10600);
    expect((await check())[0]).toMatchObject({ posSen: 10600, booksSen: 0, diffSen: -10600 });
    await write(s, { op: 'opening', amounts: { receivables: 10600 } });
    await agrees();
    await pay(c, 10600, [[old.id, 10600]]);
    await agrees();
    expect(await balance(s, 'receivables')).toBe(0);
    expect(await q(s, `select 1 from journal_entries where source_type = 'ar_invoice'`)).toEqual([]);
  });

  it('keeps working with bookkeeping switched off and fills the books in afterwards', async () => {
    const c = await customer();
    const a = await invoice(c);
    await pay(c, 600, [[a.id, 600]]);
    await enable(s);
    await agrees();
    expect(await balance(s, 'receivables')).toBe(10000);
  });
});

describe('who, and what happens to the data', () => {
  it('needs the permission and the plan; a lapsed shop reads and cannot write', async () => {
    const c = await customer();
    await invoice(c);
    const m = await manager();
    await s.db.query(`insert into shop_roles (shop_id, id, name, permissions) values ($1, 'limited', 'Limited', '{members}')`, [DEFAULT_SHOP]);
    await as(s.db, s.owner, (tx) => tx.query('select bo_set_member_role($1, $2, $3)', [DEFAULT_SHOP, m, 'limited']));
    await expect(look({ op: 'overview' }, m)).rejects.toThrow(/no permission/);
    await expect(customer({}, m)).rejects.toThrow(/no permission/);
    await expect(look({ op: 'overview' }, s.t1)).rejects.toThrow();
    await s.db.query(`update shops set trial_ends_at = now() - interval '60 days' where id = $1`, [DEFAULT_SHOP]);
    expect((await look({ op: 'overview' })).customers).toHaveLength(1);
    await expect(customer()).rejects.toThrow();
    await s.db.query(`update shops set trial_ends_at = now() + interval '10 days' where id = $1`, [DEFAULT_SHOP]);
    await s.db.query(`delete from app.books_entitlements`);
    await expect(customer()).rejects.toThrow(/not part of this shop's plan/);
  });

  it("never shows or touches another shop's customers", async () => {
    const c = await customer();
    const a = await invoice(c);
    const shop = await addShop(s.db);
    const owner = await addUser(s.db, 'owner', undefined, shop);
    await s.db.query(`insert into app.books_entitlements (shop_id) values ($1)`, [shop]);
    expect((await look({ op: 'overview' }, owner)).customers).toEqual([]);
    await expect(look({ op: 'customer', id: c }, owner)).rejects.toThrow(/no such customer/);
    await expect(look({ op: 'invoice', id: a.id }, owner)).rejects.toThrow(/no such invoice/);
    await expect(pay(c, 100, [[a.id, 100]], {}, owner)).rejects.toThrow(/no such customer/);
    await expect(ar({ op: 'invoice_cancel', request_id: randomUUID(), invoice_id: a.id, reason: 'x' }, owner)).rejects.toThrow(/no such invoice/);
  });

  it('erases personal data with the member, not while money is owed, and keeps the issued invoices', async () => {
    await s.db.query(`insert into members (shop_id, id, phone, name) values ($1, 'm1', '+60123456789', 'Siti')`, [DEFAULT_SHOP]);
    const c = await customer({ name: 'Siti', phone: '012-345', address: 'Rumah 1', member_id: 'm1' });
    const a = await invoice(c);
    await draft(c);
    const erase = () => as(s.db, s.owner, (tx) => tx.query(`select bo_erase_member('m1')`));
    await expect(erase()).rejects.toThrow(/still owes money/);
    await pay(c, 10600, [[a.id, 10600]]);
    await erase();
    const d = await detail(c);
    expect(d.customer).toMatchObject({ name: 'Deleted member', phone: '', address: '', memberId: null, active: false, erased: true });
    expect(d.invoices).toHaveLength(1);
    expect((await look({ op: 'invoice', id: a.id })).buyer.name).toBe('Siti');
    const audit = JSON.stringify(await q(s, `select before, after from audit_log where action like 'ar.%'`));
    expect(audit).not.toContain('Siti');
    expect(audit).not.toContain('012-345');
  });

  it('history clean-up leaves the invoices and what is booked from them', async () => {
    await enable(s);
    const c = await customer();
    await invoice(c, 10000, 40);
    const day = dayOf(20);
    await s.db.query(`insert into device_status (device_id, reported_at, pending_actions, problems) values ('T1', now(), 0, 0), ('T2', now(), 0, 0)
      on conflict (shop_id, device_id) do update set reported_at = now()`);
    await push(s.db, s.owner, 'bo_delete_history', purgeProof({ request_id: 'p1', before_date: day, confirm: `DELETE HISTORY BEFORE ${day}`, staff_id: 'own1' }));
    await agrees();
    expect(await balance(s, 'receivables')).toBe(10600);
  });
});

describe('moving a Solo shop to a server', () => {
  it('takes the customer accounts and their documents along', async () => {
    const c = await customer();
    const a = await invoice(c);
    await draft(c);
    const r = await pay(c, 5000, [[a.id, 4000]]);
    await ar({ op: 'credit_note', request_id: randomUUID(), invoice_id: a.id, amount_sen: 100, reason: 'returns' });
    await ar({ op: 'receipt_cancel', receipt_id: r.id, reason: 'bounced' });
    const tables: Record<string, unknown[]> = {};
    for (const t of await q<{ tbl: string; cols: string[] }>(s, `select tbl, cols from app.import_tables where tbl like 'ar\\_%' order by ord`)) {
      const rows = await q<{ r: unknown }>(s, `select to_jsonb(x) as r from (select ${t.cols.join(', ')} from ${t.tbl} where shop_id = $1) x`, [DEFAULT_SHOP]);
      if (rows.length) tables[t.tbl] = rows.map((x) => x.r);
    }
    const user = await addAuthUser(s.db);
    const call = async (sql: string, p: unknown[]) =>
      as(s.db, user, async (tx) => (await tx.query<{ r: any }>(sql, p)).rows[0]!.r);
    const shop = await call(`select create_shop_accepting($1, $2) as r`, ['Target', TERMS_VERSION]);
    const job = (await call(`select bo_import_start($1::jsonb) as r`, [JSON.stringify({ shop, source: randomUUID() })])).jobId;
    tables.staff = [{ id: randomUUID(), name: 'Boss', role: 'owner', pin: { saltB64: 'c2FsdA==', hashB64: 'aGFzaA==', iterations: 1000 }, active: true }];
    const chunks: Array<{ table: string; seq: number; hash: string }> = [];
    for (const [table, rows] of Object.entries(tables)) {
      const hash = Buffer.from(table).toString('hex').padEnd(64, '0').slice(0, 64);
      const sent = await call(`select bo_import_chunk($1::jsonb) as r`, [JSON.stringify({ job, table, seq: 0, hash, rows })]);
      expect(sent?.ok, `${table} ${sent?.problem}`).not.toBe(false);
      chunks.push({ table, seq: 0, hash });
    }
    const commit = (expected: unknown) =>
      call(`select bo_import_commit($1::jsonb) as r`, [JSON.stringify({ job, chunks, expected, fingerprint: 'f'.repeat(64) })]);
    let done = await commit({});
    if (!done.ok && done.differences) done = await commit(Object.fromEntries(done.differences.map((d: any) => [d.key, d.server])));
    expect(done.ok, JSON.stringify(done)).toBe(true);
    for (const table of ['ar_customers', 'ar_invoices', 'ar_invoice_lines', 'ar_receipts', 'ar_allocations', 'ar_credit_notes', 'ar_counters']) {
      const [n] = await q<{ a: number; b: number }>(s, `select count(*) filter (where shop_id = $1)::int as a, count(*) filter (where shop_id = $2)::int as b from ${table}`, [DEFAULT_SHOP, shop]);
      expect(n!.b, table).toBe(n!.a);
    }
  });
});
