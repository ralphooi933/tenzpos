import { useCallback, useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { formatRM } from '../../../domain';
import type { Staff } from '../../db/schema';
import { decideQrOrder, qrState, refreshQrOrders, type QrOrder } from '../../services/qrOrders';
import { Button, errorBoxClass, inputClass } from '../../../ui';
import { useDeps } from '../DepsContext';
import { useSync } from '../SyncContext';
import { Dialog } from './Dialog';

const POLL_MS = 10_000;
const IDLE_POLL_MS = 60_000;
const REPEAT_MS = 30_000;

let audio: AudioContext | null = null;

/** Three short tones. Silent where the browser has no sound or has not been touched yet. */
export function playAlert(): void {
  try {
    if (typeof AudioContext === 'undefined') return;
    audio ??= new AudioContext();
    void audio.resume();
    for (let i = 0; i < 3; i++) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = i === 2 ? 1320 : 880;
      gain.gain.value = 0.25;
      osc.connect(gain).connect(audio.destination);
      osc.start(audio.currentTime + i * 0.22);
      osc.stop(audio.currentTime + i * 0.22 + 0.15);
    }
  } catch {
    // The banner still shows.
  }
}

/**
 * The alert for orders sent from the tables' QR codes. It stays mounted on every screen, the PIN pad too; accepting needs a
 * signed-in person (or the shop's auto-accept setting) and a connection.
 */
export function QrOrders({ staff }: { staff: Staff | null }) {
  const deps = useDeps();
  const { transport } = useSync();
  const state = useLiveQuery(() => qrState(deps), [deps]);
  const [online, setOnline] = useState(true);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const enabled = state?.enabled === true;
  const orders = state?.orders ?? [];
  const autoAccept = state?.autoAccept === true;

  const refresh = useCallback(async () => {
    if (transport) setOnline(await refreshQrOrders(deps, transport));
  }, [deps, transport]);
  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), enabled ? POLL_MS : IDLE_POLL_MS);
    return () => clearInterval(id);
  }, [refresh, enabled]);

  const seen = useRef(new Set<string>());
  const ids = orders.map((o) => o.id).join();
  useEffect(() => {
    const fresh = orders.filter((o) => !seen.current.has(o.id));
    fresh.forEach((o) => seen.current.add(o.id));
    if (fresh.length > 0) playAlert();
    if (orders.length === 0) setOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);
  useEffect(() => {
    if (orders.length === 0) return;
    const id = setInterval(playAlert, REPEAT_MS);
    return () => clearInterval(id);
  }, [orders.length]);

  // Auto-accept: this tablet takes each new order itself, once. One that fails stays in the list for a person.
  const tried = useRef(new Set<string>());
  useEffect(() => {
    if (!autoAccept || !transport || !online) return;
    const next = orders.filter((o) => !tried.current.has(o.id));
    next.forEach((o) => tried.current.add(o.id));
    void (async () => {
      for (const o of next) {
        try {
          await decideQrOrder(deps, transport, { id: o.id, accept: true, staffId: staff?.id ?? '' });
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids, autoAccept, transport, online]);

  if (!enabled || orders.length === 0) return null;

  async function decide(order: QrOrder, accept: boolean, reason?: string) {
    if (!staff) return;
    setBusy(true);
    setError(null);
    try {
      await decideQrOrder(deps, transport, { id: order.id, accept, staffId: staff.id, ...(reason ? { reason } : {}) });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const count = `${orders.length} new QR order${orders.length === 1 ? '' : 's'}`;
  return (
    <>
      <div role="alert" className="fixed left-1/2 top-2 z-40 -translate-x-1/2">
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="min-h-12 rounded-full border-2 border-warn bg-raised px-6 text-lg font-bold text-ink shadow-xl"
        >
          {count}: table {[...new Set(orders.map((o) => o.tableName))].join(', ')}
        </button>
      </div>
      {open ? (
        <Dialog title="QR orders" size="lg" onClose={() => setOpen(false)}>
          {!staff ? <p className="mb-3 font-semibold text-warn">Enter your PIN first, then accept or reject.</p> : null}
          {!online || !transport ? (
            <p className="mb-3 font-semibold text-warn">Not connected. Connect to the internet to accept or reject.</p>
          ) : null}
          {error ? <p role="alert" className={`mb-3 ${errorBoxClass}`}>{error}</p> : null}
          <ul className="space-y-4">
            {orders.map((o) => (
              <QrOrderCard key={o.id} order={o} disabled={busy || !staff || !online || !transport} onDecide={(a, r) => void decide(o, a, r)} />
            ))}
          </ul>
        </Dialog>
      ) : null}
    </>
  );
}

function QrOrderCard({ order, disabled, onDecide }: { order: QrOrder; disabled: boolean; onDecide(accept: boolean, reason?: string): void }) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  return (
    <li aria-label={`Order for table ${order.tableName}`} className="rounded-2xl border border-line bg-surface p-4">
      <div className="flex justify-between gap-3 text-lg font-bold">
        <span>
          Table {order.tableName}
          {order.customerName ? `, ${order.customerName}` : ''}
        </span>
        <span className="tabular-nums">{formatRM(order.totalSen)}</span>
      </div>
      <ul className="mt-2 text-base">
        {order.lines.map((l, i) => (
          <li key={i}>
            {l.qty} x {l.itemName}
            {l.variantName.startsWith(l.itemName) ? '' : `, ${l.variantName}`}
            {l.addons.length > 0 ? <span className="text-ink-3"> {l.addons.map((a) => `+ ${a}`).join(', ')}</span> : null}
            {l.note ? <span className="block text-sm text-warn">Note: {l.note}</span> : null}
          </li>
        ))}
      </ul>
      {rejecting ? (
        <div className="mt-3">
          <label className="block text-sm text-ink-2">
            Reason the customer will see
            <input className={inputClass} value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
          </label>
          <div className="mt-2 flex gap-2">
            <Button variant="primary" disabled={disabled || reason.trim() === ''} onClick={() => onDecide(false, reason.trim())}>
              Reject order
            </Button>
            <Button onClick={() => setRejecting(false)}>Back</Button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex gap-2">
          <Button variant="primary" size="xl" disabled={disabled} onClick={() => onDecide(true)}>
            Accept
          </Button>
          <Button size="xl" disabled={disabled} onClick={() => setRejecting(true)}>
            Reject
          </Button>
        </div>
      )}
    </li>
  );
}
