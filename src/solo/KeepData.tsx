// The warning that stays on screen while the browser has not promised to keep the shop's data.
import { useEffect, useState } from 'react';
import { appleDevice } from '../shared/apple';
import { Button } from '../ui';
import { askToKeep, isKept, mayDelete, onKeptChange } from './persist';

export function KeepDataWarning({ storage = navigator.storage, onBackup }: {
  storage?: StorageManager | undefined;
  /** Where "Turn on backup" leads. */
  onBackup?: () => void;
}) {
  const [kept, setKept] = useState<boolean | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    const look = () => void isKept(storage).then((k) => live && setKept(k));
    look();
    const stop = onKeptChange(look);
    return () => {
      live = false;
      stop();
    };
  }, [storage]);
  // Nothing while asking; a browser that cannot say gets the warning too.
  if (kept === undefined || kept === true) return null;
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 border-b border-warn/50 bg-warn/10 px-4 py-2 text-base font-semibold text-warn print:hidden">
      <p className="min-w-56 flex-1">{mayDelete()}</p>
      {onBackup && <Button onClick={onBackup}>Turn on backup</Button>}
      {/* Installing the app or using it for a while can change the browser's answer. */}
      <Button onClick={() => void askToKeep(storage)}>{appleDevice() ? 'Ask again' : 'Ask the browser again'}</Button>
    </div>
  );
}
