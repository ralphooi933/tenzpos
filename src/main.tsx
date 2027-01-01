import { StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Capacitor } from '@capacitor/core';
import { createClient } from '@supabase/supabase-js';
import './index.css';
import { PosDb } from './counter/db/schema';
import { bootstrapLocal } from './counter/db/seed';
import { realDeps, type Deps } from './counter/services/deps';
import { appleDevice, type AppleDevice } from './shared/apple';
import { browserProblem, isDesktopBrowser } from './solo/capability';
import { FirstChoice } from './solo/FirstChoice';
import { forgetMode, saveMode, storedMode } from './solo/modeStore';
import { deviceModeOffered, isEdition, setEdition, setMode, type AppMode } from './shared/mode';
import { App } from './counter/ui/App';
import { ErrorBoundary } from './counter/ui/components/ErrorBoundary';
import { DepsProvider } from './counter/ui/DepsContext';
import { kitchenRuntime, NO_SYNC, startSync, SyncProvider } from './counter/ui/SyncContext';
import { syncConfig } from './counter/sync/pull';
import { APP_VERSION } from './shared/appVersion';
import { makeNativeTransport } from './counter/native/printers';
import { installNativePrint, printSystemPage } from './counter/native/systemPrint';
import { createPrintService } from './counter/printing/service';
import { PrintProvider } from './counter/ui/PrintContext';
import { isInstalled, watchInstall } from './pwa/install';
import { leaveServiceWorker } from './pwa/updates';
import { UpdateProvider } from './counter/ui/UpdateContext';

async function startServer(deps: Deps, root: Root) {
  // A server shop always loads from its server: nothing the computer version saved may stay in between.
  if (!Capacitor.isNativePlatform() && (await leaveServiceWorker())) return;
  // Demo data (with its known PINs) only in a dev build; a real tablet starts blank and is set up by its first bind.
  await bootstrapLocal(deps, import.meta.env.DEV);
  // The shop's edition as last pulled, so the first screen is already the right one (EditionSync follows later changes).
  const edition = (await deps.db.settings.get('settings'))?.edition;
  if (isEdition(edition)) setEdition(edition);
  // Sync runs only once the device has been bound to a server (Sync tab).
  const config = await syncConfig(deps);
  const kitchen = (await deps.db.meta.get('kitchenMode'))?.value === true;
  const sync = !config
    ? NO_SYNC
    : kitchen
      ? kitchenRuntime(config, createClient(config.url, config.anonKey))
      : startSync(deps, config, createClient(config.url, config.anonKey));
  const printService = createPrintService(deps, makeNativeTransport, { appVersion: APP_VERSION, systemPrint: printSystemPage });
  installNativePrint();
  root.render(
    <StrictMode>
      <ErrorBoundary>
        <DepsProvider deps={deps}>
          <SyncProvider initial={sync} makeClient={(url, anonKey) => createClient(url, anonKey)}>
            <UpdateProvider>
              <PrintProvider service={printService}>
                <App />
              </PrintProvider>
            </UpdateProvider>
          </SyncProvider>
        </DepsProvider>
      </ErrorBoundary>
    </StrictMode>,
  );
}

/** The first-run choice (asked once, on a new tablet), then the matching start. */
async function start() {
  const deps = realDeps(new PosDb('tenzpos'));
  const native = Capacitor.isNativePlatform();
  const desktop = !native && isDesktopBrowser();
  const apple = native ? null : appleDevice();
  const saved = await storedMode(deps, deviceModeOffered(native, desktop || apple !== null));
  const { mode, restore } = saved ? { mode: saved, restore: false } : await askMode(deps, desktop, apple);
  setMode(mode);
  if (mode.run === 'device') {
    // The on-device server is a large download: only a device-mode tablet loads it.
    const { startDevice } = await import('./solo/boot');
    await startDevice(deps, root, () => void forgetMode(deps).then(() => window.location.reload()), restore);
  } else {
    await startServer(deps, root);
  }
}

async function askMode(deps: Deps, computer: boolean, apple: AppleDevice | null): Promise<{ mode: AppMode; restore: boolean }> {
  // Safari throws away a website's data after a week without a visit, and the Home Screen icon keeps its own: a shop is
  // made only there.
  const addFirst = apple !== null && !isInstalled();
  const problem = computer || (apple && !addFirst) ? await browserProblem() : null;
  return new Promise((resolve) => {
    const choose = async (mode: AppMode, restore: boolean) => {
      // This question may have waited in a forgotten tab while the shop was set up in another: what is there stays.
      const already = await storedMode(deps, true);
      if (already) return resolve({ mode: already, restore: false });
      await saveMode(deps, mode);
      resolve({ mode, restore });
    };
    root.render(
      <FirstChoice
        computer={computer}
        apple={apple}
        addFirst={addFirst}
        problem={problem}
        onChoose={(m) => void choose(m, false)}
        // A browser that cannot hold a shop cannot take one back from a backup either.
        onRestore={problem || addFirst ? undefined : () => void choose({ edition: 'full', run: 'device' }, true)}
      />,
    );
  });
}

const root = createRoot(document.getElementById('root')!);
watchInstall();

start().catch((e: unknown) => {
  console.error(e);
  root.render(
    <p role="alert" className="p-6 text-2xl font-semibold text-danger">
      Could not open the local database — restart the app
    </p>,
  );
});
