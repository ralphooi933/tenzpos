// Attack round 3, hosted service: accounts, trials, pairing, deletion, over the real migrations.
import { describe, expect, it } from 'vitest';
import { createPairingHandler, type PairingDeps } from '../../../supabase/functions/_shared/pairing/handlers.ts';
import { TERMS_VERSION } from '../../../src/shared/terms';
import { addMember } from '../deletion-kit';
import { addAuthUser, addUser, as, DEFAULT_SHOP, rows, rpc, world } from './s5-kit';

const w = world();
const newShop = (user: string, name: string) => rpc<string>(w, user, 'create_shop_accepting($1, $2)', [name, TERMS_VERSION]);

describe('m3: accounts', () => {
  it('H4a: an owner can take away a member or an invitation', async () => {
    const fns = await rows<{ f: string }>(
      w,
      `select p.oid::regprocedure::text as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and has_function_privilege('authenticated', p.oid, 'execute')
          and p.prosrc ~* 'delete from (public\\.)?shop_(members|invites)' and p.proname <> 'accept_invites'`,
    );
    const tables = await rows<{ ok: boolean }>(w, `select has_table_privilege('authenticated', 'public.shop_members', 'delete') as ok`);
    expect(fns.length > 0 || tables[0]!.ok).toBe(true);
  });

  it('H4b: a manager can at least be reduced to a role with no permissions (the only way to shut one out today)', async () => {
    const manager = await addUser(w.db, 'manager');
    await w.db.query(`insert into shop_roles (shop_id, id, name, permissions) values ($1, 'none', 'Nothing', '{}')`, [DEFAULT_SHOP]);
    await rpc(w, w.owner, 'bo_set_member_role($1, $2, $3)', [DEFAULT_SHOP, manager, 'none']);
    await addMember(w.db, DEFAULT_SHOP, 'm1', '+60123456789');
    const seen: string[] = [];
    for (const t of ['sales', 'members', 'staff', 'items', 'settings', 'stock_movements', 'refunds', 'shifts', 'suppliers', 'preorders', 'audit_log', 'app_users']) {
      const n = await as(w.db, manager, async (tx) => (await tx.query(`select 1 from ${t} limit 1`)).rows.length).catch(() => 0);
      if (n) seen.push(t);
    }
    const person = await as(w.db, manager, async (tx) => (await tx.query(`select name, email, birthday, notes from members`)).rows).catch((e: Error) => e.message);
    const phone = await as(w.db, manager, async (tx) => (await tx.query(`select phone from members`)).rows).catch((e: Error) => e.message);
    console.log('PROBE zero-permission manager still reads:', seen.join(', ') || 'nothing', JSON.stringify(person), JSON.stringify(phone));
    expect(seen).not.toContain('members');
  });

  it('H5a: a stranger cannot put a new customer into their own shop before the customer has one', async () => {
    const attacker = await addAuthUser(w.db, 'attacker@evil.test');
    const trap = await newShop(attacker, 'Kedai Aminah');
    await rpc(w, attacker, 'invite_member($1, $2, $3)', [trap, 'aminah@shop.test', 'manager']);
    const victim = await addAuthUser(w.db, 'aminah@shop.test');
    // What the back office does on every sign-in, before anything is shown.
    await rpc(w, victim, 'accept_invites()');
    const who = await rpc<{ shopId: string | null; shops: unknown[] }>(w, victim, 'bo_whoami()');
    // shops not empty: "Name your shop" never shows, and everything typed goes into the attacker's shop.
    expect(who).toMatchObject({ shopId: null, shops: [] });
  });

  it('H5b: a stranger cannot use up someone else\'s ten shops', async () => {
    const attacker = await addAuthUser(w.db, 'attacker@evil.test');
    const victim = await addAuthUser(w.db, 'aminah@shop.test');
    for (let i = 0; i < 10; i++) await rpc(w, attacker, 'invite_member($1, $2, $3)', [await newShop(attacker, `Trap ${i}`), 'aminah@shop.test', 'owner']);
    await rpc(w, victim, 'accept_invites()');
    await expect(newShop(victim, 'Kedai Aminah')).resolves.toMatch(/-/);
  });

  it('H7: one person gets one free trial', async () => {
    const user = await addAuthUser(w.db, 'thrifty@shop.test');
    const first = await newShop(user, 'First');
    await w.db.query(`update shops set trial_ends_at = now() - interval '8 days' where id = $1`, [first]);
    const second = await newShop(user, 'Second').catch(() => null);
    const again = second ? await rows(w, `select 1 from shops where id = $1 and plan_status = 'trialing' and trial_ends_at > now()`, [second]) : [];
    expect(again).toHaveLength(0);
  });
});

describe('m3: deletion', () => {
  it('H3a: the server remembers that a leaving shop is still being charged', async () => {
    await w.db.query(`update shops set plan = 'starter', plan_status = 'active', current_period_end = now() + interval '5 days', stripe_customer_id = 'cus_1', stripe_subscription_id = 'sub_1' where id = $1`, [DEFAULT_SHOP]);
    const [{ name }] = (await rows<{ name: string }>(w, `select name from shops where id = $1`, [DEFAULT_SHOP])) as [{ name: string }];
    await rpc(w, w.owner, 'bo_request_shop_deletion($1)', [name]);
    // The page closed, or the call to billing-portal failed. Nothing anywhere says the renewal still has to be stopped.
    const status = await rpc<Record<string, unknown>>(w, w.owner, 'bo_deletion_status()');
    const cols = await rows<{ c: string }>(w, `select column_name as c from information_schema.columns where table_name in ('shop_deletions', 'shops') and column_name ~ 'renew|cancel'`);
    expect(Object.keys(status).some((k) => /renew|subscription|cancel/i.test(k)) || cols.length > 0).toBe(true);
  });

  it('H3c: a shop waiting to be deleted cannot start a new subscription', async () => {
    const [{ name }] = (await rows<{ name: string }>(w, `select name from shops where id = $1`, [DEFAULT_SHOP])) as [{ name: string }];
    await rpc(w, w.owner, 'bo_request_shop_deletion($1)', [name]);
    const [r] = await rows<{ r: { status: string } }>(w, `select public.billing_begin_checkout($1, 'price_m') as r`, [DEFAULT_SHOP]);
    expect(r!.r.status).not.toBe('ok');
  });

  it('erasing a member leaves no name, email or phone in any table', async () => {
    await addMember(w.db, DEFAULT_SHOP, 'm1', '+60123456789');
    await w.db.query(`update members set name = 'Zubaidah' where id = 'm1'`);
    await rpc(w, w.owner, 'bo_erase_member($1)', ['m1']);
    const tables = await rows<{ t: string }>(w, `select format('%I.%I', schemaname, tablename) as t from pg_tables where schemaname in ('public', 'app')`);
    const hits: string[] = [];
    for (const { t } of tables) {
      if ((await rows(w, `select 1 from ${t} x where x::text ~ 'Siti|Zubaidah|birthday@example|123456789' limit 1`)).length) hits.push(t);
    }
    expect(hits).toEqual([]);
  });
});

describe('m3: pairing limits', () => {
  const deps = {
    redeem: async (hash: string, ip: string) => (await rows<{ r: { status: string } }>(w, `select public.device_pair_redeem($1, $2) as r`, [hash, ip]))[0]!.r,
  } as unknown as PairingDeps;
  const guess = async (headers: Record<string, string>) =>
    (await createPairingHandler(deps)(new Request('https://x.test/f', { method: 'POST', headers, body: JSON.stringify({ action: 'redeem', code: 'ABCD-EFGH' }) }))).status;

  it('H8a: without proxy headers, ten bad guesses by one stranger do not stop every tablet', async () => {
    for (let i = 0; i < 10; i++) await guess({});
    expect(await guess({})).toBe(400); // another person's tablet: same empty address
  });

  it('H8b: one IPv6 customer line cannot close pairing for every shop', async () => {
    let limited = 0;
    for (let i = 0; i < 300; i++) if ((await guess({ 'cf-connecting-ip': `2001:db8:1:2::${i.toString(16)}` })) === 429) limited++;
    // The next tablet, in another shop on another line, within the same minute. (Repeating it each minute costs 5 requests a second.)
    expect({ limited, nextTablet: await guess({ 'cf-connecting-ip': '203.0.113.9' }) }).not.toEqual({ limited: 0, nextTablet: 429 });
  });
});
