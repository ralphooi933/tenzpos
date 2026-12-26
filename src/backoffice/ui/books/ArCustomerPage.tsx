import { useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button } from '../../../ui';
import { AGING_LABELS, type Aging, type CustomerDetail, type Overview } from '../../services/booksAr';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Panel } from '../components/Panel';
import { invoiceState } from './ArInvoiceView';
import { Payments } from './ArPayments';
import { Back } from './ArShared';
import { money } from './common';

function AgingList({ aging }: { aging: Aging }) {
  return (
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-5">
      {AGING_LABELS.map(([k, label]) => (
        <div key={k}>
          <dt className="text-xs text-ink-3">{label}</dt>
          <dd className="font-semibold">{money(aging[k])}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Every customer on account, with what each owes. */
export function CustomerList({ overview, readOnly, onAdd, onOpen }: { overview: Overview; readOnly: boolean; onAdd(): void; onOpen(id: string): void }) {
  const owed = overview.customers.reduce((n, c) => n + c.owedSen, 0);
  const late = overview.customers.reduce((n, c) => n + c.overdueSen, 0);
  return (
    <>
      {!readOnly ? <Button variant="primary" size="lg" className="self-start" onClick={onAdd}>Add a customer</Button> : null}
      {overview.customers.length === 0 ? (
        <Panel title="No customers on account yet">
          <p>Add a person or company that buys now and pays later. Then make an invoice for them and record what they pay.</p>
        </Panel>
      ) : (
        <>
          <Panel title="Owed to you">
            <p className="text-2xl font-bold">{money(owed)}</p>
            <p className="text-ink-2">{money(late)} is overdue</p>
            <div className="mt-2"><AgingList aging={overview.aging} /></div>
          </Panel>
          <ul className="flex flex-col gap-2">
            {overview.customers.map((c) => (
              <li key={c.id}>
                <Button size="xl" className="flex w-full items-center justify-between gap-3 text-left text-base" onClick={() => onOpen(c.id)}>
                  <span>{c.name}{c.active ? '' : ' (stopped)'}</span>
                  <span>
                    {money(c.owedSen)}
                    {c.overdueSen > 0 ? <span className="ml-2 text-danger">{money(c.overdueSen)} overdue</span> : null}
                    {c.advanceSen > 0 ? <span className="ml-2 text-ink-2">{money(c.advanceSen)} in advance</span> : null}
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/** One customer: the balance, what can be done, the invoices and the payments. */
export function CustomerPage({ detail, overview, readOnly, onBack, onSub, onInvoice, onChange, onErase }: {
  detail: CustomerDetail;
  overview: Overview;
  readOnly: boolean;
  onBack(): void;
  onSub(sub: 'edit' | 'invoice' | 'pay' | 'statement'): void;
  onInvoice(invoiceId: string): void;
  onChange(): void;
  onErase(): Promise<void>;
}) {
  const [erasing, setErasing] = useState(false);
  const c = detail.customer;
  return (
    <>
      <Back label="All customers" onClick={onBack} />
      <h2 className="text-xl font-bold">{c.name}{c.active ? '' : ' (stopped)'}</h2>
      {detail.memberName ? <p className="text-sm text-ink-2">Member: {detail.memberName}</p> : null}
      <Panel title="Balance">
        <p className="text-2xl font-bold">Owes {money(detail.owedSen)}</p>
        {detail.advanceSen > 0 ? <p>{money(detail.advanceSen)} paid in advance</p> : null}
        {c.creditLimitSen !== null ? <p className="text-ink-2">Limit {money(c.creditLimitSen)}</p> : null}
        <div className="mt-2"><AgingList aging={detail.aging} /></div>
      </Panel>
      <div className="flex flex-wrap gap-2">
        {!readOnly && c.active ? <Button variant="primary" size="lg" onClick={() => onSub('invoice')}>New invoice</Button> : null}
        {!readOnly && !c.erased ? <Button size="lg" onClick={() => onSub('pay')}>Record a payment</Button> : null}
        <Button size="lg" onClick={() => onSub('statement')}>Statement and reminder</Button>
        {!readOnly && !c.erased ? <Button size="lg" onClick={() => onSub('edit')}>Change details</Button> : null}
      </div>
      <Panel title="Invoices">
        {detail.invoices.length === 0 ? <p>No invoices yet.</p> : (
          <ul className="flex flex-col gap-2">
            {detail.invoices.map((i) => (
              <li key={i.id}>
                <Button size="lg" className="flex w-full items-center justify-between gap-3 text-left" onClick={() => onInvoice(i.id)}>
                  <span>{i.number ?? 'Draft'}{i.dueDate ? `, due ${formatDateDMY(i.dueDate)}` : ''}: {invoiceState(i, overview.today)}</span>
                  <span>{money(i.status === 'issued' && i.owedSen > 0 ? i.owedSen : i.totalSen)}</span>
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <Payments detail={detail} today={overview.today} readOnly={readOnly} onChange={onChange} />
      {overview.isOwner && !readOnly && !c.erased ? (
        <Button variant="ghost" className="self-start" onClick={() => setErasing(true)}>Erase this customer's personal details</Button>
      ) : null}
      {erasing ? (
        <ConfirmDialog title="Erase personal details?" confirmText="ERASE" onCancel={() => setErasing(false)}
          body="The name, contacts and address are removed and draft invoices deleted. Invoices already issued are business records and keep what they said. This cannot be undone."
          onConfirm={async () => { setErasing(false); await onErase(); }} />
      ) : null}
    </>
  );
}
