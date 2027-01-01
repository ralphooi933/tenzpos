import { ValidationError } from '../../counter/services/errors';
import { GatewayError } from '../data/gateway';
import type { BoDeps } from '../deps';

export interface AuditEntry {
  id: string;
  at: string;
  actor: string;
  device: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  before: unknown;
  after: unknown;
  approvedBy: string | null;
  /** The staff member was named by a tablet: the server cannot confirm who was signed in. */
  actorClaimed: boolean;
  /** The approver's PIN proof was checked by the server. */
  approverVerified: boolean;
  claimedApprover: string | null;
  /** Came from a tablet in a move from Solo mode, which could have altered it. */
  imported?: boolean;
}

export interface AuditPage {
  rows: AuditEntry[];
  total: number;
  retentionDays: number;
}

export interface AuditFilter {
  /** Inclusive start / exclusive end, as ISO timestamps. */
  from?: string | null;
  to?: string | null;
  actor?: string;
  /** An action ("refund.create") or its prefix ("refund"). */
  action?: string;
}

export const AUDIT_PAGE = 50;

/** The action groups the filter offers: each is a prefix the server matches. */
export const AUDIT_ACTION_GROUPS: Array<{ value: string; label: string }> = [
  { value: '', label: 'All actions' },
  { value: 'catalog', label: 'Price changes' },
  { value: 'item', label: 'Items and imports' },
  { value: 'variant', label: 'Variants' },
  { value: 'addon', label: 'Add-ons' },
  { value: 'category', label: 'Categories' },
  { value: 'device', label: 'Tablets removed' },
  { value: 'promotion', label: 'Promotions' },
  { value: 'campaign', label: 'Campaigns' },
  { value: 'voucher', label: 'Vouchers' },
  { value: 'settings', label: 'Settings' },
  { value: 'role', label: 'Roles' },
  { value: 'member', label: 'Members and team' },
  { value: 'staff', label: 'Staff' },
  { value: 'sale', label: 'Sales and voids' },
  { value: 'refund', label: 'Refunds' },
  { value: 'drawer', label: 'Drawer opens' },
  { value: 'receipt', label: 'Receipt reprints' },
  { value: 'preorder', label: 'Pre-orders' },
  { value: 'cash', label: 'Cash in and out' },
  { value: 'shift', label: 'Shifts and variances' },
  { value: 'stock', label: 'Stock adjustments' },
  { value: 'stock_transfer', label: 'Stock transfers' },
  { value: 'stocktake', label: 'Stock-takes' },
  { value: 'ingredient', label: 'Ingredient stock' },
  { value: 'recipe', label: 'Recipes' },
  { value: 'supplier', label: 'Suppliers' },
  { value: 'purchase_order', label: 'Purchase orders' },
  { value: 'billing', label: 'Billing' },
  { value: 'history', label: 'Old history deleted' },
  { value: 'deposit', label: 'Deposits' },
  { value: 'reservation', label: 'Reservations' },
  { value: 'outlet', label: 'Outlets' },
  { value: 'shop', label: 'Shop moves and deletion' },
  { value: 'books', label: 'Bookkeeping' },
  { value: 'ap', label: 'Supplier bills and payments' },
  { value: 'ar', label: 'Invoices and customer payments' },
  { value: 'order', label: 'Table orders' },
  { value: 'table', label: 'Tables' },
  { value: 'floor_area', label: 'Floor areas' },
  { value: 'kitchen_station', label: 'Kitchen stations' },
  { value: 'kitchen_route', label: 'Kitchen routes' },
  { value: 'qr', label: 'QR ordering' },
  { value: 'event', label: 'Events' },
  { value: 'einvoice', label: 'e-Invoice' },
  { value: 'payment_type', label: 'Payment types' },
  { value: 'report_settings', label: 'Report settings' },
  { value: 'invite', label: 'Invitations' },
];

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export async function listAudit(deps: BoDeps, f: AuditFilter, offset = 0, limit = AUDIT_PAGE): Promise<AuditPage> {
  try {
    const r = await deps.gw.rpc<{ rows?: Array<Record<string, unknown>>; total?: number; retentionDays?: number } | null>('bo_audit_list', {
      p_from: f.from ?? null,
      p_to: f.to ?? null,
      p_actor: f.actor?.trim() || null,
      p_action: f.action?.trim() || null,
      p_limit: limit,
      p_offset: offset,
    });
    return {
      rows: (r?.rows ?? []).map((x) => ({
        id: String(x.id),
        at: String(x.at),
        actor: String(x.actor ?? 'unknown'),
        device: str(x.device),
        action: String(x.action),
        entity: String(x.entity ?? ''),
        entityId: str(x.entityId),
        before: x.before ?? null,
        after: x.after ?? null,
        approvedBy: str(x.approvedBy),
        actorClaimed: x.actorClaimed === true,
        approverVerified: x.approverVerified === true,
        claimedApprover: str(x.claimedApprover),
        ...(x.imported === true ? { imported: true } : {}),
      })),
      total: Number(r?.total ?? 0),
      retentionDays: Number(r?.retentionDays ?? 730),
    };
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') {
      throw new ValidationError('Only an owner or manager can read the activity log.');
    }
    throw e;
  }
}

export async function setAuditRetention(deps: BoDeps, days: number): Promise<void> {
  if (!Number.isInteger(days) || days < 30 || days > 3650) throw new ValidationError('Keep the log between 30 and 3650 days');
  try {
    await deps.gw.rpc('bo_set_audit_retention', { p_days: days });
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError('Only an owner can change how long the log is kept.');
    throw e;
  }
}

const csvCell = (v: unknown): string => {
  let s = v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
  // A cell that starts with = + - @ would run as a formula in a spreadsheet.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The entries as CSV (times in Malaysia time), with a header row. */
export function auditCsv(rows: AuditEntry[]): string {
  const head = ['Time', 'Actor', 'Device', 'Action', 'Entity', 'Entity id', 'Before', 'After', 'Approved by', 'Actor claimed by tablet', 'Approval verified'];
  // Only shops that moved from a tablet get the extra column.
  const moved = rows.some((r) => r.imported);
  if (moved) head.push('Imported from a tablet');
  const lines = rows.map((r) =>
    [malaysiaTime(r.at), r.actor, r.device, r.action, r.entity, r.entityId, r.before, r.after, r.approvedBy, r.actorClaimed ? 'yes' : 'no', r.approvedBy ? (r.approverVerified ? 'yes' : 'no') : '', ...(moved ? [r.imported ? 'yes' : 'no'] : [])].map(csvCell).join(','),
  );
  return [head.join(','), ...lines].join('\r\n') + '\r\n';
}

/** dd/mm/yyyy hh:mm in Malaysia time (UTC+8). */
export function malaysiaTime(iso: string): string {
  const d = new Date(new Date(iso).getTime() + 8 * 3_600_000);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

export const EXPORT_LIMIT = 20_000;

/** Fetches every entry matching the filter, up to EXPORT_LIMIT; `truncated` says there were more (the export is then incomplete). */
export async function exportAudit(deps: BoDeps, f: AuditFilter): Promise<{ rows: AuditEntry[]; truncated: boolean; total: number }> {
  const out: AuditEntry[] = [];
  let total = 0;
  for (let off = 0; off < EXPORT_LIMIT; off += 1000) {
    const page = await listAudit(deps, f, off, 1000);
    total = page.total;
    out.push(...page.rows);
    if (page.rows.length < 1000) break;
  }
  return { rows: out, truncated: total > out.length, total };
}
