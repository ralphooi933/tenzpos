// The warning that stays on screen while the browser has not promised to keep the shop's data.
import { useEffect, useState, type ReactNode } from 'react';
import { Button } from '../ui';
import type { BackupService } from './backup/service';
import { useBackupStatus, useBackupUi } from './backup/ui/context';
import { askToKeep, isKept, mayDelete, onKeptChange } from './persist';

/** Gone once there is a backup: then a browser that clears its data no longer costs the shop anything that matters. */
export function KeepDataWarning(props: { storage?: StorageManager | undefined; onBackup?: () => void }) {
  const ui = useBackupUi();
  return ui ? <UnlessBackedUp service={ui.service}><Warning {...props} /></UnlessBackedUp> : <Warning {...props} />;
}

function UnlessBackedUp({ service, children }: { service: BackupService; children: ReactNode }) {
  const { state } = useBackupStatus(service);
  return state && !state.lastGoodAt ? children : null;
}

function Warning({ storage = navigator.storage, onBackup }: {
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
      {/* The same press asks the browser to keep the data: some browsers only ask the person when they tap something. */}
      {onBackup && (
        <Button
          onClick={() => {
            void askToKeep(storage);
            onBackup();
          }}
        >
          Turn on backup
        </Button>
      )}
    </div>
  );
}
