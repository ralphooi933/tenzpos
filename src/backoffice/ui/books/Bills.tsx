import { useCallback, useEffect, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button, errorBoxClass } from '../../../ui';
import { listBills, type ApInfo, type Bill } from '../../services/ap';
import { useBoDeps } from '../BoDepsContext';
import { messageOf } from '../errors';
import { ApPage, headClass, rowClass, tableClass, useApInfo } from './apCommon';
import { BillForm } from './BillForm';
import { BillView } from './BillView';
import { money } from './common';

type Filter = 'draft' | 'unpaid' | 'credit' | 'all';
type Open = { mode: 'list' } | { mode: 'new'; kind: 'bill' | 'credit' } | { mode: 'open'; id: string };

const statusText = (b: Bill) => {
  if (b.status === 'draft') return 'Waiting for approval';
  if (b.status === 'cancelled') return 'Cancelled';
  if (b.kind === 'credit') return b.settledSen >= b.totalSen ? 'Credit used' : 'Credit not used yet';
  return b.owedSen === 0 ? 'Paid' : b.settledSen > 0 ? 'Part paid' : 'To pay';
};

/** Bookkeeping > Supplier bills: enter a bill (a draft), and a manager or the owner approves it. */
export function Bills() {
  const { info, error, reload } = useApInfo();
  const [open, setOpen] = useState<Open>({ mode: 'list' });
  const back = () => {
    setOpen({ mode: 'list' });
    void reload();
  };
  return (
    <ApPage
      title="Supplier bills"
      intro="Type in what a supplier charges you. It counts only after a manager or the owner has checked and approved it."
      info={info}
      error={error}
      action={open.mode === 'list' ? (
        <div className="flex gap-2">
          <Button variant="primary" onClick={() => setOpen({ mode: 'new', kind: 'bill' })}>+ Add a bill</Button>
          <Button onClick={() => setOpen({ mode: 'new', kind: 'credit' })}>+ Add a credit note</Button>
        </div>
      ) : <Button onClick={back}>Back to the list</Button>}
    >
      {info?.setUp ? (
        open.mode === 'list' ? <List info={info} onOpen={(id) => setOpen({ mode: 'open', id })} />
          : open.mode === 'new' ? <BillForm info={info} kind={open.kind} onSaved={(id) => setOpen({ mode: 'open', id })} onSupplierAdded={reload} />
          : <BillView info={info} id={open.id} onGone={back} onSupplierAdded={reload} />
      ) : null}
    </ApPage>
  );
}

function List({ info, onOpen }: { info: ApInfo; onOpen(id: string): void }) {
  const deps = useBoDeps();
  const [filter, setFilter] = useState<Filter>('all');
  const [rows, setRows] = useState<Bill[] | null>(null);
  const [more, setMore] = useState(false);
  const [drafts, setDrafts] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (offset: number) => {
    try {
      const r = await listBills(deps, filter, offset);
      setRows((old) => [...(offset && old ? old : []), ...r.rows.slice(0, 100)]);
      setMore(r.rows.length > 100);
      setDrafts(r.drafts);
      setError(null);
    } catch (e) {
      setError(messageOf(e));
    }
  }, [deps, filter]);
  useEffect(() => {
    void load(0);
  }, [load]);

  if (error) return <p role="alert" className={errorBoxClass}>{error}</p>;
  if (!rows) return <p className="text-ink-2">Loading...</p>;
  return (
    <>
      {info.canApprove ? (
        <div className="flex flex-wrap gap-2" role="group" aria-label="Which bills">
          {([['all', 'All'], ['draft', `Waiting for approval (${drafts})`], ['unpaid', 'To pay'], ['credit', 'Unused credit notes']] as Array<[Filter, string]>).map(([k, label]) => (
            <Button key={k} variant={filter === k ? 'primary' : 'secondary'} aria-pressed={filter === k} onClick={() => setFilter(k)}>{label}</Button>
          ))}
        </div>
      ) : <p className="text-sm text-ink-2">You see the bills waiting for approval.</p>}
      {rows.length === 0 ? (
        <p className="text-ink-2">No bills here yet. When a supplier gives you an invoice, press "Add a bill".</p>
      ) : (
        <table className={tableClass}>
          <thead>
            <tr className={headClass}><th className="py-2">Date</th><th>Supplier</th><th>Number</th><th className="text-right">Total</th><th>Status</th><th /></tr>
          </thead>
          <tbody>
            {rows.map((b) => (
              <tr key={b.id} className={rowClass}>
                <td className="py-2">{formatDateDMY(b.date)}</td>
                <td>{b.supplier || 'Supplier not chosen'}</td>
                <td>{b.kind === 'credit' ? 'Credit note ' : ''}{b.number}</td>
                <td className="text-right tabular-nums">{money(b.kind === 'credit' ? -b.totalSen : b.totalSen)}</td>
                <td>{statusText(b)}</td>
                <td className="py-1 text-right"><Button aria-label={`Open ${b.supplier} ${b.number}`} onClick={() => onOpen(b.id)}>Open</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {more ? <div><Button onClick={() => void load(rows.length)}>Show more</Button></div> : null}
    </>
  );
}
