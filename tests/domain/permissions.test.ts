import { describe, expect, it } from 'vitest';
import {
  BACKOFFICE_PERMISSIONS,
  COUNTER_PERMISSIONS,
  DEFAULT_ROLES,
  NO_GRANTS,
  OWNER_GRANTS,
  PERMISSIONS,
  PERMISSION_LABELS,
  can,
  canDiscount,
  discountPercent,
  grantsOf,
  isPermission,
  normalizePermissions,
} from '../../src/domain/permissions';

describe('permission catalogue', () => {
  it('has the thirteen counter and ten back-office permissions, each labelled once', () => {
    expect(COUNTER_PERMISSIONS).toHaveLength(13);
    expect(BACKOFFICE_PERMISSIONS).toEqual(['catalog', 'promotions', 'stock', 'reports', 'staff', 'settings', 'purchasing', 'einvoice', 'members', 'bookkeeping']);
    expect(new Set(PERMISSIONS).size).toBe(23);
    expect(Object.keys(PERMISSION_LABELS).sort()).toEqual([...PERMISSIONS].sort());
  });

  it('normalises: drops unknowns and duplicates, keeps catalogue order', () => {
    expect(normalizePermissions(['refund', 'nope', 'sell', 'refund', 3, null])).toEqual(['sell', 'refund']);
    expect(normalizePermissions('sell')).toEqual([]);
    expect(isPermission('sell')).toBe(true);
    expect(isPermission('Sell')).toBe(false);
  });
});

describe('default roles', () => {
  it('are Cashier, Supervisor and Manager with growing powers', () => {
    const { cashier, supervisor, manager } = DEFAULT_ROLES;
    expect(cashier.permissions).toContain('sell');
    expect(cashier.permissions).not.toContain('refund');
    expect(cashier.maxDiscountPct).toBe(0);
    for (const p of cashier.permissions) expect(supervisor.permissions).toContain(p);
    expect(supervisor.permissions).toEqual(expect.arrayContaining(['manual_discount', 'refund', 'open_drawer', 'stock_in']));
    expect(supervisor.permissions).not.toContain('catalog');
    expect(manager.permissions).toEqual([...PERMISSIONS]);
    expect(manager.maxDiscountPct).toBe(100);
  });
});

describe('grants', () => {
  const supervisor = grantsOf({ permissions: DEFAULT_ROLES.supervisor.permissions, maxDiscountPct: 20 });

  it('an owner can do everything, a missing role nothing', () => {
    for (const p of PERMISSIONS) expect(can(OWNER_GRANTS, p)).toBe(true);
    for (const p of PERMISSIONS) expect(can(NO_GRANTS, p)).toBe(false);
    expect(canDiscount(OWNER_GRANTS, 100)).toBe(true);
    expect(grantsOf(null)).toBe(NO_GRANTS);
  });

  it('a role holds exactly its permissions', () => {
    expect(can(supervisor, 'refund')).toBe(true);
    expect(can(supervisor, 'catalog')).toBe(false);
  });

  it('the discount cap is inclusive and needs the permission', () => {
    expect(canDiscount(supervisor, 20)).toBe(true);
    expect(canDiscount(supervisor, 20.01)).toBe(false);
    expect(canDiscount(grantsOf({ permissions: ['sell'], maxDiscountPct: 50 }), 5)).toBe(false);
  });

  it('computes a discount percent, guarding an empty sale', () => {
    expect(discountPercent(250, 1000)).toBe(25);
    expect(discountPercent(10, 0)).toBe(0);
  });
});
