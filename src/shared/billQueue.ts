import Dexie, { type Table } from 'dexie';
import { PHOTO_ROOM_HELP } from './billPhoto';

/*
 * Bills and photos taken on this device that the server has not answered for yet. Kept in the device's own store (apart from the
 * till's), so a photo taken offline is not lost, and removed only after the server has it. Everything sent can be sent again:
 * the server recognises it by its request id.
 */

export interface QueuedSend {
  id: string;
  /** The server call and its single argument `p`. */
  fn: 'bill_counter_draft' | 'bill_counter_photo' | 'bo_ap_photo' | 'bo_money_write';
  p: Record<string, unknown>;
  /** What this belongs to (the bill's request id or id), and a label to show. */
  bill: string;
  label: string;
  createdAt: number;
  /** The shop it was made for, the only one it is ever sent to. Absent when the device did not know its shop. */
  shop?: string;
  /** Why the server would not take it; it stays until the person removes it. */
  problem?: string;
}

class Queue extends Dexie {
  sends!: Table<QueuedSend, string>;
  constructor() {
    super('tenzpos-bill-photos');
    this.version(1).stores({ sends: 'id, createdAt, bill' });
  }
}

let db: Queue | null = null;
const queue = () => (db ??= new Queue());

export const queueSends = (items: QueuedSend[]) => queue().sends.bulkPut(items).then(() => undefined);
export const queued = () => queue().sends.orderBy('createdAt').toArray();
/** The person's own "Remove". A bill's photos go with the bill they were taken for: without it they have nowhere to go. */
export async function dropSend(id: string): Promise<void> {
  const item = await queue().sends.get(id);
  if (item?.fn === 'bill_counter_draft') await queue().sends.where('bill').equals(item.bill).delete();
  else await queue().sends.delete(id);
}
/** Tries a refused one again: what stood in the way may be gone. */
export const retrySend = (id: string) => queue().sends.update(id, { problem: undefined }).then(() => undefined);
/** Says which shop a send without one belongs to. */
export const claimSend = (bill: string, shop: string) => queue().sends.where('bill').equals(bill).modify({ shop }).then(() => undefined);
/** A Solo shop became a server shop, where its records have other ids: what is waiting goes along. `convert` maps the ids in a text. */
export async function moveSends(from: string, to: string, convert: (text: string) => Promise<string>): Promise<void> {
  for (const old of (await queued()).filter((s) => s.shop === from)) {
    const moved = { ...(JSON.parse(await convert(JSON.stringify(old))) as QueuedSend), shop: to };
    await queue().transaction('rw', queue().sends, async () => {
      await queue().sends.delete(old.id);
      await queue().sends.put(moved);
    });
  }
}
/** Made for the shop that is open. */
export const ofShop = (s: QueuedSend, shop: string | null | undefined) => (s.shop ?? null) === (shop ?? null);
export const clearQueue = () => queue().sends.clear();

export interface SendResult {
  /** Still on this device. */
  waiting: number;
  /** Refused by the server, or over the photo limit. */
  problems: QueuedSend[];
}

let tail: Promise<unknown> = Promise.resolve();

/**
 * Sends what is waiting, oldest first. `send` resolves with the server's answer; `refused` says whether an error means the
 * server will never take it (anything else is tried again later). `only` picks what this caller may send, and is asked again
 * before each one. Runs queue up behind each other, so no item is sent twice at once and no caller's items are skipped.
 */
export function sendQueued(
  send: (fn: QueuedSend['fn'], p: Record<string, unknown>) => Promise<unknown>,
  refused: (e: unknown) => string | null,
  only: (s: QueuedSend) => boolean | Promise<boolean> = () => true,
): Promise<SendResult> {
  const mine = async () => {
    const all = await queued();
    const keep = await Promise.all(all.map(only));
    return all.filter((_, i) => keep[i]);
  };
  const run = tail.then(async () => {
    const blocked = new Set<string>();
    for (const item of await queued()) {
      if (!(await only(item))) continue;
      // A refused bill holds its photos back, on this run and every later one.
      if (item.problem && item.fn === 'bill_counter_draft') blocked.add(item.bill);
      if (item.problem || blocked.has(item.bill)) continue;
      try {
        const answer = (await send(item.fn, item.p)) as { status?: string } | null;
        if (answer?.status === 'limit') {
          await queue().sends.update(item.id, { problem: 'The photo limit for this year is used up.' });
        } else if (answer?.status === 'full') {
          await queue().sends.update(item.id, { problem: `The space for photos on this device is full. ${PHOTO_ROOM_HELP}` });
        // Only what was sent: a bill's photos are still to go.
        } else await queue().sends.delete(item.id);
      } catch (e) {
        const why = refused(e);
        // Offline or a passing fault: nothing after it for this bill goes first.
        if (why === null) blocked.add(item.bill);
        else {
          await queue().sends.update(item.id, { problem: why });
          if (item.fn === 'bill_counter_draft') blocked.add(item.bill);
        }
      }
    }
    const left = await mine();
    return { waiting: left.filter((s) => !s.problem).length, problems: left.filter((s) => s.problem) };
  });
  tail = run.catch(() => undefined);
  return run;
}
