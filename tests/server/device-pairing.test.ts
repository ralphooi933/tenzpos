// An owner adds a tablet from the Devices page: the server makes its login and gives a short-lived, one-time pairing
// code that hands the login to the tablet. These drive the real handler over the real database functions.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createPairingHandler, type PairingDeps } from '../../supabase/functions/_shared/pairing/handlers.ts';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });

const rows = async <T>(db: PGlite, sql: string, p: unknown[] = []) => (await db.query<T>(sql, p)).rows;

/** The Edge Function's dependencies over PGlite; "admin" auth calls write auth.users directly. */
function deps(db: PGlite, passwords = new Map<string, string>()): PairingDeps {
  const service = async <T>(sql: string, p: unknown[]) => (await db.query<{ r: T }>(sql, p)).rows[0]!.r;
  return {
    emailDomain: 'devices.test',
    authenticate: async (t) => (t.startsWith('jwt:') ? { id: t.slice(4) } : null),
    start: async (token, shopId, deviceId, kind) =>
      as(db, token.slice(4), async (tx) => (await tx.query<{ r: { id: string; userId: string | null } }>(`select bo_pair_start($1, $2, $3) as r`, [shopId, deviceId, kind])).rows[0]!.r),
    createUser: async (email, password) => {
      const id = randomUUID();
      await db.query(`insert into auth.users (id, email) values ($1, $2)`, [id, email]);
      passwords.set(id, password);
      return id;
    },
    bind: async (id, userId, codeHash) => service(`select public.device_pair_bind($1, $2, $3) as r`, [id, userId, codeHash]),
    deleteUser: async (id) => void (await db.query(`delete from auth.users where id = $1`, [id])),
    redeem: async (codeHash, ip) => service(`select public.device_pair_redeem($1, $2) as r`, [codeHash, ip]),
    setPassword: async (id, password) => {
      passwords.set(id, password);
      return (await db.query<{ email: string }>(`select email from auth.users where id = $1`, [id])).rows[0]!.email;
    },
  };
}

async function call(d: PairingDeps, body: unknown, token: string | null, ip = '1.2.3.4') {
  const res = await createPairingHandler(d)(
    new Request('https://x.test/f', { method: 'POST', body: JSON.stringify(body), headers: { 'x-forwarded-for': ip, ...(token ? { authorization: `Bearer ${token}` } : {}) } }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

const create = (d: PairingDeps, user: string, deviceId = 'T1', shop = DEFAULT_SHOP, kind = 'device') =>
  call(d, { action: 'create', shop_id: shop, device_id: deviceId, kind }, `jwt:${user}`);
const redeem = (d: PairingDeps, code: string, ip?: string) => call(d, { action: 'redeem', code }, null, ip);

describe('adding a tablet', () => {
  it('makes a login bound to this shop and device id, and a code that hands it over exactly once', async () => {
    const db = server();
    const passwords = new Map<string, string>();
    const d = deps(db, passwords);
    const owner = await addUser(db, 'owner');
    const made = await create(d, owner);
    expect(made.status).toBe(200);
    expect(made.body.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(new Date(made.body.expiresAt!).getTime() - Date.now()).toBeGreaterThan(8 * 60_000);
    expect(new Date(made.body.expiresAt!).getTime() - Date.now()).toBeLessThanOrEqual(10 * 60_000 + 5000);
    const [bound] = await rows<{ user_id: string; shop_id: string; role: string; device_id: string }>(db, `select * from app_users`);
    expect(bound).toMatchObject({ shop_id: DEFAULT_SHOP, role: 'device', device_id: 'T1' });
    const before = passwords.get(bound!.user_id)!;
    expect(before.length).toBeGreaterThanOrEqual(32);

    // Typed in lower case, with spaces.
    const got = await redeem(d, ` ${made.body.code!.toLowerCase().replace('-', ' ')} `);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ deviceId: 'T1' });
    expect(got.body.email).toMatch(/@devices\.test$/);
    expect(got.body.password).toBe(passwords.get(bound!.user_id));
    expect(got.body.password).not.toBe(before);
    expect((await redeem(d, made.body.code!)).status).toBe(400);

    const audit = await rows<{ action: string; actor_user: string | null }>(db, `select action, actor_user from audit_log where action like 'device.%' order by at`);
    expect(audit.map((a) => a.action)).toEqual(['device.pair_code', 'device.paired']);
    expect(audit[0]!.actor_user).toBe(owner);
    // The code and the password are stored nowhere.
    const stored = JSON.stringify(await rows(db, `select * from app.device_pairings`)) + JSON.stringify(await rows(db, `select * from audit_log`));
    expect(stored).not.toContain(made.body.code!.replace('-', ''));
    expect(stored).not.toContain(got.body.password!);
  });

  it('refuses a wrong, expired or revoked code', async () => {
    const db = server();
    const d = deps(db);
    const owner = await addUser(db, 'owner');
    expect((await redeem(d, 'ABCD-EFGH')).status).toBe(400);
    const a = await create(d, owner, 'T1');
    await db.query(`update app.device_pairings set expires_at = now() - interval '1 second'`);
    expect((await redeem(d, a.body.code!)).status).toBe(400);
    const b = await create(d, owner, 'T2');
    await db.query(`update app_users set revoked_at = now() where device_id = 'T2'`);
    expect((await redeem(d, b.body.code!)).status).toBe(400);
  });

  it('asking again before the tablet used the code reuses the login and kills the old code', async () => {
    const db = server();
    const d = deps(db);
    const owner = await addUser(db, 'owner');
    const a = await create(d, owner);
    const b = await create(d, owner);
    expect(b.status).toBe(200);
    expect((await rows(db, `select 1 from auth.users where email like '%@devices.test'`))).toHaveLength(1);
    expect((await redeem(d, a.body.code!)).status).toBe(400);
    expect((await redeem(d, b.body.code!)).status).toBe(200);
    // Now the tablet is in use: its id is taken until it is revoked; then the new login replaces the old one.
    expect(await create(d, owner)).toMatchObject({ status: 400, body: { error: 'device id in use' } });
    const [old] = await rows<{ user_id: string }>(db, `select user_id from app_users`);
    await db.query(`update app_users set revoked_at = now()`);
    expect((await create(d, owner)).status).toBe(200);
    expect(await rows(db, `select 1 from auth.users where id = $1`, [old!.user_id])).toHaveLength(0);
    expect(await rows(db, `select device_id, revoked_at from app_users`)).toEqual([{ device_id: 'T1', revoked_at: null }]);
  });

  it('cannot make a login for another shop, and needs the settings permission and a writable shop', async () => {
    const db = server();
    const d = deps(db);
    const owner = await addUser(db, 'owner');
    const other = await addShop(db, 'Theirs');
    expect(await create(d, owner, 'T1', other)).toMatchObject({ status: 400, body: { error: 'not your shop' } });
    const cashier = await addUser(db, 'manager');
    await db.query(`update shop_members set role_id = (select id from shop_roles where shop_id = $1 and preset = 'cashier') where user_id = $2`, [DEFAULT_SHOP, cashier]);
    expect(await create(d, cashier)).toMatchObject({ status: 400, body: { error: 'no permission (settings)' } });
    const staff = await addUser(db, 'staff');
    expect((await create(d, staff)).status).toBe(400);
    expect((await call(d, { action: 'create', shop_id: DEFAULT_SHOP, device_id: 'T1' }, null)).status).toBe(401);
    expect(await create(d, owner, 'BO')).toMatchObject({ status: 400 });
    await db.query(`update shops set plan = 'starter', plan_status = 'canceled', current_period_end = now() - interval '30 days', trial_ends_at = null where id = $1`, [DEFAULT_SHOP]);
    expect((await create(d, owner)).status).toBe(402);
    expect(await rows(db, `select 1 from app_users`)).toHaveLength(0);
    expect(await rows(db, `select 1 from auth.users where email like '%@devices.test'`)).toHaveLength(0);
  });

  it('is rate limited: codes per shop, and guesses per address', async () => {
    const db = server();
    const d = deps(db);
    const owner = await addUser(db, 'owner');
    await db.query(`update app.deployment_config set billing_mode = 'selfhost'`); // no device limit: this is about the code rate
    for (let i = 0; i < 10; i++) expect((await create(d, owner, `T${i}`)).status).toBe(200);
    expect((await create(d, owner, 'T99')).status).toBe(429);
    for (let i = 0; i < 10; i++) expect((await redeem(d, 'ZZZZ-ZZZZ', '9.9.9.9')).status).toBe(400);
    expect((await redeem(d, 'ZZZZ-ZZZZ', '9.9.9.9')).status).toBe(429);
    expect((await redeem(d, 'ZZZZ-ZZZZ', '8.8.8.8')).status).toBe(400);
  });

  it('gives no API role the service functions or the pairing table', async () => {
    const db = server();
    const owner = await addUser(db, 'owner');
    for (const sql of [
      `select public.device_pair_bind(gen_random_uuid(), gen_random_uuid(), 'x')`,
      `select public.device_pair_redeem('x', 'y')`,
      `select * from app.device_pairings`,
      `select * from app.rate_counters`,
    ]) {
      await expect(as(db, owner, (tx) => tx.query(sql))).rejects.toThrow(/permission denied/);
      await expect(as(db, null, (tx) => tx.query(sql))).rejects.toThrow(/permission denied/);
    }
  });
});
