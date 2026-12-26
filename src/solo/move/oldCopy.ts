// Removing the on-device shop left behind by a move. Only offered on a tablet that has moved, after the owner's PIN.
import { SOLO_DB } from '../database';
import { deleteIdb } from '../idbFs';

export async function removeOldCopy(name: string = SOLO_DB): Promise<void> {
  const listed = (await indexedDB.databases?.())?.map((d) => d.name ?? '') ?? [];
  const found = new Set(listed.filter((n) => n === `${name}-meta` || n.startsWith(`${name}-data-`)));
  if (!listed.length) for (let i = 1; i <= 50; i++) found.add(`${name}-data-${i}`);
  found.add(`${name}-meta`);
  for (const n of found) await deleteIdb(n);
}
