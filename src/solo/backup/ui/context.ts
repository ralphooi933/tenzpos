// What the backup screens share: the service, the owner's PIN box, and a way to the restore screen.
import { createContext, useContext, useEffect, useReducer } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { BackupService } from '../service';

export interface BackupUi {
  service: BackupService;
  /** Asks for the owner's PIN, unless the owner's own PIN opened the back office (`always`: even then). False when the box was closed. */
  askOwner(always?: boolean): Promise<boolean>;
  openRestore(): void;
}

const Ctx = createContext<BackupUi | null>(null);
export const BackupProvider = Ctx.Provider;
export const useBackupUi = (): BackupUi | null => useContext(Ctx);

/** The saved state and what is happening right now, both live. Also re-rendered each minute, as ages grow. */
export function useBackupStatus(service: BackupService) {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const off = service.subscribe(bump);
    const timer = setInterval(bump, 60_000);
    return () => {
      off();
      clearInterval(timer);
    };
  }, [service]);
  const state = useLiveQuery(() => service.state(), [service]);
  return { state, activity: service.activity, unlocked: service.unlocked };
}
