import { useCallback, useEffect, useState } from 'react';
import type { PreparedPhoto } from '../../../shared/billPhoto';
import { BillPhotoPicker, type Prepare } from '../../../shared/BillPhotoPicker';
import { claimSend, dropSend, ofShop, queued, queueSends, retrySend, sendQueued, type QueuedSend } from '../../../shared/billQueue';
import { Button, errorBoxClass } from '../../../ui';
import type { BoDeps } from '../../deps';
import { GatewayError } from '../../data/gateway';
import { photoRpc } from '../../services/billPhotos';
import { receiptPhoto } from '../../services/moneyBooks';
import { useBoDeps } from '../BoDepsContext';
import { useShop } from '../ShopContext';
import { messageOf } from '../errors';
import { SaveLink } from './SaveLink';

const isReceipt = (s: QueuedSend) => s.fn === 'bo_money_write';

/**
 * A receipt's photo is put in the device's queue before it is sent, like a bill's, so a lost connection does not lose it.
 * It is sent at once, and again whenever the Expenses screen is opened.
 */
export function sendReceipts(deps: BoDeps, shop: string | null = null) {
  return sendQueued(
    (fn, p) => photoRpc(deps, fn, p),
    (e) => (e instanceof GatewayError && e.kind === 'rejected' ? e.reason : null),
    (s) => isReceipt(s) && ofShop(s, shop),
  );
}

export async function keepReceipt(deps: BoDeps, expenseId: string, p: PreparedPhoto, shop: string | null = null): Promise<void> {
  const id = crypto.randomUUID();
  await queueSends([{
    id, fn: 'bo_money_write', bill: expenseId, label: 'Receipt', createdAt: Date.now(), shop: shop ?? undefined,
    p: { op: 'expense_photo', id: expenseId, request_id: id, mime: p.mime, data: p.data, quality: p.quality, problem: p.problem },
  }]);
  await sendReceipts(deps, shop);
}

/** Photos still on this device, after trying to send them. `onSent` runs when one has arrived. */
export function WaitingReceipts({ version, onSent }: { version: number; onSent(): void }) {
  const deps = useBoDeps();
  const { shopId } = useShop();
  const [waiting, setWaiting] = useState<QueuedSend[]>([]);
  const [others, setOthers] = useState(0);
  const flush = useCallback(async () => {
    const mine = async () => (await queued()).filter((s) => isReceipt(s) && ofShop(s, shopId));
    const before = (await mine()).length;
    await sendReceipts(deps, shopId);
    const all = (await queued()).filter(isReceipt);
    const left = all.filter((s) => ofShop(s, shopId));
    // Those with no shop noted are listed too: the person says whether they are this shop's.
    setWaiting(shopId ? [...left, ...all.filter((s) => !s.shop)] : left);
    setOthers(all.filter((s) => s.shop && s.shop !== shopId).length);
    if (left.length < before) onSent();
  }, [deps, onSent, shopId]);
  useEffect(() => {
    void flush();
    const again = () => void flush();
    window.addEventListener('online', again);
    return () => window.removeEventListener('online', again);
  }, [flush, version]);

  return (
    <>
      {waiting.map((w) => (
        <p key={w.id} role={w.problem ? 'alert' : 'status'} className="flex flex-wrap items-center gap-2 text-sm">
          {shopId && !w.shop ? 'A receipt photo has no shop noted.'
            : w.problem ? `A receipt photo was not accepted: ${w.problem}` : 'A receipt photo is waiting on this device to be sent.'}
          {shopId && !w.shop ? <Button onClick={() => void claimSend(w.bill, shopId).then(flush)}>Send to this shop</Button>
            : w.problem ? <Button onClick={() => void retrySend(w.id).then(flush)}>Try again</Button>
              : <Button onClick={() => void flush()}>Send now</Button>}
          {w.problem || (shopId && !w.shop) ? <Button onClick={() => void dropSend(w.id).then(flush)}>Remove it</Button> : null}
        </p>
      ))}
      {others ? <p role="status" className="text-sm">{others} receipt {others === 1 ? 'photo is' : 'photos are'} waiting on this device for another shop. Open that shop to send.</p> : null}
    </>
  );
}

/** One expense's receipt photo: show it, or add it once. It cannot be changed or removed once it has arrived. */
export function ReceiptPhoto({ expenseId, hasPhoto, canAdd, onAdded, prepare }: {
  expenseId: string; hasPhoto: boolean; canAdd: boolean; onAdded(): void; prepare?: Prepare;
}) {
  const deps = useBoDeps();
  const { shopId } = useShop();
  const [shown, setShown] = useState<{ mime: string; data: string } | null>(null);
  const [adding, setAdding] = useState(false);
  /** Its file never arrived, so the server takes another one. */
  const [unfinished, setUnfinished] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function show() {
    setError(null);
    try {
      if (shown) return setShown(null);
      const photo = await receiptPhoto(deps, expenseId);
      if (photo?.pending) {
        setUnfinished(true);
        return setError('This picture has not finished arriving. If no device is still sending it, add it again.');
      }
      if (!photo?.data) return setError('This receipt\u2019s picture is no longer here. It was removed to make room, or stayed on the old tablet.');
      setShown(photo);
    } catch (e) {
      setError(messageOf(e));
    }
  }

  if (!hasPhoto && !canAdd) return null;
  const mayAdd = canAdd && (!hasPhoto || unfinished);
  const src = shown ? `data:${shown.mime};base64,${shown.data}` : '';
  return (
    <div className="flex w-full flex-col gap-2">
      {hasPhoto ? <div><Button className="text-sm" onClick={() => void show()}>{shown ? 'Hide the receipt' : 'Show the receipt'}</Button></div> : null}
      {mayAdd ? (
        adding ? (
          <BillPhotoPicker label="Photo of the receipt" keepLabel="Keep it anyway" prepare={prepare}
            onPhoto={async (p) => { await keepReceipt(deps, expenseId, p, shopId); setAdding(false); setUnfinished(false); setError(null); onAdded(); }} />
        ) : <div><Button className="text-sm" onClick={() => setAdding(true)}>Add the receipt photo</Button></div>
      ) : null}
      {shown ? (
        shown.mime === 'application/pdf'
          ? <SaveLink name="receipt.pdf" href={src}>Save the PDF</SaveLink>
          : <img src={src} alt="The receipt" className="max-h-[70vh] max-w-full rounded-lg border border-line" />
      ) : null}
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
    </div>
  );
}
