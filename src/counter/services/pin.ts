import { deriveProofKey, hashPin, verifyPin, type PinHash } from '../../shared/pinHash';
import { BACKOFFICE_PERMISSIONS, type Permission } from '../../domain/permissions';
import type { Staff } from '../db/schema';
import type { Deps } from './deps';
import { PinError } from './errors';
import { loadRoles, staffCan, type RoleMap } from './permissions';
import { rememberApprovalKey, rememberApprovalScope, rememberOwnKey } from './approvalKeys';

export { hashPin, verifyPin };
export type { PinHash };

const MAX_FAILS = 5;
const LOCK_MS = 5 * 60_000;
const HOUR_MS = 60 * 60_000;
const MAX_FAILS_HOUR = 20;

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

/** How long the lock still runs, in milliseconds; 0 when there is none. Clears it once it has run out. */
async function lockLeft(deps: Deps): Promise<number> {
  const { meta } = deps.db;
  const row = await meta.get('pinLockUntil');
  if (row === undefined) return 0;
  const until = typeof row.value === 'string' ? Date.parse(row.value) : NaN;
  if (Number.isNaN(until)) {
    // A lock row that cannot be read fails closed: locked, and rewritten as a real lock so it ends.
    await setLock(deps);
    return LOCK_MS;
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
    return 0;
  }
  await meta.put({ key: 'pinLockLeft', value: left });
  locks.set(deps.db, { until: row.value as string, at, left });
  return left;
}

/**
 * Every wrong PIN of the last hour, which no correct PIN clears. Each is stored as time still to live and counted down on the
 * forward-only clock, like the lock: a changed date or a restart forgets none of them early. Call inside a meta transaction.
 */
const counted = new WeakMap<Deps['db'], number>();

async function wrongThisHour(deps: Deps): Promise<number[]> {
  const stored = (await deps.db.meta.get('pinWrongHour'))?.value;
  const at = elapsed(deps);
  const passed = Math.max(0, at - (counted.get(deps.db) ?? at));
  counted.set(deps.db, at);
  if (!Array.isArray(stored)) return [];
  const left = stored.map((ms) => Math.min(Number(ms), HOUR_MS) - passed).filter((ms) => ms > 0);
  await deps.db.meta.put({ key: 'pinWrongHour', value: left });
  return left;
}

/**
 * How long the pad stays shut for the hour's wrong PINs: with MAX_FAILS_HOUR or more in the list, until enough of the oldest
 * have run out to leave room for one more. 0 when there is room. No lock and no correct PIN clears the list.
 */
function hourLeft(hour: number[]): number {
  if (hour.length < MAX_FAILS_HOUR) return 0;
  return [...hour].sort((a, b) => a - b)[hour.length - MAX_FAILS_HOUR]!;
}

/** How long until a PIN is taken: the longer of the short lock and the hour's limit. Call inside a meta transaction. */
async function waitLeft(deps: Deps): Promise<number> {
  const hour = await wrongThisHour(deps);
  return Math.max(await lockLeft(deps), hourLeft(hour));
}

type Outcome = { kind: 'ok'; staff: Staff } | { kind: 'wrong' } | { kind: 'locked'; waitMs: number };

/** Which matching staff member is acceptable (null: anyone active). */
type Accept = ((s: Staff, roles: RoleMap) => boolean) | null;

async function attempt(deps: Deps, pin: string, accept: Accept): Promise<Staff> {
  if (!/^\d{6}$/.test(pin)) throw new PinError('format');
  const { db } = deps;

  // Its own transaction, so two checks at once count the time once.
  const shut = await db.transaction('rw', db.meta, () => waitLeft(deps));
  if (shut > 0) throw new PinError('locked', shut);

  // Hash work is async WebCrypto, so it happens before (never inside) the Dexie transaction.
  // Every active member is checked, so timing does not reveal which one matched.
  const active = (await db.staff.toArray()).filter((s) => s.active);
  const roles = accept ? await loadRoles(deps) : new Map();
  const checks = await Promise.all(active.map(async (s) => ((await verifyPin(pin, s.pin)) ? s : null)));
  const match = checks.find((s): s is Staff => s !== null && (accept === null || accept(s, roles)));

  const outcome = await db.transaction('rw', db.staff, db.meta, async (): Promise<Outcome> => {
    const stillShut = await waitLeft(deps);
    if (stillShut > 0) return { kind: 'locked', waitMs: stillShut };
    // 'pinFails' counts every wrong PIN and any correct one clears it. 'pinApprovalFails' counts wrong PINs typed to
    // approve something and only a correct approval clears it, so signing in with your own PIN does not buy more guesses.
    if (match) {
      await db.meta.put({ key: 'pinFails', value: 0 });
      if (accept) await db.meta.put({ key: 'pinApprovalFails', value: 0 });
      return { kind: 'ok', staff: match };
    }
    const hour = [...(await wrongThisHour(deps)), HOUR_MS];
    let locked = false;
    await db.meta.put({ key: 'pinWrongHour', value: hour });
    for (const key of accept ? ['pinFails', 'pinApprovalFails'] : ['pinFails']) {
      const prev = (await db.meta.get(key))?.value;
      const fails = (typeof prev === 'number' ? prev : 0) + 1;
      locked ||= fails >= MAX_FAILS;
      await db.meta.put({ key, value: fails });
    }
    if (!locked && hourLeft(hour) === 0) return { kind: 'wrong' };
    await db.meta.bulkPut([{ key: 'pinFails', value: 0 }, { key: 'pinApprovalFails', value: 0 }]);
    if (locked) await setLock(deps);
    return { kind: 'locked', waitMs: Math.max(locked ? LOCK_MS : 0, hourLeft(hour)) };
  });
  // Throw outside the transaction so the counter update is committed, not rolled back.
  if (outcome.kind === 'ok') {
    // An approval: keep the manager's approval key a moment, so the action it approves can be signed when it is queued.
    // A sign-in: keep the person's own key, which signs the discounts they give themselves.
    const key = await deriveProofKey(pin, outcome.staff.pin);
    if (key) {
      (accept ? rememberApprovalKey : rememberOwnKey)(deps, outcome.staff.id, key);
      await rememberApprovalScope(deps);
    }
    return outcome.staff;
  }
  throw new PinError(outcome.kind, outcome.kind === 'locked' ? outcome.waitMs : undefined);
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
