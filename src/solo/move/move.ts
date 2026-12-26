// "Move this shop to a server": the steps after the owner has made a backup and signed in. The tablet's data is only read.
// The one change to the tablet is the very last step, one database transaction, after the server has confirmed that it
// holds the same shop.
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { PGlite } from '@electric-sql/pglite';
import type { Deps } from '../../counter/services/deps';
import { redeemPairingCode } from '../../counter/sync/pair';
import { createSupabaseTransport, type SyncTransport } from '../../counter/sync/transport';
import { appMode } from '../../shared/mode';
import { TERMS_VERSION } from '../../shared/terms';
import { decodeCounter, dumpCounter, encodeCounter, replaceCounter } from '../backup/counterData';
import { SOLO_DEVICE, readFile, type SoloShop } from '../shop';
import { remapText, sha256Hex } from './ids';
import { QUEUE_MOVE_KEY, finishQueueMove } from './afterSwitch';
import { localPhotos, localRecordBytes, type PhotoProblem } from './photos';
import { localSummary, readShop, type ShopData, type Summary } from './read';
import { MoveError, type Address, type MoveServer } from './server';

export const MOVE_KEY = 'soloMove';
/** A random key for this tablet, so the server can tell it from another one holding the same shop (never in a backup). */
export const TABLET_KEY = 'soloTablet';
/** Written by the switch: this tablet moved, and the old on-device copy is still here. */
export const MOVED_KEY = 'soloMoved';

export interface MoveState {
  startedAt: string;
  url?: string;
  anonKey?: string;
  email?: string;
  /** The shop made on the server for this move. */
  newShopId?: string;
  /** Set before the server is asked to finish: from then on the app opens here until the move ends or is left. */
  finishing?: boolean;
}

export async function loadMove(deps: Deps): Promise<MoveState | null> {
  return ((await deps.db.meta.get(MOVE_KEY))?.value as MoveState | undefined) ?? null;
}

export async function saveMove(deps: Deps, patch: Partial<MoveState>): Promise<MoveState> {
  return deps.db.transaction('rw', deps.db.meta, async () => {
    const next = { startedAt: deps.now().toISOString(), ...(await loadMove(deps)), ...patch };
    await deps.db.meta.put({ key: MOVE_KEY, value: next });
    return next;
  });
}

/** Why the shop cannot be copied yet, in plain words; null when it can. */
export async function notReady(deps: Deps): Promise<string | null> {
  if ((await deps.db.outbox.count()) > 0) return 'Some sales are still being saved. Wait a moment, then try again.';
  const problems = await deps.db.syncProblems.count();
  if (problems > 0) {
    return `${problems} ${problems === 1 ? 'record was' : 'records were'} not accepted on this tablet, so the copy would be missing ${problems === 1 ? 'it' : 'them'}. Open the counter menu, then Settings, sort out the sync problems, and try again.`;
  }
  return null;
}

// --- The shop on the server ------------------------------------------------------------------------------------------

interface Job {
  jobId: string;
  shopId: string;
  source: string;
  status: 'uploading' | 'done';
}

async function jobs(server: MoveServer): Promise<Job[]> {
  try {
    return (await server.rpc('bo_import_status')) as Job[];
  } catch (e) {
    // A brand-new account owns no shop yet.
    if (e instanceof MoveError && e.message === 'rejected: not owner') return [];
    throw e;
  }
}

export interface Difference {
  key: string;
  tablet: number | string | null;
  server: number | string | null;
}

export type UploadResult =
  | {
      ok: true;
      shopId: string;
      summary: Summary;
      /** Copied as it is, but the owner should look. */
      warnings?: string[];
      /** The shop had already moved: this tablet joins it as an extra one. */
      replacement?: boolean;
    }
  | {
      ok: false;
      differences?: Difference[];
      problem?: string;
      /** Only a new copy into a new shop can help. */
      outdated?: boolean;
      /** Another tablet is using the moved shop, since this date. Going on needs `replace`. */
      moved?: { at: string };
      /** The photos are more than the account may move. `withoutPhotos` moves the records and keeps the photos here. */
      photos?: PhotoProblem;
    };

export async function tabletKey(deps: Deps): Promise<string> {
  return deps.db.transaction('rw', deps.db.meta, async () => {
    const had = (await deps.db.meta.get(TABLET_KEY))?.value as string | undefined;
    if (had) return had;
    const made = crypto.randomUUID();
    await deps.db.meta.put({ key: TABLET_KEY, value: made });
    return made;
  });
}

/**
 * Asks the server to note that this tablet is the one starting work in the moved shop, and which device id it takes: T1,
 * or a new one when the owner chose to add this tablet beside the one already there.
 */
export async function claimSwitch(deps: Deps, server: MoveServer, shopId: string, replace = false): Promise<string> {
  const answer = (await server.rpc('bo_import_switched', { p: { shop: shopId, key: await tabletKey(deps), replace } })) as { deviceId: string };
  return answer.deviceId;
}

export const differences = (tablet: Summary, server: Summary): Difference[] =>
  [...new Set([...Object.keys(tablet), ...Object.keys(server)])].sort()
    .filter((k) => tablet[k] !== server[k])
    .map((key) => ({ key, tablet: tablet[key] ?? null, server: server[key] ?? null }));

export interface UploadArgs {
  deps: Deps;
  db: PGlite;
  shop: SoloShop;
  server: MoveServer;
  acceptedTerms: boolean;
  /** Start again in a new shop, leaving an out-of-date copy where it is. */
  fresh?: boolean;
  onProgress?: (done: number, total: number) => void;
  /** The owner knows the photos do not fit, and wants to move without them for now. */
  withoutPhotos?: boolean;
  signal?: AbortSignal;
  /** The owner has confirmed: add this tablet to a shop that another tablet is already using. */
  replace?: boolean;
}

const mb = (n: number): string => `${Math.max(1, Math.round(n / 1_048_576))} MB`;

function stop(signal?: AbortSignal): void {
  if (signal?.aborted) throw new MoveError('Stopped. Nothing on this tablet has changed.');
}

const dataUrl = /^data:(image\/(png|jpeg|webp));base64,(.*)$/s;

function toBlob(url: string): Blob {
  const m = dataUrl.exec(url);
  if (!m) throw new MoveError('A picture on this tablet could not be read. Open the back office, set that picture again, and try again.');
  return new Blob([Uint8Array.from(atob(m[3]!), (c) => c.charCodeAt(0))], { type: m[1]! });
}

/** Pictures are kept in the tablet's data; a server keeps them as files in the shop's own folder. */
function pictures(db: PGlite, server: MoveServer, newShopId: string) {
  return async (table: string, column: string, value: string): Promise<string> => {
    const logo = table === 'settings' && column === 'receipt_logo_url';
    const url = logo ? await readFile(db, value) : value;
    if (!url) return '';
    if (!url.startsWith('data:')) return url;
    const blob = toBlob(url);
    const name = `${logo ? 'logo-' : ''}${(await sha256Hex(url)).slice(0, 40)}.${blob.type.slice('image/'.length).replace('jpeg', 'jpg')}`;
    const stored = await server.upload(`${newShopId}/${name}`, blob);
    return logo ? `${newShopId}/${name}` : stored;
  };
}

/**
 * A shop another tablet is already working in is never taken over, whatever copy this one holds: this tablet can only join it,
 * once the owner says so. Null when no copy of this shop is in use.
 */
async function joinMovedShop(a: UploadArgs, mine: Job[]): Promise<UploadResult | null> {
  const { deps, db, shop, server } = a;
  for (const j of mine.filter((x) => x.status === 'done')) {
    const there = (await server.rpc('bo_import_moved', { p: { shop: j.shopId, key: await tabletKey(deps) } })) as
      { moved: boolean; at?: string; summary?: Summary };
    if (!there.moved) continue;
    if (!a.replace) return { ok: false, moved: { at: there.at! } };
    // The extra tablet starts from the server's records. Sales it has and the server has not would never get there.
    const here = await localSummary(db, shop.shopId);
    if (Number(here['rows.sales']) > Number(there.summary?.['rows.sales'] ?? 0)) {
      return {
        ok: false,
        problem: 'This tablet has sales that are not on the server, so it cannot be added to the moved shop. Nothing was changed; the sales stay on this tablet.',
      };
    }
    await saveMove(deps, { newShopId: j.shopId });
    await server.rpc('set_active_shop', { p_shop: j.shopId });
    return { ok: true, shopId: j.shopId, summary: there.summary!, replacement: true };
  }
  return null;
}

/**
 * Said before anything is uploaded: a move too large for the server would be refused only after most of it was sent. Null when
 * there is room; `shopId` is the copy being carried on, if any.
 */
async function checkRoom(a: UploadArgs, shopId: string | undefined): Promise<UploadResult | null> {
  const { db, shop, server } = a;
  const limits = (await server.rpc('bo_import_limits')) as { maxBytes: number; leftBytes: number | null; open?: Record<string, number> };
  const records = await localRecordBytes(db, shop.shopId);
  // What the copy being carried on already holds is not sent, or counted, again.
  const left = limits.leftBytes === null ? Infinity : limits.leftBytes + Number((shopId && limits.open?.[shopId]) || 0);
  if (records > Math.min(limits.maxBytes, left)) {
    throw new MoveError(`Your shop’s records (${mb(records)}) are more than this server takes in one move. Write to the server’s owner before you move. Nothing was sent.`);
  }
  const photos = await localPhotos(db, shop.shopId);
  if (!a.withoutPhotos && (records + photos.bytes > left || photos.bytes > limits.maxBytes)) {
    return {
      ok: false,
      photos: { left: photos.ids.length, problem: `Your photos (${mb(photos.bytes)}) are more than this account may still move. Nothing was sent yet.` },
    };
  }
  return null;
}

/** Sends the pieces the server does not have yet. Returns the upload's id. */
async function sendPieces(a: UploadArgs, newShopId: string, data: ShopData): Promise<string> {
  const { shop, server, signal } = a;
  stop(signal);
  let started: { jobId: string; chunks: Array<{ table: string; seq: number; hash: string }> };
  try {
    started = (await server.rpc('bo_import_start', { p: { shop: newShopId, source: shop.shopId } })) as typeof started;
  } catch (e) {
    // One free trial per account: a further shop takes nothing until it is paid for. It is kept for the next try.
    if (!/shop_read_only/.test((e as Error).message)) throw e;
    throw new MoveError('The new shop has no free trial (one per account). Subscribe for it on the Billing page of the server, then start the move again. Nothing on this tablet has changed.');
  }
  const there = new Set(started.chunks.map((c) => `${c.table}/${c.seq}/${c.hash}`));
  for (const [i, c] of data.chunks.entries()) {
    stop(signal);
    a.onProgress?.(i, data.chunks.length);
    if (there.has(`${c.table}/${c.seq}/${c.hash}`)) continue;
    const sent = (await server.rpc('bo_import_chunk', { p: { job: started.jobId, ...c } })) as { ok: boolean; problem?: string };
    if (!sent.ok) throw new MoveError(`rejected: ${sent.problem}`);
  }
  return started.jobId;
}

/**
 * Copies the shop into a new, empty shop on the server and has the server check it. Safe to call again after any
 * interruption: pieces already there are not sent twice, and a finished copy is compared instead of repeated.
 */
export async function upload(a: UploadArgs): Promise<UploadResult> {
  const { deps, db, shop, server, signal } = a;
  const why = await notReady(deps);
  if (why) throw new MoveError(why);
  const shopName = (await db.query<{ name: string }>('select name from public.shops where id = $1', [shop.shopId])).rows[0]!.name;
  const mine = (await jobs(server)).filter((j) => j.source === shop.shopId);
  const joined = await joinMovedShop(a, mine);
  if (joined) return joined;
  const saved = await loadMove(deps);
  const current = mine.find((j) => j.shopId === saved?.newShopId);
  let newShopId = a.fresh ? undefined : (current?.shopId ?? mine.find((j) => j.status === 'uploading')?.shopId ?? mine[0]?.shopId ?? saved?.newShopId);
  if (!mine.some((j) => j.status === 'done')) {
    const tooBig = await checkRoom(a, newShopId);
    if (tooBig) return tooBig;
  }
  if (!newShopId) {
    if (!a.acceptedTerms) throw new MoveError('Tick the box to agree to the Terms of Service and Privacy Policy.');
    stop(signal);
    newShopId = (await server.rpc('create_shop_accepting', { p_name: shopName, p_terms_version: TERMS_VERSION })) as string;
  }
  await saveMove(deps, { newShopId });
  // Pictures may only be stored in the shop the account is working in.
  await server.rpc('set_active_shop', { p_shop: newShopId });
  // A copy made again takes over what is left of the earlier copy's free trial.
  await server.rpc('bo_move_claim', { p_shop: newShopId, p_source: shop.shopId });
  const expected = await localSummary(db, shop.shopId);
  const data = await readShop(db, shop.shopId, pictures(db, server, newShopId));

  const done = mine.find((j) => j.shopId === newShopId && j.status === 'done');
  const jobId = done?.jobId ?? (await sendPieces(a, newShopId, data));
  a.onProgress?.(data.chunks.length, data.chunks.length);
  stop(signal);
  await saveMove(deps, { finishing: true });
  const result = (await server.rpc('bo_import_commit', {
    p: {
      job: jobId,
      chunks: data.chunks.map(({ table, seq, hash }) => ({ table, seq, hash })),
      expected,
      fingerprint: data.fingerprint,
    },
  })) as { ok: boolean; summary?: Summary; fingerprint?: string; warnings?: string[]; differences?: Difference[]; problem?: string; table?: string };
  if (!result.ok) {
    await saveMove(deps, { finishing: false });
    return {
      ok: false,
      ...(result.differences ? { differences: result.differences } : {}),
      ...(result.problem ? { problem: result.table ? `${result.problem} (${result.table.replace(/_/g, ' ')})` : result.problem } : {}),
    };
  }
  // A copy finished earlier counts only while the tablet's shop is still exactly what was copied.
  if (result.fingerprint !== data.fingerprint) {
    await saveMove(deps, { finishing: false });
    return { ok: false, outdated: true, differences: differences(expected, result.summary ?? {}) };
  }
  return {
    ok: true, shopId: newShopId, summary: result.summary!, ...(result.warnings?.length ? { warnings: result.warnings } : {}),
  };
}

/** Throws away an unfinished upload, if the server can be reached, and forgets the move. The tablet's shop is untouched. */
export async function cancelMove(deps: Deps, server: MoveServer | null): Promise<void> {
  const state = await loadMove(deps);
  if (server && state?.newShopId) {
    try {
      const open = (await jobs(server)).find((j) => j.shopId === state.newShopId && j.status === 'uploading');
      if (open) await server.rpc('bo_import_abort', { p: { job: open.jobId } });
    } catch {
      // The server clears unfinished uploads itself after a week.
    }
  }
  await deps.db.meta.delete(MOVE_KEY);
}

// --- The switch ------------------------------------------------------------------------------------------------------

export interface TabletLogin {
  email: string;
  password: string;
}

/** Makes this tablet's own login on the new server, with the same device id, so receipt numbers carry on. */
export async function pairTablet(server: MoveServer, shopId: string, doFetch: typeof fetch = fetch, deviceId: string = SOLO_DEVICE): Promise<TabletLogin> {
  await server.rpc('set_active_shop', { p_shop: shopId });
  let code: string;
  try {
    code = await server.pairCode(shopId, deviceId);
  } catch (e) {
    if (!(e instanceof Error && /device id in use/.test(e.message))) throw e;
    // An earlier try made a login for this tablet and then stopped. It is switched off and replaced.
    await server.rpc('revoke_device', { p_device_id: deviceId });
    code = await server.pairCode(shopId, deviceId);
  }
  return redeemPairingCode(server.address.url, server.address.anonKey, code, doFetch);
}

/** For a server without the device-pair function: a login the owner made in its dashboard is added as this tablet. */
export async function addTabletLogin(server: MoveServer, shopId: string, login: TabletLogin, deviceId: string = SOLO_DEVICE): Promise<TabletLogin> {
  await server.rpc('set_active_shop', { p_shop: shopId });
  try {
    await server.rpc('bo_provision_device', { p_email: login.email, p_device_id: deviceId });
  } catch (e) {
    // Already added by an earlier try: signing in below shows whether it is this tablet's.
    if (!(e instanceof Error && /in use|already/.test(e.message))) throw e;
  }
  return login;
}

export interface SwitchArgs {
  deps: Deps;
  db: PGlite;
  shop: SoloShop;
  address: Address;
  newShopId: string;
  login: TabletLogin;
  /** From claimSwitch; T1 unless this tablet is being added beside the one already there. */
  deviceId?: string;
  /** Tests give their own. */
  client?: SupabaseClient;
  transport?: SyncTransport;
}

/**
 * Turns this tablet into the new shop's tablet T1. First the login is proven to work; then everything on the counter is
 * rewritten with the server's ids and pointed at the server in ONE transaction. Before it commits the tablet is a working
 * Solo tablet; after it, a working server tablet. Nothing queued can be sent twice: the queue is empty.
 */
export async function switchTablet(a: SwitchArgs): Promise<void> {
  const { deps, address, newShopId, deviceId = SOLO_DEVICE } = a;
  const extra = deviceId !== SOLO_DEVICE;
  const why = await notReady(deps);
  if (why) throw new MoveError(why);
  const client = a.client ?? createClient(address.url, address.anonKey);
  const transport = a.transport ?? createSupabaseTransport(client);
  const { error } = await client.auth.signInWithPassword({ email: a.login.email, password: a.login.password });
  if (error) throw new MoveError('This tablet could not sign in on the new server. Check the internet connection, then try again.');
  const boot = (await transport.rpc('sync_bootstrap', {})) as { shopId?: string; deviceId?: string; receiptMaxSeq?: number };
  if (boot.shopId !== newShopId || boot.deviceId !== deviceId) {
    await client.auth.signOut().catch(() => undefined);
    throw new MoveError(`That login is not tablet ${deviceId} of the new shop.`);
  }

  const dump = await dumpCounter(deps.db);
  const moved = decodeCounter(await remapText(newShopId, encodeCounter(dump), { [a.shop.shopId]: newShopId }));
  const meta = moved.tables.meta!;
  const drop = new Set(['pullCursor', 'outletAssignment', 'shopId', 'syncConfig', 'appMode', MOVE_KEY, MOVED_KEY, QUEUE_MOVE_KEY, 'receiptSeq']);
  // Every photo here is still to be sent, or to be confirmed as on the server.
  const photosLeft = (await localPhotos(a.db, a.shop.shopId)).ids.length;
  const receipts = dump.tables.meta!.rows.find((r) => (r as { key: string }).key === 'receiptSeq') as { value: number } | undefined;
  meta.rows = [
    ...meta.rows.filter((r) => !drop.has((r as { key: string }).key)),
    { key: 'shopId', value: newShopId },
    { key: 'syncConfig', value: { url: address.url, anonKey: address.anonKey } },
    { key: 'appMode', value: { edition: appMode().edition, run: 'server' } },
    // An extra tablet has its own numbers; T1 carries on after the last one either side knows.
    { key: 'receiptSeq', value: extra ? (boot.receiptMaxSeq ?? 0) : Math.max(Number(receipts?.value ?? 0), boot.receiptMaxSeq ?? 0) },
    { key: MOVED_KEY, value: { at: deps.now().toISOString(), url: address.url, anonKey: address.anonKey, shop: newShopId, photosLeft } },
    // Bills and photos waiting to be sent are kept apart from the counter's data: what has to move is noted with the switch.
    { key: QUEUE_MOVE_KEY, value: { from: a.shop.shopId, to: newShopId } },
  ];
  if (extra) {
    // It takes its own id, and leaves the other tablet's open shift to that tablet.
    for (const row of moved.tables.settings!.rows as Array<{ deviceId: string }>) row.deviceId = deviceId;
    moved.tables.shifts!.rows = (moved.tables.shifts!.rows as Array<{ closedAt: unknown }>).filter((s) => s.closedAt != null);
  }
  await replaceCounter(deps.db, moved);
  // If this fails or the app is closed, the next start does it.
  await finishQueueMove(deps.db).catch(() => undefined);
  // A cart left in the browser tab belongs to the old ids.
  globalThis.sessionStorage?.clear();
}

