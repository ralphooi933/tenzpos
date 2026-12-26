import type { CollectDetails } from '../../components/CollectDialog';

const COLLECT_KEY = 'collectDraft';

/** The Collect choice survives a reload or a tab switch while the cart does. */
export function readCollect(): CollectDetails | null {
  try {
    const d = JSON.parse(sessionStorage.getItem(COLLECT_KEY) ?? 'null') as Record<string, unknown> | null;
    if (d && typeof d.pickupAt === 'string' && typeof d.customerName === 'string' && typeof d.phone === 'string') {
      return { pickupAt: d.pickupAt, customerName: d.customerName, phone: d.phone, notes: typeof d.notes === 'string' ? d.notes : '' };
    }
  } catch {
    // Unreadable or blocked storage: start with Now.
  }
  return null;
}

export function writeCollect(c: CollectDetails | null): void {
  try {
    if (c === null) sessionStorage.removeItem(COLLECT_KEY);
    else sessionStorage.setItem(COLLECT_KEY, JSON.stringify(c));
  } catch {
    // Storage blocked or full: the choice just won't survive a reload.
  }
}
