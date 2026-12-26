import { useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button } from '../../../ui';
import {
  addExpense, addMove, matchLines, CATEGORIES, type BankCheck as Check, type BankLine, type MoneyOverview, type NewMove,
} from '../../services/moneyBooks';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { BankSelect } from './BankSelect';
import { money } from './common';
import { useDrawer, Messages, useAction, useRequestId } from './moneyCommon';
import { payWith } from './payPreset';

type Choice = 'expense' | 'cash' | 'petty' | 'other' | 'owner' | 'supplier' | 'card_clearing' | 'ewallet_clearing' | 'other_income';

/** What a statement line could have been, by which way the money went. */
function choicesFor(out: boolean, hasOtherAccounts: boolean): Array<[Choice, string]> {
  const mine: Array<[Choice, string]> = out
    ? [['expense', 'An expense'], ['cash', 'Cash taken out for the drawer'], ['petty', 'Cash for petty cash'], ['owner', 'The owner took it'],
      ['supplier', 'Paid a supplier']]
    : [['cash', 'Cash I banked'], ['card_clearing', 'Card money'], ['ewallet_clearing', 'E-wallet or DuitNow money'], ['owner', 'My own money'],
      ['other_income', 'Other income']];
  if (hasOtherAccounts) mine.push(['other', out ? 'Moved to another account' : 'Moved from another account']);
  return mine;
}

const isClearing = (what: Choice | '') => what === 'card_clearing' || what === 'ewallet_clearing';

/** The money move that records a statement line. Card and e-wallet money arrives less the fee the bank kept. */
function moveFor(
  what: Exclude<Choice, 'expense' | 'supplier'>,
  line: BankLine,
  x: { requestId: string; bankId: string; otherId: string; feeSen: number },
): NewMove {
  const sen = Math.abs(line.sen);
  const pot = what === 'other' ? 'bank' : what;
  const other = what === 'other' ? x.otherId : null;
  const fee = isClearing(what) ? x.feeSen : 0;
  const base = { requestId: x.requestId, date: line.date, bankLineId: line.id };
  return line.sen < 0
    ? { ...base, amountSen: sen, from: 'bank', fromBankId: x.bankId, to: pot as NewMove['to'], toBankId: other }
    : { ...base, amountSen: sen + fee, feeSen: fee, from: pot as NewMove['from'], fromBankId: other, to: 'bank', toBankId: x.bankId };
}

/** One statement line that the books do not have: record it in one step, or pick the entries it is. */
export function UnmatchedLine({
  line, data, overview, bankId, canWrite, onDone,
}: {
  line: BankLine;
  data: Check;
  overview: MoneyOverview;
  bankId: string;
  canWrite: boolean;
  onDone(): Promise<void>;
}) {
  const deps = useBoDeps();
  const out = line.sen < 0;
  const others = overview.banks.filter((b) => b.id !== bankId && b.active);
  const [open, setOpen] = useState(false);
  const [what, setWhat] = useState<Choice | ''>('');
  const [category, setCategory] = useState('');
  const [fee, setFee] = useState<number | null>(0);
  const [otherId, setOtherId] = useState(others[0]?.id ?? '');
  const [picked, setPicked] = useState<string[]>([]);
  // A withdrawal put into the drawer, or drawer cash banked.
  const drawer = useDrawer(what === 'cash', out ? 'in' : 'out', Math.abs(line.sen), line.date);
  const [requestId] = useRequestId({ what, category, fee, otherId, drawer: drawer.from });
  const action = useAction();

  const options = choicesFor(out, others.length > 0);
  const sen = Math.abs(line.sen);
  const clearing = isClearing(what);
  const save = () =>
    action.run(async () => {
      if (what === 'expense') {
        await addExpense(deps, { requestId, date: line.date, amountSen: sen, category, paidFrom: 'bank', bankId, note: line.description.slice(0, 300), bankLineId: line.id });
      } else {
        const m = moveFor(what as Exclude<Choice, 'expense' | 'supplier'>, line, { requestId, bankId, otherId, feeSen: fee ?? 0 });
        if (what === 'cash') m.drawer = drawer.from;
        await addMove(deps, m);
      }
      await onDone();
    });

  const pickedSum = data.bookLines.filter((b) => picked.includes(b.id)).reduce((a, b) => a + b.sen, 0);
  return (
    <li className="border-t border-line py-2 first:border-t-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          {formatDateDMY(line.date)} <b>{out ? `${money(sen)} out` : `${money(sen)} in`}</b> {line.description}
        </span>
        <Button disabled={!canWrite} aria-expanded={open} onClick={() => setOpen((v) => !v)}>Sort it out</Button>
      </div>
      {open ? (
        <div className="mt-2 flex flex-col gap-2">
          <div className="flex flex-wrap items-end gap-3">
            <Field label="What was it?">
              <select className={`${inputClass} min-h-11`} value={what} onChange={(e) => setWhat(e.target.value as Choice | '')}>
                <option value="">Choose...</option>
                {options.map(([v, text]) => (
                  <option key={v} value={v}>{text}</option>
                ))}
              </select>
            </Field>
            {what === 'expense' ? (
              <Field label="What was it for?">
                <select className={`${inputClass} min-h-11`} value={category} onChange={(e) => setCategory(e.target.value)}>
                  <option value="">Choose...</option>
                  {CATEGORIES.map(([k, label]) => (
                    <option key={k} value={k}>{label}</option>
                  ))}
                </select>
              </Field>
            ) : null}
            {clearing ? <MoneyInput label="Fee taken off before it arrived (RM)" value={fee} onChange={setFee} /> : null}
            {what === 'other' ? <BankSelect label="Which account?" banks={others} value={otherId} onChange={setOtherId} /> : null}
            {drawer.field}
            {what === 'supplier' ? (
              <Button
                variant="primary" disabled={!canWrite}
                onClick={() => payWith({ kind: 'bank', bankLineId: line.id, sen, day: line.date, bankId, description: line.description })}
              >
                Choose the bill it paid
              </Button>
            ) : (
              <Button
                variant="primary" disabled={!canWrite || action.busy || !!drawer.missing || what === '' || (what === 'expense' && category === '') || (clearing && fee === null)}
                onClick={() => void save()}
              >
                Record it
              </Button>
            )}
          </div>
          {data.bookLines.length > 0 ? (
            <details>
              <summary className="cursor-pointer text-sm underline">It is already in the books: pick the entries</summary>
              <ul className="mt-1">
                {data.bookLines.filter((b) => (b.sen < 0) === out).map((b) => (
                  <li key={b.id}>
                    <label className="flex items-center gap-2 py-1 text-sm">
                      <input
                        type="checkbox" checked={picked.includes(b.id)}
                        onChange={(e) => setPicked((p) => (e.target.checked ? [...p, b.id] : p.filter((x) => x !== b.id)))}
                      />
                      {formatDateDMY(b.date)} {money(b.sen)} {b.memo}
                    </label>
                  </li>
                ))}
              </ul>
              <Button
                disabled={!canWrite || action.busy || pickedSum !== line.sen}
                onClick={() => void action.run(async () => { await matchLines(deps, [{ bankLineId: line.id, journalLineIds: picked }]); await onDone(); })}
              >
                Match {money(Math.abs(pickedSum))} of {money(sen)}
              </Button>
            </details>
          ) : null}
          {drawer.missing ? <p className="text-sm font-semibold">{drawer.missing}</p> : null}
          <Messages error={action.error} />
        </div>
      ) : null}
    </li>
  );
}
