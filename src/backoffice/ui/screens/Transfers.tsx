import { useEffect, useMemo, useRef, useState } from 'react';
import { formatRM } from '../../../domain/money';
import { parseTransferQty, TRANSFER_STATUSES, TRANSFER_STATUS_LABELS, type TransferStatus } from '../../../domain/transfers';
import { qtyHint } from '../../../domain/purchasing';
import type { SoldBy } from '../../../domain/types';
import { DateField } from '../../../shared/DateField';
import { Button, errorBoxClass } from '../../../ui';
import { todayMyt } from '../../format';
import { loadOrderableItems, type OrderableItem } from '../../services/purchasing';
import { buildTransferWorkbook, listTransfers, loadTransfer, loadTransferExport, saveTransfer, loadInTransit, transferExportFileName, type InTransitRow, type Transfer } from '../../services/transfers';
import { useBoDeps } from '../BoDepsContext';
import { Field, dateBoxClass, inputClass } from '../components/Field';
import { OutletPicker } from '../components/OutletPicker';
import { SearchSelect } from '../components/SearchSelect';
import { downloadBlob, type Download } from '../download';
import { useOutlets } from '../useOutlets';
import { reasonOf } from '../errors';
import { showDay } from './showDay';
import { TransferPage } from './TransferPage';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

type View = { kind: 'list' } | { kind: 'form'; id?: string } | { kind: 'detail'; id: string };

interface FormLine {
  variantId: string;
  qtyText: string;
}

/** Stock > Transfers: goods moved from one outlet to another. Only a shop with more than one outlet has them. */
export function Transfers({ download = downloadBlob, print = () => window.print() }: { download?: Download; print?: () => void } = {}) {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const [view, setView] = useState<View>({ kind: 'list' });
  const [items, setItems] = useState<OrderableItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadOrderableItems(deps).then(setItems, (e: unknown) => setError(reasonOf(e)));
  }, [deps]);

  if (error) return <p role="alert" className={errorBoxClass}>{error}</p>;
  if (!outlets || !items) return <p className="text-ink-2">Loading...</p>;
  if (!outlets.multi) {
    return (
      <section>
        <h1 className="text-[26px] font-[750] tracking-tight">Stock transfers</h1>
        <p className="mt-2 max-w-2xl text-sm text-ink-2">Transfers move stock between outlets. They appear once your shop has a second outlet (Settings, Outlets).</p>
      </section>
    );
  }
  if (view.kind === 'form') return <TransferForm items={items} id={view.id} onDone={(id) => setView(id ? { kind: 'detail', id } : { kind: 'list' })} />;
  if (view.kind === 'detail') {
    return <TransferPage id={view.id} items={items} print={print} onBack={() => setView({ kind: 'list' })} onEdit={() => setView({ kind: 'form', id: view.id })} />;
  }
  return <TransferList items={items} download={download} onOpen={(id) => setView({ kind: 'detail', id })} onNew={() => setView({ kind: 'form' })} />;
}

// ------------------------------------------------------------------ list

function TransferList({ items, download, onOpen, onNew }: { items: OrderableItem[]; download: Download; onOpen: (id: string) => void; onNew: () => void }) {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const [outletId, setOutletId] = useState<string | null>(null);
  const [status, setStatus] = useState<TransferStatus | ''>('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [rows, setRows] = useState<Transfer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [onRoad, setOnRoad] = useState<InTransitRow[]>([]);
  const [roadError, setRoadError] = useState<string | null>(null);
  const names = useMemo(() => new Map(items.map((x) => [x.variantId, x.label])), [items]);

  useEffect(() => {
    loadInTransit(deps).then(
      (r) => {
        setOnRoad(r);
        setRoadError(null);
      },
      (e: unknown) => setRoadError(reasonOf(e)),
    );
  }, [deps]);

  useEffect(() => {
    let live = true;
    setError(null);
    listTransfers(deps, { status, from, to, outletId }).then(
      (r) => live && setRows(r),
      (e: unknown) => live && setError(reasonOf(e)),
    );
    return () => {
      live = false;
    };
  }, [deps, status, from, to, outletId]);

  async function exportExcel() {
    setError(null);
    setNote(null);
    try {
      const data = await loadTransferExport(deps, rows ?? [], (id) => outlets?.nameOf(id) ?? '');
      const bytes = await buildTransferWorkbook(data);
      const name = transferExportFileName(todayMyt(deps));
      if ((await download(name, new Blob([bytes as BlobPart], { type: XLSX_TYPE }))) === false) return;
      setNote(`Downloaded ${name}: ${(rows ?? []).length} transfers.`);
    } catch (e) {
      setError(reasonOf(e));
    }
  }

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Stock transfers</h1>
      <p className="mt-1 max-w-2xl text-sm text-ink-2">
        Move stock from one outlet to another. Sending takes it out of the first outlet; it counts as in transit until the other outlet receives it.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <Field label="Status">
          <select className={`${inputClass} min-h-12`} value={status} onChange={(e) => setStatus(e.target.value as TransferStatus | '')}>
            <option value="">All</option>
            {TRANSFER_STATUSES.map((s) => <option key={s} value={s}>{TRANSFER_STATUS_LABELS[s]}</option>)}
          </select>
        </Field>
        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium text-ink-2">From</span>
          <DateField aria-label="From date" value={from} onChange={setFrom} className={dateBoxClass} clearable />
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium text-ink-2">To</span>
          <DateField aria-label="To date" value={to} onChange={setTo} className={dateBoxClass} clearable />
        </div>
        <OutletPicker outlets={outlets} value={outletId} onChange={setOutletId} />
        <Button variant="primary" onClick={onNew}>+ New transfer</Button>
        <Button onClick={() => void exportExcel()} disabled={!rows || rows.length === 0}>Export to Excel</Button>
      </div>
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}
      {note ? <p role="status" className="mt-2 text-sm text-ink-2">{note}</p> : null}
      {roadError ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>Could not load what is on the road: {roadError}</p> : null}
      {onRoad.length > 0 ? (
        <div aria-label="In transit" className="mt-3 max-w-3xl rounded-xl border border-line p-3 text-sm">
          <p className="font-semibold">In transit now (counted in the shop's total, not at either outlet)</p>
          <ul className="mt-1">
            {onRoad.map((r) => (
              <li key={`${r.variantId}-${r.fromOutletId}-${r.toOutletId}`}>
                {names.get(r.variantId) ?? r.variantId}: {r.qty} from {outlets?.nameOf(r.fromOutletId)} to {outlets?.nameOf(r.toOutletId)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {!rows ? <p className="mt-2 text-ink-2">Loading...</p> : rows.length === 0 ? <p className="mt-3 text-ink-2">No transfers match.</p> : (
        <table className="mt-4 w-full max-w-5xl text-left text-sm">
          <thead>
            <tr className="border-b border-line text-ink-2"><th className="py-2">Transfer</th><th>From</th><th>To</th><th>Created</th><th>Status</th><th className="text-right">Shortage</th><th /></tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.id} className="border-b border-line">
                <td className="py-2 font-medium">{t.label}</td>
                <td>{outlets?.nameOf(t.fromOutletId)}</td>
                <td>{outlets?.nameOf(t.toOutletId)}</td>
                <td>{showDay(t.createdAt)}</td>
                <td>{TRANSFER_STATUS_LABELS[t.status]}</td>
                <td className="text-right">{t.lossSen > 0 ? formatRM(t.lossSen) : ''}</td>
                <td className="py-1 text-right"><Button aria-label={`Open ${t.label}`} onClick={() => onOpen(t.id)}>Open</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ form

function TransferForm({ items, id, onDone }: { items: OrderableItem[]; id?: string; onDone: (id: string | null) => void }) {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const byId = useMemo(() => new Map(items.map((i) => [i.variantId, i])), [items]);
  const active = outlets?.active ?? [];
  // Until chosen, the first two outlets (the outlets may still be loading when the form opens).
  const [pickedFrom, setFromId] = useState<string>('');
  const [pickedTo, setToId] = useState<string>('');
  const fromId = pickedFrom || active[0]?.id || '';
  const toId = pickedTo || active[1]?.id || '';
  const [remark, setRemark] = useState('');
  const [lines, setLines] = useState<FormLine[]>([]);
  const [ready, setReady] = useState(id === undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One request id per new transfer: pressing Save again after a failure cannot make two transfers.
  const requestId = useRef(deps.newId());

  useEffect(() => {
    if (!id) return;
    loadTransfer(deps, id).then(
      (d) => {
        setFromId(d.transfer.fromOutletId);
        setToId(d.transfer.toOutletId);
        setRemark(d.transfer.remark);
        setLines(d.lines.map((l) => ({ variantId: l.variantId, qtyText: String(l.qty) })));
        setReady(true);
      },
      (e: unknown) => setError(reasonOf(e)),
    );
  }, [deps, id]);

  const parsed = lines.map((l) => {
    const item = byId.get(l.variantId);
    const soldBy: SoldBy = item?.soldBy ?? 'unit';
    return { l, item, soldBy, qty: parseTransferQty(l.qtyText, soldBy) };
  });
  const patch = (i: number, p: Partial<FormLine>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...p } : l)));

  async function save() {
    setError(null);
    if (!fromId || !toId) return setError('Choose both outlets');
    if (fromId === toId) return setError('Choose two different outlets');
    if (lines.length === 0) return setError('Add at least one item');
    const bad = parsed.findIndex((p) => p.qty === null);
    if (bad >= 0) return setError(`Check the quantity of ${parsed[bad]!.item?.label ?? 'an item'}`);
    setBusy(true);
    try {
      const head = await saveTransfer(deps, { id, requestId: requestId.current, fromOutletId: fromId, toOutletId: toId, remark, lines: parsed.map((p) => ({ variantId: p.l.variantId, qty: p.qty! })) });
      onDone(head.id);
    } catch (e) {
      setError(reasonOf(e));
    } finally {
      setBusy(false);
    }
  }

  if (!ready) return error ? <p role="alert" className={errorBoxClass}>{error}</p> : <p className="text-ink-2">Loading...</p>;
  const unused = items.filter((i) => !lines.some((l) => l.variantId === i.variantId)).map((i) => ({ id: i.variantId, label: i.label }));

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">{id ? 'Edit transfer' : 'New transfer'}</h1>
      <form aria-label="Transfer" noValidate onSubmit={(e) => { e.preventDefault(); void save(); }} className="mt-3 flex max-w-4xl flex-col gap-3">
        <div className="flex flex-wrap items-center gap-4">
          <OutletPicker outlets={outlets} value={fromId || null} onChange={(v) => setFromId(v ?? '')} allLabel={null} label="From outlet" />
          <OutletPicker outlets={outlets} value={toId || null} onChange={(v) => setToId(v ?? '')} allLabel={null} label="To outlet" />
        </div>
        <Field label="Remark"><input className={inputClass} value={remark} onChange={(e) => setRemark(e.target.value)} /></Field>
        <table className="w-full text-left text-sm">
          <thead><tr className="border-b border-line text-ink-2"><th className="py-2">Item</th><th>Quantity</th><th /></tr></thead>
          <tbody>
            {parsed.map((p, i) => (
              <tr key={p.l.variantId} className="border-b border-line align-top">
                <td className="py-2 font-medium">{p.item?.label ?? p.l.variantId}</td>
                <td>
                  <input aria-label={`Quantity of ${p.item?.label ?? p.l.variantId}`} className={`${inputClass} w-36`} placeholder={qtyHint(p.soldBy)} value={p.l.qtyText} onChange={(e) => patch(i, { qtyText: e.target.value })} />
                </td>
                <td className="text-right"><Button aria-label={`Remove ${p.item?.label ?? p.l.variantId}`} onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>Remove</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <SearchSelect
          label="Add item"
          options={unused}
          value={null}
          onChange={(vid) => {
            if (byId.has(vid)) setLines((ls) => [...ls, { variantId: vid, qtyText: '' }]);
          }}
        />
        <div className="flex items-center gap-3">
          <Button type="submit" variant="primary" disabled={busy}>Save draft</Button>
          <Button onClick={() => onDone(id ?? null)}>Cancel</Button>
          {error ? <p role="alert" className={`text-sm ${errorBoxClass}`}>{error}</p> : null}
        </div>
      </form>
    </section>
  );
}
