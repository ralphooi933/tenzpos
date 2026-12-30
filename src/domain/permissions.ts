// The fixed permission catalogue and the three default roles. The SQL view `permission_catalogue` and the function
// app.seed_default_roles (supabase/migrations/20261209200000_roles_permissions.sql) hold the same lists;
// tests/server/roles-permissions.test.ts fails when they differ.

export const COUNTER_PERMISSIONS = [
  'sell',
  'manual_discount',
  'void_line',
  'refund',
  'open_drawer',
  'cash_in_out',
  'close_shift',
  'reprint_receipt',
  'stock_in',
  'markdown_wastage',
  'view_reports_tablet',
  'edit_preorders',
  'reservations',
] as const;

export const BACKOFFICE_PERMISSIONS = ['catalog', 'promotions', 'stock', 'reports', 'staff', 'settings', 'purchasing', 'einvoice', 'members', 'bookkeeping'] as const;

export type CounterPermission = (typeof COUNTER_PERMISSIONS)[number];
export type BackofficePermission = (typeof BACKOFFICE_PERMISSIONS)[number];
export type Permission = CounterPermission | BackofficePermission;

export const PERMISSIONS: readonly Permission[] = [...COUNTER_PERMISSIONS, ...BACKOFFICE_PERMISSIONS];

export const PERMISSION_LABELS: Record<Permission, string> = {
  sell: 'Sell',
  manual_discount: 'Apply manual discount',
  void_line: 'Void a line before payment',
  refund: 'Refund or void a sale',
  open_drawer: 'Open the cash drawer without a sale',
  cash_in_out: 'Cash in and out',
  close_shift: 'Close the shift',
  reprint_receipt: 'Reprint a receipt',
  stock_in: 'Stock in',
  markdown_wastage: 'Mark down and wastage',
  view_reports_tablet: 'View reports on the tablet',
  edit_preorders: 'Edit and cancel pre-orders',
  reservations: 'Reservations and deposits',
  catalog: 'Catalog',
  promotions: 'Promotions',
  stock: 'Stock',
  reports: 'Reports',
  staff: 'Staff and roles',
  settings: 'Settings',
  purchasing: 'Suppliers and purchase orders',
  einvoice: 'E-invoice export',
  members: 'Members',
  bookkeeping: 'Bookkeeping',
};

export function isPermission(v: unknown): v is Permission {
  return typeof v === 'string' && (PERMISSIONS as readonly string[]).includes(v);
}

/** Only catalogue permissions, each once, in catalogue order (what the server stores). */
export function normalizePermissions(v: unknown): Permission[] {
  const given = new Set(Array.isArray(v) ? v.filter(isPermission) : []);
  return PERMISSIONS.filter((p) => given.has(p));
}

export interface RoleDef {
  name: string;
  permissions: Permission[];
  /** The largest manual discount, in whole percent, the role may give or approve. */
  maxDiscountPct: number;
}

export type RolePreset = 'cashier' | 'supervisor' | 'manager';

export const DEFAULT_ROLES: Record<RolePreset, RoleDef> = {
  cashier: {
    name: 'Cashier',
    permissions: ['sell', 'void_line', 'cash_in_out', 'close_shift', 'reprint_receipt'],
    maxDiscountPct: 0,
  },
  supervisor: {
    name: 'Supervisor',
    permissions: [
      'sell', 'manual_discount', 'void_line', 'refund', 'open_drawer', 'cash_in_out', 'close_shift', 'reprint_receipt',
      'stock_in', 'markdown_wastage', 'view_reports_tablet', 'edit_preorders', 'reservations',
    ],
    maxDiscountPct: 20,
  },
  manager: { name: 'Manager', permissions: [...PERMISSIONS], maxDiscountPct: 100 },
};

/** A role as the tablet and the back office hold it. */
export interface Role {
  id: string;
  name: string;
  permissions: Permission[];
  maxDiscountPct: number;
  preset: RolePreset | null;
}

/** What a person can do: their role's permissions, or everything for an owner. */
export interface Grants {
  owner: boolean;
  permissions: ReadonlySet<Permission>;
  maxDiscountPct: number;
}

export const OWNER_GRANTS: Grants = { owner: true, permissions: new Set(PERMISSIONS), maxDiscountPct: 100 };
export const NO_GRANTS: Grants = { owner: false, permissions: new Set(), maxDiscountPct: 0 };

export function grantsOf(role: Pick<Role, 'permissions' | 'maxDiscountPct'> | null | undefined): Grants {
  if (!role) return NO_GRANTS;
  return { owner: false, permissions: new Set(normalizePermissions(role.permissions)), maxDiscountPct: role.maxDiscountPct };
}

export function can(g: Grants, p: Permission): boolean {
  return g.owner || g.permissions.has(p);
}

/**
 * Can this person give a manual discount of `pct` percent? Needs the permission and a cap that reaches it
 * (owners have no cap).
 */
export function canDiscount(g: Grants, pct: number): boolean {
  return g.owner || (g.permissions.has('manual_discount') && pct <= g.maxDiscountPct);
}

/**
 * The whole percent a manual discount counts as, against a role's limit: the smallest whole percent whose amount, rounded to
 * the sen (floor((base * pct + 50) / 100)), covers it. So it is within a limit exactly when
 * discountSen <= floor((baseSen * limit + 50) / 100), which is the server's rule too: 20% of RM3.33 is 67 sen and counts as
 * 20. 0 when there is nothing to discount.
 */
export function discountPercent(discountSen: number, baseSen: number): number {
  if (baseSen <= 0 || discountSen <= 0) return 0;
  return Math.floor((discountSen * 100 - 50 + baseSen - 1) / baseSen);
}
