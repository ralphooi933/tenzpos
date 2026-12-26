import { useCallback, useEffect, useState } from 'react';
import { errorBoxClass } from '../../../ui';
import { arCustomer, arOverview, eraseCustomer, type CustomerDetail, type Overview } from '../../services/booksAr';
import { useBoDeps } from '../BoDepsContext';
import { useShop } from '../ShopContext';
import { messageOf } from '../errors';
import { CustomerForm } from './ArCustomerForm';
import { CustomerList, CustomerPage } from './ArCustomerPage';
import { InvoiceForm } from './ArInvoiceForm';
import { InvoiceView } from './ArInvoiceView';
import { PaymentForm } from './ArPayments';
import { Back, paper, useAction, type Paper } from './ArShared';
import { StatementView } from './ArStatementView';

type View =
  | { kind: 'list' }
  | { kind: 'new' }
  | { kind: 'customer'; id: string; sub?: 'edit' | 'invoice' | 'pay' | 'statement' }
  | { kind: 'invoice'; id: string; invoiceId: string };

/** Customers who buy now and pay later: what they owe, their invoices, payments and statements. */
export function ArCustomers({ output }: { output?: Paper }) {
  const deps = useBoDeps();
  const { readOnly: lapsed } = useShop();
  const [view, setView] = useState<View>({ kind: 'list' });
  const [overview, setOverview] = useState<Overview | null>(null);
  const [detail, setDetail] = useState<CustomerDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const action = useAction();
  const [out] = useState(() => output ?? paper());
  const id = view.kind === 'customer' || view.kind === 'invoice' ? view.id : null;

  const load = useCallback(async () => {
    try {
      await Promise.all([arOverview(deps).then(setOverview), id ? arCustomer(deps, id).then(setDetail) : setDetail(null)]);
      setError(null);
    } catch (e) {
      setError(messageOf(e));
    }
  }, [deps, id]);
  useEffect(() => {
    void load();
  }, [load, view]);

  const readOnly = lapsed || !overview?.available;
  const list = () => setView({ kind: 'list' });
  const open = (cid: string) => setView({ kind: 'customer', id: cid });
  const current = detail && detail.customer.id === id ? detail : null;

  let body;
  if (!overview) body = error ? null : <p className="text-ink-2">Loading...</p>;
  else if (view.kind === 'new') {
    body = <CustomerForm canLinkMembers={overview.canLinkMembers} onDone={open} onCancel={list} />;
  } else if (view.kind === 'list') {
    body = <CustomerList overview={overview} readOnly={readOnly} onAdd={() => setView({ kind: 'new' })} onOpen={open} />;
  } else if (!current) {
    body = <><Back label="All customers" onClick={list} /><p className="text-ink-2">Loading...</p></>;
  } else if (view.kind === 'invoice') {
    body = <InvoiceView key={view.invoiceId} id={view.invoiceId} customer={current.customer} sstRateBp={overview.sstRateBp} today={overview.today}
      isOwner={overview.isOwner} readOnly={readOnly} output={out} onBack={() => open(view.id)} />;
  } else if (view.sub === 'edit') {
    body = <CustomerForm customer={current.customer} canLinkMembers={overview.canLinkMembers} onDone={open} onCancel={() => open(view.id)} />;
  } else if (view.sub === 'invoice') {
    body = <InvoiceForm customer={current.customer} sstRateBp={overview.sstRateBp} onCancel={() => open(view.id)}
      onDone={(invoiceId) => setView({ kind: 'invoice', id: view.id, invoiceId })} />;
  } else if (view.sub === 'pay') {
    body = <PaymentForm detail={current} today={overview.today} onDone={() => open(view.id)} onCancel={() => open(view.id)} />;
  } else if (view.sub === 'statement') {
    body = <StatementView detail={current} today={overview.today} shopName="" output={out} onBack={() => open(view.id)} />;
  } else {
    const cid = current.customer.id;
    body = (
      <CustomerPage
        detail={current} overview={overview} readOnly={readOnly} onBack={list} onChange={() => void load()}
        onSub={(sub) => setView({ kind: 'customer', id: cid, sub })}
        onInvoice={(invoiceId) => setView({ kind: 'invoice', id: cid, invoiceId })}
        onErase={async () => { if (await action.run(async () => { await eraseCustomer(deps, cid); })) await load(); }}
      />
    );
  }

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Customers on account</h1>
      <p className="mt-1 text-sm text-ink-2">For people and companies who buy now and pay later.</p>
      <div className="mt-3 flex flex-col gap-3">
        {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
        {action.alert}
        {overview && !overview.available ? <p>Bookkeeping is not part of your plan, so this can be read but not changed.</p> : null}
        {body}
      </div>
    </section>
  );
}
