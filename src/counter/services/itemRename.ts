import { actionTables } from '../sync/actions';
import type { Deps } from './deps';
import { ValidationError } from './errors';
import { queueOutbox } from './outbox';
import { ITEM_NAME_MAX } from './catalogItem';

export interface RenameItemArgs {
  itemId: string;
  name: string;
  /** The owner who approved the rename (signed in, or typed the PIN). The server checks it. */
  approvedBy: string;
}

/** The trimmed name when it is acceptable for `itemId`, else a ValidationError (empty, too long, or used in its category). */
export async function checkItemName(deps: Deps, itemId: string, raw: string): Promise<string> {
  const name = raw.trim();
  if (name === '') throw new ValidationError('Enter a name');
  if (name.length > ITEM_NAME_MAX) throw new ValidationError(`Name can be at most ${ITEM_NAME_MAX} characters`);
  const item = await deps.db.items.get(itemId);
  if (!item) throw new ValidationError('Item not found');
  const clash = await deps.db.items
    .filter((i) => i.id !== itemId && i.active && i.categoryId === item.categoryId && i.name.trim().toLowerCase() === name.toLowerCase())
    .count();
  if (clash > 0) throw new ValidationError('Another item in this category already has that name');
  return name;
}

/**
 * Renames an item and queues one `item_rename` action. A single-variant item (exactly one regular, non-clearance
 * variant, named like the item) has its variant renamed too, so the cart, receipts and tiles agree; named
 * variants (flavours, sizes) are left alone. The caller has already checked the owner (signed in,
 * or the PIN) and passes the owner's staff id. The same name writes and queues nothing.
 */
export async function renameItem(deps: Deps, args: RenameItemArgs): Promise<void> {
  const { db } = deps;
  await db.transaction('rw', actionTables(db), async () => {
    const name = await checkItemName(deps, args.itemId, args.name);
    const item = (await db.items.get(args.itemId))!;
    if (item.name === name) return;
    const variants = await db.variants.filter((v) => v.itemId === item.id).toArray();
    const regular = variants.filter((v) => !v.isClearance);
    const only = regular.length === 1 && regular[0]!.name === item.name ? regular[0]! : null;
    await db.items.put({ ...item, name });
    if (only) await db.variants.put({ ...only, name });
    await queueOutbox(deps, 'item_rename', item.id, { name, variantId: only?.id ?? null, approvedBy: args.approvedBy });
  });
}
