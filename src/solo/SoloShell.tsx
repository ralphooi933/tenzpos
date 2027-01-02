// Solo mode's frame: the counter, with the back office opened over it. The setup is a bar over the back-office pages.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PGlite } from '@electric-sql/pglite';
import type { SoloHooks } from '../backoffice/deps';
import { onComputer } from '../counter/native/platform';
import { InstallLink } from '../pwa/InstallCard';
import { KeepDataWarning } from './KeepData';
import { App } from '../counter/ui/App';
import { Dialog } from '../counter/ui/components/Dialog';
import { useDeps } from '../counter/ui/DepsContext';
import { SoloMenuProvider } from '../counter/ui/SoloContext';
import { useSync } from '../counter/ui/SyncContext';
import { guideSteps, loadProgress, nextStep, officeCounts, saveProgress, stepsFor, type StepId } from './guide';
import { officeDeps } from './officeDeps';
import { saveMode } from './modeStore';
import { appMode, setEdition } from '../shared/mode';
import { BackupPage, CountsPage, PrinterPage } from './pages';
import { SetupBar, type SetupActions } from './SetupBar';
import { TestSale } from './TestSale';
import { addSampleMenu, removeSampleMenu } from './sample';
import { backOfficeUser, storageInfo, type SoloShop } from './shop';
import { setCounterShown } from '../shared/selling';
import type { BackupService } from './backup/service';
import { ApkNotice } from './ApkNotice';
import { BackupHealth } from './backup/ui/BackupHealth';
import { BackupProvider, type BackupUi } from './backup/ui/context';
import { RestoreScreen } from './backup/ui/RestoreScreen';
import { useIdleLock, useSetupGrant } from './setupGrant';
import { PinAsk, usePinAsk } from './PinAsk';
import { lazyOr } from '../shared/LoadBoundary';

const opening = <p className="fixed inset-0 z-40 bg-canvas p-6 text-2xl">Opening…</p>;
const Office = lazyOr(() => import('./Office'), 'The back office', opening);
const MoveScreen = lazyOr(() => import('./move/MoveScreen').then((m) => ({ default: m.MoveScreen })), 'Moving your shop', opening);

type View = { kind: 'counter' } | { kind: 'office'; userId: string; staffId: string } | { kind: 'restore' } | { kind: 'move' };

export interface SoloShellProps {
  db: PGlite;
  shop: SoloShop;
  logos: Map<string, string>;
  /** Just after the shop was made: start on the setup, and the owner who has just chosen the PIN is not asked for it again. */
  fresh?: { ownerStaffId: string };
  backup: BackupService;
}

export function SoloShell({ db, shop, logos, fresh, backup }: SoloShellProps) {
  const deps = useDeps();
  const { scheduler } = useSync();
  const [view, setView] = useState<View>(() => {
    if (!fresh) return { kind: 'counter' };
    window.location.hash = '#/catalog';
    return { kind: 'office', userId: shop.ownerUserId, staffId: fresh.ownerStaffId };
  });
  useEffect(() => {
    if (fresh) void saveProgress(deps, { open: true, step: 'items' });
  }, [fresh, deps]);
  const [notice, setNotice] = useState<string | null>(null);
  const grant = useSetupGrant(fresh && { staffId: fresh.ownerStaffId, owner: true });
  const { ask, whoIs, dropAsk } = usePinAsk(grant);

  const [switched, setSwitched] = useState(false);
  const toCounter = useCallback(() => {
    grant.end();
    dropAsk();
    window.location.hash = '';
    setView({ kind: 'counter' });
    scheduler?.syncNow(); // bring what changed in the back office to the counter
  }, [scheduler, grant, dropAsk]);

  /** To the counter for the setup's test sale: the way back to the setup asks for no PIN for a few minutes. */
  const toTestSale = useCallback(() => {
    grant.hold();
    dropAsk();
    window.location.hash = '';
    setView({ kind: 'counter' });
    scheduler?.syncNow();
  }, [scheduler, grant, dropAsk]);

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
      setView({ kind: 'office', userId, staffId });
    },
    [db, shop, whoIs, flush],
  );

  const openOfficeSafely = useCallback(
    (path: string) =>
      void openOffice(path).catch((e: unknown) => {
        console.error(e);
        setNotice('The back office could not open. Tap Close, then try again. If it keeps happening, close the app and open it again.');
      }),
    [openOffice],
  );

  // Read where it is used, so the back office is not built again (and its forms emptied) when the view changes.
  const inOffice = useRef(false);
  inOffice.current = view.kind === 'office';

  /** Opens the setup at a step, on the step's own page. */
  const openGuide = useCallback(
    async (id?: string) => {
      const steps = stepsFor(appMode().edition);
      const step = steps.find((s) => s.id === id) ?? steps.find((s) => s.id === 'items')!;
      await saveProgress(deps, { step: step.id, open: true });
      if (!inOffice.current) openOfficeSafely(step.path ?? '/dashboard');
      else if (step.path === null) toTestSale();
      else window.location.hash = `#${step.path}`;
    },
    [deps, openOfficeSafely, toTestSale],
  );

  /** Where the person was, or the next thing to do. */
  const resumeGuide = useCallback(async () => {
    const [steps, progress] = [await guideSteps(deps, await officeCounts(db)), await loadProgress(deps)];
    const at = steps.find((s) => s.id === progress.step);
    await openGuide(at && !at.done ? at.id : (nextStep(steps, at?.id ?? 'shop') ?? at)?.id);
  }, [deps, db, openGuide]);

  const listeners = useRef(new Set<() => void>());
  const changed = useCallback(() => listeners.current.forEach((f) => f()), []);
  const setup = useMemo<SetupActions>(
    () => ({
      open: (id) => void openGuide(id),
      async next(id) {
        const before = await guideSteps(deps, await officeCounts(db));
        if (!before.find((s) => s.id === id)?.done) {
          await saveProgress(deps, { skipped: [...new Set([...(await loadProgress(deps)).skipped, id])] });
        }
        const next = nextStep(await guideSteps(deps, await officeCounts(db)), id);
        if (next) return openGuide(next.id);
        await saveProgress(deps, { open: false });
        window.location.hash = '#/dashboard';
      },
      close: () => void saveProgress(deps, { open: false }),
      onSaved(f) {
        listeners.current.add(f);
        return () => void listeners.current.delete(f);
      },
    }),
    [deps, db, openGuide],
  );

  const staffId = view.kind === 'office' ? view.staffId : null;
  const hooks = useMemo<SoloHooks>(
    () => ({
      exit: toCounter,
      openGuide: (step) => void openGuide(step),
      setup: (path) => <SetupBar db={db} path={path} actions={setup} />,
      page: (path) =>
        path === '/settings/printer' ? (
          <PrinterPage
            staffId={staffId ?? ''}
            onClose={() =>
              void loadProgress(deps).then((p) => {
                if (p.open && p.step === 'printer') return setup.next('printer');
                window.location.hash = '#/settings';
              })
            }
          />
        ) : path === '/settings/backup' ? (
          <BackupPage />
        ) : (
          <CountsPage onCounter={toCounter} />
        ),
      sample: {
        added: async () => (await loadProgress(deps)).sample !== null,
        async add(office) {
          await saveProgress(deps, { sample: await addSampleMenu(office) });
          changed();
        },
        async remove(office) {
          const { sample } = await loadProgress(deps);
          if (sample) await removeSampleMenu(office, sample);
          await saveProgress(deps, { sample: null });
          changed();
        },
      },
      guide: async () => ({ steps: await guideSteps(deps, await officeCounts(db)), reminderDismissed: (await loadProgress(deps)).reminderDismissed }),
      dismissReminder: async () => void (await saveProgress(deps, { reminderDismissed: true })),
      storage: () => storageInfo(db),
      compact: async () => void (await db.exec('vacuum full')),
      backup: () => (
        <>
          <ApkNotice onBackup={() => void (window.location.hash = '#/settings/backup')} />
          <div className="flex flex-wrap items-center justify-between gap-x-6">
            {onComputer() && <InstallLink />}
            <BackupHealth service={backup} onSetup={() => void (window.location.hash = '#/settings/backup')} />
          </div>
        </>
      ),
      async setEdition(edition) {
        await saveMode(deps, { edition, run: 'device' });
        setEdition(edition);
      },
    }),
    [db, deps, openGuide, setup, staffId, changed, toCounter, backup],
  );

  const userId = view.kind === 'office' ? view.userId : null;
  const office = useMemo(() => (userId ? officeDeps(db, userId, logos, hooks, changed) : null), [db, userId, logos, hooks, changed]);

  // The back office locks itself like the counter does. A restore or a move can take longer than the lock
  // allows, and shows nothing private.
  useIdleLock(view.kind !== 'counter' && view.kind !== 'restore' && view.kind !== 'move', view.kind, toCounter);

  const menu = useMemo(
    () => ({
      openGuide: () => void resumeGuide(),
      openBackOffice: () => openOfficeSafely('/dashboard'),
      signedIn: grant.atCounter,
      openMove: () => void openMove(),
      status: (
        <>
          <ApkNotice onBackup={() => openOfficeSafely('/settings/backup')} />
          <BackupHealth service={backup} onSetup={() => openOfficeSafely('/settings/backup')} />
        </>
      ),
      testSale: (
        <TestSale
          onBack={() => openOfficeSafely('/dashboard')}
          onFinish={() => {
            grant.end();
            void saveProgress(deps, { open: false });
          }}
        />
      ),
      ...(onComputer() ? { banner: <KeepDataWarning onBackup={() => openOfficeSafely('/settings/backup')} /> } : {}),
    }),
    [resumeGuide, openOfficeSafely, openMove, backup, grant, deps],
  );

  const backupUi = useMemo<BackupUi>(
    () => ({
      service: backup,
      askOwner: async (always) => (await whoIs('owner', always)) !== null,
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
      {view.kind === 'restore' && (
        <div className="fixed inset-0 z-40 overflow-y-auto bg-canvas">
          <RestoreScreen deps={deps} platform={backup.platform} existing onBegin={holdForRestore} saveCurrent={async () => backup.unlocked && (await backup.backupNow({ tidy: false }))} onCancel={() => openOfficeSafely('/settings/backup')} />
        </div>
      )}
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
