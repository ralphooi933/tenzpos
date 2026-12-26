// The strip shown while the on-device server cannot store what it was given (see saved.ts). It tries again by itself, so freeing
// space is all the person has to do.
import { useEffect, useSyncExternalStore } from 'react';
import type { PGlite } from '@electric-sql/pglite';
import { deviceWord } from '../counter/native/platform';
import { onSaveStatus, saveFailing } from './saved';

export function SaveTrouble({ db, every = 10_000 }: { db: PGlite; every?: number }) {
  const failing = useSyncExternalStore(onSaveStatus, saveFailing);
  useEffect(() => {
    if (!failing) return;
    const timer = setInterval(() => void db.syncToFs().catch(() => undefined), every);
    // Closing now would lose what is only in memory: a computer's browser asks first.
    const stay = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', stay);
    return () => {
      clearInterval(timer);
      window.removeEventListener('beforeunload', stay);
    };
  }, [failing, db, every]);
  if (!failing) return null;
  return (
    <div role="alert" aria-label="Not saved" className="fixed inset-x-0 bottom-0 z-50 border-t-2 border-danger bg-surface p-3 text-center text-lg font-semibold text-ink">
      {`Not saved yet: this ${deviceWord()}’s storage may be full. Keep TenzPOS open and delete ${deviceWord() === 'computer' ? 'files' : 'photos or apps'} you do not need. It saves by itself once there is space.`}
    </div>
  );
}
