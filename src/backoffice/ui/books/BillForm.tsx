import { useEffect, useRef, useState } from 'react';
import type { PreparedPhoto } from '../../../shared/billPhoto';
import { BillPhotoPicker, type Prepare } from '../../../shared/BillPhotoPicker';
import { queueSends } from '../../../shared/billQueue';
import { parseBill } from '../../../shared/billText';
import { DateField } from '../../../shared/DateField';
import { CHECK_FIRST, FromPhoto, useFromPhoto } from '../../../shared/FromPhoto';
import type { Read } from '../../../shared/readText';
import { Button, errorBoxClass } from '../../../ui';
import { deliveries, newRequestId, saveDraft, type ApInfo, type BillDetail, type Delivery, type DraftInput } from '../../services/ap';
import { saveSupplier } from '../../services/purchasing';
import { useBoDeps } from '../BoDepsContext';
import { dateBoxClass, Field, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { Panel } from '../components/Panel';
import { useShop } from '../ShopContext';
import { messageOf } from '../errors';
import { DeliveriesPanel, goodsReceived, type Item } from './BillDeliveries';
import { BillLines, type Line } from './BillLines';

/** A new bill, or a draft being changed. Saving keeps it as a draft; approving is on the bill itself. */
export function BillForm({ info, kind, draft, onSaved, onSupplierAdded, prepare, read }: {
  info: ApInfo;
  kind: 'bill' | 'credit';
  draft?: BillDetail;
  onSaved(id: string): void;
  onSupplierAdded(): Promise<void>;
  prepare?: Prepare;
  read?: Read;
}) {
  const deps = useBoDeps();
  const { readOnly, shopId } = useShop();
  const requestId = useRef(newRequestId());
  const [supplierId, setSupplierId] = useState(draft?.supplierId ?? '');
  const [newName, setNewName] = useState(draft && !draft.supplierId ? draft.supplierName : '');
  const [number, setNumber] = useState(draft?.number ?? '');
  const [date, setDate] = useState(draft?.date ?? info.today);
  const [due, setDue] = useState(draft?.dueDate ?? '');
  const [total, setTotal] = useState<number | null>(draft && draft.totalSen ? draft.totalSen : null);
  const [sst, setSst] = useState<number | null>(draft?.sstSen ?? 0);
  const [uuid, setUuid] = useState(draft?.einvoiceUuid ?? '');
  const [note, setNote] = useState(draft?.note ?? '');
  const [split, setSplit] = useState((draft?.lines.length ?? 0) > 1);
  const [lines, setLines] = useState<Line[]>(
    draft?.lines.length ? draft.lines.map((l) => ({ accountId: l.accountId, amountSen: l.amountSen, description: l.description }))
      : [{ accountId: '', amountSen: null, description: '' }],
  );
  const [open, setOpen] = useState<Delivery[]>([]);
  const [chosen, setChosen] = useState<string[]>(draft?.receiptIds ?? []);
  const [items, setItems] = useState<Record<string, Item>>(
    Object.fromEntries((draft?.match.items ?? []).map((i) => [i.poLineId, { qty: String(i.billedQty), cost: i.billedCostSen }])),
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Pages photographed for a new bill: kept here until the bill has been saved, then sent like any other. */
  const [pages, setPages] = useState<PreparedPhoto[]>([]);
  const [adding, setAdding] = useState(false);
  const from = useFromPhoto<'supplier' | 'number' | 'date' | 'total' | 'sst'>();

  function addPage(p: PreparedPhoto, text?: string) {
    setPages((x) => [...x, p]);
    if (!text) return;
    const guess = parseBill(text, { suppliers: info.suppliers.filter((s) => s.active), today: info.today });
    from.fill('supplier', guess.supplierId ?? guess.supplierName, () => (guess.supplierId ? setSupplierId(guess.supplierId) : setNewName(guess.supplierName!)));
    from.fill('number', guess.number?.slice(0, 60), setNumber);
    from.fill('date', guess.date, setDate);
    from.fill('total', guess.totalSen, setTotal);
    from.fill('sst', guess.sstSen, setSst);
  }

  useEffect(() => {
    if (!supplierId || kind === 'credit') {
      setOpen([]);
      return;
    }
    let live = true;
    deliveries(deps, supplierId, draft?.id).then((r) => live && setOpen(r)).catch((e: unknown) => live && setError(messageOf(e)));
    return () => {
      live = false;
    };
  }, [deps, supplierId, kind, draft?.id]);

  const picked = open.filter((d) => chosen.includes(d.receiptId));
  const goods = goodsReceived(picked);
  const itemOf = (id: string): Item => items[id] ?? { qty: String(goods.get(id)!.received), cost: goods.get(id)!.cost };
  const matched = picked.length > 0;
  const deliveriesSen = picked.reduce((a, d) => a + d.totalSen, 0);
  // With one line and no delivery, the whole total is for one thing: no need to type it twice.
  const effective = lines.map((l, i) => (!split && !matched && i === 0 ? { ...l, amountSen: total } : l));
  const used = effective.filter((l, i) => !(matched && !split && i === 0 && l.amountSen === null));
  const linesSen = used.reduce((a, l) => a + (l.amountSen ?? 0), 0);

  async function addSupplier() {
    setError(null);
    try {
      const id = await saveSupplier(deps, { name: newName });
      await onSupplierAdded();
      setSupplierId(id);
      setNewName('');
    } catch (e) {
      setError(messageOf(e));
    }
  }

  async function save() {
    if (from.any) {
      setError(CHECK_FIRST);
      return;
    }
    if (used.some((l) => (l.amountSen ?? 0) > 0 && !l.accountId)) {
      setError('Choose what it was for.');
      return;
    }
    setBusy(true);
    setError(null);
    const input: DraftInput = {
      id: draft?.id, version: draft?.version, requestId: requestId.current, kind,
      supplierId: supplierId || null, supplierName: supplierId ? '' : newName.trim(), number: number.trim(), date,
      dueDate: kind === 'bill' ? due : '', totalSen: total ?? 0, sstSen: sst ?? 0, einvoiceUuid: uuid.trim(), note: note.trim(),
      lines: used.filter((l) => (l.amountSen ?? 0) > 0).map((l) => ({ accountId: l.accountId, amountSen: l.amountSen!, description: l.description })),
      receiptIds: picked.map((d) => d.receiptId), poId: picked[0]?.poId ?? null,
      items: [...goods.keys()].map((id) => ({ poLineId: id, qty: Math.max(0, Math.trunc(Number(itemOf(id).qty) || 0)), unitCostSen: itemOf(id).cost ?? 0 })),
    };
    try {
      const r = await saveDraft(deps, input);
      if (pages.length) {
        const at = Date.now();
        await queueSends(pages.map((p, i) => {
          const id = crypto.randomUUID();
          return {
            id, fn: 'bo_ap_photo', bill: r.id, label: `Page ${i + 1}`, createdAt: at + i, shop: shopId ?? undefined,
            p: { op: 'add', bill_id: r.id, request_id: id, mime: p.mime, data: p.data, quality: p.quality, problem: p.problem },
          };
        }));
      }
      onSaved(r.id);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, n) => (n === i ? { ...l, ...patch } : l)));
  const word = kind === 'credit' ? 'credit note' : 'bill';
  return (
    <form aria-label={draft ? `Change the ${word}` : `New ${word}`} noValidate className="flex max-w-3xl flex-col gap-3"
      onSubmit={(e) => { e.preventDefault(); void save(); }}>
      {draft ? null : (
        <Panel title="Photograph it (optional)">
          <p className="text-sm text-ink-2">The app reads what it can and fills in the boxes for you to check. The photo is saved with the {word}.</p>
          <BillPhotoPicker label={`Photo of page ${pages.length + 1} (photo or PDF)`} prepare={prepare} read={read} onBusy={setAdding} onPhoto={addPage} />
          {pages.length ? (
            <p className="text-sm">
              {pages.length} {pages.length === 1 ? 'page' : 'pages'} added.{' '}
              <Button onClick={() => setPages((x) => x.slice(0, -1))}>Remove the last page</Button>
            </p>
          ) : null}
        </Panel>
      )}
      <Panel title={`The ${word}`}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Supplier">
            <select className={inputClass} value={supplierId} onChange={(e) => { from.typed('supplier'); setSupplierId(e.target.value); setChosen([]); }}>
              <option value="">Choose a supplier</option>
              {info.suppliers.filter((s) => s.active || s.id === supplierId).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </Field>
          {!supplierId ? (
            <div className="flex items-end gap-2">
              <Field label="Or a new supplier's name"><input className={inputClass} maxLength={120} value={newName} onChange={(e) => { from.typed('supplier'); setNewName(e.target.value); }} /></Field>
              <Button disabled={!newName.trim()} onClick={() => void addSupplier()}>Add</Button>
            </div>
          ) : <div />}
          {from.has('supplier') ? <div className="sm:col-span-2"><FromPhoto show name="supplier" onRight={() => from.right('supplier')} /></div> : null}
          <div>
            <Field label={kind === 'credit' ? 'Credit note number' : 'Invoice number'}><input className={inputClass} maxLength={60} value={number} onChange={(e) => { from.typed('number'); setNumber(e.target.value); }} /></Field>
            <FromPhoto show={from.has('number')} name="number" onRight={() => from.right('number')} />
          </div>
          <div>
            <Field label="Date on it"><DateField value={date} onChange={(v) => { from.typed('date'); setDate(v); }} max={info.today} className={dateBoxClass} /></Field>
            <FromPhoto show={from.has('date')} name="date" onRight={() => from.right('date')} />
          </div>
          <div>
            <MoneyInput label="Total, with SST" value={total} onChange={(v) => { from.typed('total'); setTotal(v); }} />
            <FromPhoto show={from.has('total')} name="total" onRight={() => from.right('total')} />
          </div>
          <div>
            <MoneyInput label="SST included in it (0 if none)" value={sst} onChange={(v) => { from.typed('sst'); setSst(v); }} />
            <FromPhoto show={from.has('sst')} name="SST" onRight={() => from.right('sst')} />
          </div>
          {kind === 'bill' ? (
            <Field label="Pay by (empty: the supplier's usual time)"><DateField value={due} onChange={setDue} min={date} clearable className={dateBoxClass} /></Field>
          ) : null}
          <Field label="LHDN e-invoice UUID (if it has one)"><input className={inputClass} maxLength={60} value={uuid} onChange={(e) => setUuid(e.target.value)} /></Field>
          <div className="sm:col-span-2"><Field label="Note"><input className={inputClass} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></Field></div>
        </div>
      </Panel>

      {open.length > 0 ? (
        <DeliveriesPanel open={open} chosen={chosen} setChosen={setChosen} goods={goods} itemOf={itemOf}
          onItem={(id, patch) => setItems((m) => ({ ...m, [id]: { ...itemOf(id), ...patch } }))} />
      ) : null}

      <BillLines info={info} lines={lines} split={split} matched={matched} total={total} deliveriesSen={deliveriesSen} linesSen={linesSen}
        onLine={setLine} onRemove={(i) => setLines((ls) => ls.filter((_, n) => n !== i))}
        onSplit={() => { setSplit(true); setLines((ls) => [...ls.map((l, i) => (i === 0 && !split && !matched ? { ...l, amountSen: total } : l)), { accountId: '', amountSen: null, description: '' }]); }} />

      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      <div><Button type="submit" variant="primary" size="lg" disabled={readOnly || busy || adding}>Save</Button></div>
    </form>
  );
}
