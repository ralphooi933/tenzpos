import { hashPin } from '../../shared/pinHash';
import { ValidationError } from '../../counter/services/errors';
import { TERMS_REQUIRED, TERMS_VERSION } from '../../shared/terms';
import type { BoDeps } from '../deps';
import { billingEnabled } from './billing';

export type ShopRole = 'owner' | 'manager' | 'staff';
export type ShopPlan = 'trial' | 'event' | 'starter' | 'pro' | 'selfhost';
export type PlanStatus = 'trialing' | 'active' | 'past_due' | 'canceled';

export interface ShopSummary {
  id: string;
  name: string;
  role: ShopRole;
  /** Somebody else made this shop and invited the user into it. */
  joined?: boolean;
}

export interface Whoami {
  /** The caller's role in the active shop: owner and manager get the back office, staff use the tablet, device is a tablet login. */
  role: 'owner' | 'manager' | 'staff' | 'device' | 'none';
  ownerExists: boolean;
  /** The shop the back office is working in; null when the user has none (or only a staff membership). */
  shopId: string | null;
  shopName: string | null;
  plan: ShopPlan | null;
  planStatus: PlanStatus | null;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  /** The plan is set to end with the paid period instead of renewing. */
  cancelAtPeriodEnd?: boolean;
  /** False once the shop lapsed past its grace period; null when there is no active shop. */
  canSync: boolean | null;
  /** Every shop the user belongs to. */
  shops: ShopSummary[];
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
/** A timestamp string that really parses; anything else is null (a bad date must not reach the screens). */
const when = (v: unknown): string | null => {
  const s = str(v);
  return s !== null && !Number.isNaN(new Date(s).getTime()) ? s : null;
};
const ROLES = ['owner', 'manager', 'staff', 'device'] as const;
const PLANS: ShopPlan[] = ['trial', 'event', 'starter', 'pro', 'selfhost'];
const STATUSES: PlanStatus[] = ['trialing', 'active', 'past_due', 'canceled'];

/** What the signed-in user is, which shop they are working in, and that shop's plan. */
export async function whoami(deps: BoDeps): Promise<Whoami> {
  const r = await deps.gw.rpc<Record<string, unknown> | null>('bo_whoami');
  const role = ROLES.find((x) => x === r?.role) ?? 'none';
  const plan = PLANS.find((p) => p === r?.plan) ?? null;
  const planStatus = STATUSES.find((p) => p === r?.planStatus) ?? null;
  const shops = (Array.isArray(r?.shops) ? (r!.shops as Array<Record<string, unknown>>) : [])
    .filter((s) => typeof s.id === 'string')
    .map((s) => ({
      id: s.id as string,
      name: str(s.name) ?? 'Shop',
      role: (['owner', 'manager', 'staff'].includes(s.role as string) ? s.role : 'staff') as ShopRole,
      ...(s.joined === true ? { joined: true } : {}),
    }));
  return {
    role,
    ownerExists: r?.ownerExists === true,
    shopId: str(r?.shopId),
    shopName: str(r?.shopName),
    plan,
    planStatus,
    trialEndsAt: when(r?.trialEndsAt),
    currentPeriodEnd: when(r?.currentPeriodEnd),
    ...(r?.cancelAtPeriodEnd === true ? { cancelAtPeriodEnd: true } : {}),
    canSync: typeof r?.canSync === 'boolean' ? r.canSync : null,
    shops,
  };
}

/** First-run setup: the signed-in user becomes the owner, with a six-digit PIN for the tablet. */
export async function claimFirstOwner(deps: BoDeps, args: { name: string; pin: string }): Promise<void> {
  if (!/^\d{6}$/.test(args.pin)) throw new Error('The PIN must be exactly six digits');
  const name = args.name.trim();
  if (name === '') throw new Error('Enter a name');
  const pin = await hashPin(args.pin, deps.pinIterations);
  await deps.gw.rpc('claim_first_owner', { p_staff_id: deps.newId(), p_name: name, p_pin: pin });
}

/** The shop name the landing sign-up saved in the user's metadata, if any. */
export async function signupShopName(deps: BoDeps): Promise<string | null> {
  try {
    const v = (await deps.gw.auth.metadata?.())?.shop_name;
    return typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, 80) : null;
  } catch {
    return null;
  }
}

export interface Invitation {
  shopId: string;
  shopName: string;
  role: ShopRole;
  invitedBy: string | null;
}

/**
 * The invitations waiting for this email. Nothing is joined without a yes. Throws when the lookup failed, so the caller
 * never mistakes "could not check" for "no invites" (and never offers to create a shop to someone who was invited).
 */
export async function myInvites(deps: BoDeps): Promise<Invitation[]> {
  const r = await deps.gw.rpc<Array<Record<string, unknown>> | null>('my_invites');
  return (Array.isArray(r) ? r : []).map((i) => ({
    shopId: String(i.shopId),
    shopName: String(i.shopName ?? ''),
    role: i.role === 'owner' || i.role === 'manager' ? i.role : 'staff',
    invitedBy: typeof i.invitedBy === 'string' ? i.invitedBy : null,
  }));
}

export async function answerInvite(deps: BoDeps, shopId: string, accept: boolean): Promise<void> {
  await deps.gw.rpc(accept ? 'accept_invite' : 'decline_invite', { p_shop: shopId });
}

/** True when the sign-up form already recorded agreement to the current terms for this user. */
export async function signupAcceptedTerms(deps: BoDeps): Promise<boolean> {
  try {
    return (await deps.gw.auth.metadata?.())?.terms_version === TERMS_VERSION;
  } catch {
    return false;
  }
}

/**
 * "Name your shop": makes a shop owned by the signed-in user (14-day trial) and returns its id. The hosted service
 * needs the terms agreed to (acceptedTerms) and records that on the shop; a self-hosted copy has no terms.
 */
export async function createShop(deps: BoDeps, name: string, acceptedTerms = false): Promise<string> {
  // Safe to retry (a double tap, or a sign-up that already made the shop): an existing owned shop is simply used.
  // A shop somebody else invited them into is not their own.
  const owned = (await whoami(deps)).shops.find((s) => s.role === 'owner' && !s.joined);
  if (owned) return owned.id;
  const n = name.trim();
  if (n.length < 2) throw new ValidationError('Enter your shop name');
  if (n.length > 80) throw new ValidationError('Keep the shop name under 80 characters');
  if (!billingEnabled(deps)) return deps.gw.rpc<string>('create_shop', { p_name: n });
  if (!acceptedTerms) throw new ValidationError(TERMS_REQUIRED);
  return deps.gw.rpc<string>('create_shop_accepting', { p_name: n, p_terms_version: TERMS_VERSION });
}

/** Works in another of the user's shops from now on (the next whoami and every query follow it). */
export async function setActiveShop(deps: BoDeps, shopId: string): Promise<void> {
  await deps.gw.rpc('set_active_shop', { p_shop: shopId });
  deps.gw.shop?.set(shopId);
}
