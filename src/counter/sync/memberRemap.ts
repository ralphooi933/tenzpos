import type { OutboxRow, PosDb } from '../db/schema';

/** The Dexie tables remapMember reads and writes: a caller's own transaction must include all of them. */
export function memberRemapTables(db: PosDb) {
  return [db.outbox, db.sales, db.memberTopups, db.members, db.syncProblems, db.syncConflicts];
}

function remapAction(row: OutboxRow, from: string, to: string): OutboxRow | null {
  const p = row.payload;
  if (p.kind === 'sale' && p.sale.memberId === from) return { ...row, payload: { ...p, sale: { ...p.sale, memberId: to } } };
  if (p.kind === 'member_topup' && p.topup.memberId === from) return { ...row, payload: { ...p, topup: { ...p.topup, memberId: to } } };
  return null;
}

/**
 * Points everything that names the member `from` at the member `to` (the server already had that phone), then drops the
 * temporary local member. One place for every reference: queued sale and top-up actions, the problem list's copies of
 * them, saved sales and top-ups. Safe to run twice. Call inside a transaction over memberRemapTables(db).
 */
export async function remapMember(db: PosDb, from: string, to: string): Promise<void> {
  if (from === to) return;
  for (const row of await db.outbox.toArray()) {
    const next = remapAction(row, from, to);
    if (next) await db.outbox.put(next);
  }
  for (const pr of await db.syncProblems.toArray()) {
    const next = remapAction(pr.row, from, to);
    if (next) await db.syncProblems.put({ ...pr, row: next });
  }
  await db.sales.filter((x) => x.memberId === from).modify({ memberId: to });
  await db.memberTopups.where('memberId').equals(from).modify({ memberId: to });
  await db.members.delete(from);
}
