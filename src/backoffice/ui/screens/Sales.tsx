import { Fragment, useEffect, useRef, useState } from 'react';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { formatRM } from '../../../domain';
import type { PaymentMethod } from '../../../domain';
import { formatMytDateTime } from '../../format';
import { loadSale, saleReviewLabel, searchSales, type SaleDetail, type SaleFilter, type SaleSummary } from '../../services/sales';
import { useBoDeps } from '../BoDepsContext';
import { usePaymentTypes } from '../usePaymentTypes';
import { DateField } from '../../../shared/DateField';
import { Field, dateBoxClass, inputClass } from '../components/Field';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { messageOf } from '../errors';

const PAGE_SIZE = 50;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function Detail({ id, receiptNo }: { id: string; receiptNo: string }) {
  const deps = useBoDeps();
  const { nameOf } = usePaymentTypes();
  const [detail, setDetail] = useState<SaleDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    loadSale(deps, id)
      .then((d) => live && setDetail(d))
      .catch((e: unknown) => live && setError(messageOf(e)));
    return () => {
      live = false;
    };
  }, [deps, id]);

  return (
    <section aria-label={`Sale ${receiptNo}`} className="grid gap-4 p-3 md:grid-cols-2">
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {!detail && !error ? <p className="text-ink-2">Loading...</p> : null}
      {detail ? (
        <>
          <div>
            <p className="text-sm text-ink-2">
              Served by {detail.sale.staffName} on {detail.sale.deviceId}
              {detail.sale.voucherCode ? `, voucher ${detail.sale.voucherCode}` : ''}
            </p>
            {detail.sale.reviewFlags.length > 0 ? (
              <p role="note" className="mt-1 text-sm text-warn">
                {`Needs review: ${detail.sale.reviewFlags.map(saleReviewLabel).join('; ')}.`}
              </p>
            ) : null}
            {detail.sale.paymentRef ? (
              <p className="text-sm text-ink-2">
                Payment reference: <span className="font-medium text-ink">{detail.sale.paymentRef}</span>
              </p>
            ) : null}
            <h3 className="mt-2 text-xs font-bold uppercase tracking-wide text-ink-3">Items</h3>
            <ul className="text-sm">
              {detail.lines.map((l) => (
                <li key={l.id} className="flex justify-between gap-3 border-b border-line-soft py-1">
                  <span>
                    {l.qty} x {l.itemName} {l.variantName}
                    {l.addons.length > 0 && (
                      <span className="block text-xs text-ink-3">{l.addons.map((a) => `+ ${a.name}`).join(', ')}</span>
                    )}
                  </span>
                  <span className="tabular-nums">{formatRM(l.netSen)}</span>
                </li>
              ))}
              {detail.sale.serviceChargeSen > 0 && (
                <li className="flex justify-between gap-3 border-b border-line-soft py-1">
                  <span>Service charge</span>
                  <span className="tabular-nums">{formatRM(detail.sale.serviceChargeSen)}</span>
                </li>
              )}
            </ul>
            <h3 className="mt-3 text-xs font-bold uppercase tracking-wide text-ink-3">Refunds</h3>
            {detail.refunds.length === 0 ? <p className="text-sm text-ink-3">None.</p> : null}
            {detail.refunds.map((r) => (
              <div key={r.id} className="mt-1 rounded-xl border border-line p-2 text-sm">
                <p>
                  {r.isVoid ? 'Void' : 'Refund'} {formatRM(r.totalSen)} by {nameOf(r.method)}, {formatMytDateTime(r.createdAt)}.
                  Reason: {r.reason}
                </p>
                <ul>
                  {r.lines.map((l) => (
                    <li key={l.saleLineId} className="text-ink-2">
                      {l.qty} x {l.name} ({formatRM(l.netSen)})
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <pre aria-label="Receipt" className="overflow-auto rounded-xl border border-line bg-canvas p-3 font-mono text-xs leading-snug">
            {detail.receipt.join('\n')}
          </pre>
        </>
      ) : null}
    </section>
  );
}

export function Sales() {
  const deps = useBoDeps();
  const { types, nameOf } = usePaymentTypes();
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [method, setMethod] = useState<PaymentMethod | ''>('');
  const [status, setStatus] = useState<'completed' | 'voided' | 'flagged' | ''>('');
  const [refundedOnly, setRefundedOnly] = useState(false);
  const outlets = useOutlets();
  const [outletId, setOutletId] = useState<string | null>(null);
  const [rows, setRows] = useState<SaleSummary[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const ticket = useRef(0);

  const dateError =
    (from !== '' && !DATE.test(from)) || (to !== '' && !DATE.test(to)) ? 'A date must look like 2026-11-25' : null;

  function filter(): SaleFilter {
    const f: SaleFilter = {};
    if (from !== '') f.from = from;
    if (to !== '') f.to = to;
    if (search.trim() !== '') f.text = search;
    if (method !== '') f.method = method;
    if (status !== '') f.status = status;
    if (refundedOnly) f.refundedOnly = true;
    if (outlets?.multi && outletId) f.outletId = outletId;
    return f;
  }

  // Any change to a filter starts again from the first page; a slower, older answer is dropped.
  useEffect(() => {
    if (dateError) return;
    const mine = (ticket.current += 1);
    setError(null);
    searchSales(deps, filter(), { limit: PAGE_SIZE, offset: 0 })
      .then((r) => {
        if (mine !== ticket.current) return;
        setRows(r.rows);
        setHasMore(r.hasMore);
      })
      .catch((e: unknown) => {
        if (mine !== ticket.current) return;
        setRows([]);
        setHasMore(false);
        setError(messageOf(e));
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deps, search, from, to, method, status, refundedOnly, outletId, outlets?.multi, dateError]);

  async function loadMore() {
    if (!rows) return;
    const mine = ticket.current;
    setLoadingMore(true);
    try {
      const r = await searchSales(deps, filter(), { limit: PAGE_SIZE, offset: rows.length });
      if (mine !== ticket.current) return;
      setRows([...rows, ...r.rows]);
      setHasMore(r.hasMore);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setLoadingMore(false);
    }
  }

  const shownError = dateError ?? error;

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Receipts</h1>
      <form aria-label="Sales filters" onSubmit={(e) => e.preventDefault()} className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-6">
        <div className="col-span-2">
          <Field label="Search sales">
            <input
              className={inputClass}
              placeholder="Receipt, voucher code or item"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </Field>
        </div>
        <Field label="From">
          <DateField clearable className={dateBoxClass} value={from} onChange={setFrom} />
        </Field>
        <Field label="To">
          <DateField clearable className={dateBoxClass} value={to} onChange={setTo} />
        </Field>
        <Field label="Payment method">
          <select className={inputClass} value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod | '')}>
            <option value="">All</option>
            {types.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
            <option value="credit">Store credit</option>
          </select>
        </Field>
        <Field label="Status">
          <select className={inputClass} value={status} onChange={(e) => setStatus(e.target.value as 'completed' | 'voided' | 'flagged' | '')}>
            <option value="">All</option>
            <option value="completed">Completed</option>
            <option value="voided">Voided</option>
            <option value="flagged">Needs review</option>
          </select>
        </Field>
        {outlets?.multi ? (
          <div className="col-span-2 self-end pb-2">
            <OutletPicker outlets={outlets} value={outletId} onChange={setOutletId} />
          </div>
        ) : null}
        <label className="col-span-2 flex items-center gap-2 text-sm text-ink-2">
          <input type="checkbox" className="size-5" checked={refundedOnly} onChange={(e) => setRefundedOnly(e.target.checked)} />
          Refunded only
        </label>
      </form>
      <p className="mt-1 text-xs text-ink-3">Dates are Malaysia days, both ends included.</p>

      {shownError ? (
        <p role="alert" className={`mt-2 ${errorBoxClass}`}>
          {shownError}
        </p>
      ) : null}

      {rows === null ? (
        dateError ? null : <p className="mt-3 text-ink-2">Loading...</p>
      ) : rows.length === 0 ? (
        <p className="mt-3 text-ink-2">No sales match.</p>
      ) : (
        <table className="mt-3 w-full text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-3">
              <th className="py-2">Receipt</th>
              <th>Time</th>
              <th>Method</th>
              <th>Status</th>
              <th className="text-right">Total</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <Fragment key={r.id}>
                <tr className="border-b border-line-soft hover:bg-surface">
                  <td className="py-2 font-mono">
                    {r.receiptNo}
                    {outlets?.multi && r.outletId ? <div className="font-sans text-xs text-ink-3">{outlets.nameOf(r.outletId)}</div> : null}
                  </td>
                  <td>{formatMytDateTime(r.createdAt)}</td>
                  <td>{nameOf(r.method)}</td>
                  <td>{r.status === 'voided' ? 'Voided' : 'Completed'}</td>
                  <td className="text-right tabular-nums">
                    {formatRM(r.totalSen)}
                    {r.viaQr ? (
                      <span className="mr-2">
                        <Badge tone="neutral">QR order</Badge>
                      </span>
                    ) : null}
                    {r.reviewFlags.length > 0 ? (
                      <span className="mr-2" title={r.reviewFlags.map(saleReviewLabel).join(', ')}>
                        <Badge tone="warn">Needs review</Badge>
                      </span>
                    ) : null}
                    {r.refundedSen > 0 ? (
                      <span className="ml-2">
                        <Badge tone="danger">{`Refunded ${formatRM(r.refundedSen)}`}</Badge>
                      </span>
                    ) : null}
                  </td>
                  <td className="text-right">
                    <Button
                      aria-expanded={open === r.id}
                      aria-label={`Details ${r.receiptNo}`}
                      onClick={() => setOpen(open === r.id ? null : r.id)}
                     className="text-sm">
                      {open === r.id ? 'Hide' : 'Details'}
                    </Button>
                  </td>
                </tr>
                {open === r.id ? (
                  <tr className="border-b border-line bg-surface">
                    <td colSpan={6}>
                      <Detail id={r.id} receiptNo={r.receiptNo} />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
      {hasMore ? (
        <Button disabled={loadingMore} onClick={() => void loadMore()} className="text-sm mt-3">
          Load more
        </Button>
      ) : null}
    </section>
  );
}
