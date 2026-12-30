import { useLiveQuery } from 'dexie-react-hooks';
import { useState } from 'react';
import { BrandLogo, Button, errorBoxClass } from '../../../ui';
import type { Staff } from '../../db/schema';
import { openShift } from '../../services/shift';
import { NumberPad } from '../components/NumberPad';
import { useDeps } from '../DepsContext';
import { drawerBusy } from '../drawerWords';
import { SoloLinks } from '../SoloContext';

export function OpenShift({
  staff,
  onLock,
  beforeOpen,
  // EVENT: a day of an event opens with its starting cash and its own words.
  initialFloatSen = 0,
  title = 'Open shift',
  hint = 'Enter the opening cash float',
  button = 'Open shift',
}: {
  staff: Staff;
  onLock: () => void;
  beforeOpen: () => Promise<void>;
  initialFloatSen?: number;
  title?: string;
  hint?: string;
  button?: string;
}) {
  const deps = useDeps();
  const [floatSen, setFloatSen] = useState(initialFloatSen);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyOn = useLiveQuery(async () => (await deps.db.settings.get('settings'))?.outlet?.drawerOpenOn, [deps]);

  async function open() {
    setBusy(true);
    setError(null);
    try {
      // Pick the landing screen first so the right one renders as soon as the shift exists.
      await beforeOpen();
      await openShift(deps, staff.id, floatSen);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not open the shift');
      setBusy(false);
    }
  }

  return (
    <main className="flex h-screen flex-col items-center justify-center overflow-y-auto bg-canvas p-3">
      <BrandLogo className="mb-2" />
      <h1 className="text-[clamp(1.5rem,4.5vh,2.25rem)] leading-tight font-bold text-ink">{title}</h1>
      <p className="text-lg text-ink-2">Signed in as {staff.name}</p>
      <p className="mb-3 text-base text-ink-2">{hint}</p>
      {busyOn ? <p role="status" className={`mb-3 max-w-xl text-center text-lg font-medium ${errorBoxClass}`}>{drawerBusy(busyOn)}</p> : null}
      <NumberPad value={floatSen} onChange={setFloatSen} />
      <p role="alert" className={`my-1 min-h-6 text-lg font-medium ${error ? errorBoxClass : ''}`}>
        {error}
      </p>
      <div className="flex w-80 gap-3">
        <Button size="lg-fluid" onClick={onLock} className="flex-1 text-xl font-semibold">
          Lock
        </Button>
        <Button variant="primary" size="lg-fluid" disabled={busy} onClick={() => void open()} className="flex-[2] text-xl">
          {button}
        </Button>
      </div>
      <SoloLinks className="mt-3" />
    </main>
  );
}
