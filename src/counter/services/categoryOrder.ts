import type { Category } from '../db/schema';
import { actionTables, CATEGORY_ORDER_ID } from '../sync/actions';
import type { Deps } from './deps';
import { ValidationError } from './errors';
import { queueOutbox } from './outbox';

/**
 * Saves the order of the Sell categories: sortOrder becomes the position in `ids` (0, 1, 2 ...) and
 * one `category_order` action is queued with the ids in that order. Categories not named (inactive
 * ones) keep their own sortOrder. Any staff may do it: there is no PIN. An order that matches the
 * current one writes and queues nothing.
 */
export async function saveCategoryOrder(deps: Deps, ids: string[]): Promise<void> {
  if (ids.length === 0 || new Set(ids).size !== ids.length) throw new ValidationError('Pick an order for the categories');
  const { db } = deps;
  await db.transaction('rw', [...actionTables(db), db.categories], async () => {
    const found = await db.categories.bulkGet(ids);
    if (found.some((c) => c === undefined)) throw new ValidationError('A category is missing');
    const current = found as Category[];
    const changed = current.filter((c, i) => c.sortOrder !== i);
    if (changed.length === 0) return;
    await db.categories.bulkPut(current.map((c, i) => ({ ...c, sortOrder: i })));
    await queueOutbox(deps, 'category_order', CATEGORY_ORDER_ID, { ids });
  });
}
