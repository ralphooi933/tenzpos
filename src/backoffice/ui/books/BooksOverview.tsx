import { useState } from 'react';
import { Button, errorBoxClass } from '../../../ui';
import { formatDateDMY } from '../../../domain';
import { useEdition } from '../../../shared/useEdition';
import { disableBooks, enableBooks, setAccountant, updateBooks, type BooksStatus } from '../../services/books';
import { useBoDeps } from '../BoDepsContext';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { useShop } from '../ShopContext';
import { messageOf } from '../errors';
import { BooksPage, money, useBooksStatus } from './common';

export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const SOURCE_LABELS: Record<string, string> = {
  sale: 'A sale', refund: 'A refund or void', deposit: 'A booking deposit', credit: 'Store credit', cash: 'Cash in or out',
  shift: 'A till count', stock: 'A stock change', ingredient: 'An ingredient change',
  ar_invoice: 'An invoice', ar_receipt: 'A customer payment', ar_alloc: 'A customer payment', ar_credit_note: 'A credit note', ar_writeoff: 'A write-off', ar_alloc_undo: 'A cancelled customer payment', ar_receipt_undo: 'A cancelled customer payment', ar_writeoff_undo: 'A write-off',
  expense: 'An expense', money_move: 'Money moved',
  ap_bill: 'A supplier bill', ap_credit: 'A supplier credit note', ap_payment: 'A supplier payment',
  asset: 'Equipment bought', depreciation: 'Wear and tear (depreciation)', asset_dispose: 'Equipment sold or thrown out', ar_stock: 'Goods on an invoice', year_close: 'A year-end close',
  shift_gap: 'Drawer money between two shifts', drawer_redo: 'Drawer money booked again',
};

const MONEY: Array<[keyof NonNullable<BooksStatus['money']>, string]> = [
  ['cashSen', 'Cash'],
  ['bankSen', 'Bank'],
  ['notBankedSen', 'Card and e-wallet money not yet in the bank'],
  ['stockSen', 'Stock'],
  ['owedToYouSen', 'Customers owe you'],
  ['youOweSen', 'You owe suppliers'],
  ['sstSen', 'SST to pay'],
  ['customerMoneySen', 'Held for customers (deposits and store credit)'],
  ['toCheckSen', 'Amounts to check'],
  ['unexplainedSen', 'Drawer money not explained yet'],
];

const TASKS: Array<[string, string]> = [
  ['/books/expenses', 'Record an expense'],
  ['/books/bills', 'Enter a supplier bill'],
  ['/books/pay', 'Pay a supplier'],
  ['/books/customers', 'Invoice a customer or take their payment'],
  ['/books/drawer', 'Explain drawer money'],
  ['/books/bank-check', 'Check the bank this month'],
];

/** Bookkeeping's first screen: start it, see where the money is, and catch up. Every step can be left for later. */
export function BooksOverview() {
  const { status, setStatus, error, reload } = useBooksStatus();
  const deps = useBoDeps();
  const { readOnly } = useShop();
  const edition = useEdition();
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);

  async function run(what: string, work: () => Promise<void>) {
    setBusy(what);
    setFailure(null);
    setNote(null);
    try {
      await work();
    } catch (e) {
      setFailure(messageOf(e));
    } finally {
      setBusy(null);
    }
  }

  const update = () =>
    run('Recording your sales...', async () => {
      const r = await updateBooks(deps, (n) => setBusy(`Recording your sales... ${n} done`));
      await reload();
      setNote(r.failed > 0 ? `Up to date, except ${r.failed} records that could not be recorded.` : 'Up to date.');
    });

  return (
    <BooksPage
      title="Bookkeeping"
      intro="Your sales, stock and cash are written into the books for you."
      disclaimer
      status={status}
      error={error}
      needsSetUp={false}
    >
      {status ? (
        <>
          {failure ? <p role="alert" className={errorBoxClass}>{failure}</p> : null}
          {busy ? <p role="status">{busy}</p> : null}
          {note ? <p role="status" className="text-success">{note}</p> : null}
          {!status.available ? (
            <Panel title="Not part of your plan">
              <p>
                Bookkeeping is an add-on on our hosted service, and free in Solo and on your own server.
                {status.setUp ? ' What was recorded before can still be read and downloaded; nothing new is recorded.' : ''}
              </p>
              {edition === 'event' ? (
                <p className="mt-2">
                  Recording what an event cost and seeing its profit is free: <a className="underline" href="#/event/profit">Event profit</a>.
                </p>
              ) : null}
            </Panel>
          ) : null}
          {!status.enabled && status.available ? (
            <StartPanel status={status} disabled={readOnly || busy !== null || !status.isOwner} onStart={(date, month) =>
              void run('Starting...', async () => {
                setStatus(await enableBooks(deps, date, month));
                const r = await updateBooks(deps, (n) => setBusy(`Recording your sales... ${n} done`));
                await reload();
                setNote(r.failed > 0 ? `Started. ${r.failed} records could not be recorded.` : 'Bookkeeping is on.');
              })}
            />
          ) : null}
          {status.setUp ? (
            <>
              {status.enabled && status.available ? (
                <Panel title="What would you like to do?">
                  <div className="flex flex-wrap gap-2">
                    {TASKS.map(([path, label]) => (
                      <a key={path} href={`#${path}`} className="flex min-h-12 items-center rounded-xl border border-line px-4 font-semibold hover:bg-raised">
                        {label}
                      </a>
                    ))}
                  </div>
                </Panel>
              ) : null}
              {status.money ? (
                <Panel
                  title="Where things stand, according to the books"
                  action={
                    status.enabled ? (
                      <Button className="text-sm" disabled={readOnly || busy !== null || !status.available} onClick={() => void update()}>
                        Update now
                      </Button>
                    ) : null
                  }
                >
                  <dl className="grid gap-3 sm:grid-cols-3">
                    {MONEY.filter(([k]) => status.money![k] !== 0 || k === 'cashSen' || k === 'bankSen' || k === 'stockSen').map(([k, label]) => (
                      <div key={k}>
                        <dt className="text-sm text-ink-2">{label}</dt>
                        <dd className="text-lg font-bold">{money(status.money![k])}</dd>
                      </div>
                    ))}
                  </dl>
                  {status.waiting ? (
                    <p className="mt-3 text-sm">
                      {status.waiting >= 1000 ? 'Over 1000' : status.waiting} records are waiting to be recorded. Press Update now.
                    </p>
                  ) : null}
                </Panel>
              ) : null}
              {status.errorCount ? (
                <Panel title={`${status.errorCount} records could not be recorded`}>
                  <p className="text-sm">Your sales are safe. These are tried again each time; the books are short of them until then.</p>
                  <ul className="mt-2 flex flex-col gap-1 text-sm">
                    {status.errors?.map((e, i) => (
                      <li key={i}>
                        <b>{SOURCE_LABELS[e.source] ?? e.source}</b> of {formatDateDMY(e.date)}: {e.message.replace(/^rejected: /, '')}
                      </li>
                    ))}
                  </ul>
                </Panel>
              ) : null}
              <Panel title="Next steps (any order, any time)">
                <ul className="flex flex-col gap-2 text-sm">
                  <li>
                    <a className="underline" href="#/books/opening">Enter your opening balances</a>
                    {status.openingDone ? ' (done)' : ' - what you had and owed on the first day'}
                  </li>
                  <li><a className="underline" href="#/books/check">Check the books against your sales reports</a></li>
                  <li><a className="underline" href="#/books/months">Lock a finished month, and set your financial year</a></li>
                  <li><a className="underline" href="#/books/accounts">See the accounts and what went into them</a></li>
                </ul>
              </Panel>
              <Panel title="Settings">
                <p className="text-sm">
                  The books start on {formatDateDMY(status.startDate!)}.
                  {status.clearedBefore
                    ? ` Sales before ${formatDateDMY(status.clearedBefore)} were deleted from the history; the books keep their entries.`
                    : ''}
                </p>
                {status.isOwner && status.team && status.team.length > 0 ? (
                  <div className="mt-2 max-w-sm">
                    <Field label="Accountant (may make journal entries and unlock months)">
                      <select
                        className={inputClass}
                        value={status.accountant ?? ''}
                        disabled={readOnly || !status.available}
                        onChange={(e) => void run('Saving...', async () => setStatus(await setAccountant(deps, e.target.value || null)))}
                      >
                        <option value="">Only the owner</option>
                        {status.team.map((t) => (
                          <option key={t.id} value={t.id}>{t.email}</option>
                        ))}
                      </select>
                    </Field>
                  </div>
                ) : null}
                {status.enabled && status.isOwner ? (
                  <Button className="mt-3 text-sm" disabled={readOnly || busy !== null} onClick={() => setConfirmOff(true)}>
                    Switch bookkeeping off
                  </Button>
                ) : null}
              </Panel>
            </>
          ) : null}
          {confirmOff ? (
            <ConfirmDialog
              title="Switch bookkeeping off?"
              body="Nothing is deleted. Nothing new is recorded until you switch it on again, and then the books catch up."
              onConfirm={() => {
                setConfirmOff(false);
                void run('Saving...', async () => setStatus(await disableBooks(deps)));
              }}
              onCancel={() => setConfirmOff(false)}
            />
          ) : null}
        </>
      ) : null}
    </BooksPage>
  );
}

function StartPanel({ status, disabled, onStart }: { status: BooksStatus; disabled: boolean; onStart(date: string, month: number): void }) {
  const [date, setDate] = useState(status.startDate ?? `${status.today.slice(0, 7)}-01`);
  const [month, setMonth] = useState(status.fyStartMonth ?? 1);
  return (
    <Panel title={status.setUp ? 'Bookkeeping is off' : 'Start bookkeeping'}>
      <p className="text-sm">
        Choose the first day to record. Sales, refunds, cash and stock from that day on are filled in for you. You can leave this
        and come back; nothing is lost.
      </p>
      {status.setUp && date !== status.startDate ? (
        <p className="mt-2 text-sm font-semibold">
          A different first day cancels your starting balances, petty cash and other bank accounts included. Enter them again after
          switching on.
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <Field label="Record from">
          <input type="date" className={inputClass} value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="Your financial year starts in">
          <select className={inputClass} value={month} onChange={(e) => setMonth(Number(e.target.value))}>
            {MONTHS.map((m, i) => (
              <option key={m} value={i + 1}>{m}</option>
            ))}
          </select>
        </Field>
        <Button variant="primary" data-guide="books" disabled={disabled || !date} onClick={() => onStart(date, month)}>
          {status.setUp ? 'Switch on' : 'Start bookkeeping'}
        </Button>
      </div>
      {!status.isOwner ? <p className="mt-2 text-sm text-ink-2">Only the shop owner can switch this on.</p> : null}
    </Panel>
  );
}
