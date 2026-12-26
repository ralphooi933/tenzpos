import { useCallback, useEffect, useState } from 'react';
import { formatRM, parseRM } from '../../../domain/money';
import { BillPhotoPicker, type Prepare } from '../../../shared/BillPhotoPicker';
import { usageWarning, type PreparedPhoto } from '../../../shared/billPhoto';
import { parseBill } from '../../../shared/billText';
import { CHECK_FIRST, FromPhoto, useFromPhoto } from '../../../shared/FromPhoto';
import type { Read } from '../../../shared/readText';
import { claimSend, dropSend, ofShop, queued, queueSends, retrySend, type QueuedSend } from '../../../shared/billQueue';
import { Button, Panel, errorBoxClass } from '../../../ui';
import type { Staff } from '../../db/schema';
import { counterShop, sendBills } from '../../services/billSend';
import { useDeps } from '../DepsContext';
import { useSync } from '../SyncContext';

const field = 'min-h-12 w-full rounded-xl border border-line bg-surface px-3 text-lg';
const malaysiaDay = (d: Date) => new Date(d.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);

/**
 * A supplier's bill, typed in briefly and photographed at the counter. It is saved on this tablet first and then sent, so
 * nothing is lost without a connection. A manager checks and approves it in the back office.
 */
export function PhotoBill({ staff, prepare, read }: { staff: Staff; prepare?: Prepare; read?: Read }) {
  const deps = useDeps();
  const { transport } = useSync();
  const [supplier, setSupplier] = useState('');
  const [number, setNumber] = useState('');
  const [date, setDate] = useState(() => malaysiaDay(deps.now()));
  const [total, setTotal] = useState('');
  const [pages, setPages] = useState<PreparedPhoto[]>([]);
  const [waiting, setWaiting] = useState<QueuedSend[]>([]);
  /** Waiting for a shop this tablet is not working for now, and those no shop was noted for. */
  const [elsewhere, setElsewhere] = useState<{ others: number; unnamed: QueuedSend[]; shop: string | null }>({ others: 0, unnamed: [], shop: null });
  const [usage, setUsage] = useState<{ used: number; limit: number | null; available: boolean } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [round, setRound] = useState(0);
  const [adding, setAdding] = useState(false);
  const from = useFromPhoto<'supplier' | 'number' | 'date' | 'total'>();

  function addPage(p: PreparedPhoto, text?: string) {
    setPages((x) => [...x, p]);
    if (!text) return;
    const guess = parseBill(text, { suppliers: [], today: malaysiaDay(deps.now()) });
    from.fill('supplier', guess.supplierName, setSupplier);
    from.fill('number', guess.number?.slice(0, 60), setNumber);
    from.fill('date', guess.date, setDate);
    from.fill('total', guess.totalSen === undefined ? undefined : (guess.totalSen / 100).toFixed(2), setTotal);
  }

  const refresh = useCallback(async () => {
    if (!transport) return;
    try {
      await sendBills(transport, deps.db);
      setUsage((await transport.rpc('bill_counter_info', { p: {} })) as { used: number; limit: number | null; available: boolean });
    } catch {
      // Offline: what is waiting stays listed below.
    }
    const shop = await counterShop(deps.db);
    const all = (await queued()).filter((s) => s.fn.startsWith('bill_counter_'));
    setWaiting(all.filter((s) => ofShop(s, shop)));
    setElsewhere({
      shop,
      others: all.filter((s) => s.shop && s.shop !== shop).length,
      unnamed: shop ? all.filter((s) => !s.shop) : [],
    });
  }, [transport, deps.db]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function save() {
    const sen = total.trim() === '' ? 0 : parseRM(total);
    setError(null);
    setNote(null);
    if (sen === null || sen < 0) return setError('Type the total like 125.50.');
    if (!pages.length && sen === 0) return setError('Add a photo, or type the total.');
    if (from.any) return setError(CHECK_FIRST);
    setBusy(true);
    try {
      const bill = deps.newId();
      const label = `${supplier.trim() || 'Bill'} ${number.trim()}`.trim();
      const at = deps.now().getTime();
      const shop = (await counterShop(deps.db)) ?? undefined;
      await queueSends(([
        {
          id: bill, fn: 'bill_counter_draft', bill, label, createdAt: at,
          p: { staff_id: staff.id, request_id: bill, supplier_name: supplier.trim(), number: number.trim(), date, total_sen: sen, note: '' },
        },
        ...pages.map((p, i): QueuedSend => {
          const id = deps.newId();
          return {
            id, fn: 'bill_counter_photo', bill, label: `${label}, page ${i + 1}`, createdAt: at + 1 + i,
            p: { staff_id: staff.id, bill_request_id: bill, request_id: id, mime: p.mime, data: p.data, quality: p.quality, problem: p.problem },
          };
        }),
      ] as QueuedSend[]).map((s) => ({ ...s, shop })));
      setSupplier('');
      setNumber('');
      setTotal('');
      setPages([]);
      setDate(malaysiaDay(deps.now()));
      from.reset();
      setRound((r) => r + 1);
      await refresh();
      const left = (await queued()).filter((s) => s.bill === bill);
      const refused = left.find((s) => s.problem);
      setNote(refused ? `Not accepted: ${refused.problem}. It is still on this tablet.`
        : left.length ? 'Saved on this tablet. It will be sent when there is a connection.' : 'Sent. A manager will check and approve it.');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!transport) {
    return <p className="p-6 text-lg">Connect this tablet to your shop first (Settings, Owner settings).</p>;
  }
  const warning = usage ? usageWarning(usage) : null;
  const sen = parseRM(total);
  return (
    <section className="space-y-4 p-6">
      <h1 className="text-3xl font-bold text-ink">Photograph a supplier bill</h1>
      {usage && !usage.available ? <p className="text-lg">Bookkeeping is not part of this shop's plan.</p> : null}
      {warning ? <p role="status" className="text-lg font-semibold">{warning}</p> : null}
      <Panel className="grid gap-3 p-5 sm:grid-cols-2">
        <div>
          <label className="text-base font-semibold">Supplier<input className={field} maxLength={120} value={supplier} onChange={(e) => { from.typed('supplier'); setSupplier(e.target.value); }} /></label>
          <FromPhoto show={from.has('supplier')} name="supplier" onRight={() => from.right('supplier')} />
        </div>
        <div>
          <label className="text-base font-semibold">Invoice number<input className={field} maxLength={60} value={number} onChange={(e) => { from.typed('number'); setNumber(e.target.value); }} /></label>
          <FromPhoto show={from.has('number')} name="invoice number" onRight={() => from.right('number')} />
        </div>
        <div>
          <label className="text-base font-semibold">Date on it<input className={field} type="date" max={malaysiaDay(deps.now())} value={date} onChange={(e) => { from.typed('date'); setDate(e.target.value); }} /></label>
          <FromPhoto show={from.has('date')} name="date" onRight={() => from.right('date')} />
        </div>
        <div>
          <label className="text-base font-semibold">Total (RM)<input className={field} inputMode="decimal" value={total} onChange={(e) => { from.typed('total'); setTotal(e.target.value); }} /></label>
          <FromPhoto show={from.has('total')} name="total" onRight={() => from.right('total')} />
        </div>
        <div className="sm:col-span-2">
          <BillPhotoPicker key={round} label={`Photo of page ${pages.length + 1}`} prepare={prepare} read={read} onBusy={setAdding} onPhoto={addPage} />
          {pages.length ? (
            <p className="mt-2 text-lg">
              {pages.length} {pages.length === 1 ? 'page' : 'pages'} added.{' '}
              <Button onClick={() => setPages((x) => x.slice(0, -1))}>Remove the last page</Button>
            </p>
          ) : null}
        </div>
        {error ? <p role="alert" className={`sm:col-span-2 ${errorBoxClass}`}>{error}</p> : null}
        <div className="sm:col-span-2">
          <Button variant="primary" size="lg" disabled={busy || adding || !date} onClick={() => void save()}>
            Save the bill{sen ? ` for ${formatRM(sen)}` : ''}
          </Button>
        </div>
      </Panel>
      {note ? <p role="status" className="text-xl font-semibold">{note}</p> : null}
      {waiting.length ? (
        <Panel className="space-y-2 p-5">
          <h2 className="text-2xl font-bold">Not sent yet</h2>
          {waiting.map((w) => (
            <div key={w.id} className="flex flex-wrap items-center gap-3 text-lg">
              <span>{w.label}: {w.problem ? `not accepted: ${w.problem}`
                : waiting.some((d) => d.bill === w.bill && d.fn === 'bill_counter_draft' && d.problem) ? 'waiting for its bill' : 'waiting for a connection'}</span>
              {w.problem ? (
                <>
                  <Button onClick={() => void retrySend(w.id).then(refresh)}>Try again</Button>
                  <Button onClick={() => void dropSend(w.id).then(refresh)}>Remove</Button>
                </>
              ) : null}
            </div>
          ))}
          <Button onClick={() => void refresh()}>Send now</Button>
        </Panel>
      ) : null}
      {elsewhere.others ? (
        <p role="status" className="text-lg">{elsewhere.others} bill or photo {elsewhere.others === 1 ? 'item is' : 'items are'} waiting for another shop. {elsewhere.others === 1 ? 'It stays' : 'They stay'} on this tablet and {elsewhere.others === 1 ? 'is' : 'are'} sent when this tablet works for that shop again.</p>
      ) : null}
      {elsewhere.unnamed.length && elsewhere.shop ? (
        <Panel className="space-y-2 p-5">
          <h2 className="text-2xl font-bold">No shop noted</h2>
          <p className="text-lg">These were saved before the tablet knew its shop. Send them only if they belong to this shop.</p>
          {elsewhere.unnamed.map((w) => (
            <div key={w.id} className="flex flex-wrap items-center gap-3 text-lg">
              <span>{w.label}</span>
              <Button onClick={() => void claimSend(w.bill, elsewhere.shop!).then(refresh)}>Send to this shop</Button>
              <Button onClick={() => void dropSend(w.id).then(refresh)}>Remove</Button>
            </div>
          ))}
        </Panel>
      ) : null}
    </section>
  );
}
