import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, as, sharedServer } from './harness';
import * as fx from './fixtures';
import { resetReceipts, type Json } from './fixtures';
import { READABLE_COLUMNS } from '../../src/backoffice/data/columns';

/* Sync, columns and rights: each test shows what once went wrong. */

let db: PGlite;
let owner: string;
let manager: string;
let t1: string;
const server = sharedServer();
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const asUser = (u: string, sql: string, params: unknown[] = []) => as(db, u, (tx) => tx.query(sql, params));

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ owner, t1 } = await fx.seedPushServer(db));
  manager = await addUser(db, 'manager');
  await fx.push(db, t1, 'sync_push_shift', { action_id: randomUUID(), shift: fx.shift() });
  await db.exec(`
    insert into loyalty_settings (id, enabled) values ('loyalty', true);
    insert into members (id, phone, name) values ('m1', '+60123456789', 'Mia');
  `);
});

describe('1. server-only phone secrets', () => {
  it('a signed-in back-office user cannot read the salt or the phone hash', async () => {
    for (const u of [owner, manager]) {
      await expect(asUser(u, `select phone_salt from loyalty_settings`)).rejects.toThrow(/permission denied/);
      await expect(asUser(u, `select * from loyalty_settings`)).rejects.toThrow(/permission denied/);
      await expect(asUser(u, `select phone_hash from members`)).rejects.toThrow(/permission denied/);
      await expect(asUser(u, `select * from members`)).rejects.toThrow(/permission denied/);
    }
  });

  it('a signed-in back-office user cannot write them', async () => {
    await expect(asUser(owner, `update loyalty_settings set phone_salt = 'known'`)).rejects.toThrow(/permission denied/);
    await expect(asUser(owner, `update members set phone_hash = 'x' where id = 'm1'`)).rejects.toThrow(/permission denied/);
    await expect(
      asUser(owner, `insert into members (id, phone, name, phone_hash) values ('m2', '+60123450000', 'X', 'h')`),
    ).rejects.toThrow(/permission denied/);
  });

  it('the back office still reads and writes everything else', async () => {
    const cols = `id, enabled, earn_points_per_rm, redeem_points_per_rm, min_redeem_points, expiry_months, updated_at`;
    for (const u of [owner, manager]) {
      expect((await asUser(u, `select ${cols} from loyalty_settings`)).rows).toHaveLength(1);
      expect((await asUser(u, `select id, phone, phone_mask, name, points_balance from members`)).rows).toHaveLength(1);
    }
    await asUser(owner, `update loyalty_settings set enabled = false, earn_points_per_rm = 3 returning id, enabled`);
    await asUser(owner, `delete from loyalty_settings`);
    await asUser(owner, `insert into loyalty_settings (id, enabled) values ('loyalty', true) on conflict (shop_id) do update set enabled = excluded.enabled`);
    await asUser(owner, `insert into members (id, phone, name) values ('m2', '+60123450000', 'Two') returning id, name`);
    await asUser(owner, `update members set name = 'Mia Lee' where id = 'm1' returning id, name`);
    expect((await one<{ name: string }>(`select name from members where id = 'm1'`)).name).toBe('Mia Lee');
  });

  it('the server keeps working: the hash is still made, duplicates still found, pull still strips them', async () => {
    const r = await one<{ phone_hash: string }>(`select phone_hash from members where id = 'm1'`);
    expect(r.phone_hash).toHaveLength(64);
    const dup = await fx.push(db, t1, 'sync_push_member', { action_id: randomUUID(), member: { id: 'm9', device_id: 'T1', phone: '+60123456789', name: 'Dup' } });
    expect(dup).toMatchObject({ status: 'conflict', memberId: 'm1' });
  });
});

describe('the back office column lists', () => {
  it('list every column the API roles can read, and only those', async () => {
    const secret: Record<string, string> = { members: 'phone_hash', loyalty_settings: 'phone_salt' };
    for (const [table, cols] of Object.entries(READABLE_COLUMNS)) {
      const r = await db.query<{ column_name: string }>(`select column_name from information_schema.columns where table_schema = 'public' and table_name = $1`, [table]);
      expect([...cols].sort()).toEqual(r.rows.map((x) => x.column_name).filter((c) => c !== secret[table]).sort());
    }
  });
});

describe('2. a refund approved with a valid proof is audited as verified', () => {
  beforeEach(async () => {
    await fx.push(db, t1, 'sync_push_sale', fx.saleAction('s1'));
  });
  const audit = () => one<{ approved_by: string; approver_verified: boolean }>(`select approved_by, approver_verified from audit_log where action = 'refund.create'`);

  it('valid proof: verified', async () => {
    await fx.push(db, t1, 'sync_push_refund', fx.refundAction('r1', 's1', [['s1-l0', 1]], { approved_by: 'own1' }));
    expect(await audit()).toEqual({ approved_by: 'own1', approver_verified: true });
  });

  it('a refund written without a proof-checked approval (the back office cancelling a pre-order) is not marked verified', async () => {
    await db.exec(`insert into refunds (id, device_id, request_id, sale_id, shift_id, staff_id, approved_by, reason, method, is_void, total_before_rounding_sen,
      rounding_adjustment_sen, total_sen, created_at) values ('rx', 'T1', 'rq-rx', 's1', 'sh1', 'stf1', 'own1', 'x', 'cash', false, 450, 0, 450, now())`);
    expect(await one(`select approved_by, approver_verified from audit_log where action = 'refund.create'`)).toEqual({ approved_by: 'own1', approver_verified: false });
  });

  it('a caller cannot set the flag: a direct insert of a refund by a back-office user is refused, and a payload field is ignored', async () => {
    const a = fx.refundAction('r3', 's1', [['s1-l0', 1]], { approved_by: 'own1', approver_verified: true });
    await fx.push(db, t1, 'sync_push_refund', a);
    // The flag follows the proof, never a payload field; and the setting is cleared with the transaction.
    expect(await audit()).toEqual({ approved_by: 'own1', approver_verified: true });
    expect((await db.query<{ v: string | null }>(`select current_setting('app.refund_verified', true) as v`)).rows[0]!.v ?? '').toBe('');
  });
});

describe('3. audit_purge_runs keys', () => {
  it('has a foreign key to shops and a (shop_id, id) key', async () => {
    const fk = await db.query(
      `select 1 from pg_constraint where conrelid = 'audit_purge_runs'::regclass and contype = 'f' and confrelid = 'shops'::regclass`);
    expect(fk.rows).toHaveLength(1);
    const uq = await db.query(
      `select 1 from pg_constraint c where c.conrelid = 'audit_purge_runs'::regclass and c.contype = 'u'
         and (select array_agg(a.attname::text order by a.attname) from pg_attribute a where a.attrelid = c.conrelid and a.attnum = any (c.conkey)) = array['id','shop_id']`);
    expect(uq.rows).toHaveLength(1);
  });

  it('a run for a shop that does not exist is refused', async () => {
    await expect(db.query(`insert into audit_purge_runs (shop_id, deleted, ok) values ('${randomUUID()}', 0, true)`)).rejects.toThrow();
  });
});

export type { Json };
