import { indexedDB, IDBKeyRange } from 'fake-indexeddb';
import type { CartInput, PaymentMethod } from '../../src/domain';
import { PosDb } from '../../src/counter/db/schema';
import { PERMISSIONS } from '../../src/domain/permissions';
import type { Deps } from '../../src/counter/services/deps';

let dbCounter = 0;

/** Fresh fake-indexeddb database, deterministic clock (default 09:00 MYT) and sequential ids. */
export function testDeps(start = '2026-11-20T01:00:00Z'): Deps & { advance(ms: number): void } {
  const db = new PosDb(`test-db-${++dbCounter}-${Math.random().toString(36).slice(2)}`, {
    indexedDB,
    IDBKeyRange,
  });
  let t = new Date(start).getTime();
  let n = 0;
  return {
    db,
    now: () => new Date(t),
    newId: () => `id-${++n}`,
    pinIterations: 1000,
    advance(ms: number) {
      t += ms;
    },
  };
}

/** A cart of plain lines (no discounts), line ids L1, L2, ... */
export function cartOf(
  lines: Array<{ variantId: string; qty: number }>,
  paymentMethod: PaymentMethod | null = 'card',
  extra: Partial<CartInput> = {},
): CartInput {
  return {
    lines: lines.map((l, i) => ({ lineId: `L${i + 1}`, variantId: l.variantId, qty: l.qty, manualDiscount: null })),
    cartManualDiscount: null,
    voucherCode: null,
    paymentMethod,
    ...extra,
  };
}

/** Gives a staff member a Manager role on the tablet (all permissions), so UI tests can use gated actions without approval. */
export async function grantManager(deps: Deps, staffId: string): Promise<void> {
  await deps.db.roles.put({
    id: 'role-test-manager',
    name: 'Manager',
    permissions: [...PERMISSIONS],
    maxDiscountPct: 100,
    preset: 'manager',
  });
  await deps.db.staff.update(staffId, { roleId: 'role-test-manager' });
}
