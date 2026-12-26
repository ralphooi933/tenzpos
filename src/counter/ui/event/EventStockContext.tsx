import { createContext, useContext, type ReactNode } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEdition } from '../../../shared/useEdition';
import { countText, type EventLeft } from '../../../domain/events';
import { eventStock } from '../../services/events';
import { useDeps } from '../DepsContext';

const Ctx = createContext<Record<string, EventLeft>>({});

/** One live read of the event's counts for the whole counter; empty when no event is on. */
export function EventStockProvider({ children }: { children: ReactNode }) {
  const deps = useDeps();
  const edition = useEdition();
  const stock = useLiveQuery(() => (edition === 'event' ? eventStock(deps) : Promise.resolve({})), [deps, edition]);
  return <Ctx.Provider value={stock ?? {}}>{children}</Ctx.Provider>;
}

export const useEventStock = (): Record<string, EventLeft> => useContext(Ctx);

const chip = 'mb-1.5 self-start rounded-full px-2.5 py-0.5 text-[13px] font-bold';

/** "12 left", "Only 3 left" or "Sold out" on an item tile. */
export function EventTileNote({ variantIds }: { variantIds: string[] }) {
  const stock = useEventStock();
  const counted = variantIds.flatMap((id) => (stock[id] ? [stock[id]] : []));
  if (counted.length === 0) return null;
  const all = counted.length === variantIds.length;
  if (all && counted.every((c) => c.soldOut)) return <span className={`${chip} bg-danger/20 text-danger`}>Sold out</span>;
  if (variantIds.length > 1) {
    return counted.some((c) => c.soldOut || c.low) ? <span className={`${chip} bg-warn/20 text-warn`}>Running low</span> : null;
  }
  const c = counted[0]!;
  return <span className={`${chip} ${c.low ? 'bg-warn/20 text-warn' : 'bg-sunk text-ink-2'}`}>{c.low ? `Only ${countText(c.left, !!c.weighed)} left` : `${countText(c.left, !!c.weighed)} left`}</span>;
}
