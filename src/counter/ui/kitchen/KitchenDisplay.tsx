import { useCallback, useEffect, useRef, useState } from 'react';
import { cleanKitchenText, kitchenWhere, ORDER_TYPE_LABELS, type OrderType } from '../../../domain';
import { Button, Chip, errorBoxClass } from '../../../ui';
import { AuthSyncError } from '../../sync/transport';
import { useSync } from '../SyncContext';
import { SoundPrompt, SoundSettingsPanel, useKitchenSound } from './KitchenSound';
import { CounterHelp } from '../../../help/CounterHelp';

/* The kitchen display: what a tablet signed in with a kitchen login shows. It only reads tickets and marks them done,
 * with a sound for what is new (every station's, whatever the filter shows). */

const POLL_MS = 3_000;
/** A done ticket stays on the board this long, so a wrong tap is seen. */
const DONE_SHOWN_MS = 60_000;
/** The server refuses an undo after two minutes. */
const UNDO_MS = 2 * 60_000;
const NEW_MS = 15_000;

export interface KdsLine {
  id: string;
  name: string;
  qty: number;
  addons: string[];
  note: string;
  doneAt: string | null;
}

export interface KdsTicket {
  id: string;
  stationId: string;
  kind: 'new' | 'void' | 'moved';
  number: string;
  orderType: OrderType;
  tableName: string | null;
  fromTableName: string | null;
  queueNo: string | null;
  staffName: string;
  sentAt: string;
  doneAt: string | null;
  lines: KdsLine[];
}

export interface KdsState {
  now: string;
  outletName: string;
  stations: Array<{ id: string; name: string; amberMin: number; redMin: number; active: boolean }>;
  open: KdsTicket[];
  recall: KdsTicket[];
  /** The shop's plan has no kitchen screen. */
  notInPlan?: boolean;
}

type Mark = (ticketId: string, lineId: string | null, done: boolean) => void;

function Ticket({ t, station, now, fresh, onMark }: {
  t: KdsTicket;
  station: KdsState['stations'][number] | undefined;
  now: number;
  fresh: boolean;
  onMark: Mark;
}) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(t.sentAt)) / 60_000));
  const done = t.doneAt !== null;
  const late = !done && station && minutes >= station.redMin ? 'red' : !done && station && minutes >= station.amberMin ? 'amber' : 'none';
  const head = late === 'red' ? 'bg-danger-strong text-on-strong' : late === 'amber' ? 'bg-warn-strong text-on-primary' : 'bg-raised text-ink';
  return (
    <article
      aria-label={`${station?.name ?? 'Kitchen'} ticket ${t.number}, ${kitchenWhere(t)}`}
      data-late={late}
      data-new={fresh}
      className={`flex flex-col overflow-hidden rounded-2xl border-4 bg-surface ${
        fresh ? 'border-live' : t.kind === 'void' ? 'border-danger' : t.kind === 'moved' ? 'border-preorder' : 'border-line'
      } ${done ? 'opacity-50' : ''}`}
    >
      <header className={`flex items-start justify-between gap-2 px-3 py-2 ${head}`}>
        <div>
          {t.kind !== 'new' && <p className="text-2xl font-extrabold">{t.kind === 'void' ? 'VOID' : 'MOVED'}</p>}
          <p className="text-3xl font-extrabold">{kitchenWhere(t)}</p>
          <p className="text-base font-semibold">
            {station?.name} · {ORDER_TYPE_LABELS[t.orderType]} · #{t.number}
            {t.staffName ? ` · ${t.staffName}` : ''}
          </p>
        </div>
        <p className="text-2xl font-bold tabular-nums">{minutes} min</p>
      </header>
      <ul className="flex-1 divide-y divide-line">
        {t.lines.map((l) => (
          <li key={l.id}>
            <button
              type="button"
              aria-pressed={l.doneAt !== null}
              onClick={() => onMark(t.id, l.id, l.doneAt === null)}
              className={`block min-h-14 w-full px-3 py-2 text-left text-2xl font-bold hover:bg-raised ${l.doneAt !== null ? 'text-ink-3 line-through' : ''}`}
            >
              {t.kind === 'void' && <span className="text-danger">VOID </span>}
              {l.qty}x {l.name}
              {l.addons.map((a, i) => (
                <span key={i} className="block pl-6 text-xl font-semibold text-ink-2">+ {a}</span>
              ))}
              {/* A remark may have been typed by a customer (QR ordering): cleaned here as on paper. */}
              {l.note && <span className="block pl-6 text-xl font-semibold text-warn">* {cleanKitchenText(l.note)}</span>}
            </button>
          </li>
        ))}
      </ul>
      <Button
        variant={done ? 'secondary' : 'primary'}
        onClick={() => onMark(t.id, null, !done)}
        className="m-2 min-h-16 text-2xl font-extrabold"
      >
        {done ? 'Undo' : 'Done'}
      </Button>
    </article>
  );
}

export function KitchenDisplay() {
  const { transport, signOut } = useSync();
  const [state, setState] = useState<KdsState | null>(null);
  const [offline, setOffline] = useState<'no' | 'connection' | 'revoked' | 'signed_out'>('no');
  const [problem, setProblem] = useState<string | null>(null);
  const [filter, setFilter] = useState<string | null>(null);
  const [recalling, setRecalling] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [, setTick] = useState(0);
  // Server time minus this tablet's, so a wrong tablet clock does not paint every ticket red.
  const skew = useRef(0);
  /** ticket id -> when it first showed here; null for those already there when the screen opened. */
  const seen = useRef<Map<string, number | null> | null>(null);
  const latest = useRef(0);
  const sound = useKitchenSound();
  const { heard } = sound;
  const [soundOpen, setSoundOpen] = useState(false);

  const load = useCallback(async () => {
    if (!transport) {
      setOffline('signed_out');
      return;
    }
    const call = ++latest.current;
    try {
      const s = (await transport.rpc('kitchen_state', {})) as KdsState;
      if (call !== latest.current) return; // an older answer arriving late
      skew.current = Date.parse(s.now) - Date.now();
      const first = seen.current === null;
      seen.current ??= new Map();
      for (const t of s.open) if (!seen.current.has(t.id)) seen.current.set(t.id, first ? null : Date.now());
      setState(s);
      setOffline('no');
      heard(s);
    } catch (e) {
      if (call !== latest.current) return;
      setOffline(e instanceof AuthSyncError ? (e.kind === 'signed_out' ? 'signed_out' : 'revoked') : 'connection');
    }
  }, [transport, heard]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      setTick((n) => n + 1);
      void load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  const mark: Mark = (ticketId, lineId, done) => {
    if (!transport) return;
    setProblem(null);
    void transport
      .rpc('kitchen_mark', { p: { ticket_id: ticketId, ...(lineId ? { line_id: lineId } : {}), done } })
      .catch((e: unknown) => setProblem(e instanceof Error && e.message.includes('too late') ? 'Too late to undo' : 'Not saved. Check the connection.'))
      .then(load);
  };

  const now = Date.now() + skew.current;
  const stations = state?.stations ?? [];
  const wanted = (t: KdsTicket) => filter === null || t.stationId === filter;
  const recall = (state?.recall ?? []).filter(wanted);
  const board = [
    ...(state?.open ?? []).filter(wanted),
    ...recall.filter((t) => t.doneAt !== null && now - Date.parse(t.doneAt) < DONE_SHOWN_MS),
  ].sort((a, b) => Date.parse(a.sentAt) - Date.parse(b.sentAt) || a.number.localeCompare(b.number));
  const isNew = (id: string) => {
    const at = seen.current?.get(id);
    return typeof at === 'number' && Date.now() - at < NEW_MS;
  };

  return (
    <main className="min-h-dvh bg-canvas p-3 text-ink">
      <header className="flex flex-wrap items-center gap-2 pb-3">
        <h1 className="mr-auto text-2xl font-extrabold">Kitchen{state ? ` · ${state.outletName}` : ''}</h1>
        {stations.filter((s) => s.active).length > 1 && (
          <>
            <Chip selected={filter === null} onClick={() => setFilter(null)}>All</Chip>
            {stations.filter((s) => s.active).map((s) => (
              <Chip key={s.id} selected={filter === s.id} onClick={() => setFilter(s.id)}>{s.name}</Chip>
            ))}
          </>
        )}
        <Button className="min-h-12 text-lg font-semibold" onClick={() => setRecalling((r) => !r)}>
          {recalling ? 'Back to orders' : 'Recall'}
        </Button>
        <Button className="min-h-12 text-lg font-semibold" aria-expanded={soundOpen} onClick={() => setSoundOpen((o) => !o)}>
          {sound.settings.on ? 'Sound' : 'Sound off'}
        </Button>
        <CounterHelp screen="counter:kitchen" staff={null} />
        {leaving ? (
          <Button
            variant="danger"
            className="min-h-12 text-base font-semibold"
            onClick={() => void signOut().catch((e: unknown) => setProblem(e instanceof Error ? e.message : String(e)))}
          >
            Yes, sign out this display
          </Button>
        ) : (
          <Button className="min-h-12 text-base font-semibold" onClick={() => setLeaving(true)}>
            Sign out
          </Button>
        )}
      </header>
      {state?.notInPlan ? (
        <p role="alert" className="rounded-2xl border border-line bg-surface p-4 text-lg font-semibold">
          The kitchen screen is part of Pro. The owner can upgrade on the Billing page. Kitchen slips still print at the counter.
        </p>
      ) : null}
      <SoundPrompt sound={sound} />
      {soundOpen && <SoundSettingsPanel sound={sound} />}
      {offline !== 'no' && (
        <div role="alert" className="mb-3 rounded-2xl bg-danger-strong p-4 text-2xl font-extrabold text-on-strong">
          {offline === 'connection' && 'Not connected. New orders are not showing. Ask the counter.'}
          {offline === 'revoked' && 'This display was switched off in the back office.'}
          {offline === 'signed_out' && 'Signed out. Sign out here and sign in again.'}
        </div>
      )}
      {problem && <p role="status" className={`mb-3 ${errorBoxClass}`}>{problem}</p>}
      {recalling ? (
        <section aria-label="Recall">
          <h2 className="pb-2 text-xl font-bold">Last {recall.length} done</h2>
          <ul className="space-y-2">
            {recall.map((t) => (
              <li key={t.id} className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-surface p-3">
                <p className="text-xl font-semibold">
                  <span className="font-extrabold">{t.kind === 'void' ? 'VOID ' : ''}{kitchenWhere(t)}</span> #{t.number}
                  <span className="block text-lg text-ink-2">{t.lines.map((l) => `${l.qty}x ${l.name}`).join(', ')}</span>
                </p>
                {t.doneAt && now - Date.parse(t.doneAt) < UNDO_MS && (
                  <Button className="min-h-14 text-xl font-bold" onClick={() => mark(t.id, null, false)}>
                    Undo
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </section>
      ) : board.length === 0 ? (
        <p className="p-10 text-center text-3xl font-semibold text-ink-3">
          {state === null ? (offline === 'no' ? 'Loading…' : '') : offline === 'no' ? 'No orders waiting' : ''}
        </p>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(19rem,1fr))] items-start gap-3">
          {board.map((t) => (
            <Ticket key={t.id} t={t} station={stations.find((s) => s.id === t.stationId)} now={now} fresh={isNew(t.id)} onMark={mark} />
          ))}
        </div>
      )}
    </main>
  );
}
