import { ValidationError } from '../../counter/services/errors';
import { GatewayError } from '../data/gateway';
import type { BoDeps } from '../deps';
import type { ShopRole } from './auth';

export interface MemberRow {
  userId: string;
  email: string | null;
  role: ShopRole;
  /** A manager's role override: their back-office permissions are that role's. Null means every permission. */
  roleId: string | null;
  createdAt: string;
}

export interface InviteRow {
  email: string;
  role: ShopRole;
  createdAt: string;
}

export interface Team {
  members: MemberRow[];
  invites: InviteRow[];
}

const REASONS: Record<string, string> = {
  'not owner': 'Only an owner or manager can do this (and only an owner can invite another owner).',
  'bad role': 'Choose a role.',
  'bad email': 'Enter a valid email address.',
  'already a member': 'That person is already a member of this shop.',
  'too many invitations': 'You have sent many invitations today. Try again tomorrow.',
  'a shop needs an owner': 'A shop needs an owner. Make somebody else an owner first.',
  'not a member of that shop': 'That person is no longer a member of this shop.',
  'no permission (staff)': 'Your role does not allow managing the team.',
  'you can only invite someone as staff (tablet only)': 'Your role only lets you invite staff (tablet only).',
};

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const role = (v: unknown): ShopRole => (v === 'owner' || v === 'manager' ? v : 'staff');

/** Members (with their sign-in email) and pending invitations of a shop. Owners and managers only. */
export async function listTeam(deps: BoDeps, shopId: string): Promise<Team> {
  const r = await deps.gw.rpc<{ members?: Array<Record<string, unknown>>; invites?: Array<Record<string, unknown>> } | null>(
    'list_members',
    { p_shop: shopId },
  );
  return {
    members: (r?.members ?? []).map((m) => ({
      userId: String(m.userId),
      email: typeof m.email === 'string' ? m.email : null,
      role: role(m.role),
      roleId: typeof m.roleId === 'string' ? m.roleId : null,
      createdAt: String(m.createdAt ?? ''),
    })),
    invites: (r?.invites ?? []).map((i) => ({
      email: String(i.email),
      role: role(i.role),
      createdAt: String(i.createdAt ?? ''),
    })),
  };
}

/** Invites an email to the shop; they join when they sign in (or sign up) with that email. */
export async function inviteMember(deps: BoDeps, a: { shopId: string; email: string; role: ShopRole }): Promise<void> {
  const email = a.email.trim().toLowerCase();
  if (!EMAIL.test(email)) throw new ValidationError(REASONS['bad email']!);
  try {
    await deps.gw.rpc('invite_member', { p_shop: a.shopId, p_email: email, p_role: a.role });
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
}

async function call(deps: BoDeps, fn: string, args: Record<string, unknown>): Promise<void> {
  try {
    await deps.gw.rpc(fn, args);
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
}

/** Takes a person's access to the shop away, at once. Owners only; never the last owner. */
export const removeMember = (deps: BoDeps, shopId: string, userId: string): Promise<void> =>
  call(deps, 'remove_member', { p_shop: shopId, p_user: userId });

export const withdrawInvite = (deps: BoDeps, shopId: string, email: string): Promise<void> =>
  call(deps, 'withdraw_invite', { p_shop: shopId, p_email: email });
