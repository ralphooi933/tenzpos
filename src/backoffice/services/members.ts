import { formatMyPhone, isValidDateISO, normalizeMyPhone, validTopUpMethod } from '../../domain/members';
import { DEFAULT_LOYALTY, type LoyaltySettings, type Tier } from '../../domain/loyalty';
import { ValidationError } from '../../counter/services/errors';
import { toCamel, toSnake } from '../../counter/sync/mapping';
import { selectAll, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { toCsv } from './exportData';
import { parseCsv } from './itemImport';

export interface BoMember {
  id: string;
  phone: string;
  name: string;
  email: string | null;
  birthday: string | null;
  notes: string;
  tierId: string | null;
  pointsBalance: number;
  creditBalanceSen: number;
  lifetimeSpendSen: number;
  joinedOn: string;
  marketingConsent: boolean;
  active: boolean;
}

export interface MemberInput {
  id?: string;
  phone: string;
  name: string;
  email?: string | null;
  birthday?: string | null;
  notes?: string;
  marketingConsent?: boolean;
  active?: boolean;
}

const asMember = (r: Row): BoMember => {
  const c = toCamel(r);
  return {
    id: c.id as string,
    phone: c.phone as string,
    name: c.name as string,
    email: (c.email as string | null) ?? null,
    birthday: (c.birthday as string | null) ?? null,
    notes: (c.notes as string) ?? '',
    tierId: (c.tierId as string | null) ?? null,
    pointsBalance: Number(c.pointsBalance ?? 0),
    creditBalanceSen: Number(c.creditBalanceSen ?? 0),
    lifetimeSpendSen: Number(c.lifetimeSpendSen ?? 0),
    joinedOn: String(c.joinedOn ?? ''),
    marketingConsent: Boolean(c.marketingConsent),
    active: c.active !== false,
  };
};

export async function listMembers(deps: BoDeps): Promise<BoMember[]> {
  const rows = await selectAll(deps.gw, 'members', { order: [{ col: 'name' }, { col: 'id' }] });
  return rows.map(asMember);
}

/** Members whose name or phone digits contain the query. */
export function filterMembers(all: BoMember[], query: string): BoMember[] {
  const q = query.trim().toLowerCase();
  if (q === '') return all;
  const digits = q.replace(/\D/g, '');
  const national = digits.startsWith('60') ? digits.slice(2) : digits.replace(/^0/, '');
  return all.filter((m) => m.name.toLowerCase().includes(q) || (national.length >= 3 && m.phone.slice(3).includes(national)));
}

const EMAIL = /^[^@\s]+@[^@\s]+$/;

function checkInput(m: MemberInput): { phone: string; name: string; email: string | null; birthday: string | null } {
  const name = m.name.trim();
  if (name === '') throw new ValidationError('Enter the member’s name');
  if (name.length > 120) throw new ValidationError('The name is too long');
  const phone = normalizeMyPhone(m.phone);
  if (phone === null) throw new ValidationError('Enter a Malaysian phone number, like 012-345 6789');
  const email = (m.email ?? '').trim();
  if (email !== '' && !EMAIL.test(email)) throw new ValidationError('That email does not look right');
  const birthday = (m.birthday ?? '').trim();
  if (birthday !== '' && !isValidDateISO(birthday)) throw new ValidationError('Birthday must be a real date, like 1990-05-31');
  return { phone, name, email: email === '' ? null : email, birthday: birthday === '' ? null : birthday };
}

/** Adds or edits a member's contact details. Balances and tier are never written from here (the server owns them). */
export async function saveMember(deps: BoDeps, m: MemberInput): Promise<BoMember> {
  const v = checkInput(m);
  const id = m.id ?? deps.newId();
  const [clash, existing] = await Promise.all([
    deps.gw.select('members', {
      filters: [
        { col: 'phone', op: 'eq', value: v.phone },
        { col: 'id', op: 'neq', value: id },
      ],
      limit: 1,
    }),
    m.id ? deps.gw.select('members', { filters: [{ col: 'id', op: 'eq', value: id }], limit: 1 }) : [],
  ]);
  if (clash.length > 0) throw new ValidationError('That phone number is already a member');
  const now = deps.now().toISOString();
  const fields = {
    phone: v.phone,
    name: v.name,
    email: v.email,
    birthday: v.birthday,
    notes: m.notes ?? '',
    marketingConsent: m.marketingConsent ?? false,
    active: m.active ?? true,
    updatedAt: now,
  };
  if (existing.length > 0) {
    const [row] = await deps.gw.update('members', toSnake(fields), [{ col: 'id', op: 'eq', value: id }]);
    return asMember(row!);
  }
  const [row] = await deps.gw.insert('members', [toSnake({ id, ...fields, createdAt: now })]);
  return asMember(row!);
}

// ---------------------------------------------------------------- loyalty settings and tiers

export async function loadLoyaltySettings(deps: BoDeps): Promise<LoyaltySettings> {
  const [r] = await deps.gw.select('loyalty_settings', { limit: 1 });
  if (!r) return DEFAULT_LOYALTY;
  const c = toCamel(r);
  return {
    enabled: Boolean(c.enabled),
    earnPointsPerRm: Number(c.earnPointsPerRm),
    redeemPointsPerRm: Number(c.redeemPointsPerRm),
    minRedeemPoints: Number(c.minRedeemPoints),
    expiryMonths: c.expiryMonths === null || c.expiryMonths === undefined ? null : Number(c.expiryMonths),
  };
}

export async function saveLoyaltySettings(deps: BoDeps, s: LoyaltySettings): Promise<void> {
  const ints = [s.earnPointsPerRm, s.redeemPointsPerRm, s.minRedeemPoints];
  if (!ints.every((n) => Number.isInteger(n) && n >= 0)) throw new ValidationError('Use whole numbers');
  if (s.earnPointsPerRm > 10000) throw new ValidationError('Points per RM1 is too high');
  if (s.redeemPointsPerRm < 1) throw new ValidationError('Points worth RM1 must be at least 1');
  if (s.expiryMonths !== null && (!Number.isInteger(s.expiryMonths) || s.expiryMonths < 1 || s.expiryMonths > 120)) {
    throw new ValidationError('Expiry must be 1 to 120 months, or none');
  }
  await deps.gw.upsert(
    'loyalty_settings',
    [toSnake({ id: 'loyalty', enabled: s.enabled, earnPointsPerRm: s.earnPointsPerRm, redeemPointsPerRm: s.redeemPointsPerRm, minRedeemPoints: s.minRedeemPoints, expiryMonths: s.expiryMonths, updatedAt: deps.now().toISOString() })],
    'shop_id',
  );
}

export async function listTiers(deps: BoDeps): Promise<Tier[]> {
  const rows = await selectAll(deps.gw, 'member_tiers', { order: [{ col: 'min_spend_sen' }, { col: 'id' }] });
  return rows.map((r) => {
    const c = toCamel(r);
    return { id: c.id as string, name: c.name as string, minSpendSen: Number(c.minSpendSen), multiplierBp: Number(c.multiplierBp) };
  });
}

export async function saveTier(deps: BoDeps, t: Omit<Tier, 'id'> & { id?: string }): Promise<void> {
  const name = t.name.trim();
  if (name === '') throw new ValidationError('Enter the tier name');
  if (!Number.isInteger(t.minSpendSen) || t.minSpendSen < 0) throw new ValidationError('Spend must be 0 or more');
  if (!Number.isInteger(t.multiplierBp) || t.multiplierBp < 1 || t.multiplierBp > 100000) throw new ValidationError('Multiplier is out of range');
  const clash = await deps.gw.select('member_tiers', {
    filters: [
      { col: 'name', op: 'eq', value: name },
      ...(t.id ? [{ col: 'id', op: 'neq' as const, value: t.id }] : []),
    ],
    limit: 1,
  });
  if (clash.length > 0) throw new ValidationError('A tier with that name exists');
  await deps.gw.upsert(
    'member_tiers',
    [toSnake({ id: t.id ?? deps.newId(), name, minSpendSen: t.minSpendSen, multiplierBp: t.multiplierBp, updatedAt: deps.now().toISOString() })],
    'id',
  );
}

export async function deleteTier(deps: BoDeps, id: string): Promise<void> {
  await deps.gw.remove('member_tiers', [{ col: 'id', op: 'eq', value: id }]);
}

/** Silver (RM500, 1.25x) and Gold (RM2,000, 1.5x), a starting point the owner can edit. */
export async function addDefaultTiers(deps: BoDeps): Promise<void> {
  const have = await listTiers(deps);
  if (have.length > 0) return;
  await saveTier(deps, { name: 'Silver', minSpendSen: 50_000, multiplierBp: 12500 });
  await saveTier(deps, { name: 'Gold', minSpendSen: 200_000, multiplierBp: 15000 });
}

// ---------------------------------------------------------------- ledgers and balance actions

export interface LedgerRow {
  id: string;
  kind: string;
  amount: number;
  note: string;
  method: string | null;
  createdAt: string;
}

export async function pointsHistory(deps: BoDeps, memberId: string): Promise<LedgerRow[]> {
  const rows = await selectAll(deps.gw, 'points_ledger', {
    filters: [{ col: 'member_id', op: 'eq', value: memberId }],
    order: [{ col: 'created_at', desc: true }, { col: 'id' }],
  });
  return rows.map((r) => ({ id: r.id as string, kind: r.kind as string, amount: Number(r.points), note: (r.note as string) ?? '', method: null, createdAt: r.created_at as string }));
}

export async function creditHistory(deps: BoDeps, memberId: string): Promise<LedgerRow[]> {
  const rows = await selectAll(deps.gw, 'credit_ledger', {
    filters: [{ col: 'member_id', op: 'eq', value: memberId }],
    order: [{ col: 'created_at', desc: true }, { col: 'id' }],
  });
  return rows.map((r) => ({ id: r.id as string, kind: r.kind as string, amount: Number(r.amount_sen), note: (r.note as string) ?? '', method: (r.method as string | null) ?? null, createdAt: r.created_at as string }));
}

export async function adjustPoints(deps: BoDeps, memberId: string, points: number, note: string): Promise<number> {
  if (!Number.isInteger(points) || points === 0) throw new ValidationError('Enter the points to add or take off');
  const r = await deps.gw.rpc<{ balance: number }>('bo_member_points_adjust', { p: { member_id: memberId, points, note, request_id: deps.newId() } });
  return r.balance;
}

/** A top-up (positive, paid by `method`) or a credit adjustment (either sign). */
export async function changeCredit(
  deps: BoDeps,
  memberId: string,
  amountSen: number,
  kind: 'topup' | 'adjust',
  note = '',
  method = '',
): Promise<number> {
  if (!Number.isInteger(amountSen) || amountSen === 0) throw new ValidationError('Enter an amount');
  if (kind === 'topup' && !validTopUpMethod(method)) throw new ValidationError('Choose how it was paid');
  if (kind === 'adjust' && method !== '') throw new ValidationError('An adjustment is not a payment');
  if (kind === 'topup' && amountSen < 0) throw new ValidationError('A top-up must be more than zero');
  const r = await deps.gw.rpc<{ balance: number }>('bo_member_credit', { p: { member_id: memberId, amount_sen: amountSen, kind, note, method, request_id: deps.newId() } });
  return r.balance;
}

export async function expirePoints(deps: BoDeps): Promise<{ members: number; points: number }> {
  return deps.gw.rpc('bo_expire_points');
}

export interface MembersSummary {
  total: number;
  newSince: number;
  pointsOutstanding: number;
  /** Points members owe after a refund took back points they had spent. */
  pointsOwed: number;
  creditOutstandingSen: number;
}

export async function membersSummary(deps: BoDeps, sinceISO: string): Promise<MembersSummary> {
  return deps.gw.rpc<MembersSummary>('bo_members_summary', { p_since: sinceISO });
}

// ---------------------------------------------------------------- CSV

const COLUMNS = [
  { key: 'phone', header: 'phone' },
  { key: 'name', header: 'name' },
  { key: 'email', header: 'email' },
  { key: 'birthday', header: 'birthday' },
  { key: 'marketing_consent', header: 'marketing_consent' },
  { key: 'notes', header: 'notes' },
];
const EXPORT_COLUMNS = [
  ...COLUMNS,
  { key: 'tier', header: 'tier' },
  { key: 'points', header: 'points' },
  { key: 'credit', header: 'credit_rm' },
  { key: 'joined', header: 'joined' },
];

export function membersToCsv(members: BoMember[], tiers: Tier[]): string {
  const rows = members.map((m) => ({
    phone: formatMyPhone(m.phone),
    name: m.name,
    email: m.email ?? '',
    birthday: m.birthday ?? '',
    marketing_consent: m.marketingConsent ? 'yes' : 'no',
    notes: m.notes,
    tier: tiers.find((t) => t.id === m.tierId)?.name ?? '',
    points: m.pointsBalance,
    credit: (m.creditBalanceSen / 100).toFixed(2),
    joined: m.joinedOn,
  }));
  return toCsv(rows, EXPORT_COLUMNS);
}

export interface MemberImportRow {
  line: number;
  action: 'create' | 'update' | 'unchanged' | 'error';
  messages: string[];
  input: MemberInput | null;
  phone: string;
  name: string;
}

export interface MemberImportPlan {
  rows: MemberImportRow[];
  ok: boolean;
}

const YES = /^(y|yes|true|1)$/i;

/** Reads CSV text (columns: phone, name, optional email, birthday, marketing_consent, notes) into a row-by-row plan. */
export function planMemberImport(text: string, existing: BoMember[]): MemberImportPlan {
  const g = parseCsv(text);
  if (g.rows.length === 0) throw new Error('The file is empty');
  const head = g.rows[0]!.map((h) => h.trim().toLowerCase());
  const known = COLUMNS.map((c) => c.key);
  for (const h of head) {
    if (h !== '' && !known.includes(h)) throw new Error(`Unknown column "${h}" (the columns are ${known.join(', ')})`);
  }
  for (const need of ['phone', 'name']) if (!head.includes(need)) throw new Error(`Missing column: ${need}`);
  const byPhone = new Map(existing.map((m) => [m.phone, m]));
  const seen = new Set<string>();
  const rows: MemberImportRow[] = [];
  g.rows.slice(1).forEach((cells, i) => {
    if (cells.every((c) => c.trim() === '')) return;
    const line = g.lines[i + 1] ?? i + 2;
    const rec: Record<string, string> = {};
    head.forEach((h, c) => {
      if (h !== '') rec[h] = (cells[c] ?? '').trim();
    });
    const phone = normalizeMyPhone(rec.phone ?? '');
    const messages: string[] = [];
    if (phone === null) messages.push('Not a Malaysian phone number');
    else if (seen.has(phone)) messages.push('The same phone appears earlier in the file');
    if ((rec.name ?? '') === '') messages.push('Name is missing');
    if ((rec.email ?? '') !== '' && !EMAIL.test(rec.email!)) messages.push('Email does not look right');
    if ((rec.birthday ?? '') !== '' && !isValidDateISO(rec.birthday!)) messages.push('Birthday must be a real date, YYYY-MM-DD');
    if (phone !== null) seen.add(phone);
    if (messages.length > 0 || phone === null) {
      rows.push({ line, action: 'error', messages, input: null, phone: rec.phone ?? '', name: rec.name ?? '' });
      return;
    }
    const found = byPhone.get(phone);
    const input: MemberInput = {
      ...(found ? { id: found.id } : {}),
      phone,
      name: rec.name!,
      email: rec.email ?? '',
      birthday: rec.birthday ?? '',
      notes: head.includes('notes') ? (rec.notes ?? '') : (found?.notes ?? ''),
      marketingConsent: head.includes('marketing_consent') ? YES.test(rec.marketing_consent ?? '') : (found?.marketingConsent ?? false),
      active: true,
    };
    const same =
      found &&
      found.name === input.name &&
      (found.email ?? '') === (input.email ?? '') &&
      (found.birthday ?? '') === (input.birthday ?? '') &&
      found.notes === input.notes &&
      found.marketingConsent === input.marketingConsent;
    rows.push({ line, action: !found ? 'create' : same ? 'unchanged' : 'update', messages: [], input, phone, name: input.name });
  });
  return { rows, ok: rows.every((r) => r.action !== 'error') };
}

export async function applyMemberImport(deps: BoDeps, plan: MemberImportPlan): Promise<{ created: number; updated: number }> {
  if (!plan.ok) throw new ValidationError('Fix the errors in the file first');
  let created = 0;
  let updated = 0;
  for (const r of plan.rows) {
    if (!r.input || r.action === 'unchanged') continue;
    await saveMember(deps, r.input);
    if (r.action === 'create') created++;
    else updated++;
  }
  return { created, updated };
}
