import { cleanBuyer } from '../../domain/einvoice';
import type { ActionPayload } from './actions';

/*
 * The client ↔ server record mapping. Keys are a plain camelCase ↔ snake_case conversion at the
 * record's top level; nested JSON values (rule, scope, kind, pin, ...) pass through unchanged.
 * The exceptions are spelled out below: a sale's summary is flattened into the sales columns,
 * a refund's lines travel as refund_lines, pre-order line and frozen-line keys are snake_case on the wire, and
 * settings' SST is three columns. The push payload keys are defined in the header comment of
 * supabase/migrations/20261121000200_events.sql.
 */

export type SyncRpc =
  | 'sync_push_sale'
  | 'sync_push_refund'
  | 'sync_push_stock'
  | 'sync_push_shift'
  | 'sync_push_cash'
  | 'sync_push_preorder'
  | 'sync_push_catalog_item'
  | 'sync_push_category_order'
  | 'sync_push_item_rename'
  | 'sync_push_member'
  | 'sync_push_member_topup'
  | 'sync_push_audit'
  | 'sync_push_order'
  | 'sync_push_reservation'
  | 'sync_push_event';

export type PulledTable =
  | 'categories'
  | 'items'
  | 'variants'
  | 'promotions'
  | 'campaigns'
  | 'item_addons'
  | 'vouchers'
  | 'staff'
  | 'shop_roles'
  | 'settings'
  | 'preorders'
  | 'stock_movements'
  | 'history_purges'
  | 'members'
  | 'member_tiers'
  | 'loyalty_settings'
  | 'payment_types'
  | 'events'
  | 'event_items';

type Json = Record<string, unknown>;

const snakeKey = (k: string): string => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const camelKey = (k: string): string => k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** Top-level keys to snake_case; values (nested JSON included) unchanged. */
export function toSnake(obj: object): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(obj)) out[snakeKey(k)] = v;
  return out;
}

/** Top-level keys to camelCase; values (nested JSON included) unchanged. */
export function toCamel(obj: object): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(obj)) out[camelKey(k)] = v;
  return out;
}

/** A record for the wire: snake_case, stamped with the calling device. */
const rec = (obj: object, deviceId: string): Json => ({ ...toSnake(obj), device_id: deviceId });

/** Fields that are optional locally are sent as explicit nulls, so every payload has every key. */
function withRequestId(r: Json): Json {
  return { ...r, request_id: r.request_id ?? null };
}
const movementOut = (m: object, deviceId: string): Json => withRequestId(rec(m, deviceId));

/** The manager who approved an action their cashier's role did not allow, as the payload's top-level approved_by (only when set). */
const approval = (by: string | undefined): Json => (by ? { approved_by: by } : {});

export function toServer(action: ActionPayload, deviceId: string): { rpc: SyncRpc; payload: Json } {
  const call = toServerBody(action, deviceId);
  const { approvalProof, ordersOverrideProof } = action;
  if (!approvalProof && !ordersOverrideProof) return call;
  const wire = (p: NonNullable<typeof approvalProof>): Json => ({ device_id: deviceId, approver_id: p.approverId, ts: p.ts, mac: p.mac });
  return {
    rpc: call.rpc,
    payload: {
      ...call.payload,
      ...(approvalProof ? { approval_proof: wire(approvalProof) } : {}),
      ...(ordersOverrideProof ? { orders_override_proof: wire(ordersOverrideProof) } : {}),
    },
  };
}

function toServerBody(action: ActionPayload, deviceId: string): { rpc: SyncRpc; payload: Json } {
  const movements = (ms: object[]) => ms.map((m) => movementOut(m, deviceId));
  switch (action.kind) {
    case 'sale': {
      // loyaltyReceipt is what this tablet printed; the server works the loyalty figures out itself from the member and points.
      const { summary, voucherProvisional: _notSent, loyaltyReceipt: _receiptOnly, buyer, depositReturnedSen: _onSlip, ...sale } = action.sale;
      return {
        rpc: 'sync_push_sale',
        payload: {
          sale: { ...rec(sale, deviceId), payment_ref: sale.paymentRef ?? null, ...toSnake(summary) },
          lines: action.lines.map((l) => rec(l, deviceId)),
          movements: movements(action.movements),
          // Personal data travels beside the sale, not inside it: the server keeps it in its own table.
          ...(buyer ? { buyer: rec(cleanBuyer(buyer), deviceId) } : {}),
          ...approval(action.approvedBy),
          ...(action.tickets?.length ? { tickets: action.tickets.map((t) => rec(t, deviceId)) } : {}),
        },
      };
    }
    case 'refund': {
      const { lines, ...refund } = action.refund;
      return {
        rpc: 'sync_push_refund',
        payload: {
          refund: rec(refund, deviceId),
          refund_lines: lines.map((l) => rec(l, deviceId)),
          movements: movements(action.movements),
        },
      };
    }
    case 'stock':
      return { rpc: 'sync_push_stock', payload: { movements: movements(action.movements), ...approval(action.approvedBy) } };
    case 'shift': {
      // The version the snapshot was built from (each local change adds 1); null for a shift
      // written before versions existed, which the server applies only while its shift is open.
      const v = action.shift.version;
      return {
        rpc: 'sync_push_shift',
        payload: {
          shift: rec(action.shift, deviceId), base_version: v === undefined ? null : v - 1, ...approval(action.approvedBy),
          ...(action.ordersOverrideBy ? { orders_override_by: action.ordersOverrideBy } : {}),
        },
      };
    }
    case 'cash':
      return { rpc: 'sync_push_cash', payload: { movement: withRequestId(rec(action.movement, deviceId)), ...approval(action.approvedBy) } };
    case 'preorder': {
      const p = action.preorder;
      return {
        rpc: 'sync_push_preorder',
        payload: {
          preorder: {
            ...rec(p, deviceId),
            lines: p.lines.map(toSnake),
            frozen_lines: p.frozenLines === null ? null : p.frozenLines.map(toSnake),
          },
          movements: movements(action.movements),
          ...approval(action.approvedBy),
        },
      };
    }
    case 'event': {
      const { version: _local, ...event } = action.event;
      return {
        rpc: 'sync_push_event',
        payload: {
          op: action.op,
          staff_id: action.staffId,
          event: rec(event, deviceId),
          counts: action.counts.map((c) => rec(c, deviceId)),
          ...(action.copyFrom ? { copy_from: action.copyFrom } : {}),
          ...approval(action.approvedBy),
        },
      };
    }
    case 'reservation':
      return {
        rpc: 'sync_push_reservation',
        payload: {
          op: action.op,
          staff_id: action.staffId,
          at: action.at,
          reservation: rec(action.reservation, deviceId),
          ...(action.deposit ? { deposit: rec(action.deposit, deviceId) } : {}),
          ...(action.settle ? { settle: rec(action.settle, deviceId) } : {}),
          ...approval(action.approvedBy),
        },
      };
    case 'order':
      return {
        rpc: 'sync_push_order',
        payload: {
          order: rec(action.order, deviceId),
          lines: action.lines.map((l) => rec(l, deviceId)),
          voids: action.voids.map(({ at, ...v }) => ({ ...rec(v, deviceId), created_at: at })),
          ...(action.tickets?.length ? { tickets: action.tickets.map((t) => rec(t, deviceId)) } : {}),
        },
      };
    case 'catalog_item':
      // No updated_at: the server stamps it. photo_url is always null (photos are added in the back office).
      return {
        rpc: 'sync_push_catalog_item',
        payload: {
          item: rec(action.item, deviceId),
          variant: rec(action.variant, deviceId),
          approved_by: action.approvedBy ?? null,
        },
      };
    case 'audit': {
      const { approvedBy, ...e } = action.event;
      return { rpc: 'sync_push_audit', payload: { event: { ...rec(e, deviceId), approved_by: approvedBy ?? null } } };
    }
    case 'category_order':
      // Each entry carries the device id: the server checks every object in a payload array.
      return {
        rpc: 'sync_push_category_order',
        payload: { order: action.ids.map((id) => ({ id, device_id: deviceId })) },
      };
    case 'member': {
      // Create only, phone and name: balances and every other detail are the server's or the back office's.
      const m = action.member;
      if (!m.phone) throw new Error('A member action needs the phone');
      return {
        rpc: 'sync_push_member',
        payload: {
          member: { id: m.id, device_id: deviceId, phone: m.phone, name: m.name, joined_on: m.joinedOn, created_at: m.createdAt },
        },
      };
    }
    case 'member_topup': {
      const t = action.topup;
      return {
        rpc: 'sync_push_member_topup',
        payload: {
          topup: {
            id: t.id,
            device_id: deviceId,
            request_id: t.requestId,
            member_id: t.memberId,
            amount_sen: t.amountSen,
            method: t.method,
            note: t.note,
            ...(t.staffId ? { staff_id: t.staffId } : {}),
            created_at: t.createdAt,
          },
        },
      };
    }
    case 'item_rename':
      return {
        rpc: 'sync_push_item_rename',
        payload: { item_id: action.itemId, name: action.name, variant_id: action.variantId, approved_by: action.approvedBy ?? null },
      };
  }
}

/**
 * Postgres timestamptz text (e.g. "2026-11-21 11:00:00+08" or "2026-11-21T03:00:00+00:00") to the
 * client's ISO form, so string comparisons in src/domain keep working.
 */
function isoInstant(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const t = v.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00');
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? v : d.toISOString();
}

/** A pulled server row as the tablet stores it. Server-only columns are dropped. */
export function fromServerRow(table: PulledTable, row: Json): unknown {
  const out = toCamel(row);
  for (const k of Object.keys(out)) if (k.endsWith('At')) out[k] = isoInstant(out[k]);
  // The server never sends these; if one ever arrived it would not be kept (a tablet must not hold what lets numbers be recovered).
  if (table === 'members') {
    delete out.phoneHash;
    delete out.phone;
  }
  if (table === 'loyalty_settings') delete out.phoneSalt;
  if (table === 'preorders') {
    delete out.deviceId;
    if (Array.isArray(out.lines)) out.lines = (out.lines as object[]).map(toCamel);
    if (Array.isArray(out.frozenLines)) out.frozenLines = (out.frozenLines as object[]).map(toCamel);
    return out;
  }
  if (table === 'stock_movements') {
    // Owner adjustments only (the change log carries no other movement). The tablet keeps no
    // device id, and a missing request id is left off rather than stored as null.
    delete out.deviceId;
    if (out.requestId === null) delete out.requestId;
    return out;
  }
  delete out.updatedAt; // catalog rows: the tablet keeps no updated_at
  if (table === 'settings') {
    // No device_id column: the tablet keeps its own deviceId, which the caller merges back in.
    const { sstEnabled, sstRateBp, sstNo, ...rest } = out;
    return { ...rest, sst: { enabled: sstEnabled, rateBp: sstRateBp, sstNo } };
  }
  return out;
}
