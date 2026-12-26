// Everything on screen in device mode: first the shop set-up, then the counter with its guide and back office.
import { useMemo, useState } from 'react';
import type { PGlite } from '@electric-sql/pglite';
import type { Deps } from '../counter/services/deps';
import type { PrintService } from '../counter/printing/service';
import { bindLocal } from '../counter/sync/pull';
import { DepsProvider } from '../counter/ui/DepsContext';
import { PrintProvider } from '../counter/ui/PrintContext';
import { localRuntime, SyncProvider, type SyncRuntime } from '../counter/ui/SyncContext';
import { UpdateProvider } from '../counter/ui/UpdateContext';
import { SetupShop, type ShopForm } from './SetupShop';
import { createSoloShop, loadShop, type SoloShop } from './shop';
import { SoloShell, type SoloShellProps } from './SoloShell';
import { localTransport } from './transport';
import { webPlatform, type BackupPlatform } from './backup/platform';
import { BackupService } from './backup/service';
import { RestoreScreen } from './backup/ui/RestoreScreen';
import { SaveTrouble } from './SaveTrouble';
import { appMode } from '../shared/mode';

export interface Running {
  shop: SoloShop;
  runtime: SyncRuntime;
  fresh?: SoloShellProps['fresh'];
}

/**
 * A power cut can cost the counter its last sale while the books kept it. Receipt numbers then carry on from the higher of the
 * two, so no number is used twice. Never in the way of selling.
 */
async function continueReceiptNumbers(deps: Deps, transport: ReturnType<typeof localTransport>): Promise<void> {
  try {
    const { receiptMaxSeq } = (await transport.rpc('sync_bootstrap', {})) as { receiptMaxSeq?: number };
    await deps.db.transaction('rw', deps.db.meta, async () => {
      const seq = Number((await deps.db.meta.get('receiptSeq'))?.value ?? 0);
      if ((receiptMaxSeq ?? 0) > seq) await deps.db.meta.put({ key: 'receiptSeq', value: receiptMaxSeq });
    });
  } catch (e) {
    console.warn('could not compare receipt numbers', e);
  }
}

/** Fills the counter from the on-device server (first time) and starts delivering to it. */
export async function startCounter(deps: Deps, db: PGlite, shop: SoloShop, fresh = false): Promise<Running> {
  const transport = localTransport(db, shop.deviceUserId);
  await bindLocal(deps, transport);
  await continueReceiptNumbers(deps, transport);
  const owner = fresh ? (await deps.db.staff.toArray()).find((s) => s.role === 'owner') : undefined;
  return { shop, runtime: localRuntime(deps, transport), ...(owner ? { fresh: { ownerStaffId: owner.id } } : {}) };
}

const noClient = (): never => {
  throw new Error('There is no server in this mode');
};

export function SoloRoot({ deps, db, running: initial, logos, printService, platform, restore = false, onBack }: {
  deps: Deps;
  db: PGlite;
  running: Running | null;
  logos: Map<string, string>;
  printService: PrintService;
  platform?: BackupPlatform;
  /** The person asked to restore on the first screen. */
  restore?: boolean;
  onBack: () => void;
}) {
  const [running, setRunning] = useState(initial);
  const [restoring, setRestoring] = useState(restore);
  const backup = useMemo(() => new BackupService(deps, db, platform ?? webPlatform()), [deps, db, platform]);

  if (!running && restoring) {
    return <RestoreScreen deps={deps} platform={backup.platform} existing={false} onCancel={() => setRestoring(false)} />;
  }
  if (!running) {
    return (
      <>
      <SaveTrouble db={db} />
      <SetupShop
        onBack={onBack}
        onRestore={() => setRestoring(true)}
        onCreate={async (form: ShopForm) => {
          // A second try after the shop was saved (filling the counter failed) carries on with that shop.
          const shop = (await loadShop(db)) ?? (await createSoloShop(db, { ...form, pinIterations: deps.pinIterations, edition: appMode().edition }));
          setRunning(await startCounter(deps, db, shop, true));
        }}
      />
      </>
    );
  }
  return (
    <DepsProvider deps={deps}>
      <SyncProvider initial={running.runtime} makeClient={noClient}>
        {/* No over-the-air updates: with no server client there is nothing to ask. A new version is installed as a new app file. */}
        <UpdateProvider>
          <PrintProvider service={printService}>
            <SoloShell db={db} shop={running.shop} logos={logos} fresh={running.fresh} backup={backup} />
            <SaveTrouble db={db} />
          </PrintProvider>
        </UpdateProvider>
      </SyncProvider>
    </DepsProvider>
  );
}
