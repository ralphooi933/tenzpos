import type { Deps } from './deps';
import { heldDeposits } from './reservations';

/*
 * What Event hides but must stay reachable while it is open or owed: a bill opened or a deposit taken by a tablet that had not
 * heard of the switch, and store credit customers still hold.
 */
export interface Owed {
  tables: boolean;
  reservations: boolean;
  members: boolean;
}

export const NOTHING_OWED: Owed = { tables: false, reservations: false, members: false };

export async function loadOwed(deps: Deps): Promise<Owed> {
  const { db } = deps;
  return {
    tables: (await db.openOrders.where('status').equals('open').count()) > 0,
    reservations: (await heldDeposits(deps)).length > 0,
    members: (await db.members.filter((m) => m.creditBalanceSen > 0).count()) > 0,
  };
}
