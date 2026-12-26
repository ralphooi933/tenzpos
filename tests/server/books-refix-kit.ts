import { cashAction, shiftAction } from './fixtures';
import { ago, balance, dayOf, postAll, push, q, randomUUID, type BooksShop, type Json } from './books-kit';
import { apw } from './books-ap-kit';

export const calls = (s: () => BooksShop) => ({
  money: (p: Json, user = s().owner): Promise<any> => push(s().db, user, 'bo_money_write', p),
  look: (p: Json, user = s().owner): Promise<any> => push(s().db, user, 'bo_money', p),
  ar: (p: Json, user = s().owner): Promise<any> => push(s().db, user, 'bo_ar_write', p),
  asset: (p: Json, user = s().owner): Promise<any> => push(s().db, user, 'bo_reports_write', p),
  /** A shift closed so many days ago: RM100 float, and what was expected and counted. */
  close: (id: string, days: number, expected: number, counted: number, base?: number) =>
    push(s().db, s().t1, 'sync_push_shift', shiftAction({ id, device_id: 'T1', opened_at: ago(days + 1), opened_by: 'stf1', opening_float_sen: 0,
      closed_at: ago(days), closed_by: 'stf1', counted_cash_sen: counted, expected_cash_sen: expected, edited_by: base ? 'own1' : null }, base)),
  till: (id: string, kind: 'cash_in' | 'cash_out', sen: number, days: number) =>
    push(s().db, s().t1, 'sync_push_cash', cashAction(id, { kind, sen, created_at: ago(days) })),
});

export const bal = async (s: BooksShop, ...keys: string[]) =>
  Object.fromEntries(await Promise.all(keys.map(async (k) => [k, await balance(s, k).catch(() => 0)])));

let n = 0;
/** An order for 20 bags at RM5; `parts` is [quantity, days ago] for each delivery. */
export async function deliveries(s: BooksShop, sup: string, parts: Array<[number, number]>) {
  await s.db.exec(`insert into categories (id, name) values ('cap', 'C') on conflict do nothing;
    insert into items (id, name, category_id) values ('iap', 'Flour', 'cap') on conflict do nothing;
    insert into variants (id, item_id, name, sku, price_sen, cost_sen) values ('vap', 'iap', 'Bag', 'AP1', 1000, 500) on conflict do nothing`);
  const po = await push(s.db, s.owner, 'bo_po_save', { request_id: randomUUID(), supplier_id: sup, lines: [{ variant_id: 'vap', qty: 20, unit_cost_sen: 500 }] }) as any;
  await push(s.db, s.owner, 'bo_po_transition', { id: po.id, action: 'send', base_version: po.version });
  const line = (await q<{ id: string }>(s, 'select id from purchase_order_lines where po_id = $1', [po.id]))[0]!.id;
  const receipts: string[] = [];
  for (const [qty, days] of parts) {
    const rc = await push(s.db, s.owner, 'bo_po_receive', { po_id: po.id, request_id: randomUUID(), lines: [{ po_line_id: line, qty }] }) as any;
    // Test clock: the delivery happened some days ago.
    await s.db.exec(`set session_replication_role = replica`);
    await s.db.query(`update purchase_receipts set received_at = $1 where id = $2`, [ago(days), rc.receiptId]);
    await s.db.query(`update stock_movements set created_at = $1 where variant_id = 'vap' and created_at > now() - interval '1 hour'`, [ago(days)]);
    await s.db.exec(`set session_replication_role = origin`);
    receipts.push(rc.receiptId);
  }
  return { po: po.id as string, line, receipts, qty: parts.reduce((a, [x]) => a + x, 0) };
}
export async function billFor(s: BooksShop, sup: string, d: Awaited<ReturnType<typeof deliveries>>, days: number, over: Json = {}) {
  const x = await apw(s, { op: 'save', request_id: randomUUID(), supplier_id: sup, number: `K-${++n}`, date: dayOf(days), total_sen: d.qty * 500, po_id: d.po,
    receipt_ids: d.receipts, items: [{ po_line_id: d.line, qty: d.qty, unit_cost_sen: 500 }], ...over });
  await apw(s, { op: 'approve', id: x.id, confirm_own: true, confirm_duplicate: true });
  return x.id as string;
}
export { postAll };
