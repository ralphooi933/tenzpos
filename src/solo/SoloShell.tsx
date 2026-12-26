// Solo mode's frame: the counter, with the setup guide and the back office opened over it.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { PGlite } from '@electric-sql/pglite';
import type { SoloHooks } from '../backoffice/deps';
import type { Staff } from '../counter/db/schema';
import { onComputer } from '../counter/native/platform';
import { KeepDataWarning } from './KeepData';
import { App } from '../counter/ui/App';
import { Dialog } from '../counter/ui/components/Dialog';
import { useDeps } from '../counter/ui/DepsContext';
import { SoloMenuProvider } from '../counter/ui/SoloContext';
import { useSync } from '../counter/ui/SyncContext';
import { GuideScreen, type GuideActions } from './GuideScreen';
import { guideSteps, loadProgress, saveProgress, type StepId } from './guide';
import { officeDeps } from './officeDeps';
import { saveMode } from './modeStore';
import { setEdition } from '../shared/mode';
import { PrinterStep } from './PrinterStep';
import { addSampleMenu, removeSampleMenu } from './sample';
import { backOfficeUser, storageInfo, type SoloShop } from './shop';
import { setCounterShown } from '../shared/selling';
import type { BackupService } from './backup/service';
import { BackupHealth } from './backup/ui/BackupHealth';
import { BackupProvider, type BackupUi } from './backup/ui/context';
import { RestoreScreen } from './backup/ui/RestoreScreen';
import { useIdleLock, useSetupGrant } from './setupGrant';
import { PinAsk, usePinAsk } from './PinAsk';
import { lazyOr } from '../shared/LoadBoundary';

const opening = <p className="fixed inset-0 z-40 bg-canvas p-6 text-2xl">Opening…</p>;
const Office = lazyOr(() => import('./Office'), 'The back office', opening);
const MoveScreen = lazyOr(() => import('./move/MoveScreen').then((m) => ({ default: m.MoveScreen })), 'Moving your shop', opening);

type View = { kind: 'counter' } | { kind: 'guide'; step: StepId } | { kind: 'office'; userId: string } | { kind: 'printer'; staff: Staff } | { kind: 'restore' } | { kind: 'move' };

export interface SoloShellProps {
  db: PGlite;
  shop: SoloShop;
  logos: Map<string, string>;
  /** Just after the shop was made: start on the guide, and the owner who has just chosen the PIN is not asked for it again. */
  fresh?: { ownerStaffId: string };
  backup: BackupService;
}

export function SoloShell({ db, shop, logos, fresh, backup }: SoloShellProps) {
  const deps = useDeps();
  const { scheduler } = useSync();
  const [view, setView] = useState<View>(fresh ? { kind: 'guide', step: 'items' } : { kind: 'counter' });
  const [notice, setNotice] = useState<string | null>(null);
  /** The owner staff id while the first set-up lasts. */
  const grant = useSetupGrant(fresh?.ownerStaffId);
  const { ask, whoIs, dropAsk } = usePinAsk(grant);

  const [switched, setSwitched] = useState(false);
  const toCounter = useCallback(() => {
    grant.end();
    dropAsk();
    window.location.hash = '';
    setView({ kind: 'counter' });
    scheduler?.syncNow(); // bring what changed in the back office to the counter
  }, [scheduler, grant, dropAsk]);

  const openGuide = useCallback(
    async (step?: string) => {
      const next = (step ?? (await loadProgress(deps)).step) as StepId;
      await saveProgress(deps, { step: next });
      window.location.hash = '';
      setView({ kind: 'guide', step: next });
    },
    [deps],
  );

  /** Always asks, even during the first set-up: moving the shop is the owner's decision. */
  const openMove = useCallback(async () => {
    const staffId = await whoIs('owner', true);
    if (!staffId) return;
    window.location.hash = '';
    setView({ kind: 'move' });
  }, [whoIs]);
  // A move that was interrupted at its last steps is offered again when the app opens. Closing the PIN box goes back to selling.
  useEffect(() => {
    let live = true;
    void deps.db.meta.get('soloMove').then((m) => {
      if (live && (m?.value as { finishing?: boolean } | undefined)?.finishing) void openMove();
    });
    return () => {
      live = false;
    };
  }, [deps, openMove]);

  // Automatic backups run while the app is open.
  useEffect(() => {
    backup.scheduler = scheduler;
    backup.start();
    return () => backup.stop();
  }, [backup, scheduler]);
  // A cart left under the guide or the back office is not a sale in progress.
  useEffect(() => {
    setCounterShown(view.kind === 'counter');
    return () => setCounterShown(true);
  }, [view.kind]);

  /** Waits a moment for the latest sales to reach the records, so the back office shows them. */
  const flush = useCallback(async () => {
    scheduler?.syncNow();
    for (let i = 0; i < 30 && (await deps.db.outbox.count()) > 0; i++) await new Promise((r) => setTimeout(r, 100));
  }, [deps, scheduler]);

  const openOffice = useCallback(
    async (path: string) => {
      const staffId = await whoIs('office');
      if (!staffId) return;
      await flush();
      const userId = await backOfficeUser(db, shop, staffId);
      if (!userId) {
        setNotice('This PIN cannot open the back office. Ask the owner.');
        return;
      }
      window.location.hash = `#${path}`;
      setView({ kind: 'office', userId });
    },
    [db, shop, whoIs, flush],
  );

  const hooks = useMemo<SoloHooks>(
    () => ({
      exit: toCounter,
      openGuide: (step) => void openGuide(step),
      guide: async () => ({ steps: await guideSteps(deps), reminderDismissed: (await loadProgress(deps)).reminderDismissed }),
      dismissReminder: async () => void (await saveProgress(deps, { reminderDismissed: true })),
      storage: () => storageInfo(db),
      compact: async () => void (await db.exec('vacuum full')),
      backup: () => <BackupHealth service={backup} onSetup={() => void openGuide('backup')} className="mb-3 rounded-xl" />,
      async setEdition(edition) {
        await saveMode(deps, { edition, run: 'device' });
        setEdition(edition);
      },
    }),
    [db, deps, openGuide, toCounter, backup],
  );

  const openOfficeSafely = useCallback(
    (path: string) =>
      void openOffice(path).catch((e: unknown) => {
        console.error(e);
        setNotice('The back office could not open. Tap Close, then try again. If it keeps happening, close the app and open it again.');
      }),
    [openOffice],
  );

  const userId = view.kind === 'office' ? view.userId : null;
  const office = useMemo(() => (userId ? officeDeps(db, userId, logos, hooks) : null), [db, userId, logos, hooks]);

  const openPrinter = async () => {
    const staffId = await whoIs('office');
    const staff = staffId ? await deps.db.staff.get(staffId) : undefined;
    if (staff) setView({ kind: 'printer', staff });
  };

  const actions: GuideActions = {
    openOffice: openOfficeSafely,
    openPrinter: () => void openPrinter(),
    async addSample() {
      if (!(await whoIs('owner'))) return;
      const owner = officeDeps(db, shop.ownerUserId, logos);
      await saveProgress(deps, { sample: await addSampleMenu(owner) });
      await flush();
    },
    async removeSample() {
      const { sample } = await loadProgress(deps);
      if (!sample || !(await whoIs('owner'))) return;
      await removeSampleMenu(officeDeps(db, shop.ownerUserId, logos), sample);
      await saveProgress(deps, { sample: null });
      await flush();
    },
    close: toCounter,
  };

  // The guide and the back office lock themselves like the counter does. A restore or a move can take longer than the lock
  // allows, and shows nothing private.
  useIdleLock(view.kind !== 'counter' && view.kind !== 'restore' && view.kind !== 'move', view.kind, toCounter);

  const menu = useMemo(
    () => ({
      openGuide: () => void openGuide(),
      openBackOffice: () => openOfficeSafely('/dashboard'),
      openMove: () => void openMove(),
      status: <BackupHealth service={backup} onSetup={() => void openGuide('backup')} />,
      ...(onComputer() ? { banner: <KeepDataWarning onBackup={() => void openGuide('backup')} /> } : {}),
    }),
    [openGuide, openOfficeSafely, openMove, backup],
  );

  const backupUi = useMemo<BackupUi>(
    () => ({
      service: backup,
      askOwner: async () => (await whoIs('owner')) !== null,
      openRestore: () => setView({ kind: 'restore' }),
    }),
    [backup, whoIs],
  );

  /** Nothing may write while a restore is being prepared. */
  const holdForRestore = () => {
    backup.stop();
    scheduler?.stop();
    return () => {
      scheduler?.start();
      backup.start();
    };
  };

  return (
    <BackupProvider value={backupUi}>
      {/* The counter stays mounted underneath: the signed-in cashier and the cart are still there on return. */}
      {/* Once the tablet has switched to a server, nothing of the Solo counter may run again. */}
      <div hidden={view.kind !== 'counter'}>
        {!switched && (
          <SoloMenuProvider value={menu}>
            <App />
          </SoloMenuProvider>
        )}
      </div>
      {view.kind === 'guide' && (
        <GuideScreen step={view.step} onStep={(step) => void openGuide(step)} actions={actions} />
      )}
      {view.kind === 'restore' && (
        <div className="fixed inset-0 z-40 overflow-y-auto bg-canvas">
          <RestoreScreen deps={deps} platform={backup.platform} existing onBegin={holdForRestore} saveCurrent={async () => backup.unlocked && (await backup.backupNow({ tidy: false }))} onCancel={() => void openGuide('backup')} />
        </div>
      )}
      {view.kind === 'printer' && <PrinterStep staff={view.staff} onClose={() => void openGuide('printer')} />}
      {view.kind === 'move' && (
        <MoveScreen
          deps={deps}
          db={db}
          shop={shop}
          backup={backup}
          flush={flush}
          hold={async () => {
            const resume = holdForRestore();
            await scheduler?.settled();
            return resume;
          }}
          onClose={toCounter}
          leaveCounter={() => setSwitched(true)}
          onSwitched={() => window.location.reload()}
        />
      )}
      {view.kind === 'office' && office && (
        <Office key={view.userId} deps={office} />
      )}
      {ask && <PinAsk ask={ask} />}
      {notice && (
        <Dialog title="Back office" onClose={() => setNotice(null)}>
          <p className="text-lg">{notice}</p>
        </Dialog>
      )}
    </BackupProvider>
  );
}
