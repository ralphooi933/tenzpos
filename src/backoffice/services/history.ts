import { parseInstant, toMyt } from '../../domain';
import { ValidationError } from '../../counter/services/errors';
import { deriveProofKey, verifyPin, type PinHash } from '../../shared/pinHash';
import { hmacSha256, toHex } from '../../shared/hmac';
import type { ExportRange } from './exportData';
import { GatewayError, selectAll } from '../data/gateway';
import type { BoDeps } from '../deps';
import { listDevices, type DeviceRow } from './devices';

export type { ExportRange } from './exportData';

export interface HistoryScope {
  /** The MYT date of the oldest sale, or null when there are none. */
  earliestSaleDate: string | null;
  /** Sales the purge would delete (open pre-order payments and sales refunded later are not counted). */
  salesToDelete: number;
  devices: DeviceRow[];
  /** Why deletion cannot go ahead yet, in words the owner can act on. Empty when it can. */
  blockers: string[];
}

export const FRESH_MS = 15 * 60_000;
const SYNC_FIRST = 'open the tablet and tap Sync now first';
export const confirmationText = (beforeDate: string): string => `DELETE HISTORY BEFORE ${beforeDate}`;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

/** A real calendar date (not 30 February). */
export function isRealDate(s: string): boolean {
  const m = DATE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === s;
}

export const shiftDay = (d: string, days: number): string => new Date(Date.parse(`${d}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** The day before today in MYT: the latest `beforeDate` the server accepts. */
export function latestPurgeDate(now: Date): string {
  return shiftDay(toMyt(now).dateISO, -1);
}

const REASONS: Record<string, string> = {
  'confirmation text': 'The confirmation text does not match',
  'bad date': 'Choose a real date that is before today',
  'approver not owner': 'That staff member is not an active owner',
  'device not synced':
    'The tablet has unsynced data. Open each tablet, tap Sync now, then try again within 15 minutes (each must report with nothing waiting).',
  'bad payload': 'The request was not complete; reload and try again',
  'only the owner can delete history': 'Only the shop owner can delete history.',
  'wrong owner PIN': 'Wrong owner PIN',
  'set the owner PIN again': 'Set the owner PIN again on the Staff page, then try again.',
};

async function readable<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
}

/** The reasons a tablet is not ready, one sentence each. */
export function deviceBlockers(devices: DeviceRow[], now: Date): string[] {
  const out: string[] = [];
  for (const d of devices) {
    if (d.revokedAt !== null) continue;
    const at = d.reportedAt === null ? NaN : Date.parse(d.reportedAt);
    if (d.reportedAt === null || Number.isNaN(at)) {
      out.push(`Tablet ${d.deviceId} has never reported: ${SYNC_FIRST}`);
    } else if (now.getTime() - at > FRESH_MS) {
      out.push(`Tablet ${d.deviceId} last reported more than 15 minutes ago: ${SYNC_FIRST}`);
    } else if ((d.pendingActions ?? 0) > 0) {
      out.push(`Tablet ${d.deviceId} still has ${d.pendingActions} unsynced records`);
    } else if ((d.problems ?? 0) > 0) {
      out.push(`Tablet ${d.deviceId} has ${d.problems} sync problems to resolve`);
    }
  }
  return out;
}

async function earliestSale(deps: BoDeps): Promise<string | null> {
  const [first] = await deps.gw.select('sales', { order: [{ col: 'created_at' }], limit: 1 });
  if (!first) return null;
  const at = parseInstant(String(first.created_at).replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));
  return Number.isNaN(at) ? null : toMyt(new Date(at)).dateISO;
}

/** What deleting everything before `beforeDate` would touch, and what stands in the way. */
export async function loadHistoryScope(deps: BoDeps, beforeDate: string): Promise<HistoryScope> {
  const [devices, earliestSaleDate, salesToDelete] = await Promise.all([
    listDevices(deps),
    earliestSale(deps),
    isRealDate(beforeDate) ? deps.gw.rpc<number>('bo_count_sales_before', { p_cutoff: beforeDate }) : 0,
  ]);
  const blockers = deviceBlockers(devices, deps.now());
  const valid = isRealDate(beforeDate) && beforeDate <= latestPurgeDate(deps.now());
  if (!valid) blockers.unshift('Choose a date before today');
  return { earliestSaleDate, salesToDelete, devices, blockers };
}

/** True when every MYT day from `from` to `to` (inclusive) lies inside some exported range. */
export function rangesCover(ranges: ExportRange[], from: string, to: string): boolean {
  if (from > to) return true;
  const sorted = ranges.filter((r) => r.from <= r.to).sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  let need = from; // the first day not yet covered
  for (const r of sorted) {
    if (r.from > need) break;
    if (r.to >= need) need = shiftDay(r.to, 1);
    if (need > to) return true;
  }
  return need > to;
}

export const WRONG_PIN = 'Wrong owner PIN';
export const EXPORT_FIRST = 'Export that range to Excel first';

/**
 * Deletes the history before `beforeDate`. All three client gates run before the server is asked:
 * the typed confirmation, the Excel export of every day that would go (made in this session), and
 * the owner PIN against every active owner staff row. The server re-checks the confirmation, that the
 * caller is the shop owner, the PIN, and that every tablet is synced and clean, and keeps stock on hand unchanged.
 */
export async function deleteHistory(
  deps: BoDeps,
  a: { beforeDate: string; ownerPin: string; typedConfirmation: string; exportedRanges: ExportRange[] },
): Promise<{ counts: Record<string, number> }> {
  if (!isRealDate(a.beforeDate) || a.beforeDate > latestPurgeDate(deps.now())) {
    throw new ValidationError(REASONS['bad date']!);
  }
  if (a.typedConfirmation !== confirmationText(a.beforeDate)) {
    throw new ValidationError(`Type ${confirmationText(a.beforeDate)} exactly to confirm`);
  }
  const earliest = await earliestSale(deps);
  if (earliest !== null && !rangesCover(a.exportedRanges, earliest, shiftDay(a.beforeDate, -1))) {
    throw new ValidationError(EXPORT_FIRST);
  }
  const owners = await selectAll(deps.gw, 'staff', {
    filters: [{ col: 'role', op: 'eq', value: 'owner' }, { col: 'active', op: 'eq', value: true }],
    order: [{ col: 'id' }],
  });
  let owner: (typeof owners)[number] | undefined;
  for (const o of owners) if (!owner && (await verifyPin(a.ownerPin, o.pin as PinHash))) owner = o;
  if (!owner) throw new ValidationError(WRONG_PIN);
  // The server checks the PIN too: a signature made with the key only this PIN gives.
  const key = await deriveProofKey(a.ownerPin, owner.pin as PinHash);
  if (!key) throw new ValidationError(REASONS['set the owner PIN again']!);
  const requestId = deps.newId();
  const staffId = String(owner.id);
  const proof = toHex(hmacSha256(key, new TextEncoder().encode(`tzpurge|${requestId}|${a.beforeDate}|${staffId}`)));

  const r = await readable(() =>
    deps.gw.rpc<{ status: string; counts?: Record<string, number> }>('bo_delete_history', {
      p: { request_id: requestId, before_date: a.beforeDate, confirm: a.typedConfirmation, staff_id: staffId, proof },
    }),
  );
  return { counts: r.counts ?? {} };
}
