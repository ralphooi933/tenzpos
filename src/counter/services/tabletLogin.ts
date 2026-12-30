import type { Preorder, Sale } from '../db/schema';
import type { Deps } from './deps';
import { ValidationError } from './errors';

/*
 * A tablet can be signed in as another tablet login of the same shop. The server takes a refund or a pre-order change only
 * from the login that made the record, so what the old login made is refused here first, before any money is handed back.
 */

/** A meta row: pre-order id -> the login the server says made it (kept by pull.ts; pre-order rows carry no device id). */
export const PREORDER_LOGINS = 'preorderLogins';

/** The login a sale was made under: what comes before the number on its receipt (`T1-000012`). */
export function saleLogin(sale: Pick<Sale, 'receiptNo'>): string {
  const i = sale.receiptNo.lastIndexOf('-');
  return i > 0 ? sale.receiptNo.slice(0, i) : '';
}

async function own(deps: Deps): Promise<string> {
  return (await deps.db.settings.get('settings'))?.deviceId ?? '';
}

/** The login that made this sale, when it is not the one this tablet is signed in as now; else null. */
export async function otherSaleLogin(deps: Deps, sale: Pick<Sale, 'receiptNo'>): Promise<string | null> {
  const [login, mine] = [saleLogin(sale), await own(deps)];
  return login && mine && login !== mine ? login : null;
}

/** As otherSaleLogin, for a pre-order: its payment sale, else what the server said made it. Back-office orders are any tablet's. */
export async function otherPreorderLogin(deps: Deps, p: Pick<Preorder, 'id' | 'saleId'>): Promise<string | null> {
  const mine = await own(deps);
  if (!mine) return null;
  const made = ((await deps.db.meta.get(PREORDER_LOGINS))?.value as Record<string, string> | undefined)?.[p.id];
  if (made && made !== 'BO' && made !== mine) return made;
  const sale = p.saleId ? await deps.db.sales.get(p.saleId) : undefined;
  return sale ? otherSaleLogin(deps, sale) : null;
}

/** The back office cannot refund or void a sale, so the old login is the only way. */
export const saleLoginMessage = (login: string): string =>
  `This sale was made on tablet login ${login}, so it cannot be refunded or voided here, and not in the back office either. ` +
  `Do it on a tablet signed in as ${login}.`;

export const preorderLoginMessage = (login: string): string =>
  `This order belongs to tablet login ${login}, so it cannot be changed or cancelled here. Do it in the back office under Pre-orders.`;

export async function assertOwnSale(deps: Deps, sale: Pick<Sale, 'receiptNo'>): Promise<void> {
  const login = await otherSaleLogin(deps, sale);
  if (login) throw new ValidationError(saleLoginMessage(login));
}

export async function assertOwnPreorder(deps: Deps, p: Pick<Preorder, 'id' | 'saleId'>): Promise<void> {
  const login = await otherPreorderLogin(deps, p);
  if (login) throw new ValidationError(preorderLoginMessage(login));
}
