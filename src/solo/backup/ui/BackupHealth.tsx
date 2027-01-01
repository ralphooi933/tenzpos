// "Last backup: today 18:02 ✓" on the counter and the back office home; a yellow banner after 2 days, red after 7.
import { useState } from 'react';
import { deviceWord } from '../../../counter/native/platform';
import { Button } from '../../../ui';
import { ahead, dayKey, health, when } from '../rules';
import type { BackupService } from '../service';
import { useBackupStatus } from './context';

export function BackupHealth({ service, onSetup, className = '' }: { service: BackupService; onSetup: () => void; className?: string }) {
  const { state, activity, unlocked } = useBackupStatus(service);
  const [busy, setBusy] = useState(false);
  if (!state) return null;
  const now = service.deps.now();
  const level = health(now, state.lastGoodAt, state.since);
  const last = state.lastGoodAt ? `Last backup: ${when(state.lastGoodAt, now)} ✓` : 'No backup yet';
  const ready = state.method !== null && unlocked && (state.method === 'drive' || service.platform.files.canAutoSave);
  const working = activity === 'waiting' ? 'Backup waits until the sale is finished…' : activity === 'working' || busy ? 'Backing up…' : null;
  /** Nothing here backs up by itself: every copy is the owner's to save. */
  const byHand = !service.platform.files.canAutoSave && state.method === 'file';
  const needsPassword = state.method !== null && state.key !== null && !unlocked && !byHand;
  /** The browser was closed since the folder was chosen: one tap lets it write there again. */
  const folder = service.platform.files.folder;
  const paused = byHand && folder?.name ? folder.name : null;
  const drive = state.method === 'drive' && service.platform.google?.ready === false;
  const remind = byHand && !paused && (state.lastGoodAt === null || dayKey(new Date(state.lastGoodAt)) !== dayKey(now));
  const dateWrong = state.dateWrong || ahead(state.lastGoodAt, now)
    ? `Check the date and time on this ${deviceWord()}: a backup is dated later than today.`
    : null;

  const now_ = async () => {
    if (paused) return void (await service.allowFolder());
    if (drive && unlocked) return void (await service.openDrive());
    if (!ready) return onSetup();
    setBusy(true);
    try {
      await service.backupNow();
    } finally {
      setBusy(false);
    }
  };

  if (level === 'ok') {
    return (
      <p role="status" aria-label="Backup" className={`flex flex-wrap items-center justify-end gap-x-3 px-4 py-1 text-sm text-ink-3 ${className}`}>
        <span>{working ?? last}</span>
        {needsPassword && (
          <button type="button" onClick={onSetup} className="min-h-10 font-semibold text-warn underline">
            Type your backup password to turn automatic backup back on
          </button>
        )}
        {paused && (
          <button type="button" onClick={() => void service.allowFolder()} className="min-h-10 font-semibold text-warn underline">
            {`Tap here to keep saving backups in “${paused}”`}
          </button>
        )}
        {drive && service.tapNeeded && !working && (
          <button type="button" onClick={() => void service.openDrive()} className="min-h-10 font-semibold text-warn underline">
            Tap here to back up to Google Drive
          </button>
        )}
        {remind && (
          <button type="button" onClick={onSetup} className="min-h-10 font-semibold text-warn underline">
            {`Save today’s copy: this ${deviceWord()} does not back up by itself`}
          </button>
        )}
        {dateWrong && <span className="font-semibold text-warn">{dateWrong}</span>}
      </p>
    );
  }
  return (
    <div
      role="alert"
      aria-label="Backup"
      className={`flex flex-wrap items-center gap-3 border-b-2 px-4 py-2 text-ink ${level === 'urgent' ? 'border-danger bg-danger/20' : 'border-warn bg-warn/20'} ${className}`}
    >
      <p className="min-w-0 flex-1 text-base font-semibold">
        {level === 'urgent'
          ? `No good backup for more than 7 days. If this ${deviceWord()} is lost or broken, your records are lost.`
          : ahead(state.lastGoodAt, now) ? 'The date of the last backup looks wrong.' : 'No good backup for more than 2 days.'}{' '}
        {byHand && !paused && `This ${deviceWord()} does not back up by itself: save a copy. `}
        {dateWrong && `${dateWrong} `}
        <span className="font-normal">{working ?? (state.lastError && ready ? state.lastError : last)}</span>
      </p>
      <Button variant="primary" disabled={working !== null} onClick={() => void now_()} className="text-base font-bold">
        {paused ? `Keep saving in “${paused}”` : byHand ? 'Save a copy' : 'Back up now'}
      </Button>
    </div>
  );
}
