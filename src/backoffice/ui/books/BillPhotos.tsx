import { useCallback, useEffect, useState } from 'react';
import { BillPhotoPicker, type Prepare } from '../../../shared/BillPhotoPicker';
import { usageWarning, type PreparedPhoto } from '../../../shared/billPhoto';
import { dropSend, queued, queueSends, retrySend, sendQueued, type QueuedSend } from '../../../shared/billQueue';
import { Button, errorBoxClass } from '../../../ui';
import { GatewayError } from '../../data/gateway';
import { formatMytDateTime } from '../../format';
import { photoRpc } from '../../services/billPhotos';
import { acceptPhoto, getPhoto, listPhotos, removePhoto, type BillPhotoList } from '../../services/ap';
import { useBoDeps } from '../BoDepsContext';
import { inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { useShop } from '../ShopContext';
import { messageOf } from '../errors';
import { SaveLink } from './SaveLink';

/** The pictures of one bill. A page taken without a connection waits on this device until it can be sent. */
export function BillPhotos({ billId, draft, canAccept, prepare }: { billId: string; draft: boolean; canAccept: boolean; prepare?: Prepare }) {
  const deps = useBoDeps();
  const { readOnly, shopId } = useShop();
  const [list, setList] = useState<BillPhotoList | null>(null);
  const [waiting, setWaiting] = useState<QueuedSend[]>([]);
  const [shown, setShown] = useState<{ id: string; url: string; mime: string } | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setList(await listPhotos(deps, billId));
      setError(null);
    } catch (e) {
      setError(messageOf(e));
    }
  }, [deps, billId]);

  const flush = useCallback(async () => {
    // The bill is the open shop's, so a photo of it with no shop noted is too.
    const only = (s: QueuedSend) => s.fn === 'bo_ap_photo' && s.bill === billId && (!s.shop || s.shop === shopId);
    await sendQueued(
      (fn, p) => photoRpc(deps, fn, p),
      (e) => (e instanceof GatewayError && e.kind === 'rejected' ? e.reason : null),
      only,
    );
    setWaiting((await queued()).filter(only));
    await load();
  }, [deps, billId, load, shopId]);
  useEffect(() => {
    void flush();
    const again = () => void flush();
    window.addEventListener('online', again);
    return () => window.removeEventListener('online', again);
  }, [flush]);

  async function add(p: PreparedPhoto, replace?: string) {
    const id = crypto.randomUUID();
    await queueSends([{
      id, fn: 'bo_ap_photo', bill: billId, label: 'Page', createdAt: Date.now(), shop: shopId ?? undefined,
      p: { op: 'add', bill_id: billId, request_id: id, mime: p.mime, data: p.data, quality: p.quality, problem: p.problem, ...(replace ? { replace } : {}) },
    }]);
    await flush();
  }

  async function run(action: () => Promise<unknown>) {
    setError(null);
    try {
      await action();
      await load();
    } catch (e) {
      setError(messageOf(e));
    }
  }

  async function show(id: string) {
    const f = await getPhoto(deps, id);
    setShown({ id, mime: f.mime, url: `data:${f.mime};base64,${f.data}` });
  }

  const warning = list ? usageWarning(list.usage) : null;
  return (
    <Panel title="Photos of the paper">
      {warning ? <p role="status" className="text-sm font-semibold">{warning}</p> : null}
      {list && list.rows.length === 0 ? <p className="text-sm text-ink-2">No photo yet. A bill can be recorded without one, but keep the paper.</p> : null}
      <ul className="flex flex-col gap-2">
        {list?.rows.map((r) => (
          <li key={r.id} className="border-b border-line pb-2 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span>
                Page {r.page}{r.mime === 'application/pdf' ? ' (PDF)' : ''}: {r.pending ? 'it has not arrived yet, so it is not kept' : r.quality === 'unclear'
                  ? r.acceptedReason ? `unclear, accepted by ${r.acceptedBy}: ${r.acceptedReason}` : `unclear. ${r.problem}` : 'good'}
              </span>
              {r.pending ? null : r.removedAt ? (
                <span>Removed from this device on {formatMytDateTime(r.removedAt).slice(0, 10)} by {r.removedBy}. It is in the copy saved then.</span>
              ) : r.missing ? (
                <span>This picture stayed on the old tablet when the shop moved.</span>
              ) : <Button onClick={() => void run(() => show(r.id))}>Show page {r.page}</Button>}
              {draft && !readOnly ? <Button onClick={() => void run(() => removePhoto(deps, r.id))}>Remove page {r.page}</Button> : null}
            </div>
            {r.pending && list && !list.locked && !readOnly ? (
              <div className="mt-1">
                <BillPhotoPicker label={`Take page ${r.page} again`} onPhoto={(p) => add(p, r.id)} prepare={prepare} />
              </div>
            ) : null}
            {draft && !readOnly && canAccept && r.quality === 'unclear' && !r.acceptedReason ? (
              <div className="mt-1 flex flex-wrap gap-2">
                <input aria-label={`Why accept page ${r.page}?`} placeholder="Why is it good enough?" maxLength={200} className={inputClass}
                  value={reason} onChange={(e) => setReason(e.target.value)} />
                <Button disabled={!reason.trim()} onClick={() => void run(async () => { await acceptPhoto(deps, r.id, reason.trim()); setReason(''); })}>
                  Accept page {r.page}
                </Button>
              </div>
            ) : null}
            {shown?.id === r.id ? (
              shown.mime === 'application/pdf'
                ? <SaveLink name={`bill-page-${r.page}.pdf`} href={shown.url}>Save the PDF to open it</SaveLink>
                : <img className="mt-2 max-h-[80vh] max-w-full" alt={`Page ${r.page} of the bill`} src={shown.url} />
            ) : null}
          </li>
        ))}
      </ul>
      {waiting.map((w) => (
        <p key={w.id} role="status" className="mt-2 text-sm">
          {w.problem ? `A photo could not be kept: ${w.problem}` : 'A photo is waiting on this device to be sent.'}{' '}
          {w.problem ? (
            <>
              <Button onClick={() => void run(async () => { await retrySend(w.id); await flush(); })}>Try again</Button>{' '}
              <Button onClick={() => void run(async () => { await dropSend(w.id); setWaiting((x) => x.filter((y) => y.id !== w.id)); })}>Remove it</Button>
            </>
          ) : <Button onClick={() => void flush()}>Send now</Button>}
        </p>
      ))}
      {list && !list.locked && !readOnly ? <div className="mt-2"><BillPhotoPicker label="Add a page (photo or PDF)" onPhoto={(p) => add(p)} prepare={prepare} /></div> : null}
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}
    </Panel>
  );
}
