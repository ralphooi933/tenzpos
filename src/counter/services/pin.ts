import { deriveProofKey, hashPin, verifyPin, type PinHash } from '../../shared/pinHash';
import { BACKOFFICE_PERMISSIONS, type Permission } from '../../domain/permissions';
import type { Staff } from '../db/schema';
import type { Deps } from './deps';
import { PinError } from './errors';
import { loadRoles, staffCan, type RoleMap } from './permissions';
import { rememberApprovalKey, rememberApprovalScope } from './approvalKeys';

export { hashPin, verifyPin };
export type { PinHash };

const MAX_FAILS = 5;
const LOCK_MS = 5 * 60_000;

/**
 * How much of a lock is left is counted on a clock that only goes forward, and stored as time still to run, so neither changing
 * the device's date nor restarting the app shortens it, and no date can stretch it past five minutes. `until` names the lock.
 */
const locks = new WeakMap<Deps['db'], { until: string; at: number; left: number }>();
const elapsed = (deps: Deps): number => (deps.elapsed ? deps.elapsed() : deps.now().getTime());

async function setLock(deps: Deps): Promise<void> {
  const until = new Date(deps.now().getTime() + LOCK_MS).toISOString();
  await deps.db.meta.put({ key: 'pinLockUntil', value: until });
  await deps.db.meta.put({ key: 'pinLockLeft', value: LOCK_MS });
  locks.set(deps.db, { until, at: elapsed(deps), left: LOCK_MS });
}

/** True while the lock runs. Clears it once it has run out. */
async function isLocked(deps: Deps): Promise<boolean> {
  const { meta } = deps.db;
  const row = await meta.get('pinLockUntil');
  if (row === undefined) return false;
  const until = typeof row.value === 'string' ? Date.parse(row.value) : NaN;
  if (Number.isNaN(until)) {
    // A lock row that cannot be read fails closed: locked, and rewritten as a real lock so it ends.
    await setLock(deps);
    return true;
  }
  const at = elapsed(deps);
  const known = locks.get(deps.db);
  let left: number;
  if (known && known.until === row.value) left = known.left - Math.max(0, at - known.at);
  else {
    const stored = (await meta.get('pinLockLeft'))?.value;
    // A lock written before the time left was stored goes by its end time.
    left = typeof stored === 'number' ? stored : until - deps.now().getTime();
  }
  left = Math.min(left, LOCK_MS);
  if (left <= 0) {
    await meta.bulkDelete(['pinLockUntil', 'pinLockLeft']);
    locks.delete(deps.db);
    return false;
  }
  await meta.put({ key: 'pinLockLeft', value: left });
  locks.set(deps.db, { until: row.value as string, at, left });
  return true;
}

type Outcome = { kind: 'ok'; staff: Staff } | { kind: 'wrong' } | { kind: 'locked' };

/** Which matching staff member is acceptable (null: anyone active). */
type Accept = ((s: Staff, roles: RoleMap) => boolean) | null;

async function attempt(deps: Deps, pin: string, accept: Accept): Promise<Staff> {
  if (!/^\d{6}$/.test(pin)) throw new PinError('format');
  const { db } = deps;

  // Its own transaction, so two checks at once count the time once.
  if (await db.transaction('rw', db.meta, () => isLocked(deps))) throw new PinError('locked');

  // Hash work is async WebCrypto, so it happens before (never inside) the Dexie transaction.
  // Every active member is checked, so timing does not reveal which one matched.
  const active = (await db.staff.toArray()).filter((s) => s.active);
  const roles = accept ? await loadRoles(deps) : new Map();
  const checks = await Promise.all(active.map(async (s) => ((await verifyPin(pin, s.pin)) ? s : null)));
  const match = checks.find((s): s is Staff => s !== null && (accept === null || accept(s, roles)));

  const outcome = await db.transaction('rw', db.staff, db.meta, async (): Promise<Outcome> => {
    if (await isLocked(deps)) return { kind: 'locked' };
    if (match) {
      await db.meta.put({ key: 'pinFails', value: 0 });
      return { kind: 'ok', staff: match };
    }
    const prev = (await db.meta.get('pinFails'))?.value;
    const fails = (typeof prev === 'number' ? prev : 0) + 1;
    if (fails >= MAX_FAILS) {
      await db.meta.put({ key: 'pinFails', value: 0 });
      await setLock(deps);
      return { kind: 'locked' };
    }
    await db.meta.put({ key: 'pinFails', value: fails });
    return { kind: 'wrong' };
  });
  // Throw outside the transaction so the counter update is committed, not rolled back.
  if (outcome.kind === 'ok') {
    // An approval: keep the manager's approval key a moment, so the action it approves can be signed when it is queued.
    if (accept) {
      const key = await deriveProofKey(pin, outcome.staff.pin);
      if (key) {
        rememberApprovalKey(deps, outcome.staff.id, key);
        await rememberApprovalScope(deps);
      }
    }
    return outcome.staff;
  }
  throw new PinError(outcome.kind);
}

export function unlockStaff(deps: Deps, pin: string): Promise<Staff> {
  return attempt(deps, pin, null);
}

export function verifyOwnerPin(deps: Deps, pin: string): Promise<Staff> {
  return attempt(deps, pin, (s) => s.role === 'owner');
}

/** Opens the back office in Solo mode: the owner, or a staff member whose role has any back-office permission. */
export function verifyBackOfficePin(deps: Deps, pin: string): Promise<Staff> {
  return attempt(deps, pin, (s, roles) => s.role === 'owner' || BACKOFFICE_PERMISSIONS.some((p) => staffCan(s, roles, p)));
}

/**
 * "Ask a manager": the PIN of any active staff member whose role holds `permission` (and, for a discount, whose cap reaches
 * `discountPct`). An owner always qualifies, so the owner PIN keeps working everywhere. A PIN of someone without the permission
 * counts as a wrong try. The server checks the permission again when the action syncs.
 */
export function verifyApproverPin(
  deps: Deps,
  pin: string,
  /** One permission, or several that all must be held. */
  permission: Permission | Permission[],
  discountPct?: number,
): Promise<Staff> {
  const all = Array.isArray(permission) ? permission : [permission];
  return attempt(deps, pin, (s, roles) => all.every((p) => staffCan(s, roles, p, p === 'manual_discount' ? discountPct : undefined)));
}
