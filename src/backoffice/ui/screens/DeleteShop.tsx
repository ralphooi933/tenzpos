import { useEffect, useState } from 'react';
import { GatewayError } from '../../data/gateway';
import { formatMytDateTime, todayMyt } from '../../format';
import { buildWorkbook, exportFileName, loadExportData } from '../../services/exportData';
import { cancelShopDeletion, deletionStatus, requestShopDeletion, stopRenewal, type DeletionStatus } from '../../services/leaving';
import { listMembers, listTiers, membersToCsv } from '../../services/members';
import { Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { downloadBlob, type Download } from '../download';
import { useShop } from '../ShopContext';
import { reasonOf } from '../errors';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const notOwner = (e: unknown) => e instanceof GatewayError && e.reason === 'not owner';
const day = (iso: string) => formatMytDateTime(iso).slice(0, 10);

/**
 * Owner only: take your records with you, then ask for the shop to be closed (30 days to change your mind). Closing removes
 * logins and personal details; the business records are kept read-only for 7 years.
 */
export function DeleteShop({ download = downloadBlob }: { download?: Download } = {}) {
  const deps = useBoDeps();
  const { shopId, billingOn, whoami } = useShop();
  const [status, setStatus] = useState<DeletionStatus | null>(null);
  const [refused, setRefused] = useState(false);
  const [typed, setTyped] = useState('');
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [kept, setKept] = useState<DeletionStatus['subscription']>(undefined);

  useEffect(() => {
    deletionStatus(deps).then(setStatus, (e: unknown) => (notOwner(e) ? setRefused(true) : setError(reasonOf(e))));
  }, [deps]);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(reasonOf(e));
    } finally {
      setBusy(false);
    }
  }

  const sales = () =>
    run(async () => {
      const range = { from: '2000-01-01', to: todayMyt(deps) };
      const data = await loadExportData(deps, range);
      download(exportFileName(range, 'xlsx'), new Blob([(await buildWorkbook(data)) as BlobPart], { type: XLSX_TYPE }));
    });
  const members = () =>
    run(async () => {
      const [m, t] = await Promise.all([listMembers(deps), listTiers(deps)]);
      download('members.csv', new Blob([membersToCsv(m, t)], { type: 'text/csv;charset=utf-8' }));
    });

  const title = <h1 className="text-[26px] font-[750] tracking-tight">Delete my shop</h1>;
  if (refused) {
    return (
      <section>
        {title}
        <p className="mt-2 text-ink-2">Only the shop owner can delete the shop.</p>
      </section>
    );
  }
  const alert = error ? <p role="alert" className={`text-sm ${errorBoxClass}`}>{error}</p> : null;
  if (!status) {
    return (
      <section>
        {title}
        {alert ?? <p className="mt-2 text-ink-2">Loading...</p>}
      </section>
    );
  }

  const downloads = (
    <div className="flex flex-col gap-2 rounded-2xl border border-line bg-surface p-4">
      <h2 className="text-lg font-bold">Take your records first</h2>
      <p className="text-sm text-ink-2">Once the shop is closed you cannot sign in to it any more, and members&apos; details are gone. You may need your sales records for tax.</p>
      <div className="flex flex-wrap gap-3">
        <Button disabled={busy} onClick={() => void sales()} className="text-sm">
          Download all sales (Excel)
        </Button>
        <Button disabled={busy} onClick={() => void members()} className="text-sm">
          Download members (CSV)
        </Button>
      </div>
    </div>
  );

  // Only what the server has confirmed counts as stopped. A server that does not say is judged by the plan.
  const paying =
    (whoami?.plan === 'starter' || whoami?.plan === 'pro') && whoami.planStatus !== 'canceled' && !whoami.cancelAtPeriodEnd;
  const renews = billingOn && (status.renewal === 'pending' || (status.renewal === undefined && paying));

  return (
    <section className="flex max-w-2xl flex-col gap-4">
      {title}
      {status.purgeAfter ? (
        <>
          <p role="status" className="rounded-2xl border border-line bg-surface p-4 text-ink">
            {`${status.shopName} will be closed on or after ${day(status.purgeAfter)}. Until then everything works as before, and you can change your mind.`}
          </p>
          {renews ? (
            <div className={`text-sm ${errorBoxClass}`}>
              <p>
                Your subscription could not be confirmed as stopped: it may still renew and be charged. We keep trying every day. You can also stop it now.
              </p>
              <Button
                disabled={busy || !shopId}
                className="mt-2 text-sm"
                onClick={() =>
                  void run(async () => {
                    await stopRenewal(deps, shopId!);
                    setStatus(await deletionStatus(deps));
                  })
                }
              >
                Stop the subscription now
              </Button>
            </div>
          ) : billingOn && status.renewal === 'stopped' ? (
            <p className="text-sm text-ink-2">Your subscription will not renew. Nothing more will be charged.</p>
          ) : null}
          {downloads}
          <div>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const after = await cancelShopDeletion(deps);
                  setStatus(after);
                  setKept(after.subscription);
                  setTyped('');
                  setSure(false);
                })
              }
            >
              Keep my shop
            </Button>
            {billingOn ? <p className="mt-2 text-sm text-ink-2">Keeping the shop does not restart a subscription that was stopped. Renew it on the Billing page.</p> : null}
          </div>
        </>
      ) : (
        <>
          {kept && billingOn ? (
            <p role="status" className="rounded-2xl border border-line bg-surface p-4 text-ink">
              {kept === 'ends'
                ? 'Your shop is kept. Your subscription still ends with the period you have paid for; renew it on the Billing page or the shop will become read-only.'
                : kept === 'continues'
                  ? 'Your shop is kept. Your subscription had not been confirmed as stopped, so it may carry on renewing. Check it on the Billing page.'
                  : 'Your shop is kept. It has no running subscription.'}
            </p>
          ) : null}
          <p className="text-ink-2">
            This closes the shop 30 days after you ask, and you can cancel during those 30 days. Closing removes every login and tablet, and
            the names and contact details of members, staff and contacts. Sales, purchases and accounts are kept, read-only, for 7 years
            because Malaysian law expects business records to be kept, and you can ask us for a copy. After that they are deleted.
            {billingOn ? ' Your subscription stops renewing as soon as you ask.' : ''}
          </p>
          {downloads}
          <div className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
            <label className="flex items-center gap-2 text-sm font-medium text-ink-2">
              <input type="checkbox" className="size-5" checked={sure} onChange={(e) => setSure(e.target.checked)} />
              I have downloaded what I need
            </label>
            <Field label={`Type ${status.shopName} to confirm`}>
              <input className={inputClass} value={typed} autoComplete="off" onChange={(e) => setTyped(e.target.value)} />
            </Field>
            <div>
              <Button
                variant="danger"
                disabled={busy || !sure || typed.trim().toLowerCase() !== status.shopName.trim().toLowerCase()}
                onClick={() =>
                  void run(async () => {
                    const r = await requestShopDeletion(deps, { confirm: typed, shopId, billingOn });
                    setStatus(r.status);
                    if (!r.renewalStopped) setError('Your subscription could not be stopped just now. Cancel it on the Billing page.');
                  })
                }
              >
                Delete my shop
              </Button>
            </div>
          </div>
        </>
      )}
      {alert}
    </section>
  );
}
