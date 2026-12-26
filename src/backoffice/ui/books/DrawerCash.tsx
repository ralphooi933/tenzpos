import { useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button } from '../../../ui';
import {
  addMove, closedShifts, drawerCash, linkRecord, unlinkRecord, type Drawer, type MoneyOverview, type Pot, type TillItem, type TillLink,
} from '../../services/moneyBooks';
import { arCustomer, arOverview, recordPayment, spread, unpaidInvoices } from '../../services/booksAr';
import { assetList, disposeAsset } from '../../services/booksReports';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { BankSelect } from './BankSelect';
import { money } from './common';
import { ExpenseForm } from './ExpenseForm';
import { itemName, Messages, MoneyPage, useAction, useLoad, useRequestId } from './moneyCommon';
import { payWith } from './payPreset';

export function DrawerCash() {
  return (
    <MoneyPage
      title="Drawer money to explain"
      intro="Money the till saw move that nothing written down here explains yet. You can leave any of it: it stays in the reports as &quot;Drawer money not explained yet&quot;."
    >
      {({ overview, canWrite }) => <Body overview={overview} canWrite={canWrite} />}
    </MoneyPage>
  );
}

function Body({ overview, canWrite }: { overview: MoneyOverview; canWrite: boolean }) {
  const deps = useBoDeps();
  const { data, error, reload } = useLoad(() => drawerCash(deps), 'drawer');
  const banks = overview.banks.filter((b) => b.active);
  const [bankId, setBankId] = useState(banks[0]?.id ?? '');
  const action = useAction();

  return (
    <>
      <Messages error={error ?? action.error} note={action.note} />
      {data ? <p><b>{money(Math.abs(data.unexplainedSen))}</b> {data.unexplainedSen < 0 ? 'more in the drawer than explained.' : 'gone from the drawer and not explained.'}</p> : null}
      <BankSelect label="Bank account used below" banks={banks} value={bankId} onChange={setBankId} />
      {data && data.count === 0 ? (
        <p className="text-ink-2">
          {data.unexplainedSen === 0 ? 'Nothing to explain.'
            : 'No till record is waiting. What is left comes from records saved without one, or left unexplained: it stays in the reports.'}
        </p>
      ) : null}
      {data && data.count > data.items.length ? <p>Showing the newest {data.items.length} of {data.count}.</p> : null}
      {data?.items.map((i) => (
        <Card key={`${i.kind}-${i.id}-${i.openSen}`} item={i} manyOutlets={data.manyOutlets} records={data.records} overview={overview} bankId={bankId} canWrite={canWrite} onDone={reload} />
      ))}
      {data && data.sorted.length > 0 ? (
        <Panel title="Explained lately">
          <p className="text-sm text-ink-2">"Unlink" only puts the till record back on this list. To change the record itself, cancel it on its own screen.</p>
          <ul>
            {data.sorted.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-line py-2 first:border-t-0">
                <span>{s.day ? `${formatDateDMY(s.day)}: ` : ''}{money(s.sen)} - {s.what}</span>
                {canWrite ? (
                  <Button className="text-sm" disabled={action.busy} onClick={() => void action.run(async () => { await unlinkRecord(deps, s.id); await reload(); })}>
                    Unlink
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
    </>
  );
}

function Card({ item, manyOutlets, records, overview, bankId, canWrite, onDone }: {
  item: TillItem;
  manyOutlets: boolean;
  records: Drawer['records'];
  overview: MoneyOverview;
  bankId: string;
  canWrite: boolean;
  onDone(): Promise<void>;
}) {
  const deps = useBoDeps();
  const [open, setOpen] = useState<'expense' | 'customer' | 'sale' | 'carried' | null>(null);
  const [requestId] = useRequestId(item);
  const action = useAction();
  const out = item.sen < 0;
  const link: TillLink = { kind: item.kind, id: item.id };
  const sen = item.openSen;
  const off = !canWrite || action.busy;
  const owner = overview.canOwnerMoney !== false;
  const run = (work: () => Promise<unknown>) => void action.run(async () => { await work(); await onDone(); });
  const move = (from: Pot, to: Pot) => () => run(() => addMove(deps, {
    requestId: `${requestId}-${from}-${to}`, date: item.day, amountSen: sen, from, to, drawer: { link },
    fromBankId: from === 'bank' ? bankId : null, toBankId: to === 'bank' ? bankId : null,
  }));
  // Records already written down come first: the same amount as buttons, any other in a list.
  const mine = records.filter((r) => (r.sen < 0) === out);
  const same = mine.filter((r) => Math.abs(r.sen) === sen);
  const others = mine.filter((r) => Math.abs(r.sen) !== sen);
  const use = (key: string) => {
    const r = mine.find((x) => `${x.kind}:${x.id}` === key);
    if (r) run(() => linkRecord(deps, r.kind, r.id, link));
  };
  const toggle = (what: NonNullable<typeof open>) => setOpen((v) => (v === what ? null : what));
  const choice = (what: NonNullable<typeof open>, label: string) => (
    <Button disabled={off} aria-expanded={open === what} onClick={() => toggle(what)}>{label}</Button>
  );

  return (
    <Panel title={itemName(item)}>
      <p>
        <b className="text-lg">{money(sen)}</b>{Math.abs(item.sen) > sen ? ` left of ${money(Math.abs(item.sen))}` : ''} on {formatDateDMY(item.day)}
        {item.staff ? ` by ${item.staff}` : ''}{item.reason ? `: ${item.reason}` : ''}
      </p>
      {item.firstShift ? (
        <p className="mt-1 text-sm text-ink-2">This is the first shift since the books started. Another outlet's till may not have opened yet: then you can wait.</p>
      ) : null}
      <p className="mt-2 text-sm font-semibold">What was it?</p>
      <div className="mt-1 flex flex-wrap gap-2">
        {same.map((r) => (
          <Button key={`${r.kind}:${r.id}`} variant="primary" disabled={off} onClick={() => use(`${r.kind}:${r.id}`)}>
            It is: {r.what}, {formatDateDMY(r.day)}
          </Button>
        ))}
        {out ? (
          <>
            {choice('expense', 'An expense')}
            <Button disabled={off} onClick={move('cash', 'bank')}>Put in the bank</Button>
            {owner ? <Button disabled={off} onClick={move('cash', 'owner')}>The owner took it</Button> : null}
            <Button disabled={off} onClick={move('cash', 'petty')}>Into petty cash</Button>
            <Button disabled={off} onClick={() => payWith({ kind: 'cash', link, sen, day: item.day })}>Paid a supplier</Button>
            {owner ? <Button disabled={off} onClick={move('cash', 'opening')}>From before the books started</Button> : null}
          </>
        ) : (
          <>
            {owner ? <Button disabled={off} onClick={move('owner', 'cash')}>The owner put it in</Button> : null}
            <Button disabled={off} onClick={move('bank', 'cash')}>Taken from the bank</Button>
            <Button disabled={off} onClick={move('petty', 'cash')}>From petty cash</Button>
            <Button disabled={off} onClick={move('other_income', 'cash')}>Other income</Button>
            {choice('customer', "A customer's payment")}
            {choice('sale', 'Equipment sold')}
            {item.kind === 'gap' && manyOutlets ? choice('carried', "It came from another outlet's drawer") : null}
            {owner ? <Button disabled={off} onClick={move('opening', 'cash')}>From before the books started</Button> : null}
          </>
        )}
        <Button disabled={off} onClick={() => run(() => linkRecord(deps, 'left', null, link))}>Nobody knows, leave it</Button>
      </div>
      {others.length > 0 ? (
        <Field label="Or a record already written down">
          <select className={`${inputClass} min-h-11`} value="" disabled={off} onChange={(e) => use(e.target.value)}>
            <option value="">Choose...</option>
            {others.map((r) => (
              <option key={`${r.kind}:${r.id}`} value={`${r.kind}:${r.id}`}>{r.what}, {money(Math.abs(r.sen))} on {formatDateDMY(r.day)}</option>
            ))}
          </select>
        </Field>
      ) : null}
      <Messages error={action.error} />
      {open === 'customer' ? <FromCustomer item={item} disabled={!canWrite} onDone={onDone} /> : null}
      {open === 'sale' ? <FromSale item={item} disabled={!canWrite} onDone={onDone} /> : null}
      {open === 'carried' ? <Carried item={item} disabled={!canWrite} onDone={onDone} /> : null}
      {open === 'expense' ? (
        <div className="mt-3">
          <ExpenseForm overview={overview} preset={{ link, amountSen: sen, date: item.day, note: item.reason }} disabled={!canWrite} onSaved={onDone} />
        </div>
      ) : null}
    </Panel>
  );
}

interface FromProps { item: TillItem; disabled: boolean; onDone(): Promise<void> }

/** A customer paying: recorded on their account, against their oldest unpaid invoices first. */
function FromCustomer({ item, disabled, onDone }: FromProps) {
  const deps = useBoDeps();
  const list = useLoad(() => arOverview(deps), 'customers');
  const [customerId, setCustomerId] = useState('');
  const [requestId] = useRequestId({ item, customerId });
  const action = useAction();
  const customers = (list.data?.customers ?? []).filter((c) => !c.erased);
  const save = () =>
    action.run(async () => {
      const detail = await arCustomer(deps, customerId);
      await recordPayment(deps, {
        requestId, customerId, date: item.day, method: 'cash', reference: '', amountSen: item.openSen,
        allocations: spread(item.openSen, unpaidInvoices(detail)), drawer: { link: { kind: item.kind, id: item.id } },
      });
      await onDone();
    });
  if (list.data && customers.length === 0) {
    return <p className="mt-3">No customers yet. <a className="underline" href="#/books/customers">Add the customer first</a>, then come back.</p>;
  }
  return (
    <div className="mt-3 flex flex-wrap items-end gap-3">
      <Field label="Who paid?">
        <select className={`${inputClass} min-h-11`} value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
          <option value="">Choose...</option>
          {customers.map((c) => (
            <option key={c.id} value={c.id}>{c.name} (owes {money(c.owedSen)})</option>
          ))}
        </select>
      </Field>
      <Button variant="primary" disabled={disabled || action.busy || !customerId} onClick={() => void save()}>Save payment</Button>
      <Messages error={list.error ?? action.error} />
    </div>
  );
}

/** Equipment sold: recorded on the Equipment list on that day. */
function FromSale({ item, disabled, onDone }: FromProps) {
  const deps = useBoDeps();
  const list = useLoad(() => assetList(deps), 'assets');
  const [assetId, setAssetId] = useState('');
  const action = useAction();
  return (
    <div className="mt-3 flex flex-wrap items-end gap-3">
      <Field label="What was sold?">
        <select className={`${inputClass} min-h-11`} value={assetId} onChange={(e) => setAssetId(e.target.value)}>
          <option value="">Choose...</option>
          {(list.data ?? []).filter((a) => !a.cancelled && !a.disposedDate).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </Field>
      <Button variant="primary" disabled={disabled || action.busy || !assetId}
        onClick={() => void action.run(async () => { await disposeAsset(deps, assetId, item.day, item.openSen, 'cash', { link: { kind: item.kind, id: item.id } }); await onDone(); })}>
        Save the sale
      </Button>
      <Messages error={list.error ?? action.error} />
    </div>
  );
}

/** A second outlet's first float often comes out of the first outlet's drawer after it closed. */
function Carried({ item, disabled, onDone }: FromProps) {
  const deps = useBoDeps();
  const list = useLoad(() => closedShifts(deps), 'shifts');
  const [shiftId, setShiftId] = useState('');
  const [requestId] = useRequestId({ item, shiftId });
  const action = useAction();
  return (
    <div className="mt-3 flex flex-wrap items-end gap-3">
      <Field label="Which closing was it taken after?">
        <select className={`${inputClass} min-h-11`} value={shiftId} onChange={(e) => setShiftId(e.target.value)}>
          <option value="">Choose...</option>
          {(list.data ?? []).filter((s) => s.day <= item.day && s.leftSen >= item.openSen).map((s) => (
            <option key={s.id} value={s.id}>Closed {formatDateDMY(s.day)}{s.outlet ? ` at ${s.outlet}` : ''}, counted {money(s.countedSen)}</option>
          ))}
        </select>
      </Field>
      <Button variant="primary" disabled={disabled || action.busy || !shiftId}
        onClick={() => void action.run(async () => {
          await addMove(deps, { requestId, date: item.day, amountSen: item.openSen, from: 'cash', to: 'cash', drawer: { afterShiftId: shiftId, link: { kind: item.kind, id: item.id } } });
          await onDone();
        })}>
        Save
      </Button>
      <Messages error={list.error ?? action.error} />
    </div>
  );
}
