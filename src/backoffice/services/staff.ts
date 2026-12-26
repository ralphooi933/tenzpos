import { hashPin, verifyPin, type PinHash } from '../../shared/pinHash';
import { toCamel, toSnake } from '../../counter/sync/mapping';
import { ValidationError } from '../../counter/services/errors';
import { GatewayError, selectAll, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';

export interface StaffRow {
  id: string;
  name: string;
  role: 'owner' | 'staff';
  active: boolean;
  /** The counter role (what this person may do on the tablet); null for owners. */
  roleId: string | null;
}

const PIN_IN_USE = 'PIN already in use';
const NOT_FOUND = 'Staff member not found';
const LAST_OWNER = 'Cannot archive or demote the last owner. Add another owner first.';

// ASCII digits only: \d would also match other scripts' digits in some engines.
const SIX_DIGITS = /^[0-9]{6}$/;

/** PINs are never part of a StaffRow; the hash stays in the service. */
const asRow = (r: Row): StaffRow => {
  const c = toCamel(r);
  return { id: c.id as string, name: c.name as string, role: c.role as 'owner' | 'staff', active: c.active as boolean, roleId: typeof c.roleId === 'string' ? c.roleId : null };
};

const isPinHash = (v: unknown): v is PinHash =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as PinHash).saltB64 === 'string' &&
  typeof (v as PinHash).hashB64 === 'string' &&
  typeof (v as PinHash).iterations === 'number';

function checkName(name: string): string {
  const n = name.trim();
  if (n === '') throw new ValidationError('Enter a name');
  return n;
}

function checkFormat(pin: string): void {
  if (!SIX_DIGITS.test(pin)) throw new ValidationError('The PIN must be exactly six digits');
}

/**
 * The PIN must not open another active member. The salt makes a server check impossible, so the
 * browser checks it against every active row except the one being changed. A row with a malformed
 * hash cannot be checked and is skipped (the counter cannot match it either).
 */
async function assertPinFree(deps: BoDeps, pin: string, exceptId: string | null): Promise<void> {
  const rows = await selectAll(deps.gw, 'staff', {
    filters: [{ col: 'active', op: 'eq', value: true }],
    order: [{ col: 'id' }],
  });
  const others = rows.filter((r) => r.id !== exceptId && isPinHash(r.pin));
  const hits = await Promise.all(others.map((r) => verifyPin(pin, r.pin as PinHash)));
  if (hits.some(Boolean)) throw new ValidationError(PIN_IN_USE);
}

async function find(deps: BoDeps, id: string): Promise<Row> {
  const [row] = await deps.gw.select('staff', { filters: [{ col: 'id', op: 'eq', value: id }], limit: 1 });
  if (!row) throw new ValidationError(NOT_FOUND);
  return row;
}

export async function listStaff(deps: BoDeps): Promise<StaffRow[]> {
  const rows = await selectAll(deps.gw, 'staff', { order: [{ col: 'name' }, { col: 'id' }] });
  return rows.map(asRow);
}

export async function addStaff(
  deps: BoDeps,
  a: { name: string; pin: string; role: 'owner' | 'staff' },
): Promise<StaffRow> {
  const name = checkName(a.name);
  checkFormat(a.pin);
  if (a.role !== 'owner' && a.role !== 'staff') throw new ValidationError('Choose a role');
  await assertPinFree(deps, a.pin, null);
  const pin = await hashPin(a.pin, deps.pinIterations);
  const [saved] = await deps.gw.insert('staff', [
    toSnake({ id: deps.newId(), name, role: a.role, pin, active: true, updatedAt: deps.now().toISOString() }),
  ]);
  return asRow(saved!);
}

export async function setStaffPin(deps: BoDeps, id: string, pin: string): Promise<void> {
  checkFormat(pin);
  await find(deps, id);
  await assertPinFree(deps, pin, id);
  const hash = await hashPin(pin, deps.pinIterations);
  await deps.gw.update('staff', toSnake({ pin: hash, updatedAt: deps.now().toISOString() }), [
    { col: 'id', op: 'eq', value: id },
  ]);
}

export async function renameStaff(deps: BoDeps, id: string, name: string): Promise<void> {
  const n = checkName(name);
  await find(deps, id);
  await deps.gw.update('staff', toSnake({ name: n, updatedAt: deps.now().toISOString() }), [
    { col: 'id', op: 'eq', value: id },
  ]);
}

/**
 * Archive or restore. Staff are never deleted (refunds reference them). Restoring needs a new PIN:
 * the archived hash cannot be compared with the active ones, and it may now match one of them.
 */
export async function setStaffActive(deps: BoDeps, id: string, active: boolean, pin?: string): Promise<void> {
  const row = await find(deps, id);
  const patch: Row = { active, updated_at: deps.now().toISOString() };
  if (active && row.active !== true) {
    if (pin === undefined) throw new ValidationError('Set a new PIN to restore this person');
    checkFormat(pin);
    await assertPinFree(deps, pin, id);
    patch.pin = await hashPin(pin, deps.pinIterations);
  }
  try {
    await deps.gw.update('staff', patch, [{ col: 'id', op: 'eq', value: id }]);
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected' && e.reason === 'last owner') {
      throw new ValidationError(LAST_OWNER);
    }
    throw e;
  }
}
