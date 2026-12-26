import { useBoDeps } from '../BoDepsContext';
import { billingState } from '../../services/billing';
import { useShop } from '../ShopContext';

const dateOf = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';

/** Trial, payment and paywall banners above every screen. Nothing when billing is off. */
export function BillingBanner() {
  const deps = useBoDeps();
  const { whoami, billingOn } = useShop();
  if (!whoami) return null;
  const s = billingState(whoami, deps.now(), billingOn);
  const link = (
    <a href="#/billing" className="font-semibold underline">
      Billing
    </a>
  );
  switch (s.banner) {
    case 'none':
      return null;
    case 'lapsed':
      return (
        <div role="alert" data-testid="paywall-banner" className="border-b border-danger bg-danger/10 px-6 py-3 text-sm text-danger">
          Subscription lapsed. This back office is read-only and tablets cannot sync new sales (they keep selling and queue them). Open {link} to
          subscribe again.
        </div>
      );
    case 'trial-ended':
      return (
        <div role="status" className="border-b border-warn bg-warn/10 px-6 py-3 text-sm text-warn">
          Your free trial has ended. Subscribe within a few days to keep syncing. {link}
        </div>
      );
    case 'trial':
      return (
        <div role="status" className="border-b border-line-soft bg-surface px-6 py-3 text-sm text-ink-2">
          {s.trialDaysLeft === null ? 'Free trial.' : `Free trial: ${s.trialDaysLeft} ${s.trialDaysLeft === 1 ? 'day' : 'days'} left.`} {link}
        </div>
      );
    case 'past-due':
      return (
        <div role="status" className="border-b border-warn bg-warn/10 px-6 py-3 text-sm text-warn">
          Your last payment failed. Update your card in {link} to avoid losing sync.
        </div>
      );
    case 'canceled':
      return (
        <div role="status" className="border-b border-warn bg-warn/10 px-6 py-3 text-sm text-warn">
          Subscription cancelled; access runs to {dateOf(whoami.currentPeriodEnd) || 'the end of the paid period'}. {link}
        </div>
      );
  }
}
