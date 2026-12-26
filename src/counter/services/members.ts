import {
  DEFAULT_LOYALTY,
    maskMyPhone,
  normalizeMyPhone,
  sortTiers,
  toMyt,
  upgradedTier,
  validTopUpMethod,
  type LoyaltySettings,
  type PaymentMethod,
  type Sen,
  type Tier,
} from '../../domain';
import type { Member, MemberTopup } from '../db/schema';
import { actionTables } from '../sync/actions';
import { fromServerRow } from '../sync/mapping';
import type { Deps } from './deps';
import { NoOpenShiftError, REQUEST_REUSED, ValidationError } from './errors';
import { queueOutbox } from './outbox';
import { addCashMovement, getOpenShift } from './shift';

/** The shop's loyalty settings (off until the owner sets them up) and tiers, as last pulled. */
export async function loadLoyalty(deps: Deps): Promise<{ settings: LoyaltySettings; tiers: Tier[] }> {
  const [row, tiers] = await Promise.all([deps.db.loyaltySettings.get('loyalty'), deps.db.memberTiers.toArray()]);
  const settings: LoyaltySettings = row
    ? {
        enabled: row.enabled,
        earnPointsPerRm: row.earnPointsPerRm,
        redeemPointsPerRm: row.redeemPointsPerRm,
        minRedeemPoints: row.minRedeemPoints,
        expiryMonths: row.expiryMonths ?? null,
      }
    : DEFAULT_LOYALTY;
  return { settings, tiers: sortTiers(tiers) };
}

/** What is still queued for a member and not yet in the server's balances. */
export async function pendingDeltas(deps: Deps, memberId: string): Promise<{ points: number; creditSen: Sen }> {
  let points = 0;
  let creditSen = 0;
  for (const r of await deps.db.outbox.toArray()) {
    const p = r.payload;
    if (p.kind === 'sale' && p.sale.memberId === memberId) {
      points += (p.sale.pointsEarned ?? 0) - (p.sale.pointsRedeemed ?? 0);
      creditSen -= p.sale.creditUsedSen ?? 0;
    } else if (p.kind === 'member_topup' && p.topup.memberId === memberId) {
      creditSen += p.topup.amountSen;
    } else if (p.kind === 'refund' && p.refund.method === 'credit') {
      const sale = await deps.db.sales.get(p.refund.saleId);
      if (sale?.memberId === memberId) creditSen += p.refund.totalSen;
    }
  }
  return { points, creditSen };
}

export interface MemberView {
  member: Member;
  tier: Tier | null;
  /** What the member can use now: the server's balance plus what this tablet has queued. Negative: points owed. */
  pointsAvailable: number;
  creditAvailableSen: Sen;
  /** The balances include activity the server has not confirmed yet (queued here, or a member not synced yet). */
  provisional: boolean;
}

export async function memberView(deps: Deps, memberId: string): Promise<MemberView | null> {
  const member = await deps.db.members.get(memberId);
  if (!member) return null;
  const [{ tiers }, pending] = await Promise.all([loadLoyalty(deps), pendingDeltas(deps, memberId)]);
  return {
    member,
    tier: tiers.find((t) => t.id === member.tierId) ?? null,
    pointsAvailable: member.pointsBalance + pending.points,
    creditAvailableSen: Math.max(0, member.creditBalanceSen + pending.creditSen),
    provisional: pending.points !== 0 || pending.creditSen !== 0 || member.phone !== undefined,
  };
}

/**
 * Active members matching what the cashier typed (at most 8): four digits match the visible end of the masked number, anything
 * else matches names. A full phone number matches only a member added at this counter and not yet synced (its number is still
 * here); any other full number needs the server (findMemberOnline).
 */
export async function searchMembers(deps: Deps, query: string): Promise<Member[]> {
  const q = query.trim();
  if (q === '') return [];
  const phoneLike = /^[\d\s+\-()]+$/.test(q);
  const full = phoneLike ? normalizeMyPhone(q) : null;
  const digits = q.replace(/\D/g, '');
  const text = q.toLowerCase();
  const all = await deps.db.members.toArray();
  const hits = all.filter((m) => {
    if (!m.active) return false;
    if (full) return m.phone === full;
    if (phoneLike) return digits.length === 4 && (m.phoneMask.endsWith(digits) || (m.phone?.endsWith(digits) ?? false));
    return m.name.toLowerCase().includes(text);
  });
  hits.sort((a, b) => a.name.localeCompare(b.name));
  return hits.slice(0, 8);
}

/**
 * Looks a full phone number up on the server (online only) when it is not on this tablet, and keeps what comes back.
 * Returns null when there is no such member. `rpc` is the sync transport's call.
 */
export async function findMemberOnline(
  deps: Deps,
  rpc: (name: string, args: Record<string, unknown>) => Promise<unknown>,
  phoneText: string,
): Promise<Member | null> {
  const phone = normalizeMyPhone(phoneText);
  if (phone === null) throw new ValidationError('Enter a Malaysian phone number, like 012-345 6789');
  const row = (await rpc('member_lookup', { p_phone: phone })) as Record<string, unknown> | null;
  if (!row) return null;
  const member = fromServerRow('members', row) as Member;
  const here = await deps.db.members.get(member.id);
  // A newer pull or an unsynced local copy is left as it is; otherwise the server's row is kept.
  if (!here) {
    // A member added here under this number and not synced yet is the one in use; the server merges the two when it syncs.
    const pending = await deps.db.members.filter((m) => m.phone === phone).first();
    if (pending) return pending;
    await deps.db.members.put(member);
    return member;
  }
  return here;
}

export interface NewMemberInput {
  name: string;
  phone: string;
}

/**
 * Adds a member at the counter (phone and name only: everything else is the back office's). Works offline: the member is
 * stored here and queued as a sync action. A phone that is already a member returns that member instead (never a second one).
 */
export async function quickAddMember(deps: Deps, input: NewMemberInput): Promise<{ member: Member; existing: boolean }> {
  const name = input.name.trim();
  if (name === '') throw new ValidationError('Enter the member’s name');
  if (name.length > 120) throw new ValidationError('The name is too long');
  const phone = normalizeMyPhone(input.phone);
  if (phone === null) throw new ValidationError('Enter a Malaysian phone number, like 012-345 6789');
  const { db } = deps;
  return db.transaction('rw', [...actionTables(db), db.memberTiers], async () => {
    // Only a member added here and not synced yet is known by its number; the server merges any other duplicate at sync.
    const found = await db.members.filter((m) => m.phone === phone).first();
    if (found) return { member: found, existing: true };
    const tiers = await db.memberTiers.toArray();
    const now = deps.now();
    const member: Member = {
      id: deps.newId(),
      name,
      phoneMask: maskMyPhone(phone),
      tierId: upgradedTier(tiers, null, 0)?.id ?? null,
      pointsBalance: 0,
      creditBalanceSen: 0,
      active: true,
      phone,
      joinedOn: toMyt(now).dateISO,
      createdAt: now.toISOString(),
    };
    await db.members.add(member);
    await queueOutbox(deps, 'member', member.id);
    return { member, existing: false };
  });
}

export interface TopUpArgs {
  memberId: string;
  amountSen: Sen;
  method: PaymentMethod;
  staffId: string;
  /** One per dialog open: a repeat returns the top-up already made. */
  requestId: string;
}

/** The most one top-up may be (matches the server's limit). */
export const MAX_TOPUP_SEN = 100_000_000;

/**
 * Takes a store-credit top-up. Paid by cash, the money goes into the drawer as a cash-in on the open shift (so the
 * shift's expected cash includes it); other methods need no shift. Queued as a sync action, idempotent by requestId.
 */
export async function topUpCredit(deps: Deps, args: TopUpArgs): Promise<MemberTopup> {
  const { db } = deps;
  if (!Number.isInteger(args.amountSen) || args.amountSen < 1 || args.amountSen > MAX_TOPUP_SEN) {
    throw new ValidationError('Enter a top-up amount');
  }
  if (!validTopUpMethod(args.method)) throw new ValidationError('Choose how the customer paid');
  const prior = await db.memberTopups.where('requestId').equals(args.requestId).first();
  if (prior) {
    if (prior.memberId !== args.memberId || prior.amountSen !== args.amountSen) throw new ValidationError(REQUEST_REUSED);
    return prior;
  }
  const member = await db.members.get(args.memberId);
  if (!member) throw new ValidationError('Member not found');
  if (args.method === 'cash') {
    if (!(await getOpenShift(deps))) throw new NoOpenShiftError('No shift is open');
    // Its own action and its own idempotency key: a repeat of this call does not put the cash in twice.
    await addCashMovement(deps, args.staffId, 'cash_in', args.amountSen, `Store credit top-up: ${member.name}`, `${args.requestId}:cash`);
  }
  return db.transaction('rw', actionTables(db), async () => {
    const again = await db.memberTopups.where('requestId').equals(args.requestId).first();
    if (again) return again;
    const topup: MemberTopup = {
      id: deps.newId(),
      requestId: args.requestId,
      memberId: member.id,
      amountSen: args.amountSen,
      method: args.method,
      note: '',
      createdAt: deps.now().toISOString(),
    };
    await db.memberTopups.add(topup);
    await queueOutbox(deps, 'member_topup', topup.id);
    return topup;
  });
}
