import type { OpenOrder, OrderLine } from '../../domain/openOrder';
import Dexie, { type EntityTable } from 'dexie';
import type {
  FrozenLine,
  LoyaltySettings,
  Tier,
  PaymentMethod,
  PaymentType,
  PricedCart,
  PricedLine,
  Campaign,
  ItemAddon,
  CartAddon,
  Promotion,
  Sen,
  StockMovement,
  Variant,
  Voucher,
  OrderType,
  DepositStatus,
  ReservationStatus,
} from '../../domain';
import type { BuyerDetails } from '../../domain/einvoice';
import type { EventItem, EventRecord } from '../../domain/events';
import type { PinHash } from '../../shared/pinHash';
import { LEGACY_PAYMENT_TYPES } from '../../domain/paymentTypes';
import { isLegacyCampaign, isLegacyPromotion, upgradeLegacyPromotions } from '../../domain/promotions/legacy';
import { upgradeOutboxToV3, type ActionPayload } from '../sync/actions';

export type { PinHash };
export interface Category { id: string; name: string; sortOrder: number; active: boolean }
export interface Item {
  id: string;
  name: string;
  categoryId: string;
  photoUrl: string | null;
  sortOrder: number;
  active: boolean;
  /** Info for the cashier, at most 500 characters. Absent/null = none. */
  ingredients?: string | null;
  /** true (or absent) = follows the shop SST setting; false = never charge SST on this item. */
  sstApplicable?: boolean;
  /** Shown in the item sheet. Absent/null = none. */
  description?: string | null;
  /** Staff-only name, searchable at the counter, never printed. */
  internalName?: string | null;
  /** The name in a second language (e.g. Chinese), shown under the name when the shop turns it on. */
  nameAlt?: string | null;
  /** Smallest and largest quantity of this item on one bill (grams for a weighed item). Absent/null = no limit. */
  minQty?: number | null;
  maxQty?: number | null;
}
export interface VoucherRecord extends Voucher { id: string }
export interface Staff {
  id: string;
  name: string;
  role: 'owner' | 'staff';
  pin: PinHash;
  active: boolean;
  /** The staff member's role (what they may do). Absent or null: the Cashier defaults. An owner can do everything. */
  roleId?: string | null;
}
/** A shop role, pulled from the server: a name, a permission set and the largest manual discount it may give or approve. */
export interface RoleRecord {
  id: string;
  name: string;
  permissions: string[];
  maxDiscountPct: number;
  preset?: 'cashier' | 'supervisor' | 'manager' | null;
}
/** Something that happened only on the tablet, sent to the server's audit log. */
export interface AuditEvent {
  id: string;
  kind: 'drawer_open' | 'line_void' | 'receipt_reprint';
  staffId: string;
  approvedBy?: string | null;
  at: string;
  detail: Record<string, unknown>;
}
/** The outlet this tablet is assigned to, as the last pull told it (its address and phone already fall back to the shop's). */
export interface OutletInfo {
  id: string;
  code: string;
  name: string;
  address: string;
  phone: string;
  /** The id of the server's assignment of this device to the outlet: another one means the tablet was moved. */
  assignmentId: string;
  /** The device has been assigned more than once. */
  moved?: boolean;
  /** The shop has more than one active outlet (a single-outlet shop prints and shows nothing extra). */
  multi?: boolean;
  /** Other tablets that use this tablet's cash drawer (absent: the drawer is its own). */
  drawerSharedWith?: string[];
  /** The one of them with a shift open when the tablet last synced: no shift can open here until it closes. */
  drawerOpenOn?: string;
}
export interface Settings {
  id: 'settings';
  /** Server mode: the shop's edition (full or event), set in the back office. Device mode keeps it in the stored mode. */
  edition?: 'full' | 'event';
  /** Set by the pull; absent on a tablet that has not pulled since outlets arrived. */
  outlet?: OutletInfo;
  deviceId: string;
  businessName: string;
  ssmNo: string;
  address: string;
  phone: string;
  footerMessage: string;
  sst: { enabled: boolean; rateBp: number; sstNo: string };
  paymentMethods: PaymentMethod[];
  receiptWidth: 32 | 48;
  /** Weekdays the shop is always closed, 0 = Sunday ... 6 = Saturday (MYT). */
  closedWeekdays: number[];
  /** Holiday dates the shop is closed, YYYY-MM-DD (MYT). */
  holidays: string[];
  /** Show each item's second-language name under its name on the tiles and the receipt. */
  showNameAlt?: boolean;
  /** Order types and service charge; absent on a tablet that has not pulled them: takeaway only, no charge. */
  orderTypes?: OrderType[];
  serviceChargeBp?: number;
  serviceChargeOrderTypes?: OrderType[];
  sstOnServiceCharge?: boolean;
  /** The receipt logo (an image URL in the product-photos bucket), absent = none. */
  receiptLogoUrl?: string | null;
  /** Text or URL printed as a QR code at the foot of the receipt. */
  receiptQrText?: string;
}
export interface Shift {
  id: string;
  openedAt: string;
  openedBy: string;
  openingFloatSen: Sen;
  closedAt: string | null;
  closedBy: string | null;
  countedCashSen: Sen | null;
  expectedCashSen: Sen | null;
  /** The owner who last edited the shift's cash (editShiftCash); null until then. */
  editedBy: string | null;
  /**
   * 1 at open, +1 at every close or edit. The server compares it (compare-and-swap) so a stale
   * update cannot overwrite a newer one. Absent on shifts written before this was added.
   */
  version?: number;
}
export interface CashMovement {
  id: string;
  /** Idempotency key, unique. Rows written before schema version 2 have none. */
  requestId?: string;
  shiftId: string;
  kind: 'cash_in' | 'cash_out';
  sen: Sen;
  reason: string;
  staffId: string;
  createdAt: string;
}
export interface Sale {
  id: string;
  requestId: string;
  receiptNo: string;
  shiftId: string;
  staffId: string;
  createdAt: string;
  source: 'counter' | 'preorder';
  preorderId: string | null;
  /** The table order this sale paid, and which of its lines (nested keys are as the server reads them). */
  openOrderId?: string;
  openOrderItems?: Array<{ line_id: string; qty: number }>;
  /** A reservation deposit paying part of this bill: `depositSen` of it, `depositReturnedSen` given back to the customer. */
  depositId?: string;
  reservationId?: string;
  depositSen?: Sen;
  depositReturnedSen?: Sen;
  /** Absent on sales from before order types: takeaway. */
  orderType?: OrderType;
  /** The queue number printed for the customer; absent when the shop uses no order types. */
  queueNo?: string;
  paymentMethod: PaymentMethod;
  tenderedSen: Sen | null;
  changeSen: Sen | null;
  /** The buyer who wants an e-invoice. Personal data: removed from the tablet once the server has the sale. */
  buyer?: BuyerDetails;
  /** Optional note on the payment (card approval code, transaction id). Rows from before it existed lack it: read as null. */
  paymentRef?: string | null;
  /** The member on the sale; absent or null = none. Sent to the server, which writes the loyalty ledger from it. */
  memberId?: string | null;
  /** Points redeemed as a bill discount (the discount itself is summary.pointsDiscountSen). Absent = 0. */
  pointsRedeemed?: number;
  /** Points this sale earned, as the tablet worked them out (the server's own figure is the one that counts). Absent = 0. */
  pointsEarned?: number;
  /** Store credit that paid the sale (the whole total when paymentMethod is 'credit'). Absent = 0. */
  creditUsedSen?: number;
  /** What the receipt shows, kept on the tablet only: the member's name, tier and balances after the sale. */
  loyaltyReceipt?: { memberName: string; tierName: string | null; pointsBalance: number; creditBalanceSen: number; provisional?: boolean } | null;
  summary: Omit<PricedCart, 'lines' | 'errors'>;
  /** Kept in step with voucherStatus: true exactly when voucherStatus is 'provisional'. */
  voucherProvisional: boolean;
  /** 'provisional' while a voucher use awaits the server; 'none' when the sale has no voucher. Indexed. */
  voucherStatus: 'none' | 'provisional' | 'confirmed' | 'conflict';
  manualDiscountReasons: string[];
  status: 'completed' | 'voided';
}
export interface LocalFloorArea {
  id: string;
  name: string;
  sortOrder: number;
}
export interface LocalFloorTable {
  id: string;
  areaId: string;
  name: string;
  seats: number;
  posX: number;
  posY: number;
}
export interface LocalOrderLine extends OrderLine {
  itemName: string;
  variantName: string;
  openPriceSen?: number | null;
  weightG?: number | null;
  staffId: string;
  /** The kitchen station the line was sent to; null when it went to none. Absent when not known. */
  stationId?: string | null;
}
/** A table order as this tablet holds it (see services/tableOrders.ts). */
export interface LocalOrder extends OpenOrder {
  deviceId: string;
  openedBy: string;
  createdAt: string;
  lines: readonly LocalOrderLine[];
}
export interface LocalDeposit {
  id: string;
  sen: Sen;
  method: string;
  status: DepositStatus;
  receiptNo: string;
  takenAt: string;
}
/** A reservation as this tablet holds it: never the full phone number. */
export interface LocalReservation {
  id: string;
  tableId: string | null;
  name: string;
  phoneMask: string | null;
  partySize: number;
  at: string;
  note: string;
  status: ReservationStatus;
  createdAt: string;
  deposits: LocalDeposit[];
}
/** Deposit money in or out of this tablet's drawer (or terminal): what the shift's expected cash counts. */
export interface DepositMove {
  id: string;
  shiftId: string;
  kind: 'taken' | 'refunded';
  sen: Sen;
  method: string;
  createdAt: string;
}

export interface SaleLine extends PricedLine {
  id: string;
  saleId: string;
  /** Position of the line in the cart, from 0. Stored lines are returned sorted by it. */
  lineIndex: number;
  itemName: string;
  variantName: string;
  manualDiscountReason: string | null;
  /** The item's second-language name when the line was sold (a snapshot, so a reprint matches). Absent/null = none. */
  itemNameAlt?: string | null;
}
export interface RefundLine {
  saleLineId: string;
  qty: number;
  netSen: Sen;
  sstSen: Sen;
  costSen: Sen;
  restock: boolean;
}
export interface Refund {
  id: string;
  requestId: string;
  saleId: string;
  shiftId: string;
  staffId: string;
  approvedBy: string;
  reason: string;
  method: PaymentMethod;
  isVoid: boolean;
  /** The share of the sale's service charge (and its SST) given back; absent = 0. Part of the totals. */
  serviceChargeSen?: Sen;
  serviceChargeSstSen?: Sen;
  lines: RefundLine[];
  totalBeforeRoundingSen: Sen;
  roundingAdjustmentSen: Sen;
  totalSen: Sen;
  createdAt: string;
}
export interface StockMovementRecord extends StockMovement {
  /**
   * Idempotency key, unique; set only by stock-in, dispose and mark-down (a mark-down's
   * markdown_in row gets `<requestId>:in`). Sales, refunds and pre-orders leave it unset.
   */
  requestId?: string;
  staffId: string;
  refId: string | null;
  supplierName: string | null;
  reason: string | null;
}
export interface PreorderLine {
  variantId: string;
  qty: number;
  itemName: string;
  variantName: string;
  /** Cost per unit when sold. Set on pre-orders entered on the back office, whose sale is not local. */
  unitCostSen?: number;
  /** Add-ons picked for the line (name and price when ordered). Absent = none. */
  addons?: CartAddon[];
}
/** A pre-order line priced at key-in; unpaid orders only. Same order as `lines`. */
export interface FrozenOrderLine extends FrozenLine {
  lineId: string;
  variantId: string;
  qty: number;
  /** The line's add-ons; the frozen unit price already includes them. */
  addons?: CartAddon[];
  /** true when the item carries no SST (the server leaves SST off this line when it checks the amount due). */
  sstExempt?: boolean;
}
export interface Preorder {
  id: string;
  customerName: string;
  phone: string;
  pickupAt: string;
  notes: string;
  status: 'open' | 'ready' | 'collected' | 'cancelled';
  lines: PreorderLine[];
  /** The payment sale; null while the order is not paid (a paid order always has one). */
  saleId: string | null;
  /** Priced lines frozen at key-in. Set exactly while the order is unpaid (saleId null). */
  frozenLines: FrozenOrderLine[] | null;
  /** What is due at collection (frozen total, before cash rounding). Set exactly while unpaid. */
  dueSen: Sen | null;
  cancelReason: string;
  cancelledBy: string | null;
  cancelledAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  staffId: string;
}
/**
 * A member as the tablet holds it: only what the server lets a counter see (id, name, masked phone, tier, balances). Never a
 * phone hash or the shop's salt: Malaysian numbers are few enough to recover from them. Email, birthday, notes and consent live in the back office. A member quick-added here
 * also keeps its full phone until the server has it (the pulled row replaces this one and has no phone).
 */
export interface Member {
  id: string;
  name: string;
  /** 012-***-6789 */
  phoneMask: string;
  tierId: string | null;
  /** The server's balances as of the last pull (points may be negative: points owed); what is still queued is added by services/members.ts. */
  pointsBalance: number;
  creditBalanceSen: number;
  active: boolean;
  /** The full number, only on a member added at this counter while its create action is waiting to sync (removed once the server has it). */
  phone?: string;
  joinedOn?: string;
  createdAt?: string;
}
export type MemberTier = Tier;
export interface LoyaltySettingsRow extends LoyaltySettings {
  id: 'loyalty';
}
/** A store-credit top-up taken at this counter. */
export interface MemberTopup {
  id: string;
  /** Idempotency key, unique. */
  requestId: string;
  memberId: string;
  amountSen: Sen;
  /** How it was paid (cash, duitnow, ...). */
  method: PaymentMethod;
  note: string;
  /** Who took it. Absent on top-ups saved by an older version. */
  staffId?: string;
  createdAt: string;
}
export type OutboxKind =
  | 'sale' | 'refund' | 'stock' | 'shift' | 'cash' | 'preorder' | 'catalog_item' | 'category_order' | 'item_rename'
  | 'member' | 'member_topup' | 'audit' | 'order' | 'reservation' | 'event';
/** One row per business action, never collapsed. */
export interface OutboxRow {
  seq?: number;
  /** Immutable; the server's idempotency key for this action. */
  actionId: string;
  kind: OutboxKind;
  /** The root record the action is about. */
  recordId: string;
  /** Built once, inside the action's own transaction; never rebuilt. */
  payload: ActionPayload;
  createdAt: string;
}
export interface SyncProblem { id?: number; row: OutboxRow; error: string; at: string }
export interface SyncConflict {
  id?: number;
  kind: 'preorder' | 'voucher' | 'pull_preorder' | 'shift';
  recordId: string;
  local: unknown;
  server: unknown;
  at: string;
}
export interface Meta { key: string; value: unknown }

export interface PosDbOptions {
  indexedDB?: typeof indexedDB;
  IDBKeyRange?: typeof IDBKeyRange;
}

/** The version 1 stores, kept so the upgrade to version 2 can be tested. */
export const SCHEMA_V1 = {
  categories: 'id',
  items: 'id',
  variants: 'id',
  promotions: 'id',
  vouchers: 'id',
  staff: 'id',
  settings: 'id',
  shifts: 'id, openedAt, closedAt',
  cashMovements: 'id, shiftId',
  sales: 'id, &requestId, shiftId, createdAt, preorderId',
  saleLines: 'id, saleId',
  refunds: 'id, &requestId, saleId, shiftId',
  stockMovements: 'id, variantId, createdAt',
  preorders: 'id, pickupAt, status',
  outbox: '++seq, table',
  meta: 'key',
} as const;

/** The full version 2 stores, kept so the upgrade to version 3 can be tested. */
export const SCHEMA_V2 = {
  ...SCHEMA_V1,
  cashMovements: 'id, shiftId, &requestId',
  stockMovements: 'id, variantId, createdAt, &requestId',
} as const;

/** The full version 3 stores, kept so the upgrade to version 4 can be tested. */
export const SCHEMA_V3 = {
  ...SCHEMA_V2,
  vouchers: 'id, &code',
  outbox: '++seq, &actionId, kind',
  sales: 'id, &requestId, shiftId, createdAt, preorderId, voucherStatus',
  preorders: 'id, pickupAt, status, updatedAt',
  syncProblems: '++id, at',
  syncConflicts: '++id, at',
} as const;

export class PosDb extends Dexie {
  categories!: EntityTable<Category, 'id'>;
  items!: EntityTable<Item, 'id'>;
  variants!: EntityTable<Variant, 'id'>;
  promotions!: EntityTable<Promotion, 'id'>;
  campaigns!: EntityTable<Campaign, 'id'>;
  itemAddons!: EntityTable<ItemAddon, 'id'>;
  paymentTypes!: EntityTable<PaymentType, 'id'>;
  vouchers!: EntityTable<VoucherRecord, 'id'>;
  staff!: EntityTable<Staff, 'id'>;
  roles!: EntityTable<RoleRecord, 'id'>;
  settings!: EntityTable<Settings, 'id'>;
  shifts!: EntityTable<Shift, 'id'>;
  cashMovements!: EntityTable<CashMovement, 'id'>;
  sales!: EntityTable<Sale, 'id'>;
  saleLines!: EntityTable<SaleLine, 'id'>;
  refunds!: EntityTable<Refund, 'id'>;
  stockMovements!: EntityTable<StockMovementRecord, 'id'>;
  preorders!: EntityTable<Preorder, 'id'>;
  outbox!: EntityTable<OutboxRow, 'seq'>;
  meta!: EntityTable<Meta, 'key'>;
  floorAreas!: EntityTable<LocalFloorArea, 'id'>;
  floorTables!: EntityTable<LocalFloorTable, 'id'>;
  reservations!: EntityTable<LocalReservation, 'id'>;
  depositMoves!: EntityTable<DepositMove, 'id'>;
  openOrders!: EntityTable<LocalOrder, 'id'>;
  syncProblems!: EntityTable<SyncProblem, 'id'>;
  syncConflicts!: EntityTable<SyncConflict, 'id'>;
  members!: EntityTable<Member, 'id'>;
  memberTiers!: EntityTable<MemberTier, 'id'>;
  loyaltySettings!: EntityTable<LoyaltySettingsRow, 'id'>;
  memberTopups!: EntityTable<MemberTopup, 'id'>;
  events!: EntityTable<EventRecord, 'id'>;
  eventItems!: EntityTable<EventItem, 'id'>;

  /**
   * On-device shops: a write is answered only once it is on disk, as the on-device server's are, so a power cut cannot keep
   * one and lose the other. Call before the writes it should cover.
   */
  strictDurability(): void {
    (this as unknown as { _options: { chromeTransactionDurability: string } })._options.chromeTransactionDurability = 'strict';
  }

  constructor(name = 'tenzpos', opts?: PosDbOptions) {
    super(name, opts);
    this.version(1).stores(SCHEMA_V1);
    // Version 2: unique requestId on stock and cash movements. Existing rows have no requestId,
    // and IndexedDB leaves a row without the key out of the index, so no backfill is needed.
    this.version(2)
      .stores({
        cashMovements: 'id, shiftId, &requestId',
        stockMovements: 'id, variantId, createdAt, &requestId',
      })
      .upgrade(() => {
        // No rows to rewrite: legacy movements simply keep no requestId.
      });
    // Version 3: an action-level outbox, sale voucher status, shift editedBy, a unique
    // voucher code, pre-orders by updatedAt, and the sync problem and conflict lists.
    this.version(3)
      .stores({
        vouchers: 'id, &code',
        outbox: '++seq, &actionId, kind',
        sales: 'id, &requestId, shiftId, createdAt, preorderId, voucherStatus',
        preorders: 'id, pickupAt, status, updatedAt',
        syncProblems: '++id, at',
        syncConflicts: '++id, at',
      })
      .upgrade(async (tx) => {
        await tx.table('sales').toCollection().modify((s: Sale) => {
          const hasVoucher = s.summary.voucherCode !== null;
          s.voucherStatus = !hasVoucher ? 'none' : s.voucherProvisional ? 'provisional' : 'confirmed';
          s.voucherProvisional = s.voucherStatus === 'provisional'; // kept in step with voucherStatus
        });
        await tx.table('shifts').toCollection().modify((s: Shift) => {
          if (s.editedBy === undefined) s.editedBy = null;
        });
        await upgradeOutboxToV3((name) => tx.table(name), () => crypto.randomUUID());
      });
    // Version 4 (pre-orders at checkout): pre-order status `paid` is now `open`, unpaid orders carry
    // frozen lines and a due amount, and settings gain the shop's closed days. No index changes.
    this.version(4)
      .stores({})
      .upgrade(async (tx) => {
        const fix = (p: Omit<Preorder, 'status'> & { status: string }): void => {
          if (p.status === 'paid') p.status = 'open';
          if (p.frozenLines === undefined) p.frozenLines = null;
          if (p.dueSen === undefined) p.dueSen = null;
          if (p.cancelReason === undefined) p.cancelReason = '';
          if (p.cancelledBy === undefined) p.cancelledBy = null;
          if (p.cancelledAt === undefined) p.cancelledAt = null;
        };
        await tx.table('preorders').toCollection().modify(fix);
        // Queued actions hold a snapshot of the order: it must say `open` too, or the server rejects it.
        await tx.table('outbox').toCollection().modify((r: OutboxRow) => {
          if (r.payload.kind === 'preorder') fix(r.payload.preorder);
        });
        await tx.table('settings').toCollection().modify((s: Settings) => {
          if (s.closedWeekdays === undefined) s.closedWeekdays = [];
          if (s.holidays === undefined) s.holidays = [];
        });
      });
    // Version 5 (campaigns): a campaigns table, and promotions gain campaignId (null = no campaign).
    this.version(5)
      .stores({ campaigns: 'id' })
      .upgrade(async (tx) => {
        await tx.table('promotions').toCollection().modify((p: { campaignId?: string | null }) => {
          if (p.campaignId === undefined) p.campaignId = null;
        });
      });
    // Version 6 (item add-ons): an itemAddons table by item. Items gain ingredients and
    // sstApplicable from the next pull; the readers treat absent as null / true.
    this.version(6).stores({ itemAddons: 'id, itemId' });
    // Version 7 (campaign module): promotions are the discount conditions of a campaign and have no
    // schedule of their own. Stored rows of the old shape are converted in place (each promotion gets
    // a campaign of its own); the next pull replaces them with the server's version. No index changes.
    this.version(7)
      .stores({})
      .upgrade(async (tx) => {
        const oldPromotions = (await tx.table('promotions').toArray()).filter(isLegacyPromotion);
        const oldCampaigns = (await tx.table('campaigns').toArray()).filter(isLegacyCampaign);
        if (oldPromotions.length === 0 && oldCampaigns.length === 0) return;
        const converted = upgradeLegacyPromotions(oldPromotions, oldCampaigns, new Date().toISOString());
        await tx.table('campaigns').clear();
        await tx.table('campaigns').bulkPut(converted.campaigns);
        await tx.table('promotions').clear();
        await tx.table('promotions').bulkPut(converted.promotions);
      });
    // Version 8 (members and loyalty): members by phone hash, the shop's tiers and loyalty settings, and the top-ups taken here.
    // Sales gain optional member fields; readers treat absent as no member.
    this.version(8).stores({
      members: 'id, &phoneHash', // (the hash index is dropped again in version 11)
      memberTiers: 'id',
      loyaltySettings: 'id',
      memberTopups: 'id, &requestId, memberId',
    });
    // Version 9 (roles and permissions): the shop's roles, pulled with the staff. Staff gain roleId from the next pull.
    this.version(9).stores({ roles: 'id' });
    // Version 10: the shop's payment types. A tablet that has not pulled them yet starts with the four the
    // shop always had (same ids as the old fixed list), so selling works offline straight after the update.
    this.version(10)
      .stores({ paymentTypes: 'id' })
      .upgrade(async (tx) => {
        await tx.table('paymentTypes').bulkPut(LEGACY_PAYMENT_TYPES.map((t) => ({ ...t })));
      });
    // Version 11 (member phone privacy): the phone hash and the shop's salt are gone from the tablet (a counter that has them can
    // try every Malaysian number), and so is the unique hash index. A full phone number stays only on a member whose create
    // action is still waiting in the outbox. Older queued actions and problem rows lose the hash too.
    this.version(11)
      .stores({ members: 'id' })
      .upgrade(async (tx) => {
        const waiting = new Set<string>();
        const stripHash = (row: { payload?: { kind?: string; member?: Record<string, unknown> } }): boolean => {
          if (row.payload?.kind !== 'member' || !row.payload.member || !('phoneHash' in row.payload.member)) return false;
          delete row.payload.member.phoneHash;
          return true;
        };
        for (const row of await tx.table('outbox').toArray()) {
          if (row.kind === 'member') waiting.add(String(row.recordId));
          if (stripHash(row)) await tx.table('outbox').put(row);
        }
        for (const pr of await tx.table('syncProblems').toArray()) {
          if (pr.row && stripHash(pr.row)) await tx.table('syncProblems').put(pr);
        }
        await tx.table('members').toCollection().modify((m: Record<string, unknown>) => {
          delete m.phoneHash;
          if (!waiting.has(String(m.id))) delete m.phone;
        });
        await tx.table('loyaltySettings').toCollection().modify((s: Record<string, unknown>) => {
          delete s.phoneSalt;
        });
      });
    // Version 12: the floor and the open table orders.
    this.version(12).stores({ floorAreas: 'id', floorTables: 'id', openOrders: 'id, status' });
    // Version 13: the outlet's reservations (pulled, phone masked) and the deposit money this tablet moved in its drawer.
    this.version(13).stores({ reservations: 'id', depositMoves: 'id, shiftId' });
    // Event edition: the shop's events and each event's menu and counts.
    this.version(14).stores({ events: 'id, status', eventItems: 'id, eventId' });
  }
}
