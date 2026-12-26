import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { changeQrTable, loadQr, saveQrSettings, setSoldOut, type QrOverview, type QrSettings, type QrTable } from '../../services/qr';
import { Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { messageOf } from '../errors';
import { reloadingAction } from '../reloadingAction';
import { CodeSheet, TableCodes } from './QrCodes';
import { RecentOrders, SoldOutList } from './QrLists';

export function QrOrdering() {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const [picked, setPicked] = useState<string | null>(null);
  const outletId = picked ?? outlets?.all.find((o) => o.isDefault)?.id ?? null;
  const [data, setData] = useState<QrOverview | null>(null);
  const [draft, setDraft] = useState<QrSettings | null>(null);
  const [sheet, setSheet] = useState<QrTable[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    if (!outletId) return;
    const next = await loadQr(deps, outletId);
    setData(next);
    setDraft(next.settings);
  }, [deps, outletId]);
  useEffect(() => {
    setData(null);
    setSheet(null);
    reload().catch((e: unknown) => setError(messageOf(e)));
  }, [reload]);

  const change = reloadingAction({ reload, setError, setBusy, explain: messageOf });
  const act = (run: () => Promise<void>): Promise<boolean> => {
    setSaved(false);
    return change(run);
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (draft && (await act(() => saveQrSettings(deps, draft)))) setSaved(true);
  }

  const limit = (label: string, key: 'maxLines' | 'maxQty' | 'maxPending', max: number) =>
    draft && (
      <Field label={label}>
        <input type="number" className={inputClass} min={1} max={max} required value={draft[key]}
          onChange={(e) => setDraft({ ...draft, [key]: Number(e.target.value) })} />
      </Field>
    );
  const check = (label: string, key: 'enabled' | 'autoAccept') =>
    draft && (
      <label className="flex min-h-12 items-center gap-3 text-sm font-medium">
        <input type="checkbox" className="h-5 w-5" checked={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.checked })} />
        {label}
      </label>
    );

  const printable = data?.tables.filter((t) => t.enabled) ?? [];

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">QR ordering</h1>
      <p className="mt-1 max-w-2xl text-sm text-ink-2">
        Customers scan the code on their table, choose from the menu and send the order. It waits on the counter tablet until staff
        accept it. They pay at the counter.
      </p>
      <OutletPicker outlets={outlets} value={outletId} onChange={setPicked} allLabel={null} className="mt-2" />
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}

      {data === null ? (
        error ? null : <p className="mt-3 text-ink-2">Loading...</p>
      ) : (
        <>
          {!data.dineIn ? <p className="mt-2 text-sm text-warn">Dine-in is off. Switch it on in Settings before QR ordering.</p> : null}
          <form aria-label="QR settings" onSubmit={(e) => void submit(e)} className="mt-3 max-w-2xl rounded-2xl border border-line bg-surface p-4">
            {check('QR ordering is on', 'enabled')}
            {check('Accept orders automatically (a connected tablet puts them on the table)', 'autoAccept')}
            <div className="mt-2 grid grid-cols-3 gap-3">
              {limit('Items per order', 'maxLines', 50)}
              {limit('Most of one item', 'maxQty', 100)}
              {limit('Waiting orders per table', 'maxPending', 20)}
            </div>
            <Button type="submit" variant="primary" className="mt-3 text-sm" disabled={busy}>Save</Button>
            {saved ? <span role="status" className="ml-3 text-sm text-live">Saved.</span> : null}
          </form>

          <TableCodes
            tables={data.tables}
            printable={printable}
            busy={busy}
            onPrint={setSheet}
            onReplace={(tableId) => {
              setSheet(null);
              void act(() => changeQrTable(deps, tableId, 'replace'));
            }}
            onSwitch={(t) => void act(() => changeQrTable(deps, t.tableId, t.enabled ? 'disable' : 'enable'))}
          />

          {sheet ? <CodeSheet tables={sheet} onClose={() => setSheet(null)} /> : null}

          <SoldOutList items={data.items} busy={busy} onChange={(variantId, soldOut) => void act(() => setSoldOut(deps, outletId!, variantId, soldOut))} />

          <RecentOrders orders={data.orders} />
        </>
      )}
    </section>
  );
}
