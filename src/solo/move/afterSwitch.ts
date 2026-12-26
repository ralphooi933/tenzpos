// What the switch leaves to be done on the tablet, noted in the counter's own data by the same transaction as the switch.
import type { PosDb } from '../../counter/db/schema';
import { moveSends } from '../../shared/billQueue';
import { remapText } from './ids';
import type { PhotoProblem } from './photos';

/** `{ from, to }`, the old and new shop ids, while what was waiting to be sent has not been handed over. */
export const QUEUE_MOVE_KEY = 'soloQueueMove';

/** Hands the waiting bills and photos to the new shop. Called by the switch and at every start; repeating changes nothing. */
export async function finishQueueMove(db: PosDb): Promise<void> {
  const move = (await db.meta.get(QUEUE_MOVE_KEY))?.value as { from: string; to: string } | undefined;
  if (!move) return;
  await moveSends(move.from, move.to, (text) => remapText(move.to, text, { [move.from]: move.to }));
  await db.meta.delete(QUEUE_MOVE_KEY);
}

/** What `soloMoved` holds. */
export interface Moved {
  at: string;
  /** The server and the shop the tablet moved to. */
  url?: string;
  anonKey?: string;
  shop?: string;
  /** Photos of the old copy the server is not known to have. */
  photosLeft?: number;
}

/**
 * Notes what a try at sending left behind (null: the server has every photo). What the server answered is stored as it is;
 * a try that never reached it confirms nothing, so the earlier note stays.
 */
export async function noteLeft(db: PosDb, problem: PhotoProblem | null): Promise<void> {
  await db.transaction('rw', db.meta, async () => {
    const moved = (await db.meta.get('soloMoved'))?.value as Moved | undefined;
    if (!moved) return;
    const photosLeft = problem?.unconfirmed ? moved.photosLeft || problem.left : (problem?.left ?? 0);
    await db.meta.put({ key: 'soloMoved', value: { ...moved, photosLeft } });
  });
}
