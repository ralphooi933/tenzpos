// The shop on this tablet: who is who, and the few things a server's storage would otherwise do.
// Everything here runs as the database's own superuser and is called only by the app, after a PIN where one is needed.
import { deviceWord, type DeviceWord } from '../counter/native/platform';
import { isKept } from './persist';
import type { PGlite, Transaction } from '@electric-sql/pglite';
import { BACKOFFICE_PERMISSIONS } from '../domain/permissions';
import { PHOTO_ROOM_HELP, usageWarning, type PhotoUsage } from '../shared/billPhoto';
import { hashPin } from '../shared/pinHash';

/** The tablet's device id, as on a server shop's first tablet. */
export const SOLO_DEVICE = 'T1';

export interface SoloShop {
  shopId: string;
  ownerUserId: string;
  deviceUserId: string;
}

export async function loadShop(db: PGlite): Promise<SoloShop | null> {
  const r = await db.query<{ shop_id: string; owner_user_id: string; device_user_id: string }>(
    'select shop_id, owner_user_id, device_user_id from solo.shop',
  );
  const row = r.rows[0];
  return row ? { shopId: row.shop_id, ownerUserId: row.owner_user_id, deviceUserId: row.device_user_id } : null;
}

async function asUser(tx: Transaction, userId: string): Promise<void> {
  await tx.exec('set local role authenticated');
  await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId]);
}

export interface NewShop {
  shopName: string;
  ownerName: string;
  pin: string;
  pinIterations?: number;
  /** 'event' for a market stall. */
  edition?: 'full' | 'event';
}

export function newShopProblem(s: Pick<NewShop, 'shopName' | 'ownerName' | 'pin'>): string | null {
  if (s.shopName.trim() === '') return 'Type your shop name.';
  if (s.shopName.trim().length > 80) return 'Use a shorter shop name (80 letters at most).';
  if (s.ownerName.trim() === '') return 'Type your name.';
  if (!/^[0-9]{6}$/.test(s.pin)) return 'The PIN must be 6 numbers.';
  if (/^(\d)\1{5}$/.test(s.pin) || s.pin === '123456' || s.pin === '654321') return 'That PIN is too easy to guess. Choose another one.';
  return null;
}

/**
 * The shop, its owner and this tablet, all or nothing, through the same functions a server uses: create_shop, claim_first_owner and
 * bo_provision_device, called as the signed-in owner. The shop is self-hosted: always active, never billed.
 */
export async function createSoloShop(db: PGlite, s: NewShop): Promise<SoloShop> {
  const problem = newShopProblem(s);
  if (problem) throw new Error(problem);
  const existing = await loadShop(db);
  if (existing) return existing;
  const pin = await hashPin(s.pin, s.pinIterations);
  const ownerUserId = crypto.randomUUID();
  const deviceUserId = crypto.randomUUID();
  const shopId = await db.transaction(async (tx) => {
    await tx.exec(`update app.deployment_config set billing_mode = 'selfhost'`);
    await tx.query('insert into auth.users (id, email) values ($1, $2), ($3, $4)', [
      ownerUserId, 'owner@this-tablet', deviceUserId, 'tablet@this-tablet',
    ]);
    await asUser(tx, ownerUserId);
    const id = (await tx.query<{ id: string }>('select create_shop($1) as id', [s.shopName])).rows[0]!.id;
    await tx.query('select claim_first_owner($1, $2, $3)', [crypto.randomUUID(), s.ownerName, pin]);
    await tx.query('select bo_provision_device($1, $2)', ['tablet@this-tablet', SOLO_DEVICE]);
    if (s.edition === 'event') await tx.query(`update settings set edition = 'event' where shop_id = $1`, [id]);
    await tx.exec('reset role');
    await tx.query('insert into solo.shop (shop_id, owner_user_id, device_user_id) values ($1, $2, $3)', [id, ownerUserId, deviceUserId]);
    return id;
  });
  return { shopId, ownerUserId, deviceUserId };
}

/**
 * The back-office user for a staff member whose PIN was just checked. An owner is the shop's owner user. Anyone else gets their
 * own manager membership limited to their role, so the server's permission checks apply to them as on any server. Null when
 * their role has no back-office permission.
 */
export async function backOfficeUser(db: PGlite, shop: SoloShop, staffId: string): Promise<string | null> {
  const r = await db.query<{ role: string; role_id: string | null; active: boolean; permissions: string[] | null }>(
    `select s.role, s.role_id, s.active, r.permissions
       from staff s left join shop_roles r on r.shop_id = s.shop_id and r.id = s.role_id
      where s.shop_id = $1 and s.id = $2`,
    [shop.shopId, staffId],
  );
  const s = r.rows[0];
  if (!s?.active) return null;
  if (s.role === 'owner') return shop.ownerUserId;
  // A manager membership without a role would be unlimited: never make one.
  if (!s.role_id || !(s.permissions ?? []).some((p) => (BACKOFFICE_PERMISSIONS as readonly string[]).includes(p))) return null;
  return db.transaction(async (tx) => {
    const found = await tx.query<{ user_id: string }>('select user_id from solo.managers where staff_id = $1', [staffId]);
    let userId = found.rows[0]?.user_id;
    if (!userId) {
      userId = crypto.randomUUID();
      await tx.query('insert into auth.users (id, email) values ($1, $2)', [userId, `${userId}@this-tablet`]);
      await tx.query('insert into solo.managers (staff_id, user_id) values ($1, $2)', [staffId, userId]);
    }
    await tx.query(
      `insert into shop_members (shop_id, user_id, role, role_id) values ($1, $2, 'manager', $3)
       on conflict (shop_id, user_id) do update set role = 'manager', role_id = excluded.role_id`,
      [shop.shopId, userId, s.role_id],
    );
    return userId!;
  });
}

// --- Pictures (on a server these are files in storage) ---------------------------------------------------------------

export async function saveFile(db: PGlite, path: string, dataUrl: string): Promise<void> {
  await db.query('insert into solo.files (path, data_url) values ($1, $2) on conflict (path) do update set data_url = excluded.data_url', [path, dataUrl]);
}

export async function readFile(db: PGlite, path: string): Promise<string | null> {
  return (await db.query<{ data_url: string }>('select data_url from solo.files where path = $1', [path])).rows[0]?.data_url ?? null;
}

export async function allFiles(db: PGlite): Promise<Map<string, string>> {
  const r = await db.query<{ path: string; data_url: string }>('select path, data_url from solo.files');
  return new Map(r.rows.map((x) => [x.path, x.data_url]));
}

// --- Storage meter ---------------------------------------------------------------------------------------------------

export interface StorageInfo {
  /** Size of the shop's data. */
  dataBytes: number;
  /** Space the app may still use, as far as the tablet says; null when it does not say. */
  freeBytes: number | null;
  /** What the browser says this site uses, and may use; null when it does not say. */
  usedBytes: number | null;
  quotaBytes: number | null;
  /** Whether the browser promises to keep the data (navigator.storage.persisted). */
  kept: boolean | null;
  warning: string | null;
}

const MB = 1024 * 1024;
/** The data is held in memory while the app runs, so a very large shop slows the tablet. */
export const LARGE_DATA_BYTES = 300 * MB;
export const LOW_FREE_BYTES = 300 * MB;

export function storageWarning(
  dataBytes: number, freeBytes: number | null, device: DeviceWord = 'tablet', photos: PhotoUsage | null = null,
): string | null {
  if (freeBytes !== null && freeBytes < LOW_FREE_BYTES) {
    const what = device !== 'computer' ? 'Delete photos, videos or apps you do not need' : 'Delete files you do not need';
    return `This ${device} is nearly full. ${what}, so your sales can keep being saved.`;
  }
  const full = photos ? usageWarning({ ...photos, limit: null }) : null;
  if (full) return full;
  if (dataBytes > LARGE_DATA_BYTES) {
    // Photos are the usual cause, and Delete history does not touch them.
    if ((photos?.bytes ?? 0) > dataBytes / 4) return `Your shop’s data is getting large, mostly bill photos, which can slow this ${device}. ${PHOTO_ROOM_HELP}`;
    return `Your shop’s data is getting large, which can slow this ${device}. Open Back office, then Delete history, to remove old records.`;
  }
  return null;
}

export async function storageInfo(db: PGlite): Promise<StorageInfo> {
  const dataBytes = Number((await db.query<{ n: string | number }>('select pg_database_size(current_database()) as n')).rows[0]!.n);
  let usedBytes: number | null = null;
  let quotaBytes: number | null = null;
  try {
    const e = await navigator.storage?.estimate?.();
    if (e && typeof e.quota === 'number' && typeof e.usage === 'number') [usedBytes, quotaBytes] = [e.usage, e.quota];
  } catch {
    // The tablet does not say.
  }
  const freeBytes = quotaBytes === null ? null : Math.max(0, quotaBytes - usedBytes!);
  const shop = await loadShop(db);
  const photos = shop ? (await db.query<{ u: PhotoUsage }>('select app.ap_photo_usage($1) as u', [shop.shopId])).rows[0]!.u : null;
  return { dataBytes, freeBytes, usedBytes, quotaBytes, kept: await isKept(), warning: storageWarning(dataBytes, freeBytes, deviceWord(), photos) };
}
