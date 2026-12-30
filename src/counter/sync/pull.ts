import { ensureBoCollectMovements } from './boCollect';
import { isAuthRetryableFetchError, type SupabaseClient } from '@supabase/supabase-js';
import type { OutletInfo, Preorder, Settings, StockMovementRecord, VoucherRecord } from '../db/schema';
import type { Deps } from '../services/deps';
import { ValidationError } from '../services/errors';
import { storeQrState } from '../services/qrOrders';
import { storeReservations } from '../services/reservations';
import { mytDayBoundsUtc, parseInstant } from '../../domain';
import { fromServerRow, type PulledTable } from './mapping';
import { PREORDER_LOGINS } from '../services/tabletLogin';
import { applyHistoryPurge, PENDING_PURGE, retryPendingPurge } from './purge';
import { sentMemberDeltas, SENT_MEMBER, TOPUP_REASON } from '../services/members';
import { AuthSyncError, createSupabaseTransport, TransientSyncError, type SyncTransport } from './transport';

interface Change {
  seq: number;
  table: PulledTable;
  id: string;
  op: 'upsert' | 'delete';
  row: Record<string, unknown> | null;
}

interface PullPage {
  changes: Change[];
  cursor: number;
  hasMore: boolean;
  /** The outlet this tablet is assigned to (absent from an older server). */
  outlet?: OutletInfo;
  /** From cursor 0 on a tablet that has been moved: the outlet's stock from movements that are not sent as rows. */
  openingStock?: Array<{ variant_id: string; on_hand: number }>;
  /** The outlet's waiting QR orders, while the shop has QR ordering on. */
  qr?: unknown;
  /** The outlet's reservations (phone masked) and the reservation settings, when the shop uses them. */
  reservations?: unknown;
}

interface Bootstrap {
  deviceId: string;
  /** The shop the device login is bound to (the tablet works in this shop only). */
  shopId?: string | null;
  receiptMaxSeq: number;
  latestSeq: number;
  serverTime: string;
}

export interface SyncConfig {
  url: string;
  anonKey: string;
}

export const PULL_PAGE_SIZE = 500;

const CATALOG = [
  'categories', 'items', 'variants', 'promotions', 'campaigns', 'item_addons', 'vouchers', 'staff', 'shop_roles', 'payment_types',
] as const;

/** Members, their tiers and the loyalty settings: pulled like the catalog, cleared with it on a resync, never when the outbox holds a quick-added member. */
const LOYALTY = ['members', 'member_tiers', 'loyalty_settings'] as const;
/** Event edition: events and their menus. Cleared with the catalog; a queued change of an event is never overwritten. */
const EVENT_TABLES = ['events', 'event_items'] as const;
const isEventTable = (t: string): t is (typeof EVENT_TABLES)[number] => (EVENT_TABLES as readonly string[]).includes(t);

const isLoyaltyTable = (t: string): t is (typeof LOYALTY)[number] => (LOYALTY as readonly string[]).includes(t);

/** The synced server tables whose Dexie table is named differently. */
const LOCAL_NAMES: Record<string, string> = {
  item_addons: 'itemAddons', payment_types: 'paymentTypes', member_tiers: 'memberTiers', loyalty_settings: 'loyaltySettings',
  shop_roles: 'roles', event_items: 'eventItems',
};
const localTable = (serverTable: string): string => LOCAL_NAMES[serverTable] ?? serverTable;

export const NO_ACTIVE_OWNER = 'The server has no active owner — set one up on the back office first';
const PENDING = 'Sync pending changes first';
const SHOP_CHANGE_UNSENT = (n: number): string =>
  `This tablet has ${n} unsent records from another shop. Sync first (sign in as that shop's tablet) or ask the owner; nothing was changed.`;
const SHOP_CHANGE_PROBLEMS = (n: number): string =>
  `This tablet has ${n} records under Sync problems. Note them down and dismiss them there first; nothing was changed.`;
const NO_SHOP = 'The server did not say which shop this login belongs to. Update the server, or ask the owner to check the tablet login.';

/** The settings a tablet starts a shop with: only the device id survives; the shop's own row replaces the rest on the pull. */
const blankSettings = (deviceId: string): Settings => ({
  id: 'settings',
  deviceId,
  businessName: '',
  ssmNo: '',
  address: '',
  phone: '',
  footerMessage: '',
  sst: { enabled: false, rateBp: 800, sstNo: '' },
  paymentMethods: ['cash'],
  receiptWidth: 32,
  closedWeekdays: [],
  holidays: [],
});

const numberMeta = (v: unknown): number => (typeof v === 'number' ? v : 0);

/** The stored pull cursor (0 before the first pull). */
export async function pullCursor(deps: Deps): Promise<number> {
  return numberMeta((await deps.db.meta.get('pullCursor'))?.value);
}

/** The stored server config, or null when the device has never been bound. */
export async function syncConfig(deps: Deps): Promise<SyncConfig | null> {
  const v = (await deps.db.meta.get('syncConfig'))?.value as SyncConfig | undefined;
  return v && typeof v.url === 'string' && typeof v.anonKey === 'string' ? v : null;
}

/** The stored cursor moved while a page was in flight (a resync or another pull): start over. */
class CursorMoved extends Error {}

/** The variant ids a queued stock action carries an unsynced cost for. */
async function pendingCostVariants(deps: Deps): Promise<Set<string>> {
  const rows = await deps.db.outbox.where('kind').equals('stock').toArray();
  const ids = new Set<string>();
  for (const r of rows) if (r.payload.kind === 'stock') for (const m of r.payload.movements) ids.add(m.variantId);
  return ids;
}

/** The item ids and default-variant ids whose rename is queued and not pushed yet. */
async function pendingRenames(deps: Deps): Promise<{ items: Set<string>; variants: Set<string> }> {
  const rows = await deps.db.outbox.where('kind').equals('item_rename').toArray();
  const items = new Set<string>();
  const variants = new Set<string>();
  for (const r of rows) {
    if (r.payload.kind !== 'item_rename') continue;
    items.add(r.payload.itemId);
    if (r.payload.variantId !== null) variants.add(r.payload.variantId);
  }
  return { items, variants };
}

/** JSON with object keys sorted, so two records compare by content alone. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/**
 * The latest history-purge cutoff (epoch ms) that applies to this tablet, from a purge waiting in
 * meta or one in these changes; null when there is none.
 */
async function pendingPurgeCutoff(deps: Deps, changes: Change[]): Promise<number | null> {
  const dates: string[] = [];
  const stored = (await deps.db.meta.get(PENDING_PURGE))?.value;
  if (typeof stored === 'string') dates.push(stored);
  for (const c of changes) {
    if (c.table === 'history_purges' && c.op === 'upsert' && typeof c.row?.before_date === 'string') dates.push(c.row.before_date);
  }
  const ms = dates.map((d) => parseInstant(mytDayBoundsUtc(d).startUtc)).filter((n) => !Number.isNaN(n));
  return ms.length > 0 ? Math.max(...ms) : null;
}

/** What a bind stores, in the same transaction as its pull. */
interface Binding {
  deviceId: string;
  shopId?: string;
  receiptMaxSeq: number;
  /** The server's address; none in Solo mode. */
  config?: SyncConfig;
}

/** The meta key holding the id of the outlet assignment the local stock and pre-orders belong to. */
export const OUTLET_ASSIGNMENT = 'outletAssignment';

interface Commit {
  changes: Change[];
  /** The tablet's outlet, from the same page. */
  outlet?: OutletInfo;
  /** With a pull from cursor 0 after a move. */
  openingStock?: PullPage['openingStock'];
  /** The cursor to store; left as it is when undefined. */
  cursor?: number;
  /** These changes reach the end of the server's log. */
  done?: boolean;
  /** Apply only while the stored cursor is still this; otherwise CursorMoved. */
  after?: number;
  /** A full resync: refused while the outbox has rows; the catalog and staff are cleared first. */
  resync?: boolean;
  binding?: Binding;
}

/** True when this page's outlet assignment is not the one the local stock and pre-orders were built for, so they must be rebuilt. */
async function needsOutletRefresh(deps: Deps, outlet: OutletInfo | undefined): Promise<boolean> {
  if (!outlet) return false;
  const stored = (await deps.db.meta.get(OUTLET_ASSIGNMENT))?.value;
  if (stored === outlet.assignmentId) return false;
  // A tablet that has never recorded an assignment is only stale if the server says it has been moved.
  return typeof stored === 'string' || outlet.moved === true;
}

/**
 * Records the tablet's outlet (shown in settings, printed on receipts). After a move to another outlet, the local stock and
 * pre-orders were the old outlet's: they are cleared and the new outlet's opening balance put in their place, in the
 * caller's transaction. The caller only gets here from cursor 0 in that case (see pullChanges), so the owner's adjustments
 * of the new outlet arrive as rows afterwards.
 */
async function applyOutlet(deps: Deps, outlet: OutletInfo, opening: PullPage['openingStock']): Promise<void> {
  const { db } = deps;
  if (await needsOutletRefresh(deps, outlet)) {
    await db.stockMovements.clear();
    await db.preorders.clear();
    const at = deps.now().toISOString();
    for (const o of opening ?? []) {
      if (o.on_hand === 0) continue;
      await db.stockMovements.put({
        id: `outlet-open:${outlet.assignmentId}:${o.variant_id}`,
        variantId: o.variant_id,
        type: 'adjustment',
        qty: o.on_hand,
        unitCostSen: null,
        createdAt: at,
        staffId: '',
        refId: null,
        supplierName: null,
        reason: 'Opening stock at this outlet',
      });
    }
  }
  await db.meta.put({ key: OUTLET_ASSIGNMENT, value: outlet.assignmentId });
  const s = await db.settings.get('settings');
  if (s) await db.settings.put({ ...s, outlet });
}

/** A member erased in the back office: this tablet's own copies of the name go too (old receipts and drawer records). */
async function forgetName(deps: Deps, memberId: string): Promise<void> {
  const { db } = deps;
  await db.sales
    .filter((s) => s.memberId === memberId && !!s.loyaltyReceipt)
    .modify((s) => {
      s.loyaltyReceipt!.memberName = 'Deleted member';
    });
  const cash = new Set((await db.memberTopups.where('memberId').equals(memberId).toArray()).map((t) => `${t.requestId}:cash`));
  await db.cashMovements.filter((m) => cash.has(m.requestId ?? '')).modify({ reason: TOPUP_REASON });
}

/**
 * Applies pulled changes (and, for a resync or bind, everything that goes with them) in ONE
 * transaction, so a failure or a closed app leaves the tablet exactly as it was.
 */
function commitChanges(deps: Deps, commit: Commit): Promise<void> {
  const { db } = deps;
  const tables = [
    db.categories, db.items, db.variants, db.promotions, db.campaigns, db.itemAddons, db.vouchers, db.staff, db.roles, db.paymentTypes,
    db.settings, db.preorders, db.stockMovements, db.outbox, db.syncConflicts, db.meta,
    db.sales, db.saleLines, db.refunds, db.cashMovements, db.shifts, db.syncProblems,
    db.members, db.memberTiers, db.loyaltySettings, db.memberTopups, db.floorAreas, db.floorTables, db.openOrders, db.reservations, db.depositMoves,
    db.events, db.eventItems,
  ];
  return db.transaction('rw', tables, async () => {
    if (commit.after !== undefined && (await pullCursor(deps)) !== commit.after) throw new CursorMoved();
    // A bind to another shop: everything of the old shop goes in this same transaction (all or nothing), and it is
    // refused while the outbox still holds the old shop's unsent actions, so no sale is ever lost or sent to the wrong shop.
    const storedShop = (await db.meta.get('shopId'))?.value;
    const shopChanged =
      commit.binding?.shopId !== undefined && typeof storedShop === 'string' && storedShop !== commit.binding.shopId;
    if (shopChanged) {
      const unsent = await db.outbox.count();
      if (unsent > 0) throw new ValidationError(SHOP_CHANGE_UNSENT(unsent));
      // A refused sale may be the only copy of money taken: it is not thrown away with the old shop.
      const refused = await db.syncProblems.count();
      if (refused > 0) throw new ValidationError(SHOP_CHANGE_PROBLEMS(refused));
      for (const t of [
        db.categories, db.items, db.variants, db.promotions, db.campaigns, db.itemAddons, db.vouchers, db.staff, db.roles, db.paymentTypes,
        db.preorders, db.stockMovements, db.syncProblems, db.syncConflicts,
        db.sales, db.saleLines, db.refunds, db.cashMovements, db.shifts,
        db.members, db.memberTiers, db.loyaltySettings, db.memberTopups, db.floorAreas, db.floorTables, db.openOrders, db.reservations, db.depositMoves, db.events, db.eventItems,
      ]) {
        await t.clear();
      }
      const keep = new Set(['syncConfig']);
      for (const m of await db.meta.toArray()) if (!keep.has(m.key)) await db.meta.delete(m.key);
      const old = await db.settings.get('settings');
      await db.settings.put(blankSettings(old?.deviceId ?? commit.binding!.deviceId));
    }
    if (commit.resync) {
      // Checked inside the transaction, so no action slips in between.
      if ((await db.outbox.count()) > 0) throw new ValidationError(PENDING);
      for (const t of CATALOG) await db.table(localTable(t)).clear();
      for (const t of LOYALTY) await db.table(localTable(t)).clear();
      for (const t of EVENT_TABLES) await db.table(localTable(t)).clear();
    }
    if (commit.binding) {
      const { deviceId, receiptMaxSeq, config, shopId } = commit.binding;
      const s = await db.settings.get('settings');
      if (!s) throw new Error('Settings are missing');
      await db.settings.put({ ...s, deviceId });
      // The receipt sequence never goes below the server's, so no receipt number is reused.
      const seq = numberMeta((await db.meta.get('receiptSeq'))?.value);
      await db.meta.put({ key: 'receiptSeq', value: Math.max(seq, receiptMaxSeq) });
      if (config) await db.meta.put({ key: 'syncConfig', value: config });
      if (shopId) await db.meta.put({ key: 'shopId', value: shopId });
    }
    if (commit.outlet) await applyOutlet(deps, commit.outlet, commit.openingStock);
    const at = deps.now().toISOString();
    const purgeCutoff = await pendingPurgeCutoff(deps, commit.changes);
    // A category order saved here and not yet pushed: the server still has the old one, and a pull
    // must not put it back. The pushed order comes back through the change log afterwards.
    const orderPending =
      commit.changes.some((c) => c.table === 'categories') && (await db.outbox.where('kind').equals('category_order').count()) > 0;
    // A rename saved here and not yet pushed: the server still has the old name, and a pull must not put it back.
    const renames = commit.changes.some((c) => c.table === 'items' || c.table === 'variants')
      ? await pendingRenames(deps)
      : { items: new Set<string>(), variants: new Set<string>() };
    const costPending = commit.changes.some((c) => c.table === 'variants') ? await pendingCostVariants(deps) : new Set();
    const logins: Record<string, string> = {};
    for (const c of commit.changes) {
      if (c.table === 'settings') {
        // Back office wins, but the device id is the tablet's own. A settings row is never deleted.
        if (c.op !== 'upsert' || !c.row) continue;
        const local = await db.settings.get('settings');
        const server = fromServerRow('settings', c.row) as Omit<Settings, 'deviceId'>;
        await db.settings.put({ ...local, ...server, id: 'settings', deviceId: local?.deviceId ?? '' } as Settings);
        continue;
      }
      if (c.table === 'preorders') {
        if (c.op === 'upsert' && typeof c.row?.device_id === 'string') logins[c.id] = c.row.device_id;
        const local = await db.preorders.get(c.id);
        // Queued work on this order: its own actions, and a Collect & pay sale (which settles the
        // order on the server and has no pre-order action of its own).
        const pending = await db.outbox
          .filter(
            (r) =>
              (r.kind === 'preorder' && r.recordId === c.id) ||
              (r.payload.kind === 'sale' && r.payload.sale.preorderId === c.id),
          )
          .count();
        if (c.op === 'delete') {
          if (pending === 0) await db.preorders.delete(c.id);
          continue;
        }
        const server = fromServerRow('preorders', c.row!) as Preorder;
        if (!local || pending === 0 || server.version > local.version) {
          await db.preorders.put(server);
          await ensureBoCollectMovements(db, server);
        } else if (server.version === local.version && stableJson(server) !== stableJson(local)) {
          // The same version, changed on both sides: keep the tablet's until its push resolves,
          // and tell the owner. An older server row is just the tablet being ahead: nothing to say.
          await db.syncConflicts.add({ kind: 'pull_preorder', recordId: c.id, local, server, at });
        }
        continue;
      }
      if (c.table === 'stock_movements') {
        // The owner's adjustments. Not in CATALOG, so a resync never clears the local ledger;
        // put and delete are by id, so applying a change again is harmless.
        if (c.op === 'delete') {
          // A purge that is deferred (or arrives in this very page) deletes every movement before
          // its cutoff itself, and holds back the carry-forward rows meanwhile. Deleting an old
          // adjustment now would take its units off on-hand with nothing yet put in their place.
          const local = purgeCutoff === null ? undefined : await db.stockMovements.get(c.id);
          if (local && purgeCutoff !== null && parseInstant(local.createdAt) < purgeCutoff) continue;
          await db.stockMovements.delete(c.id);
        } else await db.stockMovements.put(fromServerRow('stock_movements', c.row!) as StockMovementRecord);
        continue;
      }
      if (c.table === 'history_purges') {
        // The owner deleted history: apply the same rules here (or keep the date until the outbox
        // is empty). A delete of the record changes nothing.
        const date = c.op === 'upsert' ? c.row?.before_date : undefined;
        if (typeof date === 'string') await applyHistoryPurge(deps, date);
        continue;
      }
      if (isLoyaltyTable(c.table)) {
        const lt = db.table(localTable(c.table));
        if (c.op === 'delete') {
          await lt.delete(c.id);
          continue;
        }
        const row = fromServerRow(c.table, c.row!) as { id: string };
        // A member quick-added here under another id for the same number is merged by the server when its create action
        // syncs (sync_push_member answers with the existing member and the tablet remaps), not guessed from a hash here.
        await lt.put(row);
        if (c.table === 'members' && c.row!.name === 'Deleted member' && c.row!.active === false) await forgetName(deps, c.id);
        continue;
      }
      if (isEventTable(c.table)) {
        // A change skipped here never comes again (the cursor moves on), so only what a queued step is about to overwrite on the
        // server is skipped: a count never changes the event itself, and only the items it names.
        const [eventId, variantId] = c.id.split(':');
        const queued = await db.outbox.where('kind').equals('event').filter((r) => r.recordId === eventId).toArray();
        const ahead = queued.some((r) => {
          if (r.payload.kind !== 'event') return false;
          if (c.table === 'events') return r.payload.op !== 'count' && c.row?.status !== 'ended';
          return r.payload.op === 'start' || r.payload.counts.some((x) => x.variantId === variantId);
        });
        if (ahead) continue;
        if (c.op === 'delete') await db.table(localTable(c.table)).delete(c.id);
        else await db.table(localTable(c.table)).put(fromServerRow(c.table, c.row!));
        continue;
      }
      if (!(CATALOG as readonly string[]).includes(c.table)) continue;
      const table = db.table(localTable(c.table));
      if (c.op === 'delete') {
        await table.delete(c.id);
        continue;
      }
      const record = fromServerRow(c.table, c.row!) as { id: string };
      if (c.table === 'vouchers') {
        // The code index is unique: a local voucher with this code under another id gives way.
        const code = (record as VoucherRecord).code;
        await db.vouchers
          .where('code')
          .equals(code)
          .filter((v) => v.id !== record.id)
          .delete();
      }
      if (c.table === 'categories' && orderPending) {
        const local = await db.categories.get(record.id);
        if (local) (record as unknown as { sortOrder: number }).sortOrder = local.sortOrder;
      }
      if ((c.table === 'items' && renames.items.has(record.id)) || (c.table === 'variants' && renames.variants.has(record.id))) {
        const local = await db.table(localTable(c.table)).get(record.id);
        if (local) (record as unknown as { name: string }).name = (local as { name: string }).name;
      }
      if (c.table === 'variants' && costPending.has(record.id)) {
        // A queued stock action carries a newer local cost than the server has seen yet.
        const local = await db.variants.get(record.id);
        if (local) (record as unknown as { costSen: number }).costSen = local.costSen;
      }
      // Vouchers: the server's used_count already counts every pushed sale, so it is the new base;
      // only unpushed sales are still voucherProvisional and add to it (loadPricingContext).
      await table.put(record);
    }
    if (Object.keys(logins).length > 0) {
      const known = (await db.meta.get(PREORDER_LOGINS))?.value as Record<string, string> | undefined;
      await db.meta.put({ key: PREORDER_LOGINS, value: { ...known, ...logins } });
    }
    if (commit.cursor !== undefined) await db.meta.put({ key: 'pullCursor', value: commit.cursor });
    // Actions sent before this pull are in the balances it brought (push and pull never run together).
    const sent = await sentMemberDeltas(deps);
    if (sent.length > 0) {
      const brought = new Set(commit.changes.filter((c) => c.table === 'members').map((c) => c.id));
      const left = commit.done ? [] : sent.filter((d) => !brought.has(d.memberId));
      await db.meta.put({ key: SENT_MEMBER, value: left });
    }
  });
}

/**
 * Pulls back-office changes after the stored cursor until the server has no more, applying each
 * page (and its new cursor) in one transaction.
 */
export async function pullChanges(deps: Deps, transport: SyncTransport): Promise<{ applied: number; cursor: number }> {
  let cursor = await pullCursor(deps);
  let applied = 0;
  for (let restarts = 0; ; ) {
    const page = (await transport.rpc('sync_pull', { p_after: cursor, p_limit: PULL_PAGE_SIZE })) as PullPage;
    if (page.hasMore && page.cursor <= cursor) throw new Error('sync_pull: cursor did not advance');
    // The tablet was moved to another outlet: its stock and pre-orders are rebuilt from the start of the log, which is
    // the only pull that carries the new outlet's opening balance. Nothing of this page is applied.
    if (cursor !== 0 && (await needsOutletRefresh(deps, page.outlet))) {
      if (++restarts > 5) throw new Error('sync_pull: cursor keeps moving');
      await deps.db.meta.put({ key: 'pullCursor', value: 0 });
      cursor = 0;
      continue;
    }
    try {
      await commitChanges(deps, {
        changes: page.changes,
        cursor: page.cursor,
        after: cursor,
        done: !page.hasMore,
        ...(page.outlet ? { outlet: page.outlet } : {}),
        ...(page.openingStock ? { openingStock: page.openingStock } : {}),
      });
    } catch (e) {
      if (!(e instanceof CursorMoved)) throw e;
      if (++restarts > 5) throw new Error('sync_pull: cursor keeps moving');
      cursor = await pullCursor(deps);
      continue;
    }
    await storeQrState(deps, page.qr);
    await storeReservations(deps, page.reservations);
    applied += page.changes.length;
    cursor = page.cursor;
    if (!page.hasMore) {
      // A purge that waited for an empty outbox runs now that this pull is done.
      await retryPendingPurge(deps);
      return { applied, cursor };
    }
  }
}

async function requireEmptyOutbox(deps: Deps): Promise<void> {
  if ((await deps.db.outbox.count()) > 0) throw new ValidationError(PENDING);
}

/** Every page from cursor 0, held in memory. Nothing local is touched. */
async function fetchEverything(
  transport: SyncTransport,
): Promise<{ changes: Change[]; cursor: number; outlet?: OutletInfo; openingStock?: PullPage['openingStock'] }> {
  const changes: Change[] = [];
  let cursor = 0;
  let openingStock: PullPage['openingStock'];
  for (;;) {
    const page = (await transport.rpc('sync_pull', { p_after: cursor, p_limit: PULL_PAGE_SIZE })) as PullPage;
    if (page.hasMore && page.cursor <= cursor) throw new Error('sync_pull: cursor did not advance');
    changes.push(...page.changes);
    if (page.openingStock) openingStock = page.openingStock;
    cursor = page.cursor;
    if (!page.hasMore) return { changes, cursor, ...(page.outlet ? { outlet: page.outlet } : {}), ...(openingStock ? { openingStock } : {}) };
  }
}

/** True when, after all the changes, some staff row is an active owner. */
function hasActiveOwner(changes: Change[]): boolean {
  const staff = new Map<string, Record<string, unknown> | null>();
  for (const c of changes) if (c.table === 'staff') staff.set(c.id, c.op === 'upsert' ? c.row : null);
  return [...staff.values()].some((r) => r !== null && r.role === 'owner' && r.active === true);
}

/**
 * The staged full resync: every page is fetched first, then the catalog and staff are replaced,
 * the pages applied and the cursor set in one transaction (with the binding, for a bind). A
 * failed page, or a server with no active owner (nobody could approve anything), changes nothing.
 */
async function stagedResync(deps: Deps, transport: SyncTransport, binding?: Binding): Promise<void> {
  for (let restarts = 0; ; ) {
    const after = await pullCursor(deps);
    const { changes, cursor, outlet, openingStock } = await fetchEverything(transport);
    if (!hasActiveOwner(changes)) throw new ValidationError(NO_ACTIVE_OWNER);
    try {
      await commitChanges(deps, {
        changes, cursor, after, resync: true, binding, done: true,
        ...(outlet ? { outlet } : {}),
        ...(openingStock ? { openingStock } : {}),
      });
      return;
    } catch (e) {
      // Another pull moved the cursor while the pages were in flight: fetch them again.
      if (!(e instanceof CursorMoved)) throw e;
      if (++restarts > 5) throw new Error('sync_pull: cursor keeps moving');
    }
  }
}

/**
 * Replaces the local catalog and staff with the server's. Refused while the outbox has rows. The
 * old catalog stays in use until the whole new one has arrived.
 */
export async function fullResync(deps: Deps, transport: SyncTransport): Promise<void> {
  await requireEmptyOutbox(deps);
  await stagedResync(deps, transport);
}

export interface BindCredentials {
  url: string;
  anonKey: string;
  email: string;
  password: string;
}

/**
 * Signs the device account in and takes the server's device id. The server config is stored, the
 * password never is (supabase-js keeps the session). The receipt sequence never goes below the
 * server's, so no receipt number is reused. Then the catalog is pulled: a full resync, or an
 * incremental pull while actions are still queued (a full resync is refused then).
 *
 * The device id, receipt sequence, config and cursor are stored only together with a pull that
 * succeeded: a failed bind leaves the tablet bound as it was.
 */
export async function bindDevice(
  deps: Deps,
  client: SupabaseClient,
  creds: BindCredentials,
  transport: SyncTransport = createSupabaseTransport(client),
): Promise<{ deviceId: string; shopId: string; shopChanged: boolean; kitchen?: true }> {
  const { db } = deps;
  const stored = await syncConfig(deps);
  const otherServer = stored !== null && (stored.url !== creds.url || stored.anonKey !== creds.anonKey);
  // Another server's cursor and catalog mean nothing here: rebinding starts clean, so the queue must be empty.
  if (otherServer) await requireSynced(deps);
  const { error } = await client.auth.signInWithPassword({ email: creds.email, password: creds.password });
  if (error) {
    // A sign-in that failed for want of network is not a wrong password.
    if (isAuthRetryableFetchError(error)) throw new TransientSyncError(error.message);
    throw new ValidationError('Sign-in failed — check the email and password');
  }
  try {
    let boot: Bootstrap;
    try {
      boot = (await transport.rpc('sync_bootstrap', {})) as Bootstrap;
    } catch (e) {
      if (!(e instanceof AuthSyncError && e.kind === 'not_provisioned') || !(await isKitchenLogin(transport))) throw e;
      // A kitchen display: it holds no catalog and syncs nothing, so whatever this tablet still has to send goes first.
      await requireSynced(deps);
      await requireClosedShift(deps, (await db.settings.get('settings'))?.deviceId ?? '');
      await db.meta.bulkPut([
        { key: 'syncConfig', value: { url: creds.url, anonKey: creds.anonKey } },
        { key: 'kitchenMode', value: true },
      ]);
      await db.meta.delete('pullCursor');
      return { deviceId: '', shopId: '', shopChanged: false, kitchen: true };
    }

    const local = await db.settings.get('settings');
    if (!local) throw new Error('Settings are missing');
    const old = local.deviceId;
    if (old !== boot.deviceId && (await db.sales.count()) > 0 && (await db.outbox.count()) > 0) {
      // The queued actions belong to the old device: don't leave them to go out as the new one.
      throw new ValidationError(`Unsynced sales from device ${old}; export a backup first`);
    }
    // The device login's shop decides what this tablet shows and sells. A login of another shop is a
    // different tablet: same rules as another device id (nothing queued, then a clean resync).
    const storedShop = (await db.meta.get('shopId'))?.value;
    // No shop id, no bind: without it there is no way to tell one shop's tablet data from another's.
    const bootShop = typeof boot.shopId === 'string' && boot.shopId !== '' ? boot.shopId : null;
    if (bootShop === null) throw new ValidationError(NO_SHOP);
    const otherShop = typeof storedShop === 'string' && storedShop !== bootShop;
    const otherDevice = old !== boot.deviceId || otherShop;
    const queued = otherDevice ? await db.outbox.count() : 0;
    if (queued > 0) {
      // The tablet is not bound to this account, so it can't send them: say what can be done.
      if (otherShop) throw new ValidationError(SHOP_CHANGE_UNSENT(queued));
      throw new ValidationError(
        `This tablet has ${queued} unsent records from device ${old}; the account is ${boot.deviceId}. ` +
          `Export a backup, then reset the tablet, or sign in as ${old}.`,
      );
    }
    // The server takes a shift only from the login that opened it: one left open would never close under another.
    if (old && old !== boot.deviceId && !otherShop) await requireClosedShift(deps, old);
    const binding: Binding = {
      deviceId: boot.deviceId,
      shopId: bootShop,
      receiptMaxSeq: boot.receiptMaxSeq,
      config: { url: creds.url, anonKey: creds.anonKey },
    };

    // A new server or device always gets a full resync (its outbox is empty, checked above). The
    // same binding again does one too, unless actions are queued: then an incremental pull.
    if (otherServer || otherDevice || (await db.outbox.count()) === 0) {
      await stagedResync(deps, transport, binding);
    } else {
      await pullChanges(deps, transport);
      await commitChanges(deps, { changes: [], binding });
    }
    await db.meta.delete('kitchenMode');
    return { deviceId: boot.deviceId, shopId: bootShop, shopChanged: otherShop };
  } catch (e) {
    // A client made for this bind holds the only session on that server: end it. The client of
    // the current binding is shared with the running sync and keeps its session.
    if (stored === null || otherServer || e instanceof ValidationError) {
      await client.auth.signOut().catch(() => undefined);
    }
    throw e;
  }
}

/** A tablet with a shift open does not change its login. */
async function requireClosedShift(deps: Deps, login: string): Promise<void> {
  if ((await deps.db.shifts.filter((s) => s.closedAt === null).count()) === 0) return;
  throw new ValidationError(
    `Close the shift first. This tablet has a shift open under login ${login || 'it has now'}; ` +
      'if it now says it is signed out, sign it in with that login again, close the shift, sync, then move.',
  );
}

const isKitchenLogin = (transport: SyncTransport): Promise<boolean> =>
  transport.rpc('kitchen_state', {}).then(
    () => true,
    () => false,
  );

/**
 * Solo mode: the first fill of the tablet from the server on this device. No sign-in, and no server address is stored. A tablet
 * that already has its device id is left to the ordinary sync.
 */
export async function bindLocal(deps: Deps, transport: SyncTransport): Promise<void> {
  const settings = await deps.db.settings.get('settings');
  if (settings?.deviceId && (await deps.db.staff.count()) > 0) return;
  // Unsent records cannot be replaced by a fill; the scheduler sends them first.
  if ((await deps.db.outbox.count()) > 0) return;
  const boot = (await transport.rpc('sync_bootstrap', {})) as Bootstrap;
  if (!boot.shopId) throw new ValidationError(NO_SHOP);
  await stagedResync(deps, transport, { deviceId: boot.deviceId, shopId: boot.shopId, receiptMaxSeq: boot.receiptMaxSeq });
}

/** Signs the device out. Refused while actions are queued; local sales history stays. */
export async function signOutDevice(
  deps: Deps,
  client: SupabaseClient,
  scheduler?: { stop(): void },
): Promise<void> {
  await requireSynced(deps);
  await client.auth.signOut();
  await deps.db.meta.bulkDelete(['syncConfig', 'pullCursor', 'kitchenMode']);
  scheduler?.stop();
}

export const unsyncedMessage = (n: number): string => `${n} records not synced — sync or export a backup first`;

async function requireSynced(deps: Deps): Promise<void> {
  const n = await deps.db.outbox.count();
  if (n > 0) throw new ValidationError(unsyncedMessage(n));
}
