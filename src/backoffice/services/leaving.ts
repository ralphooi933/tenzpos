// "Delete my shop" and erasing one member.
import type { BoDeps } from '../deps';

export interface DeletionStatus {
  shopName: string;
  requestedAt: string | null;
  purgeAfter: string | null;
  /** 'pending': the shop has a Stripe customer and Stripe has not yet confirmed that renewal is off. */
  renewal?: 'none' | 'stopped' | 'pending';
  /** False while the server's permanent purge is off: the request is recorded, and a person carries it out. */
  automatic?: boolean;
  /** After "Keep my shop": what happens to the subscription. */
  subscription?: 'none' | 'ends' | 'continues';
}

export const deletionStatus = (deps: BoDeps): Promise<DeletionStatus> => deps.gw.rpc<DeletionStatus>('bo_deletion_status');
/** Switches renewal off, on the server. Throws when Stripe did not confirm it. */
export const stopRenewal = (deps: BoDeps, shopId: string): Promise<unknown> =>
  deps.gw.invoke('billing-portal', { shop_id: shopId, cancel_at_period_end: true });

export const cancelShopDeletion = (deps: BoDeps): Promise<DeletionStatus> => deps.gw.rpc<DeletionStatus>('bo_cancel_shop_deletion');

/**
 * Records the request, then stops the subscription renewing. `renewalStopped` is false when that second step failed:
 * the request still stands, the server keeps trying every day, and the screen says so.
 */
export async function requestShopDeletion(
  deps: BoDeps,
  o: { confirm: string; shopId: string | null; billingOn: boolean },
): Promise<{ status: DeletionStatus; renewalStopped: boolean }> {
  let status = await deps.gw.rpc<DeletionStatus>('bo_request_shop_deletion', { p_confirm: o.confirm });
  let renewalStopped = true;
  if (o.billingOn && o.shopId) {
    try {
      await stopRenewal(deps, o.shopId);
      status = await deletionStatus(deps);
    } catch {
      renewalStopped = false;
    }
  }
  return { status, renewalStopped };
}

export async function eraseMember(deps: BoDeps, memberId: string): Promise<void> {
  await deps.gw.rpc('bo_erase_member', { p_id: memberId });
}
