// A manager limited to a role may do only what the role says, also when calling the server directly.
import { expect, it } from 'vitest';
import { addUser, as, DEFAULT_SHOP, rows, rpc, world } from './attack/s5-kit';
import { addMember } from './deletion-kit';

const w = world();

async function managerWith(permissions: string[]): Promise<string> {
  const manager = await addUser(w.db, 'manager');
  await w.db.query(`insert into shop_roles (shop_id, id, name, permissions) values ($1, 'limited', 'Limited', $2)`, [DEFAULT_SHOP, permissions]);
  await rpc(w, w.owner, 'bo_set_member_role($1, $2, $3)', [DEFAULT_SHOP, manager, 'limited']);
  await addMember(w.db, DEFAULT_SHOP, 'm1', '+60123456789');
  return manager;
}
const credit = JSON.stringify({ request_id: 'c1', member_id: 'm1', kind: 'topup', amount_sen: 5000, method: 'cash', note: 'x' });
const points = JSON.stringify({ request_id: 'p1', member_id: 'm1', points: 500, note: 'x' });

it('credit, points and member totals need "members"', async () => {
  const manager = await managerWith([]);
  await expect(rpc(w, manager, 'bo_member_credit($1)', [credit])).rejects.toThrow(/no permission/);
  await expect(rpc(w, manager, 'bo_member_points_adjust($1)', [points])).rejects.toThrow(/no permission/);
  await expect(rpc(w, manager, 'bo_expire_points()')).rejects.toThrow(/no permission/);
  await expect(rpc(w, manager, 'bo_members_summary(now())')).rejects.toThrow(/no permission/);
  const [m] = await rows<{ b: number; c: number }>(w, `select points_balance as b, credit_balance_sen as c from members where id = 'm1'`);
  expect(m).toEqual({ b: 0, c: 0 });
});

it('someone with "members" can still do them', async () => {
  const manager = await managerWith(['members']);
  expect(await rpc(w, manager, 'bo_member_credit($1)', [credit])).toEqual({ balance: 5000 });
  expect(await rpc(w, manager, 'bo_member_points_adjust($1)', [points])).toEqual({ balance: 500 });
});

it('pre-orders need "edit_preorders", and loyalty rules cannot be changed without a permission', async () => {
  const manager = await managerWith([]);
  for (const f of ['bo_create_preorder', 'bo_update_preorder', 'bo_cancel_preorder']) {
    await expect(rpc(w, manager, `${f}($1)`, [JSON.stringify({ id: 'x', staff_id: 's' })])).rejects.toThrow(/no permission/);
  }
  await expect(as(w.db, manager, (tx) => tx.query(`update loyalty_settings set updated_at = now()`))).rejects.toThrow(/no permission/);
});

// Functions that decide for themselves who may call them, or that any signed-in person may call. Add one here only with a reason.
const OWN_CHECK = [
  'accept_invite', 'accept_invites', 'decline_invite', 'my_invites', // the invited person's own
  'bo_audit_list', // owners and managers; what a manager sees is cut down inside
  'bo_event_owed', // three totals, for a warning every screen may show
  'bo_import_abort', 'bo_import_chunk', 'bo_import_commit', 'bo_import_start', // the owner who started the import (app.import_job, app.import_owner)
  'bo_import_moved', 'bo_import_switched', // an owner of the shop (app.import_finished)
  'bo_import_limits', // only the caller's own account
  'bo_import_photos', 'bo_import_photo', // an owner of the moved shop (app.import_done_job, app.import_owner)
  'bo_my_permissions', 'is_owner', 'require_device', 'set_active_shop', 'latest_app_release',
  'create_shop', 'create_shop_accepting',
  'help_question', // anyone with a shop may send an unanswered help question; it reads nothing back
  'kitchen_mark', 'kitchen_state', // app.require_kitchen
  'bill_file_shop', // require_owner(): only answers the caller's own shop id
];
it('every other function a signed-in person can call checks a permission, the owner or the device', async () => {
  const open = await rows<{ f: string }>(
    w,
    `select distinct p.proname as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and has_function_privilege('authenticated', p.oid, 'execute')
        and p.prosrc !~ 'bo_permission|require_shop_owner|require_device|begin_action|role = ''owner''' order by 1`,
  );
  expect(open.map((x) => x.f).filter((f) => !OWN_CHECK.includes(f))).toEqual([]);
});

it('nobody signed in can write a table directly unless it asks for a permission', async () => {
  const open = await rows<{ t: string }>(
    w,
    `select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and (has_any_column_privilege('authenticated', c.oid, 'insert') or has_any_column_privilege('authenticated', c.oid, 'update')
          or has_table_privilege('authenticated', c.oid, 'delete'))
        and not exists (select 1 from pg_trigger g join pg_proc f on f.oid = g.tgfoid where g.tgrelid = c.oid and f.proname = 'bo_permission_trigger')
        and not exists (select 1 from pg_policy p where p.polrelid = c.oid and not p.polpermissive and p.polcmd in ('*', 'w')
                          and pg_get_expr(p.polqual, p.polrelid) ~ 'has_bo_permission')
      order by 1`,
  );
  expect(open).toEqual([]);
});

it('not even the owner can write a sale past the server\'s own checks', async () => {
  await expect(as(w.db, w.owner, (tx) => tx.query(`update sales set total_sen = 0`))).rejects.toThrow(/permission denied/);
});
