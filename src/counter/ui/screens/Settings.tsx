import { useEffect, useState, type ReactNode } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { queued } from '../../../shared/billQueue';
import { useEdition } from '../../../shared/useEdition';
import type { Staff } from '../../db/schema';
import { Button, Icon, Panel } from '../../../ui';
import { onDevice } from '../../../shared/mode';
import { useDeps } from '../DepsContext';
import { useApproval } from '../components/Approval';
import { OwnerPinDialog } from '../components/OwnerPinDialog';
import { SubScreen } from '../components/SubScreen';
import { SyncBadge } from '../components/SyncBadge';
import { useSync } from '../SyncContext';
import type { ScreenId } from '../App';
import { KitchenPrinters } from '../kitchen/KitchenPrinters';
import { PrinterSettings } from './PrinterSettings';
import { SyncSettings } from './SyncSettings';
import { OldCopy } from './OldCopy';
import { useSoloMenu } from '../SoloContext';

const btn = 'text-lg font-semibold';

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Panel className="space-y-3 p-5 text-ink">
      <h2 className="text-2xl font-bold">{title}</h2>
      {children}
    </Panel>
  );
}

type DriveNote = { ok: boolean; text: string } | null;

/** Saves today's sales so far to Google Drive through the daily-report function. Hidden until the device is bound. */
function DriveReport() {
  const { client } = useSync();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<DriveNote>(null);
  if (!client) return null;

  async function save() {
    if (!client) return;
    setBusy(true);
    setNote(null);
    try {
      const { data, error } = await client.functions.invoke('daily-report', { body: { mode: 'today' } });
      if (error) {
        const offline = (error as { name?: string }).name === 'FunctionsFetchError';
        setNote({ ok: false, text: offline ? 'No connection. Try again when online' : "Couldn't save the report. Try again later" });
        return;
      }
      const outcome = (data as { outcome?: string } | null)?.outcome;
      if (outcome === 'saved') setNote({ ok: true, text: 'Saved to Google Drive' });
      else if (outcome === 'not_configured') setNote({ ok: false, text: 'Drive report is not set up yet' });
      else if (outcome === 'limit_reached') setNote({ ok: false, text: 'Limit reached for today' });
      else setNote({ ok: false, text: "Couldn't save the report. Try again later" });
    } catch (e) {
      setNote({ ok: false, text: e instanceof TypeError ? 'No connection. Try again when online' : "Couldn't save the report. Try again later" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Daily report">
      <Button variant="secondary" onClick={() => void save()} disabled={busy} className={btn}>
        Save today&apos;s report to Drive
      </Button>
      {note && (
        <p role="status" className={`text-lg ${note.ok ? 'text-live' : 'text-ink-2'}`}>
          {note.text}
        </p>
      )}
    </Card>
  );
}

/**
 * Whether to offer "Photograph a bill": not in the Event edition, nor on a plan without bookkeeping. The server's last
 * answer is remembered for when there is no connection, and anything still waiting keeps the way in.
 */
function useBillsOffered(): boolean {
  const { transport } = useSync();
  const { db } = useDeps();
  const edition = useEdition();
  const [available, setAvailable] = useState(true);
  useEffect(() => {
    let live = true;
    void (async () => {
      let answer = (await db.meta.get('booksAvailable'))?.value !== false;
      if (live) setAvailable(answer);
      try {
        if (transport) {
          const info = (await transport.rpc('bill_counter_info', { p: {} })) as { available?: boolean };
          answer = info.available !== false;
          await db.meta.put({ key: 'booksAvailable', value: answer });
        }
      } catch {
        // Offline: the remembered answer stands.
      }
      const waiting = (await queued()).some((s) => s.fn.startsWith('bill_counter_'));
      if (live) setAvailable(answer || waiting);
    })().catch(() => undefined);
    return () => {
      live = false;
    };
  }, [transport, db]);
  return edition === 'full' && available;
}

/** The staff, sync, shift, printer and owner tools, all in one place. Only the owner section asks for the owner PIN. */
export function Settings({ staff, onLock, onGo }: { staff: Staff; onLock: () => void; onGo: (screen: ScreenId) => void }) {
  const { scheduler } = useSync();
  const approval = useApproval(staff);
  const bills = useBillsOffered();
  const solo = useSoloMenu();
  const [askPin, setAskPin] = useState(false);
  const [owner, setOwner] = useState(false);
  const deps = useDeps();
  const outlet = useLiveQuery(async () => (await deps.db.settings.get('settings'))?.outlet, [deps]);

  if (owner) {
    return (
      <SubScreen onBack={() => setOwner(false)}>
        <SyncSettings />
        <div className="px-6 pb-6">
          <OldCopy />
        </div>
      </SubScreen>
    );
  }

  return (
    <section className="space-y-4 p-6">
      <h1 className="text-3xl font-bold text-ink">Settings</h1>

      <Card title="Signed in">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xl font-semibold">{staff.name}</p>
            <p className="text-base capitalize text-ink-2">{staff.role}</p>
          </div>
          <Button onClick={onLock} className={btn}>
            <span className="inline-flex items-center gap-2">
              <Icon name="lock" className="h-5 w-5" />
              Lock
            </span>
          </Button>
        </div>
      </Card>

      {outlet?.multi && (
        <Card title="Outlet">
          <p className="text-xl font-semibold">{outlet.name}</p>
          <p className="text-base text-ink-2">This tablet sells and counts stock for this outlet. Ask the owner to move it.</p>
        </Card>
      )}

      <Card title={onDevice() ? 'Your records' : 'Sync'}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SyncBadge />
          <Button onClick={() => scheduler?.kick()} className={btn}>
            {onDevice() ? 'Save now' : 'Sync now'}
          </Button>
        </div>
      </Card>

      <Card title="Shift">
        <div className="flex flex-wrap gap-3">
          <Button onClick={() => onGo('close')} className={btn}>
            Close shift
          </Button>
          <Button onClick={() => onGo('cash')} className={btn}>
            Cash in / out
          </Button>
        </div>
      </Card>

      {bills && approval.can('purchasing') && (
        <Card title="Supplier bills">
          <Button onClick={() => onGo('bill')} className={btn}>
            Photograph a bill
          </Button>
        </Card>
      )}

      <PrinterSettings staff={staff} />
      <KitchenPrinters />
      {approval.dialog}

      {solo?.openMove && (
        <Card title="Move to a server">
          <p className="text-lg text-ink-2">Add more tablets and open the back office from a computer. Your menu, members and past sales move with you. Owner PIN needed.</p>
          <Button onClick={solo.openMove} className={btn}>
            Move this shop to a server
          </Button>
        </Card>
      )}

      {approval.can('view_reports_tablet') && (
        <div data-slot="drive-report">
          <DriveReport />
        </div>
      )}

      <Card title="Owner settings">
        <p className="text-lg text-ink-2">
          {onDevice() ? 'Anything that could not be saved to your shop’s records. Owner PIN needed.' : 'Sync setup, backups, updates and sync problems. Owner PIN needed.'}
        </p>
        <Button onClick={() => setAskPin(true)} className={btn}>
          Owner settings
        </Button>
      </Card>

      {askPin && (
        <OwnerPinDialog
          title={onDevice() ? 'Owner PIN' : 'Owner PIN for Sync'}
          onCancel={() => setAskPin(false)}
          onVerified={() => {
            setAskPin(false);
            setOwner(true);
          }}
        />
      )}
    </section>
  );
}
