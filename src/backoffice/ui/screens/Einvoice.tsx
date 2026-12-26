import { FIGURES_DISCLAIMER } from '../../../shared/disclaimer';
import { useState } from 'react';
import { Button } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { downloadBlob, type Download } from '../download';
import { BuyersTab } from './EinvoiceBuyers';
import { DetailsTab } from './EinvoiceDetails';
import { ExportTab } from './EinvoiceExport';

/** The month before this one in Malaysia: the one usually being exported. */
function lastMonth(now: Date): string {
  const d = new Date(now.getTime() + 8 * 3_600_000);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
}

type Tab = 'export' | 'buyers' | 'details';

/**
 * E-invoice: makes the files for a month (one per buyer, one consolidated per outlet, a credit note per refund), lets the
 * buyer details be added or fixed, and holds the shop's own details. Export only: nothing is sent to LHDN.
 */
export function Einvoice({ download = downloadBlob }: { download?: Download } = {}) {
  const deps = useBoDeps();
  const [tab, setTab] = useState<Tab>('export');
  const [month, setMonth] = useState(() => lastMonth(deps.now()));
  const [find, setFind] = useState<{ saleId: string; receiptNo: string } | null>(null);
  const tabs: Array<[Tab, string]> = [['export', 'Export'], ['buyers', 'Buyer details'], ['details', 'Business details']];

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">E-invoice</h1>
      <p className="mt-1 text-sm text-ink-2">
        The files are for upload or review in the MyInvois portal. Nothing is sent to LHDN from here. Check the format against
        LHDN&apos;s current documentation before you rely on it.
      </p>
      <p role="note" className="mt-1 text-sm text-ink-2">{FIGURES_DISCLAIMER}</p>
      <div role="tablist" aria-label="E-invoice sections" className="mt-3 flex gap-2">
        {tabs.map(([id, label]) => (
          <Button key={id} role="tab" aria-selected={tab === id} variant={tab === id ? 'primary' : 'secondary'} onClick={() => setTab(id)}>
            {label}
          </Button>
        ))}
      </div>
      {tab === 'export' ? (
        <ExportTab
          month={month}
          setMonth={setMonth}
          download={download}
          onFix={(saleId, receiptNo) => {
            setFind({ saleId, receiptNo });
            setTab('buyers');
          }}
          onDetails={() => setTab('details')}
        />
      ) : null}
      {tab === 'buyers' ? <BuyersTab month={month} setMonth={setMonth} initial={find} /> : null}
      {tab === 'details' ? <DetailsTab /> : null}
    </section>
  );
}
