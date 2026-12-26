// Accounts payable test helpers: suppliers, purchase orders and the two AP calls.
import { accountId, dayOf, DEFAULT_SHOP, push, q, randomUUID, type BooksShop, type Json } from './books-kit';
import { addUser } from './harness';

export const ap = (s: BooksShop, p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_ap', p);
export const apw = (s: BooksShop, p: Json, user = s.owner): Promise<any> => push(s.db, user, 'bo_ap_write', p);

export async function supplier(s: BooksShop, name = 'Tepung Sdn Bhd'): Promise<string> {
  return ((await push(s.db, s.owner, 'bo_supplier_save', { name })) as { id: string }).id;
}

/** A manager of the shop with every back-office permission. */
export async function manager(s: BooksShop): Promise<string> {
  return addUser(s.db, 'manager');
}

/** Gives a manager a role with only these permissions. */
export async function limit(s: BooksShop, user: string, permissions: string[]): Promise<void> {
  const role = `r-${randomUUID().slice(0, 8)}`;
  await s.db.query('insert into shop_roles (id, shop_id, name, permissions) values ($1, $2, $1, $3)', [role, DEFAULT_SHOP, permissions]);
  await s.db.query('update shop_members set role_id = $1 where user_id = $2', [role, user]);
}

export const draft = async (s: BooksShop, sup: string, over: Json = {}, user = s.owner): Promise<any> =>
  apw(s, {
    op: 'save', request_id: randomUUID(), kind: 'bill', supplier_id: sup, number: `INV-${randomUUID().slice(0, 6)}`, date: dayOf(10),
    total_sen: 10000, lines: [{ account_id: await accountId(s, 'stock_bought'), amount_sen: 10000 }], ...over,
  }, user);

/** An approved bill entered by the owner. */
export async function bill(s: BooksShop, sup: string, sen = 10000, over: Json = {}): Promise<string> {
  const d = await draft(s, sup, { total_sen: sen, lines: [{ account_id: await accountId(s, 'stock_bought'), amount_sen: sen }], ...over });
  await apw(s, { op: 'approve', id: d.id, confirm_own: true, confirm_duplicate: true });
  return d.id;
}

export const pay = (s: BooksShop, sup: string, allocations: Array<[string, number]>, over: Json = {}) =>
  apw(s, {
    op: 'pay', request_id: randomUUID(), supplier_id: sup, method: 'bank', date: dayOf(1),
    allocations: allocations.map(([ap_bill_id, amount_sen]) => ({ ap_bill_id, amount_sen })), ...over,
  });

export const settled = async (s: BooksShop, id: string) =>
  Number((await q<{ settled_sen: string }>(s, 'select settled_sen from ap_bills where shop_id = $1 and id = $2', [DEFAULT_SHOP, id]))[0]!.settled_sen);
