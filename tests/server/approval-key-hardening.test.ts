import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createHmac } from 'node:crypto';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import * as fx from './fixtures';

/*
 * Who may set a staff PIN (and so the approval key made from it), and what an approval is bound to.
 * Staff: own1 (owner row), stf1 (Manager role), csh1 (Cashier), sup1 (Supervisor).
 */

let db: PGlite;
let owner: string;
let mgr: string;
let t1: string;
const server = sharedServer();
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const rows = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;

const PIN = (tag: string) => ({ saltB64: `salt-${tag}`, hashB64: `hash-${tag}`, iterations: 1000, proofKeyB64: Buffer.from(`key-${tag}`).toString('base64') });
const setPin = (user: string, id: string, tag: string) =>
  as(db, user, (tx) => tx.query(`update staff set pin = $2::jsonb where id = $1`, [id, JSON.stringify(PIN(tag))]));

beforeEach(async () => {
  db = server();
  ({ owner, t1 } = await fx.seedPushServer(db));
  await db.exec(`
    insert into staff (id, name, role, pin) values ('csh1', 'Cashier Cat', 'staff', '{}'), ('sup1', 'Super Sam', 'staff', '{}'), ('sml1', 'Small', 'staff', '{}');
    insert into shop_roles (id, shop_id, name, permissions, max_discount_pct) values
      ('lim', '${DEFAULT_SHOP}', 'Limited', array['staff','sell'], 5),
      ('small', '${DEFAULT_SHOP}', 'Small', array['sell'], 0),
      ('bigcap', '${DEFAULT_SHOP}', 'Big cap', array['sell'], 50);
    update staff set role_id = (select id from shop_roles where shop_id = staff.shop_id and preset = 'cashier') where id = 'csh1';
    update staff set role_id = (select id from shop_roles where shop_id = staff.shop_id and preset = 'supervisor') where id = 'sup1';
    update staff set role_id = 'small' where id = 'sml1';
  `);
  mgr = await addUser(db, 'manager');
  await db.query(`update shop_members set role_id = 'lim' where user_id = $1`, [mgr]);
});

describe('who may set a staff PIN', () => {
  it('a limited manager cannot set or reset the owner\'s PIN', async () => {
    await expect(setPin(mgr, 'own1', 'x')).rejects.toThrow(/owner/);
  });

  it('a limited manager cannot set the PIN of staff whose role holds more permissions or a bigger discount cap', async () => {
    await expect(setPin(mgr, 'csh1', 'x')).rejects.toThrow(/cannot set a PIN/);
    await expect(setPin(mgr, 'sup1', 'x')).rejects.toThrow(/cannot set a PIN/);
    await db.exec(`update staff set role_id = 'bigcap' where id = 'sml1'`);
    await expect(setPin(mgr, 'sml1', 'x')).rejects.toThrow(/cannot set a PIN/);
    expect(await one(`select pin from staff where id = 'csh1'`)).toEqual({ pin: {} });
    expect(await one(`select count(*)::int n from audit_log where action = 'staff.pin_set'`)).toEqual({ n: 0 });
  });

  it('a limited manager may set the PIN of staff within their own permissions and cap, and the audit row holds no PIN data', async () => {
    await setPin(mgr, 'sml1', 'ok');
    expect((await one<{ pin: { hashB64: string } }>(`select pin from staff where id = 'sml1'`)).pin.hashB64).toBe('hash-ok');
    const a = await rows<{ action: string; entity_id: string; actor_user: string | null; before: unknown; after: unknown }>(
      `select action, entity_id, actor_user, before, after from audit_log where action = 'staff.pin_set' order by id`);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ entity_id: 'sml1', actor_user: mgr });
    expect(JSON.stringify(a)).not.toMatch(/hash-ok|salt-ok|proofKey|key-ok|a2V5/);
  });

  it('a new staff member with a PIN: a limited manager may add one only within their own rights, the owner anyone', async () => {
    const add = (user: string, id: string, role: string) =>
      as(db, user, (tx) => tx.query(`insert into staff (id, name, role, pin) values ($1, 'N', $2, $3::jsonb)`, [id, role, JSON.stringify(PIN(id))]));
    // The default role of a new counter staff member is Cashier: more than this manager holds.
    await expect(add(mgr, 'n1', 'staff')).rejects.toThrow(/cannot set a PIN/);
    await expect(add(mgr, 'n2', 'owner')).rejects.toThrow(/owner/);
    await add(owner, 'n3', 'staff');
    await add(owner, 'n4', 'owner');
    expect((await rows(`select 1 from audit_log where action = 'staff.pin_set' and entity_id in ('n3', 'n4')`))).toHaveLength(2);
  });

  it('the owner sets anyone\'s PIN; a PIN change without a new value (a rename) is not a PIN set', async () => {
    await setPin(owner, 'csh1', 'a');
    await setPin(owner, 'own1', 'b');
    await as(db, mgr, (tx) => tx.query(`update staff set name = 'Renamed' where id = 'csh1'`)).catch(() => undefined);
    const n = await rows(`select 1 from audit_log where action = 'staff.pin_set'`);
    expect(n).toHaveLength(2);
  });

  it('a counter cannot change a PIN', async () => {
    await setPin(owner, 'csh1', 'kept');
    await as(db, t1, (tx) => tx.query(`update staff set pin = '{}'::jsonb where id = 'csh1'`)).catch(() => undefined);
    expect((await one<{ pin: { hashB64: string } }>(`select pin from staff where id = 'csh1'`)).pin.hashB64).toBe('hash-kept');
  });
});

describe('an approval is bound to the shop and the counter', () => {
  const cash = (id: string): fx.Json => ({ ...fx.cashAction(id, { staff_id: 'csh1' }), approved_by: 'sup1' });
  /** The money already moved: a proof that does not check out is kept and said, never accepted as proof. */
  const unproven = async (p: fx.Json) => {
    const n = () => fx.count(db, `select 1 from owner_flags where kind = 'approval_unverified'`);
    const before = await n();
    expect(await fx.push(db, t1, 'sync_push_cash', p)).toMatchObject({ status: 'ok' });
    expect(await n()).toBe(before + 1);
  };

  beforeEach(async () => {
    await fx.enrollKeys(db, 'csh1', 'sup1');
    await fx.push(db, t1, 'sync_push_shift', fx.shiftAction(fx.shift()));
  });

  it('a proof made for this shop and counter is accepted', async () => {
    expect(await fx.push(db, t1, 'sync_push_cash', fx.approve(cash('b1'), 'cash', 'sup1'))).toMatchObject({ status: 'ok' });
  });

  it('a proof made for another counter or another shop does not count', async () => {
    await unproven(fx.approve(cash('b2'), 'cash', 'sup1', Date.now(), { shopId: DEFAULT_SHOP, deviceId: 'T2' }));
    const other = await addShop(db);
    await unproven(fx.approve(cash('b3'), 'cash', 'sup1', Date.now(), { shopId: other, deviceId: 'T1' }));
  });

  it('the device and shop named inside the payload are not what counts', async () => {
    const forged = fx.approve(cash('b4'), 'cash', 'sup1', Date.now(), { shopId: DEFAULT_SHOP, deviceId: 'T2' });
    const proof = forged.approval_proof as fx.Json;
    // Claiming to be T1 in the payload changes nothing: the server signs over the authenticated device.
    await unproven({ ...forged, approval_proof: { ...proof, device_id: 'T1' } });
  });

  it('the old unbound message form is no longer accepted', async () => {
    const p = cash('b5');
    const ts = Date.now();
    const key = fx.testKey('sup1');
    const old = `tz1|cash|${p.action_id as string}|${(p.movement as fx.Json).sen as number}|sup1|${ts}`;
    const mac = createHmac('sha256', key).update(old).digest('hex');
    await unproven({ ...p, approval_proof: { device_id: 'T1', approver_id: 'sup1', ts, mac } });
  });

  it('the proof is compared as hashes: a MAC differing only in case is the same MAC, anything else is refused', async () => {
    const signed = () => fx.approve(cash('b6'), 'cash', 'sup1');
    const proof = signed().approval_proof as { mac: string };
    const good = signed();
    await unproven({ ...good, approval_proof: { ...proof, mac: proof.mac.slice(0, -1) + (proof.mac.endsWith('0') ? '1' : '0') } });
    const upper = fx.approve(cash('b7'), 'cash', 'sup1');
    const flagged = () => fx.count(db, `select 1 from owner_flags where kind = 'approval_unverified'`);
    const before = await flagged();
    expect(await fx.push(db, t1, 'sync_push_cash', { ...upper, approval_proof: { ...(upper.approval_proof as { mac: string }), mac: (upper.approval_proof as { mac: string }).mac.toUpperCase() } })).toMatchObject({ status: 'ok' });
    expect(await flagged()).toBe(before);
    // The check itself no longer compares the MAC text directly.
    const def = (await one<{ d: string }>(`select pg_get_functiondef('app.verify_approval(jsonb,text,text)'::regprocedure) as d`)).d;
    expect(def).toMatch(/sha256\(convert_to\(v_mac/);
    expect(def).not.toMatch(/return v_mac = /);
  });
});
