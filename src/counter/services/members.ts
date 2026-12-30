import {
  DEFAULT_LOYALTY,
    maskMyPhone,
  normalizeMyPhone,
  reversePoints,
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
import { actionTables, type ActionPayload } from '../sync/actions';
import { fromServerRow } from '../sync/mapping';
import type { Deps } from './deps';
import { NoOpenShiftError, REQUEST_REUSED, ValidationError } from './errors';
import { queueOutbox } from './outbox';
import { loadRoles, staffCan } from './permissions';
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

/** What one queued or just-sent action does to a member's balances. */
export interface MemberDelta {
  memberId: string;
  points: number;
  creditSen: Sen;
}

/** Actions the server has taken that no pull has brought back yet (a meta row; pull.ts clears it). */
export const SENT_MEMBER = 'sentMemberDeltas';

export async function sentMemberDeltas(deps: Deps): Promise<MemberDelta[]> {
  return ((await deps.db.meta.get(SENT_MEMBER))?.value as MemberDelta[] | undefined) ?? [];
}

/** What the server will do to a member's balances for this action; null when it touches none. */
export async function memberDelta(deps: Deps, p: ActionPayload): Promise<MemberDelta | null> {
  if (p.kind === 'sale') {
    if (!p.sale.memberId) return null;
    return {
      memberId: p.sale.memberId,
      points: (p.sale.pointsEarned ?? 0) - (p.sale.pointsRedeemed ?? 0),
      creditSen: -(p.sale.creditUsedSen ?? 0),
    };
  }
  if (p.kind === 'member_topup') return { memberId: p.topup.memberId, points: 0, creditSen: p.topup.amountSen };
  if (p.kind !== 'refund') return null;
  const sale = await deps.db.sales.get(p.refund.saleId);
  if (!sale?.memberId) return null;
  const lines = await deps.db.saleLines.where('saleId').equals(sale.id).toArray();
  const refunds = await deps.db.refunds.where('saleId').equals(sale.id).toArray();
  refunds.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const at = refunds.findIndex((r) => r.id === p.refund.id);
  const earlier = refunds.slice(0, at < 0 ? refunds.length : at).flatMap((r) => r.lines);
  const net = (ls: Array<{ netSen: number }>) => ls.reduce((n, l) => n + l.netSen, 0);
  const saleNet = net(lines);
  const already = net(earlier);
  const now = net(p.refund.lines);
  // Points spent come back in the same proportion; the refund that empties the sale returns the rest.
  const spent = sale.pointsRedeemed ?? 0;
  const share = (n: number) => (saleNet > 0 ? Math.floor((spent * Math.min(n, saleNet)) / saleNet) : 0);
  const units = [...earlier, ...p.refund.lines].reduce((n, l) => n + l.qty, 0);
  const emptied = units >= lines.reduce((n, l) => n + l.qty, 0);
  const restored = (emptied ? spent : share(already + now)) - share(already);
  const reversed = reversePoints({ earned: sale.pointsEarned ?? 0, saleNetSen: saleNet, alreadyRefundedNetSen: already, refundNetSen: now });
  // As the server: a sale paid with credit gets back only what was really taken from the member.
  let creditSen = 0;
  if (p.refund.method === 'credit') {
    creditSen = p.refund.totalSen;
    if (sale.paymentMethod === 'credit' && sale.creditUsedSen !== undefined) {
      const given = refunds.slice(0, at < 0 ? refunds.length : at).filter((r) => r.method === 'credit').reduce((n, r) => n + r.totalSen, 0);
      creditSen = Math.min(creditSen, Math.max(0, sale.creditUsedSen - given));
    }
  }
  return { memberId: sale.memberId, points: restored - reversed, creditSen };
}

/**
 * What is queued, just sent, or refused and still listed for a member, and not yet in the balances this tablet has. A refused
 * sale, refund or top-up counts until it is retried or dismissed: its credit and points must not be offered a second time.
 */
export async function pendingDeltas(deps: Deps, memberId: string): Promise<{ points: number; creditSen: Sen }> {
  const all = [...(await sentMemberDeltas(deps))];
  const waiting = [...(await deps.db.outbox.toArray()), ...(await deps.db.syncProblems.toArray()).map((x) => x.row)];
  for (const r of waiting) {
    const d = await memberDelta(deps, r.payload);
    if (d) all.push(d);
  }
  let points = 0;
  let creditSen = 0;
  for (const d of all) {
    if (d.memberId !== memberId) continue;
    points += d.points;
    creditSen += d.creditSen;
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

export const MEMBER_SWITCHED_OFF = 'This member is switched off. The back office must switch them on.';
export const TOO_MANY_LOOKUPS =
  'Too many phone lookups on this tablet in the last hour. Search by name or the last 4 digits, or add the member.';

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
  let row: Record<string, unknown> | null;
  try {
    row = (await rpc('member_lookup', { p_phone: phone })) as Record<string, unknown> | null;
  } catch (e) {
    if (e instanceof Error && e.message.includes('too many phone lookups')) throw new ValidationError(TOO_MANY_LOOKUPS);
    throw e;
  }
  if (!row) return null;
  if (row.inactive) throw new ValidationError(MEMBER_SWITCHED_OFF);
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
    if (found && !found.active) throw new ValidationError(MEMBER_SWITCHED_OFF);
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
  /** For cash: the manager (staff id) who allowed it when the staff member's role has no cash in/out. */
  approvedBy?: string;
}

/** The reason on the drawer record of a cash top-up: no name, so erasing a member leaves none behind. */
export const TOPUP_REASON = 'Store credit top-up';

/** The most one top-up may be (matches the server's limit). */
export const MAX_TOPUP_SEN = 100_000_000;

export const TOPUP_OTHER_METHOD =
  'This top-up was already saved with another payment method. Nothing new was taken. Check the member\u2019s history before taking money again.';

/** A repeated request gets the top-up already made, but only when it asks for the same money. */
function sameTopUp(prior: MemberTopup, args: TopUpArgs): MemberTopup {
  if (prior.memberId !== args.memberId || prior.amountSen !== args.amountSen) throw new ValidationError(REQUEST_REUSED);
  if (prior.method !== args.method) throw new ValidationError(TOPUP_OTHER_METHOD);
  return prior;
}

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
  if (prior) return sameTopUp(prior, args);
  const member = await db.members.get(args.memberId);
  if (!member) throw new ValidationError('Member not found');
  // Everything is checked before anything is written; the cash and the credit are then saved together or not at all.
  if (args.method === 'cash') {
    const who = await db.staff.get(args.approvedBy ?? args.staffId);
    if (!who || !staffCan(who, await loadRoles(deps), 'cash_in_out')) {
      throw new ValidationError('Taking cash needs the cash in/out permission. Ask a manager.');
    }
    if (!(await getOpenShift(deps))) throw new NoOpenShiftError('No shift is open');
  }
  return db.transaction('rw', actionTables(db), async () => {
    const again = await db.memberTopups.where('requestId').equals(args.requestId).first();
    if (again) return sameTopUp(again, args);
    if (args.method === 'cash') {
      // Queued first, so the server has the cash when the top-up arrives.
      await addCashMovement(deps, args.staffId, 'cash_in', args.amountSen, TOPUP_REASON, `${args.requestId}:cash`, args.approvedBy);
    }
    const topup: MemberTopup = {
      id: deps.newId(),
      requestId: args.requestId,
      memberId: member.id,
      amountSen: args.amountSen,
      method: args.method,
      note: '',
      staffId: args.staffId,
      createdAt: deps.now().toISOString(),
    };
    await db.memberTopups.add(topup);
    await queueOutbox(deps, 'member_topup', topup.id);
    return topup;
  });
}
