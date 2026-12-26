import type { BoDeps } from '../deps';

/* What a switch to Event would leave behind: store credit customers hold, deposits held, bills not paid. */
export interface BoOwed {
  creditSen: number;
  customers: number;
  deposits: number;
  bills: number;
}

export async function loadOwed(deps: BoDeps): Promise<BoOwed> {
  const r = await deps.gw.rpc<Partial<BoOwed> | null>('bo_event_owed', {});
  return { creditSen: Number(r?.creditSen) || 0, customers: Number(r?.customers) || 0, deposits: Number(r?.deposits) || 0, bills: Number(r?.bills) || 0 };
}
