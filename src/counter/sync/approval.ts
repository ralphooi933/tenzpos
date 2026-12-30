import { hmacSha256, toHex } from '../../shared/hmac';

/*
 * The approval proof: when a manager approves an action with their PIN, the tablet signs the action with a key derived from
 * that PIN (src/shared/pinHash.ts deriveProofKey). The server holds the same key for the manager and checks the signature
 * (app.verify_approval in 20261209400000_roles_fixes.sql, patched in 20261209500600). The binding below must stay equal to the SQL one:
 * it names the shop and the device, so a proof made on one counter is no good on another.
 */

export interface ApprovalProof {
  approverId: string;
  /** When the PIN was entered (epoch ms). */
  ts: number;
  /** Hex HMAC-SHA256 of the binding. */
  mac: string;
}

type J = Record<string, unknown>;
/** An integer, or 0 (equals app.int_or_zero). */
const num = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) ? v : 0);
const obj = (v: unknown): J => (v !== null && typeof v === 'object' ? (v as J) : {});

/**
 * What an approval covers, from the payload as the server receives it (snake case): the amount (app.approval_amount), and for a
 * refund also the sale and whether it voids it (app.verify_approval).
 */
export function approvalAmount(kind: string, p: J): number | string {
  switch (kind) {
    case 'sale':
      return num(obj(p.sale).manual_discount_sen);
    case 'refund':
      return `${num(obj(p.refund).total_sen)}|${String(obj(p.refund).sale_id ?? '')}|${obj(p.refund).is_void === true}`;
    case 'cash':
      return num(obj(p.movement).sen);
    case 'stock':
      return (Array.isArray(p.movements) ? p.movements : []).reduce((a: number, m) => a + Math.abs(num(obj(m).qty)), 0);
    case 'shift':
      return num(obj(p.shift).counted_cash_sen);
    case 'catalog_item':
      return num(obj(p.variant).price_sen);
    case 'reservation':
      return num(obj(p.settle).sen);
    default:
      return 0;
  }
}

/** Who the proof is for: the shop and the counter (device id) that will send it. The server uses its own view of both. */
export interface ApprovalScope {
  shopId: string;
  deviceId: string;
}

export const approvalBinding = (kind: string, scope: ApprovalScope, actionId: string, amount: number | string, approverId: string, ts: number): string =>
  `tz2|${kind}|${scope.shopId}|${scope.deviceId}|${actionId}|${amount}|${approverId}|${ts}`;

export function makeApprovalProof(
  key: Uint8Array,
  kind: string,
  scope: ApprovalScope,
  actionId: string,
  amount: number | string,
  approverId: string,
  ts: number,
): ApprovalProof {
  const mac = toHex(hmacSha256(key, new TextEncoder().encode(approvalBinding(kind, scope, actionId, amount, approverId, ts))));
  return { approverId, ts, mac };
}
