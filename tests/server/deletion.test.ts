// "Delete my shop": 30 days to change your mind, then the shop is closed (logins and personal details go, the business
// records stay read-only for 7 years), and after that purged, if the operator has switched purging on. And erasing one member.
import { beforeEach, describe, expect, it } from 'vitest';
import { addMember } from './deletion-kit';
import { addShop, addUser, as, DEFAULT_SHOP, dev, fx, orderAction, orderLine, place, body, randomUUID, rows, saleAction, world } from './attack/s5-kit';

const w = world();
const purging = (on: boolean) => w.db.query(`update app.deployment_config set purge_enabled = $1`, [on]);
// The operator's switch starts off, as on a new server.
beforeEach(async () => {
  await purging(false);
});

const call = <T = any>(user: string | null, sql: string, params: unknown[] = []) =>
  as(w.db, user, async (tx) => (await tx.query<{ r: T }>(`select ${sql} as r`, params)).rows[0]!.r);
const shopName = async () => (await rows<{ name: string }>(w, `select name from shops where id = $1`, [DEFAULT_SHOP]))[0]!.name;

/** Rows per table for one shop, over every table that has a shop_id. */
async function census(shop: string): Promise<Record<string, number>> {
  const tables = await rows<{ t: string }>(
    w,
    `select format('%I.%I', c.table_schema, c.table_name) as t from information_schema.columns c
       join information_schema.tables x using (table_schema, table_name)
      where c.column_name = 'shop_id' and c.table_schema in ('public', 'app') and x.table_type = 'BASE TABLE' order by 1`,
  );
  const out: Record<string, number> = {};
  for (const { t } of tables) {
    const n = (await rows<{ n: number }>(w, `select count(*)::int as n from ${t} where shop_id = $1`, [shop]))[0]!.n;
    if (n > 0) out[t] = n;
  }
  return out;
}

/** The 30 days are over: closes the shop, as the shop-purge function does. */
async function close(shop = DEFAULT_SHOP): Promise<void> {
  await w.db.query(`update app.shop_deletions set purge_after = now() - interval '1 second' where shop_id = $1`, [shop]);
  await w.db.query(`select public.close_shop($1)`, [shop]);
}
const sevenYearsLater = () => w.db.query(`update app.shop_deletions set retain_until = now() - interval '1 second' where closed_at is not null`);

async function busyShop(): Promise<void> {
  await dev(w, 'sync_push_sale', saleAction(randomUUID()));
  await dev(w, 'sync_push_order', orderAction(w, randomUUID(), [orderLine(randomUUID())]));
  await place(w, body(w));
  await addMember(w.db, DEFAULT_SHOP, 'm1', '+60123456789');
}

describe('deleting a shop', () => {
  it('only the owner can ask, with the shop name typed, even when lapsed; it can be cancelled', async () => {
    const manager = await addUser(w.db, 'manager');
    await expect(call(manager, 'bo_request_shop_deletion($1)', [await shopName()])).rejects.toThrow('not owner');
    await expect(call(w.t1, 'bo_deletion_status()')).rejects.toThrow('not owner');
    await expect(call(w.owner, 'bo_request_shop_deletion($1)', ['wrong'])).rejects.toThrow('the name does not match');
    await w.db.query(`update shops set plan = 'starter', plan_status = 'canceled', current_period_end = now() - interval '40 days', trial_ends_at = null where id = $1`, [DEFAULT_SHOP]);
    const asked = await call(w.owner, 'bo_request_shop_deletion($1)', [` ${(await shopName()).toUpperCase()} `]);
    const days = (new Date(asked.purgeAfter).getTime() - new Date(asked.requestedAt).getTime()) / 86_400_000;
    expect(days).toBeCloseTo(30, 3);
    expect(await call(w.owner, 'bo_cancel_shop_deletion()')).toMatchObject({ requestedAt: null, purgeAfter: null });
    const audit = await rows<{ action: string }>(w, `select action from audit_log where action like 'shop.%' order by at`);
    expect(audit.map((a) => a.action)).toEqual(['shop.delete_requested', 'shop.delete_cancelled']);
  });

  it('deletes nothing while the operator has not switched purging on, however it is called', async () => {
    await busyShop();
    await call(w.owner, 'bo_request_shop_deletion($1)', [await shopName()]);
    await close();
    await sevenYearsLater();
    const before = await census(DEFAULT_SHOP);
    // The function is given no shop to work on, so it touches no photo and no Stripe customer either.
    expect((await w.db.query<{ r: unknown[] }>(`select public.shops_due_for_purge() as r`)).rows[0]!.r).toEqual([]);
    await expect(w.db.query(`select public.purge_shop($1)`, [DEFAULT_SHOP])).rejects.toThrow('purging is switched off');
    expect(await census(DEFAULT_SHOP)).toEqual(before);
    expect(await rows(w, `select 1 from shops where id = $1`, [DEFAULT_SHOP])).toHaveLength(1);
    // Only the operator can switch it on.
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await expect(
        w.db.transaction(async (tx) => {
          await tx.query(`set local role ${role}`);
          await tx.query(`update app.deployment_config set purge_enabled = true`);
        }),
      ).rejects.toThrow(/permission denied/);
    }
  });

  it('purges nothing before the shop is closed and 7 years are over, and no API role can purge at all', async () => {
    await purging(true);
    await call(w.owner, 'bo_request_shop_deletion($1)', [await shopName()]);
    expect((await w.db.query<{ r: unknown[] }>(`select public.shops_due_for_purge() as r`)).rows[0]!.r).toEqual([]);
    await expect(w.db.query(`select public.purge_shop($1)`, [DEFAULT_SHOP])).rejects.toThrow('no deletion is due');
    await expect(w.db.query(`select public.close_shop($1)`, [DEFAULT_SHOP])).rejects.toThrow('no closing is due');
    await close();
    // Closed, and the 7 years have only just begun.
    expect((await w.db.query<{ r: unknown[] }>(`select public.shops_due_for_purge() as r`)).rows[0]!.r).toEqual([]);
    await expect(w.db.query(`select public.purge_shop($1)`, [DEFAULT_SHOP])).rejects.toThrow('no deletion is due');
    for (const who of [w.owner, w.t1, null]) {
      for (const sql of [`select public.purge_shop('${DEFAULT_SHOP}')`, `select public.shops_due_for_purge()`, `select public.close_shop('${DEFAULT_SHOP}')`, `select app.open_closed_shop('${DEFAULT_SHOP}', 'x@y.z')`]) {
        await expect(as(w.db, who, (tx) => tx.query(sql))).rejects.toThrow(/permission denied/);
      }
    }
  });

  it('then removes every row of that shop, its audit log and its logins, and nothing of another shop', async () => {
    await purging(true);
    await busyShop();
    const other = await addShop(w.db, 'Neighbour');
    const otherOwner = await addUser(w.db, 'owner', undefined, other);
    await as(w.db, otherOwner, (tx) => tx.query(`insert into categories (id, name) values ('n1', 'Theirs')`));
    await addMember(w.db, other, 'n-m1', '+60123456789');
    // An owner of both keeps the login.
    const both = await addUser(w.db, 'owner');
    await w.db.query(`insert into shop_members (shop_id, user_id, role) values ($1, $2, 'owner')`, [other, both]);
    const before = await census(other);
    expect(Object.keys(await census(DEFAULT_SHOP)).length).toBeGreaterThan(15);

    await call(w.owner, 'bo_request_shop_deletion($1)', [await shopName()]);
    await close();
    await sevenYearsLater();
    expect((await w.db.query<{ r: unknown[] }>(`select public.shops_due_for_purge() as r`)).rows[0]!.r).toEqual([{ shopId: DEFAULT_SHOP, stripeCustomerId: null }]);
    await w.db.query(`select public.purge_shop($1)`, [DEFAULT_SHOP]);

    expect(await census(DEFAULT_SHOP)).toEqual({});
    expect(await rows(w, `select 1 from shops where id = $1`, [DEFAULT_SHOP])).toEqual([]);
    const logins = (await rows<{ id: string }>(w, `select id from auth.users`)).map((r) => r.id);
    expect(logins).toEqual(expect.arrayContaining([otherOwner, both]));
    expect(logins).not.toContain(w.owner);
    expect(logins).not.toContain(w.t1);
    expect(await census(other)).toEqual(before);
    expect(await rows(w, `select purged_shop from app.shop_purges`)).toEqual([{ purged_shop: DEFAULT_SHOP }]);
    // The guards are back on.
    expect(await rows(w, `select 1 from pg_trigger where not tgisinternal and tgenabled = 'D'`)).toEqual([]);
    await expect(w.db.query(`delete from audit_log where shop_id = $1`, [other])).rejects.toThrow('append-only');
  });
});

describe('closing a shop', () => {
  it('removes logins and personal details, keeps the business records read-only, and can hand them over on request', async () => {
    await busyShop();
    await w.db.query(
      `insert into reservations (shop_id, id, outlet_id, name, phone, party_size, at, note, device_id, created_at, created_by)
       values ($1, 'r1', $2, 'Aisha', '+60123456789', 2, now(), 'window seat for Aisha', 'BO', now(), 'owner')`,
      [DEFAULT_SHOP, w.outlet],
    );
    await w.db.query(`insert into suppliers (shop_id, name, contact_person, phone, email) values ($1, 'Flour Sdn Bhd', 'Encik Rahim', '0199998888', 'rahim@example.test')`, [DEFAULT_SHOP]);
    const sales = async () => rows(w, `select id, total_sen from sales where shop_id = $1 order by id`, [DEFAULT_SHOP]);
    const before = await sales();
    expect(before.length).toBeGreaterThan(0);
    await call(w.owner, 'bo_request_shop_deletion($1)', [await shopName()]);
    await close();

    expect(await sales()).toEqual(before);
    const text = JSON.stringify(
      await Promise.all(['members', 'staff', 'reservations', 'suppliers', 'sales', 'audit_log', 'shop_members', 'app_users'].map((t) => rows(w, `select * from ${t} where shop_id = $1`, [DEFAULT_SHOP]))),
    );
    for (const secret of ['123456789', 'Aisha', 'Siti', 'birthday@', 'Rahim', '0199998888']) expect(text).not.toContain(secret);
    expect((await rows(w, `select name from suppliers where shop_id = $1`, [DEFAULT_SHOP]))[0]).toEqual({ name: 'Flour Sdn Bhd' });
    for (const u of [w.owner, w.t1]) expect(await rows(w, `select 1 from auth.users where id = $1`, [u])).toEqual([]);
    expect((await rows(w, `select app.shop_can_sync($1) as c`, [DEFAULT_SHOP]))[0]).toEqual({ c: false });
    const d = (await rows<{ y: number }>(w, `select extract(year from retain_until at time zone 'Asia/Kuala_Lumpur')::int - extract(year from closed_at at time zone 'Asia/Kuala_Lumpur')::int as y from app.shop_deletions`))[0]!;
    expect(d.y).toBe(8); // 1 January, after seven whole calendar years
    // The guards are back on.
    expect(await rows(w, `select 1 from pg_trigger where not tgisinternal and tgenabled = 'D'`)).toEqual([]);

    // On request, a person can read again; nothing can be changed.
    const back = await addUser(w.db, 'owner', undefined, await addShop(w.db, 'Elsewhere'));
    await w.db.query(`delete from shop_members where user_id = $1`, [back]);
    await w.db.query(`select app.open_closed_shop($1, $2)`, [DEFAULT_SHOP, `${back}@test.local`]);
    expect(await as(w.db, back, async (tx) => (await tx.query(`select id from sales`)).rows.length)).toBe(before.length);
    await expect(as(w.db, back, (tx) => tx.query(`insert into categories (id, name) values ('x1', 'New')`))).rejects.toThrow();
    await w.db.query(`select app.close_records_access($1)`, [DEFAULT_SHOP]);
    expect(await as(w.db, back, async (tx) => (await tx.query(`select id from sales`)).rows.length)).toBe(0);
  });
});

describe('erasing a member', () => {
  it('blanks the person, keeps the sale and the totals, and frees the phone number', async () => {
    await addMember(w.db, DEFAULT_SHOP, 'm1', '+60123456789');
    await addMember(w.db, DEFAULT_SHOP, 'm2', '+60198765432');
    await dev(w, 'sync_push_sale', saleAction(randomUUID()));
    const total = async () => (await rows(w, `select count(*)::int as n, sum(total_sen)::int as s from sales`))[0];
    const before = await total();
    await w.db.query(
      `insert into reservations (shop_id, id, outlet_id, name, phone, party_size, at, note, device_id, created_at, created_by)
       values ($1, 'r1', $2, 'Aisha', '+60123456789', 2, now(), 'window seat for Aisha', 'BO', now(), 'owner')`,
      [DEFAULT_SHOP, w.outlet],
    );
    await w.db.query(
      `insert into preorders (shop_id, id, device_id, customer_name, phone, pickup_at, notes, status, lines, frozen_lines, due_sen, version, created_at, updated_at, staff_id)
       values ($1, 'p1', 'T1', 'Aisha', '012-345 6789', now(), 'no nuts, Aisha', 'open', '[]', '[]', 450, 1, now(), now(), 'stf1')`,
      [DEFAULT_SHOP],
    );
    await call(w.owner, 'bo_erase_member($1)', ['m1']);
    await call(w.owner, 'bo_erase_member($1)', ['m2']);
    const gone = await rows(w, `select name, phone, email, birthday, notes, marketing_consent, active from members where id = 'm1'`);
    expect(gone).toEqual([{ name: 'Deleted member', phone: '+609900000001', email: null, birthday: null, notes: '', marketing_consent: false, active: false }]);
    expect(await total()).toEqual(before);
    const stored = JSON.stringify([await rows(w, `select * from members`), await rows(w, `select * from reservations`), await rows(w, `select * from preorders`), await rows(w, `select before, after from audit_log`)]);
    for (const secret of ['123456789', 'Aisha', 'birthday@', 'Siti']) expect(stored).not.toContain(secret);
    await addMember(w.db, DEFAULT_SHOP, 'm3', '+60123456789');
  });

  it('is for the owner of that shop, needs the credit settled and a shop that can write', async () => {
    await addMember(w.db, DEFAULT_SHOP, 'm1', '+60123456789');
    const manager = await addUser(w.db, 'manager');
    await expect(call(manager, 'bo_erase_member($1)', ['m1'])).rejects.toThrow('not owner');
    const other = await addShop(w.db, 'Neighbour');
    const otherOwner = await addUser(w.db, 'owner', undefined, other);
    await expect(call(otherOwner, 'bo_erase_member($1)', ['m1'])).rejects.toThrow('unknown member');
    await w.db.query(`update shops set plan = 'starter', plan_status = 'canceled', current_period_end = now() - interval '40 days', trial_ends_at = null where id = $1`, [DEFAULT_SHOP]);
    await expect(call(w.owner, 'bo_erase_member($1)', ['m1'])).rejects.toThrow();
  });
});
