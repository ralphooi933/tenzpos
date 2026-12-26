import { beforeEach, describe, expect, it } from 'vitest';
import { seedDemo } from '../../../src/counter/db/seed';
import { PinError } from '../../../src/counter/services/errors';
import { verifyApproverPin } from '../../../src/counter/services/pin';
import { grantsForStaff, loadRoles, recordAuditEvent, staffCan } from '../../../src/counter/services/permissions';
import { toServer } from '../../../src/counter/sync/mapping';
import { DEFAULT_ROLES, PERMISSIONS } from '../../../src/domain/permissions';
import { grantManager, testDeps } from '../helpers';

type T = ReturnType<typeof testDeps>;

describe('counter permissions', () => {
  let deps: T;
  let aina: string;
  let owner: string;
  beforeEach(async () => {
    deps = testDeps();
    const s = await seedDemo(deps);
    aina = s.staffIds[0]!;
    owner = s.ownerId;
  });

  it('an owner can do everything; staff with no known role get the Cashier defaults', async () => {
    const roles = await loadRoles(deps);
    const o = (await deps.db.staff.get(owner))!;
    const a = (await deps.db.staff.get(aina))!;
    for (const p of PERMISSIONS) expect(staffCan(o, roles, p)).toBe(true);
    expect(grantsForStaff(a, roles)).toEqual(grantsForStaff({ role: 'staff', roleId: undefined }, roles));
    expect(staffCan(a, roles, 'sell')).toBe(true);
    expect(staffCan(a, roles, 'stock_in')).toBe(false);
    expect(staffCan(a, roles, 'manual_discount', 5)).toBe(false);
    for (const p of DEFAULT_ROLES.cashier.permissions) expect(staffCan(a, roles, p)).toBe(true);
  });

  it('a pulled role replaces the defaults, and a discount is held to the role cap', async () => {
    await deps.db.roles.put({ id: 'r-sup', name: 'Supervisor', permissions: ['sell', 'manual_discount'], maxDiscountPct: 15, preset: 'supervisor' });
    await deps.db.staff.update(aina, { roleId: 'r-sup' });
    const roles = await loadRoles(deps);
    const a = (await deps.db.staff.get(aina))!;
    expect(staffCan(a, roles, 'manual_discount', 15)).toBe(true);
    expect(staffCan(a, roles, 'manual_discount', 16)).toBe(false);
    expect(staffCan(a, roles, 'void_line')).toBe(false);
  });

  it('approver PIN: the owner always works; a cashier PIN does not; a manager role works', async () => {
    expect((await verifyApproverPin(deps, '111111', 'refund')).id).toBe(owner);
    await expect(verifyApproverPin(deps, '222222', 'refund')).rejects.toBeInstanceOf(PinError);
    await grantManager(deps, aina);
    expect((await verifyApproverPin(deps, '222222', 'refund')).id).toBe(aina);
  });

  it('approver PIN: the discount cap is part of the check', async () => {
    await deps.db.roles.put({ id: 'r-sup', name: 'Supervisor', permissions: ['manual_discount'], maxDiscountPct: 20, preset: 'supervisor' });
    await deps.db.staff.update(aina, { roleId: 'r-sup' });
    expect((await verifyApproverPin(deps, '222222', 'manual_discount', 20)).id).toBe(aina);
    await expect(verifyApproverPin(deps, '222222', 'manual_discount', 21)).rejects.toBeInstanceOf(PinError);
  });

  it('wrong approver PINs lock out like owner PINs', async () => {
    for (let i = 0; i < 5; i++) await verifyApproverPin(deps, '222222', 'refund').catch(() => undefined);
    await expect(verifyApproverPin(deps, '111111', 'refund')).rejects.toMatchObject({ reason: 'locked' });
  });

  it('records a tablet-only event in the outbox with its approver, and maps it to sync_push_audit', async () => {
    await recordAuditEvent(deps, { kind: 'drawer_open', staffId: aina, approvedBy: owner, detail: { why: 'change' } });
    const [row] = await deps.db.outbox.toArray();
    expect(row!.kind).toBe('audit');
    const call = toServer(row!.payload, 'T1');
    expect(call.rpc).toBe('sync_push_audit');
    expect(call.payload).toMatchObject({ event: { kind: 'drawer_open', staff_id: aina, approved_by: owner, device_id: 'T1', detail: { why: 'change' } } });
  });

  it('refuses an audit event with no staff member', async () => {
    await expect(recordAuditEvent(deps, { kind: 'line_void', staffId: ' ' })).rejects.toThrow();
  });
});
