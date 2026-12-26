import { bo, DEFAULT_SHOP, fx, randomUUID, rows, type Json, type World } from './s6-kit';

export const now = () => new Date().toISOString();
export const soon = (days = 1) => new Date(Date.now() + days * 86_400_000).toISOString();
export const today = () => new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
export const user = (w: World, dev: string) => (dev === 'T2' ? w.t2 : w.t1);
export const booking = (id: string, dev = 'T1', over: Json = {}): Json => ({
  id, device_id: dev, table_id: null, name: 'Aisyah', phone: '+60123456789', party_size: 4, at: soon(), note: 'window', created_at: now(), ...over,
});
export const action = (op: string, res: Json, over: Json = {}): Json => ({ action_id: randomUUID(), op, staff_id: 'stf1', at: now(), reservation: res, ...over });
export const act = (w: World, a: Json, dev = 'T1') => fx.push(w.db, user(w, dev), 'sync_push_reservation', a);
export const book = (w: World, id: string, dev = 'T1', over: Json = {}) => act(w, action('save', booking(id, dev, over)), dev);
export const ref = (id: string, dev = 'T1') => ({ id, device_id: dev, created_at: now() });
export const deposit = (id: string, dev = 'T1', sen = 5000, over: Json = {}): Json => ({
  id, device_id: dev, sen, method: 'cash', payment_ref: null, receipt_no: `${dev}-D-${id}`, shift_id: dev === 'T1' ? 'sh1' : 'sh2', created_at: now(), ...over,
});
export const take = (w: World, resId: string, depId: string, sen = 5000, dev = 'T1', over: Json = {}) =>
  act(w, action('take', ref(resId, dev), { deposit: deposit(depId, dev, sen, over) }), dev);
export function settle(op: string, resId: string, depId: string, kind: 'refund' | 'forfeit', dev = 'T1', sen = 5000, by = 'own1', over: Json = {}): Json {
  const a = action(op, ref(resId, dev), { approved_by: by, settle: { id: depId, device_id: dev, kind, sen, shift_id: dev === 'T1' ? 'sh1' : 'sh2', created_at: now() }, ...over });
  const p = fx.approve(a, 'reservation', by, Date.now(), { shopId: DEFAULT_SHOP, deviceId: dev });
  (p.approval_proof as Json).device_id = dev;
  return p;
}
/** A sale of two loaves (RM9.00) using `dep` sen of a deposit, paid by `method` for the rest. */
export function paidWith(id: string, depId: string, dep: number, dev = 'T1', method = 'cash', over: Json = {}): Json {
  const due = 900 - dep;
  const a = fx.saleAction(id, {
    device_id: dev, shift_id: dev === 'T1' ? 'sh1' : 'sh2', payment_method: method,
    tendered_sen: method === 'cash' ? due : null, change_sen: method === 'cash' ? 0 : null,
    deposit_id: depId, deposit_sen: dep, created_at: now(), ...over,
  });
  const sale = a.sale as Json;
  sale.receipt_no = (sale.receipt_no as string).replace('T1-', `${dev}-`);
  a.lines = [fx.line(id, 0, { device_id: dev }), fx.line(id, 1, { device_id: dev })];
  a.movements = [];
  return a;
}
export const sell = (w: World, a: Json, dev = 'T1') => fx.push(w.db, user(w, dev), 'sync_push_sale', a);
/** T2 works at MAIN too (two tablets of one outlet). */
export async function sameOutlet(w: World) {
  await w.db.query(`update device_outlet_assignments set outlet_id = $1 where device_id = 'T2' and outlet_id = $2`, [w.A, w.B]);
}
export const dep = async (w: World, id: string) => (await rows(w, `select status, sale_id, sen from deposits where id = $1`, [id]))[0];
/** Cash each shift's drawer should have from deposits, sales and refunds, from the server's own rows (as the back office adds it). */
export async function drawer(w: World, shift: string): Promise<number> {
  const [r] = await rows<{ n: number }>(w, `select (
      coalesce((select sum(total_sen - deposit_sen) from sales where shift_id = $1 and payment_method = 'cash'), 0)
    - coalesce((select sum(total_sen) from refunds where shift_id = $1 and method = 'cash'), 0)
    + coalesce((select sum(case when kind = 'taken' then sen else -sen end) from deposit_events where shift_id = $1 and method = 'cash' and kind in ('taken','refunded')), 0))::int n`, [shift]);
  return r!.n;
}
export { bo };
