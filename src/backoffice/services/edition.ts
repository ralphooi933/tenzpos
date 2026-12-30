// The shop's edition (settings.edition). On a server it is what the tablets and the back office both follow; in device mode the
// tablet's stored choice is followed and the column is kept alongside it.
import { isEdition, onDevice, setEdition, type Edition } from '../../shared/mode';
import type { BoDeps } from '../deps';
import type { Whoami } from './auth';

const ROW = [{ col: 'id', op: 'eq' as const, value: 'settings' }];

export async function loadShopEdition(deps: BoDeps): Promise<Edition> {
  // From whoami: row security hides the settings row from a manager without "Settings".
  const who = await deps.gw.rpc<{ edition?: unknown } | null>('bo_whoami');
  return isEdition(who?.edition) ? who.edition : 'full';
}

/** Shows this shop's edition, when the back office runs in its own browser. A read that fails changes nothing. */
export async function followShopEdition(deps: BoDeps, who: Whoami): Promise<void> {
  if (onDevice() || (who.role !== 'owner' && who.role !== 'manager') || !who.shopId) return;
  try {
    setEdition(await loadShopEdition(deps));
  } catch {
    // The screens stay as they are; the server's permissions do not depend on this.
  }
}

/** Owner only (the server refuses anyone else). Nothing but what is shown changes. */
export async function saveShopEdition(deps: BoDeps, edition: Edition): Promise<void> {
  await deps.gw.update('settings', { edition, updated_at: deps.now().toISOString() }, ROW);
  await deps.solo?.setEdition(edition);
  setEdition(edition);
}
