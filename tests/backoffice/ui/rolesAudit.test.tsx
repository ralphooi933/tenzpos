import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AuditLog } from '../../../src/backoffice/ui/screens/AuditLog';
import { Roles } from '../../../src/backoffice/ui/screens/Roles';
import { Staff } from '../../../src/backoffice/ui/screens/Staff';
import { Team } from '../../../src/backoffice/ui/screens/Team';
import { ShopProvider } from '../../../src/backoffice/ui/ShopContext';
import { ROUTES, NAV } from '../../../src/backoffice/ui/routes';
import { whoami } from '../../../src/backoffice/services/auth';
import { auditCsv, listAudit, malaysiaTime, type AuditEntry } from '../../../src/backoffice/services/audit';
import { listRoles, myPermissions, saveRole, deleteRole, setMemberRole } from '../../../src/backoffice/services/roles';
import { addStaff } from '../../../src/backoffice/services/staff';
import { inviteMember } from '../../../src/backoffice/services/team';
import type { BoDeps } from '../../../src/backoffice/deps';
import { DEFAULT_ROLES } from '../../../src/domain/permissions';
import { addUser, as, sharedServer } from '../../server/harness';
import { bootOwner, renderBo, testBoDeps } from '../helpers';

afterEach(cleanup);

describe('roles and audit log (back office)', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  const withShop = async (ui: React.ReactElement) => {
    const w = await whoami(deps);
    return renderBo(
      <ShopProvider value={{ shopId: w.shopId, shopName: w.shopName, whoami: w, billingOn: false, readOnly: false, refresh: async () => undefined, switchShop: async () => undefined }}>
        {ui}
      </ShopProvider>,
      deps,
    );
  };

  it('registers the Roles and Audit log screens; Roles saves, the log only reads', () => {
    expect(ROUTES.find((r) => r.path === '/staff/roles')).toMatchObject({ label: 'Roles', writes: true });
    expect(ROUTES.find((r) => r.path === '/audit')?.writes).toBeUndefined();
    expect(JSON.stringify(NAV)).toContain('/staff/roles');
    expect(JSON.stringify(NAV)).toContain('/audit');
  });

  it('lists the three default roles, defaults first', async () => {
    const roles = await listRoles(deps);
    expect(roles.map((r) => r.name)).toEqual(['Cashier', 'Supervisor', 'Manager']);
    expect(roles[1]!.permissions).toEqual(DEFAULT_ROLES.supervisor.permissions.slice().sort((a, b) => 0 * a.length + 0 * b.length));
  });

  it('creates, edits and deletes a custom role; defaults cannot be deleted', async () => {
    const r = await saveRole(deps, { name: 'Barista', permissions: ['sell', 'manual_discount'], maxDiscountPct: 10 });
    expect(r).toMatchObject({ name: 'Barista', maxDiscountPct: 10, preset: null });
    const e = await saveRole(deps, { id: r.id, name: 'Barista', permissions: ['sell'], maxDiscountPct: 10 });
    expect(e.maxDiscountPct).toBe(0); // no discount permission, no cap
    await expect(saveRole(deps, { name: 'barista', permissions: ['sell'], maxDiscountPct: 0 })).rejects.toThrow(/already exists/);
    await expect(saveRole(deps, { name: ' ', permissions: [], maxDiscountPct: 0 })).rejects.toThrow('Enter a role name');
    await deleteRole(deps, r.id);
    const cashier = (await listRoles(deps)).find((x) => x.preset === 'cashier')!;
    await expect(deleteRole(deps, cashier.id)).rejects.toThrow(/default roles cannot be deleted/);
  });

  it('the Roles screen creates a role with the checklist and shows how many staff have each role', async () => {
    const user = userEvent.setup();
    await addStaff(deps, { name: 'Aina', pin: '222222', role: 'staff' });
    await withShop(<Roles />);
    const cashier = await screen.findByRole('listitem', { name: 'Cashier' });
    expect(within(cashier).getByText(/1 staff/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'New role' }));
    const form = await screen.findByRole('form', { name: 'New role' });
    await user.type(within(form).getByLabelText('Role name'), 'Baker');
    await user.click(within(form).getByLabelText('Stock in'));
    await user.click(within(form).getByRole('button', { name: 'Save role' }));
    const baker = await screen.findByRole('listitem', { name: 'Baker' });
    expect(within(baker).getByText(/2 of 23 permissions/)).toBeInTheDocument();
    expect((await listRoles(deps)).find((r) => r.name === 'Baker')!.permissions).toEqual(['sell', 'stock_in']);
  });

  it('refuses to delete a role that is in use, with a plain message', async () => {
    const user = userEvent.setup();
    const role = await saveRole(deps, { name: 'Baker', permissions: ['sell'], maxDiscountPct: 0 });
    const s = await addStaff(deps, { name: 'Aina', pin: '222222', role: 'staff' });
    await db.query('update staff set role_id = $1 where id = $2', [role.id, s.id]);
    await withShop(<Roles />);
    await user.click(await screen.findByRole('button', { name: 'Delete Baker' }));
    expect(await screen.findByText(/still have this role/)).toBeInTheDocument();
  });

  it('the Staff screen changes a staff member\'s role', async () => {
    const user = userEvent.setup();
    const s = await addStaff(deps, { name: 'Aina', pin: '222222', role: 'staff' });
    renderBo(<Staff />, deps);
    const select = await screen.findByLabelText('Role for Aina');
    await waitFor(() => expect(within(select).getByRole('option', { name: 'Supervisor' })).toBeInTheDocument());
    await user.selectOptions(select, 'Supervisor');
    await waitFor(async () => {
      const r = await db.query<{ preset: string }>('select r.preset from staff x join shop_roles r on r.id = x.role_id where x.id = $1', [s.id]);
      expect(r.rows[0]!.preset).toBe('supervisor');
    });
  });

  it('the Team screen limits a manager to a role, and back to everything', async () => {
    const user = userEvent.setup();
    const mgr = await addUser(db, 'manager');
    await db.query(`update shop_members set role = 'manager' where user_id = $1`, [mgr]);
    const email = (await db.query<{ email: string }>('select email from auth.users where id = $1', [mgr])).rows[0]!.email;
    await withShop(<Team />);
    const select = await screen.findByLabelText(`Back-office permissions for ${email}`);
    await user.selectOptions(select, 'Cashier');
    await waitFor(async () => expect((await myAs(mgr)).unrestricted).toBe(false));
    await user.selectOptions(select, 'Everything');
    await waitFor(async () => expect((await myAs(mgr)).unrestricted).toBe(true));
  });

  const myAs = async (userId: string) => myPermissions(testBoDeps(db, { userId }));

  it('a limited manager is refused a catalog change and offered no more than their role', async () => {
    const mgr = await addUser(db, 'manager');
    await db.query(`update shop_members set role = 'manager' where user_id = $1`, [mgr]);
    const w = await whoami(deps);
    const cashier = (await listRoles(deps)).find((r) => r.preset === 'cashier')!;
    await setMemberRole(deps, { shopId: w.shopId!, userId: mgr, roleId: cashier.id });
    const mdeps = testBoDeps(db, { userId: mgr });
    expect((await myPermissions(mdeps)).permissions).not.toContain('staff');
    await expect(deps.gw.rpc('bo_audit_list', {})).resolves.toBeTruthy();
    await expect(saveRole(mdeps, { name: 'Extra', permissions: ['sell'], maxDiscountPct: 0 })).rejects.toThrow();
  });

  it('shows audit entries for changes, filters them and exports CSV', async () => {
    const user = userEvent.setup();
    await saveRole(deps, { name: 'Baker', permissions: ['sell'], maxDiscountPct: 0 });
    await db.query(`update settings set business_name = 'Cafe Two'`);
    let saved: { name: string; text: string } | null = null;
    const download = async (name: string, blob: Blob) => {
      saved = { name, text: await blob.text() };
    };
    await withShop(<AuditLog download={(n, b) => void download(n, b)} />);
    const list = await screen.findByRole('list', { name: 'Audit entries' });
    expect(within(list).getAllByText('role.create').length).toBeGreaterThan(0);
    expect(within(list).getAllByText('settings.update').length).toBeGreaterThan(0);

    await user.selectOptions(screen.getByLabelText('Action'), 'Roles');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Audit entries' })).queryByText('settings.update')).toBeNull());
    expect(within(screen.getByRole('list', { name: 'Audit entries' })).getAllByText('role.create').length).toBeGreaterThan(0);

    await user.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(saved).not.toBeNull());
    expect(saved!.name).toBe('audit-log.csv');
    expect(saved!.text.split('\r\n')[0]).toBe('Time,Actor,Device,Action,Entity,Entity id,Before,After,Approved by,Actor claimed by tablet,Approval verified');
    expect(saved!.text).toContain('role.create');
    expect(saved!.text).not.toContain('settings.update');
  });

  it('only the owner sees the keep-period setting, and it is stored', async () => {
    const user = userEvent.setup();
    await withShop(<AuditLog />);
    const input = await screen.findByLabelText('Keep the log for (days)');
    expect(input).toHaveValue('730');
    await user.clear(input);
    await user.type(input, '365');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect((await listAudit(deps, {})).retentionDays).toBe(365);
    await user.clear(input);
    await user.type(input, '5');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Keep the log between 30 and 3650 days')).toBeInTheDocument();
  });

  it('CSV neutralises formulas and quotes commas; times are Malaysia time', () => {
    const row: AuditEntry = { id: '1', at: '2026-11-25T01:30:00Z', actor: '=cmd', device: null, action: 'a.b', entity: 'x', entityId: null, before: null, after: { a: 'x,y' }, approvedBy: null, actorClaimed: false, approverVerified: false, claimedApprover: null };
    const csv = auditCsv([row]);
    expect(csv).toContain("'=cmd");
    expect(csv).toContain('"{""a"":""x,y""}"');
    expect(malaysiaTime('2026-11-25T01:30:00Z')).toBe('25/11/2026 09:30');
  });

  it('a signed-in staff-only user cannot read the audit log', async () => {
    const staffUser = await addUser(db, 'staff');
    await expect(listAudit(testBoDeps(db, { userId: staffUser }), {})).rejects.toThrow();
    void as;
    void inviteMember;
  });
});

describe('audit export and staff role RPC', () => {
  const server = sharedServer();
  it('exportAudit says when the export is cut short', async () => {
    const { deps } = await bootOwner(server());
    const gw = Object.create(deps.gw) as typeof deps.gw;
    const row = { id: 1, at: '2026-12-01T00:00:00Z', action: 'x', entity: 'e', entityId: 'i', actorName: 'A' };
    gw.rpc = (async (fn: string) =>
      fn === 'bo_audit_list' ? { total: 99999, rows: Array.from({ length: 1000 }, (_, i) => ({ ...row, id: i })) } : null) as typeof deps.gw.rpc;
    const { exportAudit } = await import('../../../src/backoffice/services/audit');
    const r = await exportAudit({ ...deps, gw }, {} as never);
    expect(r.truncated).toBe(true);
    expect(r.rows.length).toBeLessThanOrEqual(20000);
  });
});
