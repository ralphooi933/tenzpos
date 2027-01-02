// The back-office pages that only a shop kept on this device has: its printer, its backup, and a stall's counts.
import { useLiveQuery } from 'dexie-react-hooks';
import type { ReactNode } from 'react';
import { PrinterSetup } from '../counter/ui/printerSetup';
import { useDeps } from '../counter/ui/DepsContext';
import { onComputer } from '../counter/native/platform';
import { InstallLink } from '../pwa/InstallCard';
import { BackupStep } from './BackupStep';
import { KeepDataWarning } from './KeepData';
import { PlannedCounts } from './PlannedCounts';

function Page({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="max-w-3xl">
      <h1 className="mb-4 text-[26px] font-[750] tracking-tight">{title}</h1>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

/** `staffId` is the person whose PIN opened the back office, so the screen's own permission checks apply to them. */
export function PrinterPage({ staffId, onClose }: { staffId: string; onClose: () => void }) {
  const deps = useDeps();
  const staff = useLiveQuery(() => deps.db.staff.get(staffId), [deps, staffId]);
  return <Page title="Receipt printer">{staff && <PrinterSetup staff={staff} onClose={onClose} />}</Page>;
}

export function BackupPage() {
  return (
    <Page title="Backup">
      {onComputer() && <KeepDataWarning />}
      <BackupStep />
      {onComputer() && <InstallLink />}
    </Page>
  );
}

export function CountsPage({ onCounter }: { onCounter: () => void }) {
  return (
    <Page title="How many I brought">
      <PlannedCounts onCounter={onCounter} />
    </Page>
  );
}
