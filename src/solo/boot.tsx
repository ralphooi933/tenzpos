// Starts device mode. Loaded only when this tablet uses it, so a server tablet carries none of it.
import { StrictMode } from 'react';
import type { Root } from 'react-dom/client';
import type { Deps } from '../counter/services/deps';
import { ensureBlankSettings } from '../counter/db/seed';
import { createUpdater } from '../counter/update/updater';
import { createPrintService } from '../counter/printing/service';
import { makeNativeTransport } from '../counter/native/printers';
import { deviceWord, onComputer } from '../counter/native/platform';
import { installNativePrint, printSystemPage } from '../counter/native/systemPrint';
import { ErrorBoundary } from '../counter/ui/components/ErrorBoundary';
import { Button } from '../ui';
import { APP_VERSION } from '../shared/appVersion';
import { setEdition, setLogoResolver } from '../shared/mode';
import { storedMode } from './modeStore';
import { onlyCopy } from './onlyCopy';
import { askToKeep } from './persist';
import { UpdateNotice } from '../pwa/UpdateNotice';
import { startUpdates } from '../pwa/updates';
import { MissingDataError, NewerDataError, openSoloDb, UpdateFailedError } from './database';
import { allFiles, loadShop, readFile } from './shop';
import { backupPlatform } from './backup/platform';
import { finishPendingRestore } from './backup/restore';
import { SoloRoot, startCounter } from './SoloRoot';

/** What happened and what to tap, in plain words. */
export function startProblem(e: unknown, computer = onComputer(), device = deviceWord()): string {
  const apple = device === 'iPad' || device === 'iPhone';
  if (e instanceof UpdateFailedError && computer) {
    return 'The update could not finish. Your shop’s data is safe and has not changed. Tap Try again. If it still fails, tell us, and tap Update now when a new version appears.';
  }
  if (e instanceof UpdateFailedError) {
    return 'The update could not finish. Your shop’s data is safe and has not changed. Tap Try again. If it still fails, install the version of TenzPOS you had before, and tell us.';
  }
  if (e instanceof MissingDataError && computer && apple) {
    return `Your shop’s data could not be found on this ${device}. Nothing new has been written. Close TenzPOS and open it again from the same icon you used before.`;
  }
  if (e instanceof MissingDataError && computer) {
    return 'Your shop’s data could not be found in this browser. It may have been removed when browsing data was cleared. Nothing new has been written. Close the browser and open TenzPOS again, in the same browser you used before.';
  }
  if (e instanceof NewerDataError) {
    return 'This app is older than your shop’s data. Install the newest TenzPOS, then open it again. Your data has not changed.';
  }
  if (e instanceof MissingDataError) {
    return 'Your shop’s data could not be found on this tablet. It may have been cleared in the tablet’s settings. Nothing new has been written. Close the app, restart the tablet and open TenzPOS again.';
  }
  if (computer && apple) return `TenzPOS could not open your shop. Close TenzPOS and Safari, then open it again from its icon. If the ${device} is full, delete some photos or apps first.`;
  if (computer) return 'TenzPOS could not open your shop. Close every TenzPOS window, then open it again. If the computer’s disk is full, delete some files first.';
  return 'TenzPOS could not open your shop. Restart the tablet, then open TenzPOS again. If the tablet is full, delete some photos or apps first.';
}

function Screen({ title, text, retry }: { title: string; text?: string; retry?: boolean }) {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-canvas p-8 text-center text-ink">
      <h1 className="text-3xl font-bold">{title}</h1>
      {text && <p role={retry ? 'alert' : 'status'} className="max-w-xl text-xl text-ink-2">{text}</p>}
      {retry && (
        <Button variant="primary" className="min-h-14 px-8 text-xl font-bold" onClick={() => window.location.reload()}>
          Try again
        </Button>
      )}
      <UpdateNotice />
    </main>
  );
}

export async function startDevice(deps: Deps, root: Root, onBack: () => void, restore = false): Promise<void> {
  const started = performance.now();
  deps.db.strictDurability();
  root.render(<Screen title="Opening your shop…" />);
  // Tell the app updater this version started (the first set-up can take longer than it waits).
  void createUpdater()?.notifyReady().catch(() => undefined);
  try {
    if (!(await onlyCopy())) {
      root.render(
        <Screen title="TenzPOS is already open in another tab" text="Use that tab, or close it and then tap Try again." retry />,
      );
      return;
    }
    // Ask the tablet or browser not to clear the data when it is short of space. Not awaited: a browser may ask the person.
    void askToKeep();
    // A restore that was prepared before the restart is carried out before anything reads the data.
    await finishPendingRestore(deps.db);
    // The restored shop may be an event, whatever was chosen on this device before.
    const kept = await storedMode(deps, true);
    if (kept) setEdition(kept.edition);
    await ensureBlankSettings(deps);
    const db = await openSoloDb({
      onProgress: (done, total) =>
        root.render(<Screen title={`Getting your ${deviceWord()} ready…`} text={`This happens once. Please keep the app open. ${Math.round((done / total) * 100)}%`} />),
    });
    const logos = await allFiles(db);
    setLogoResolver((path) => readFile(db, path));
    const shop = await loadShop(db);
    const running = shop ? await startCounter(deps, db, shop) : null;
    const platform = await backupPlatform();
    const printService = createPrintService(deps, makeNativeTransport, { appVersion: APP_VERSION, systemPrint: printSystemPage });
    installNativePrint();
    // The computer version saves itself for use without internet. Not in development, where files change under it.
    if (onComputer() && import.meta.env.PROD) void startUpdates();
    console.info(`solo start ${Math.round(performance.now() - started)} ms`);
    root.render(
      <StrictMode>
        <ErrorBoundary>
          <SoloRoot
            deps={deps}
            db={db}
            running={running}
            logos={logos}
            printService={printService}
            platform={platform}
            restore={restore}
            onBack={onBack}
          />
          <UpdateNotice />
        </ErrorBoundary>
      </StrictMode>,
    );
  } catch (e) {
    console.error(e);
    if (onComputer() && import.meta.env.PROD) void startUpdates();
    root.render(<Screen title="Something went wrong" text={startProblem(e)} retry />);
  }
}
