import { useState } from 'react';
import { formatDateDMY } from '../../../domain';
import type { EventRecord } from '../../../domain/events';
import { Button } from '../../../ui';
import { listEvents } from '../../services/events';
import { cancelExpense, categoryLabel, eventProfit, paidFromLabel, type MoneyOverview } from '../../services/moneyBooks';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { money } from './common';
import { CancelDialog } from './Expenses';
import { ExpenseForm } from './ExpenseForm';
import { Messages, MoneyPage, useAction, useLoad } from './moneyCommon';

const EVENT_KINDS = ['stall_rent', 'helpers', 'stock', 'transport', 'supplies', 'licences', 'marketing', 'other'];

export function EventProfitScreen() {
  return (
    <MoneyPage title="Event profit" intro="What you sold, less what the event cost you." eventCosts>
      {({ overview, canWrite }) => <Body overview={overview} canWrite={canWrite} />}
    </MoneyPage>
  );
}

function Body({ overview, canWrite }: { overview: MoneyOverview; canWrite: boolean }) {
  const deps = useBoDeps();
  const events = useLoad<EventRecord[]>(() => listEvents(deps), 'events');
  const [chosen, setChosen] = useState('');
  const id = chosen || events.data?.[0]?.id || '';
  if (events.data && events.data.length === 0) return <p className="text-ink-2">No events yet. Start one on the My event screen or on the tablet.</p>;
  return (
    <>
      <Messages error={events.error} />
      {events.data && events.data.length > 0 ? (
        <Field label="Event">
          <select className={`${inputClass} min-h-12`} value={id} onChange={(e) => setChosen(e.target.value)}>
            {events.data.map((e) => (
              <option key={e.id} value={e.id}>{e.name} ({formatDateDMY(e.startsOn)})</option>
            ))}
          </select>
        </Field>
      ) : null}
      {id ? <One key={id} eventId={id} overview={overview} canWrite={canWrite} /> : null}
    </>
  );
}

function One({ eventId, overview, canWrite }: { eventId: string; overview: MoneyOverview; canWrite: boolean }) {
  const deps = useBoDeps();
  const { data, error, reload } = useLoad(() => eventProfit(deps, eventId), eventId);
  const [cancelling, setCancelling] = useState<{ id: string; what: string } | null>(null);
  const action = useAction();
  const lines: Array<[string, number]> = data
    ? [
        ['Sales (without SST, after refunds)', data.salesSen], ['Stall rent', -data.stallSen], ['Stock', -data.stockSen],
        ['Helpers', -data.helpersSen], ['Other costs', -data.otherSen],
      ]
    : [];
  return (
    <>
      <Messages error={error ?? action.error} />
      {data ? (
        <Panel title={data.profitSen < 0 ? 'This event lost money' : 'This event made'}>
          <p data-testid="event-profit" className="text-5xl font-bold tabular-nums text-ink">{money(Math.abs(data.profitSen))}</p>
          <dl className="mt-3">
            {lines.map(([label, sen]) => (
              <div key={label} className="flex justify-between border-t border-line py-1">
                <dt>{label}</dt>
                <dd className="tabular-nums">{money(sen)}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-2 text-sm text-ink-2">
            {data.stockBoughtSen > 0
              ? 'Stock is what you wrote down as bought for this event.'
              : 'Stock is the cost price of what was sold. If you write down stock bought for this event below, that is used instead.'}
          </p>
          {data.stockBoughtSen === 0 && data.itemsWithoutCost > 0 ? (
            <p className="text-sm">{data.itemsWithoutCost} items sold have no cost price, so the stock cost is too low.</p>
          ) : null}
        </Panel>
      ) : null}
      {data ? (
        <Panel title="Add a cost">
          <ExpenseForm overview={overview} eventId={eventId} categories={EVENT_KINDS} disabled={!canWrite} onSaved={reload} />
        </Panel>
      ) : null}
      {data && data.expenses.length > 0 ? (
        <Panel title="Costs of this event">
          <ul>
            {data.expenses.map((x) => (
              <li key={x.id} className={`flex flex-wrap items-center justify-between gap-2 border-t border-line py-2 ${x.cancelled ? 'text-ink-3' : ''}`}>
                <span>
                  <b className={x.cancelled ? 'line-through' : ''}>{categoryLabel(x.category)} {money(x.amountSen)}</b>
                  {' '}{formatDateDMY(x.date)}, {paidFromLabel(x.paidFrom).toLowerCase()}
                  {x.payee ? `, to ${x.payee}` : ''}
                </span>
                {!x.cancelled && canWrite ? (
                  <Button className="text-sm" onClick={() => setCancelling({ id: x.id, what: `${categoryLabel(x.category)} ${money(x.amountSen)}` })}>
                    Cancel it
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
      {cancelling ? (
        <CancelDialog
          what={cancelling.what}
          onClose={() => setCancelling(null)}
          onCancel={(reason) => void action.run(async () => { await cancelExpense(deps, cancelling.id, reason); await reload(); })}
        />
      ) : null}
    </>
  );
}
