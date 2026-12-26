import { useCallback, useEffect, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { parseRM } from '../../../domain/money';
import { Button } from '../../../ui';
import type { BooksStatus } from '../../services/books';
import { addAsset, assetList, cancelAsset, disposeAsset, undoDisposal, type Asset, type NewAsset } from '../../services/booksReports';
import { useBoDeps } from '../BoDepsContext';
import { useDrawer } from './moneyCommon';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { useShop } from '../ShopContext';
import { newRequestId, useAction } from './ArShared';
import { BooksPage, money, useBooksStatus } from './common';

const CATEGORIES: Array<[Asset['category'], string, number]> = [
  ['equipment', 'Equipment (oven, fridge, computer)', 5],
  ['renovation', 'Renovation', 10],
  ['vehicle', 'Vehicle', 5],
];
const PAID: Array<[Asset['paidFrom'], string]> = [
  ['bank', 'Paid from the bank'],
  ['cash', 'Paid with cash from the drawer'],
  ['petty', 'Paid from petty cash'],
  ['own', 'The owner paid with their own money'],
  ['already', 'Already in the books (a bill, an expense or the opening balances)'],
];

/** Things the business keeps and uses for years. Their cost is spread over their life, a part each month. */
export function Assets() {
  const { status, error } = useBooksStatus();
  return (
    <BooksPage
      title="Equipment and vehicles"
      intro="Big things you keep for years. Their cost is counted a little each month instead of all at once. Do not also write them down as an expense."
      status={status}
      error={error}
    >
      {status?.setUp ? <List status={status} /> : null}
    </BooksPage>
  );
}

function List({ status }: { status: BooksStatus }) {
  const deps = useBoDeps();
  const { readOnly } = useShop();
  const action = useAction();
  const [rows, setRows] = useState<Asset[] | null>(null);
  const [adding, setAdding] = useState(false);
  const { run } = action;
  const load = useCallback(async () => setRows(await assetList(deps)), [deps]);
  useEffect(() => {
    void run(load);
  }, [run, load]);
  const off = readOnly || !status.enabled;

  if (adding) return <AddForm today={status.today} onDone={() => { setAdding(false); void run(load); }} onCancel={() => setAdding(false)} />;
  return (
    <>
      {action.alert}
      {!off ? <Button variant="primary" size="lg" className="self-start" onClick={() => setAdding(true)}>Add equipment or a vehicle</Button> : null}
      {rows && rows.length === 0 ? <p className="text-ink-2">Nothing yet. Add your oven, fridge, renovation or van.</p> : null}
      {(rows ?? []).map((a) => <One key={a.id} asset={a} canDecide={status.canJournal && !off} today={status.today} onChanged={() => void run(load)} />)}
    </>
  );
}

function One({ asset, canDecide, today, onChanged }: { asset: Asset; canDecide: boolean; today: string; onChanged(): void }) {
  const deps = useBoDeps();
  const action = useAction();
  const [mode, setMode] = useState<'sell' | 'undo' | 'cancel' | null>(null);
  const [date, setDate] = useState(today);
  const [amount, setAmount] = useState('0');
  const [to, setTo] = useState<'cash' | 'petty' | 'bank'>('bank');
  const [reason, setReason] = useState('');
  const proceeds = parseRM(amount);
  const cash = useDrawer(mode === 'sell' && to === 'cash' && !!proceeds, 'in', proceeds, date);
  const act = (work: () => Promise<unknown>) => action.run(async () => {
    await work();
    cash.reset();
    setMode(null);
    setReason('');
    onChanged();
  });
  const left = asset.costSen - asset.writtenOffSen;

  return (
    <Panel title={asset.name}>
      <p>
        {CATEGORIES.find(([k]) => k === asset.category)?.[1].split(' (')[0]}, bought {formatDateDMY(asset.boughtDate)} for {money(asset.costSen)}.
      </p>
      {asset.cancelled ? <p className="font-semibold">Taken off: {asset.cancelReason}</p>
        : asset.disposedDate ? <p className="font-semibold">Sold or thrown out on {formatDateDMY(asset.disposedDate)} for {money(asset.proceedsSen ?? 0)}.</p>
          : <p>About {money(asset.monthSen)} a month. Counted so far {money(asset.writtenOffSen)}; still worth {money(left)} in the books.</p>}
      {action.alert}
      {canDecide && !asset.cancelled ? (
        <div className="mt-2 flex flex-col gap-2">
          {mode === null ? (
            <div className="flex flex-wrap gap-2">
              {asset.disposedDate
                ? <Button onClick={() => setMode('undo')}>Undo the sale</Button>
                : <Button onClick={() => setMode('sell')}>Sold it or threw it out</Button>}
              {!asset.disposedDate ? <Button variant="ghost" onClick={() => setMode('cancel')}>Added by mistake</Button> : null}
            </div>
          ) : mode === 'sell' ? (
            <>
              <Field label="When"><input type="date" className={inputClass} min={asset.boughtDate} max={today} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
              <Field label="Money you got for it, RM (0 if thrown out)"><input className={inputClass} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
              {proceeds ? (
                <Field label="Where the money went">
                  <select className={inputClass} value={to} onChange={(e) => setTo(e.target.value as typeof to)}>
                    <option value="bank">Into the bank</option>
                    <option value="cash">Cash into the drawer</option>
                    <option value="petty">Petty cash (cash kept apart)</option>
                  </select>
                </Field>
              ) : null}
              {cash.field}
              {cash.missing ? <p className="text-sm font-semibold">{cash.missing}</p> : null}
              <div className="flex gap-2">
                <Button variant="primary" disabled={action.busy || !!cash.missing || proceeds === null || !date} onClick={() => void act(() => disposeAsset(deps, asset.id, cash.day ?? date, proceeds!, proceeds ? to : 'none', cash.from))}>Confirm</Button>
                <Button onClick={() => setMode(null)}>Back</Button>
              </div>
            </>
          ) : (
            <>
              <Field label="Why"><input className={inputClass} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
              <div className="flex gap-2">
                <Button variant="primary" disabled={action.busy || !reason.trim()}
                  onClick={() => void act(() => (mode === 'undo' ? undoDisposal(deps, asset.id, reason) : cancelAsset(deps, asset.id, reason)))}>Confirm</Button>
                <Button onClick={() => setMode(null)}>Back</Button>
              </div>
            </>
          )}
        </div>
      ) : null}
    </Panel>
  );
}

function AddForm({ today, onDone, onCancel }: { today: string; onDone(): void; onCancel(): void }) {
  const deps = useBoDeps();
  const action = useAction();
  const [requestId] = useState(newRequestId);
  const [name, setName] = useState('');
  const [category, setCategory] = useState<Asset['category']>('equipment');
  const [boughtDate, setDate] = useState(today);
  const [cost, setCost] = useState('');
  const [residual, setResidual] = useState('0');
  const [years, setYears] = useState('5');
  const [paidFrom, setPaid] = useState<NewAsset['paidFrom']>('bank');
  const costSen = parseRM(cost);
  const drawer = useDrawer(paidFrom === 'cash', 'out', costSen, boughtDate);
  const residualSen = parseRM(residual);
  const months = Math.round(Number(years) * 12);
  const ready = name.trim() !== '' && boughtDate !== '' && !!costSen && residualSen !== null && residualSen < costSen && months >= 1 && months <= 600;

  return (
    <Panel title="Add equipment or a vehicle">
      <div className="flex flex-col gap-3">
        {action.alert}
        <Field label="What it is"><input className={inputClass} maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Kind">
          <select className={inputClass} value={category} onChange={(e) => {
            const c = e.target.value as Asset['category'];
            setCategory(c);
            setYears(String(CATEGORIES.find(([k]) => k === c)![2]));
          }}>
            {CATEGORIES.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </Field>
        <Field label="Date bought"><input type="date" className={inputClass} max={today} value={boughtDate} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field label="How was it paid?">
          <select className={inputClass} value={paidFrom} onChange={(e) => setPaid(e.target.value as NewAsset['paidFrom'])}>
            {PAID.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </Field>
        <Field label={paidFrom === 'already' ? 'What it is worth in your books now, RM' : 'What it cost, RM'}>
          <input className={inputClass} inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} />
        </Field>
        {drawer.field}
        <Field label="How many years will you use it?"><input className={inputClass} inputMode="decimal" value={years} onChange={(e) => setYears(e.target.value)} /></Field>
        <Field label="What could you sell it for at the end, RM (0 if nothing)"><input className={inputClass} inputMode="decimal" value={residual} onChange={(e) => setResidual(e.target.value)} /></Field>
        <p className="text-sm text-ink-2">Ask your accountant how many years to use. This is for your own books, not the tax allowance.</p>
        {drawer.missing ? <p className="text-sm font-semibold">{drawer.missing}</p> : null}
        <div className="flex gap-2">
          <Button variant="primary" size="lg" disabled={!ready || action.busy || !!drawer.missing} onClick={() => void action.run(async () => {
            await addAsset(deps, { requestId, name: name.trim(), category, boughtDate: drawer.day ?? boughtDate, costSen: costSen!, residualSen: residualSen!,
              lifeMonths: months, paidFrom, note: '', drawer: drawer.from });
            onDone();
          })}>Save</Button>
          <Button size="lg" onClick={onCancel}>Cancel</Button>
        </div>
      </div>
    </Panel>
  );
}
