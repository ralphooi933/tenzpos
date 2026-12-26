// Settings: switching between the full version and Event. Owner only; nothing is deleted or changed by it.
import { useState } from 'react';
import { Button, errorBoxClass, Panel } from '../../../ui';
import { onDevice, type Edition } from '../../../shared/mode';
import { useEdition } from '../../../shared/useEdition';
import { GatewayError } from '../../data/gateway';
import { formatRM } from '../../../domain';
import { saveShopEdition } from '../../services/edition';
import { loadOwed, type BoOwed } from '../../services/owed';
import { listEvents } from '../../services/events';
import { useBoDeps } from '../BoDepsContext';
import { useShop } from '../ShopContext';

const NAME: Record<Edition, string> = { full: 'the full version', event: 'Event' };

const HIDDEN =
  'members and points, vouchers, combo and special-price promotions, tables, the kitchen screen, QR table ordering, purchasing and suppliers, recipes, transfers, stock-takes, bookings and deposits, e-invoice, outlets, role editing and the audit log';

/** The server's refusals, as something the owner can do. */
const REFUSALS: Record<string, string> = {
  'end the event first': 'Your event is still on. Open My event, tap End the event, then switch.',
  'settle the open table bills first': 'Some tables still have unpaid bills. Take payment for them (or void them) on the tablet, then switch.',
  'a booking still holds a deposit': 'A booking still holds a deposit. Use or give back the deposit first, then switch.',
  'turn QR ordering off first': 'Customers can still order from their phones. Turn QR ordering off first, then switch.',
  'only the owner can change this': 'Only the owner can switch.',
};

export function EditionSetting() {
  const deps = useBoDeps();
  const shop = useShop();
  const edition = useEdition();
  const to: Edition = edition === 'event' ? 'full' : 'event';
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [owed, setOwed] = useState<BoOwed | null>(null);
  const [message, setMessage] = useState<{ text: string; bad: boolean } | null>(null);
  if (shop.role === 'manager') return null;

  async function start() {
    setMessage(null);
    // Said before the confirmation; the server refuses as well.
    if (to === 'full') {
      const running = await listEvents(deps).then((all) => all.find((e) => e.status === 'running'), () => undefined);
      if (running) {
        setMessage({ text: `${running.name} is still on. Open My event, tap End the event, then switch.`, bad: true });
        return;
      }
    }
    // What the switch would hide, said before it is confirmed.
    setOwed(to === 'event' ? await loadOwed(deps).catch(() => null) : null);
    setAsking(true);
  }

  async function confirm() {
    setBusy(true);
    setMessage(null);
    try {
      await saveShopEdition(deps, to);
      setMessage({ text: `You are now using ${NAME[to]}.${onDevice() ? '' : ' Tablets change on their next sync.'}`, bad: false });
    } catch (e) {
      const reason = e instanceof GatewayError ? e.reason.replace(/^rejected: /, '') : '';
      setMessage({ text: REFUSALS[reason] ?? 'That did not save. Try again.', bad: true });
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  return (
    <Panel className="mt-4 max-w-2xl space-y-3 p-4">
      <h2 className="text-lg font-bold">What you use TenzPOS for</h2>
      <p className="text-base">
        {edition === 'event' ? 'An event or market stall (Event): the short, simple screens.' : 'A shop or restaurant (the full version).'}
      </p>
      {!asking ? (
        <Button type="button" className="min-h-12 text-base font-semibold" onClick={() => void start()}>
          {`Switch to ${NAME[to]}`}
        </Button>
      ) : (
        <div role="group" aria-label={`Switch to ${NAME[to]}`} className="space-y-3 rounded-xl border border-warn p-3">
          <p className="text-base">
            {to === 'full'
              ? `The full version brings back ${HIDDEN}.`
              : `Event hides ${HIDDEN}. Percent and amount discounts and buy X get Y stay. Promotions already running keep applying.`}
          </p>
          <p className="text-base">
            Nothing is deleted or changed: your items, sales, stock and reports stay, and you can switch back at any time. A day that is open
            on the tablet stays open.
          </p>
          {owed && (owed.creditSen > 0 || owed.deposits > 0 || owed.bills > 0) && (
            <ul className="list-disc space-y-1 pl-5 text-base font-semibold text-warn">
              {owed.creditSen > 0 && (
                <li>
                  {owed.customers} {owed.customers === 1 ? 'customer still has' : 'customers still have'} {formatRM(owed.creditSen)} of store credit.
                  Members stay reachable until it is used.
                </li>
              )}
              {owed.deposits > 0 && <li>{owed.deposits} deposit(s) are still held. Use or give them back first.</li>}
              {owed.bills > 0 && <li>{owed.bills} table bill(s) are still open. Take payment first.</li>}
            </ul>
          )}
          <div className="flex flex-wrap gap-3">
            <Button type="button" variant="primary" disabled={busy} className="min-h-12" onClick={() => void confirm()}>
              Yes, switch
            </Button>
            <Button type="button" disabled={busy} className="min-h-12" onClick={() => setAsking(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {message && (
        <p role={message.bad ? 'alert' : 'status'} className={`text-base ${message.bad ? errorBoxClass : 'font-semibold text-success'}`}>
          {message.text}
        </p>
      )}
    </Panel>
  );
}
