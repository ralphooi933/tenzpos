import { beforeEach, describe, expect, it } from 'vitest';
import { markPaired } from './fixtures';
import type { PGlite, Transaction } from '@electric-sql/pglite';
import { addAuthUser, addUser, as, sharedServer } from './harness';

async function seedCatalog(tx: PGlite | Transaction): Promise<void> {
  await tx.query(`insert into categories (id, name, sort_order, active) values ('c1', 'Bread', 0, true)`);
  await tx.query(
    `insert into items (id, name, category_id, photo_url, sort_order, active)
     values ('i1', 'Loaf', 'c1', null, 0, true)`,
  );
}

const insertVariant = (price = 450) =>
  `insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen,
     low_stock_threshold, is_clearance, clearance_of_variant_id, active)
   values ('v1', 'LOAF-1', 'i1', 'c1', 'Whole', ${price}, 200, 3, false, null, true)`;

describe('core schema', () => {
  let db: PGlite;
  let owner: string;
  let device: string;

  const server1 = sharedServer();
  beforeEach(async () => {
    db = server1();
    owner = await addUser(db, 'owner');
    device = await addUser(db, 'device', 'T1');
  });

  it('applies the migrations cleanly', async () => {
    const r = await db.query<{ n: number }>(
      `select count(*)::int as n from pg_tables where schemaname = 'public'
         and tablename in ('app_users','categories','items','variants','promotions','vouchers',
                           'staff','settings','change_log')`,
    );
    expect(r.rows[0]!.n).toBe(9);
    const rls = await db.query<{ n: number }>(
      `select count(*)::int as n from pg_tables where schemaname = 'public' and not rowsecurity`,
    );
    expect(rls.rows[0]!.n).toBe(0);
  });

  it('lets the owner insert and select a variant', async () => {
    const rows = await as(db, owner, async (tx) => {
      await seedCatalog(tx);
      await tx.query(insertVariant());
      return (await tx.query<{ sku: string; price_sen: number }>('select sku, price_sen from variants')).rows;
    });
    expect(rows).toEqual([{ sku: 'LOAF-1', price_sen: 450 }]);
  });

  it('hides variants from a device and rejects its inserts by RLS', async () => {
    await as(db, owner, async (tx) => {
      await seedCatalog(tx);
      await tx.query(insertVariant());
    });
    const seen = await as(db, device, async (tx) => (await tx.query('select * from variants')).rows);
    expect(seen).toHaveLength(0);
    await expect(
      as(db, device, (tx) => tx.query(`insert into categories (id, name, sort_order, active) values ('c2','X',1,true)`)),
    ).rejects.toThrow(/row-level security/);
  });

  it('denies anon any table access', async () => {
    await expect(as(db, null, (tx) => tx.query('select * from variants'))).rejects.toThrow(/permission denied/);
  });

  it('keeps change_log append-only even for the owner', async () => {
    await expect(as(db, owner, (tx) => tx.query('delete from change_log'))).rejects.toThrow(/permission denied/);
  });

  it('checks the device_id format on provisioning', async () => {
    const uid = await addAuthUser(db);
    await markPaired(db, uid);
    await expect(
      as(db, owner, (tx) => tx.query('select provision_device($1, $2)', [uid, 't1!'])),
    ).rejects.toThrow(/app_users_role_device_check/);
  });

  it('provisions a device that require_device recognises', async () => {
    const uid = await addAuthUser(db);
    await markPaired(db, uid);
    await as(db, owner, (tx) => tx.query('select provision_device($1, $2)', [uid, 'T2']));
    const r = await as(db, uid, (tx) => tx.query<{ d: string }>('select require_device() as d'));
    expect(r.rows[0]!.d).toBe('T2');
  });

  it('only lets the owner provision or revoke devices', async () => {
    await expect(as(db, device, (tx) => tx.query(`select revoke_device('T1')`))).rejects.toThrow(/rejected: /);
    await expect(
      as(db, device, (tx) => tx.query('select provision_device($1, $2)', [device, 'T9'])),
    ).rejects.toThrow(/rejected: /);
  });

  it('require_device returns the device id, rejects the owner and revoked devices', async () => {
    const r = await as(db, device, (tx) => tx.query<{ d: string }>('select require_device() as d'));
    expect(r.rows[0]!.d).toBe('T1');
    await expect(as(db, owner, (tx) => tx.query('select require_device()'))).rejects.toThrow(
      'rejected: not a device',
    );
    await as(db, owner, (tx) => tx.query(`select revoke_device('T1')`));
    await expect(as(db, device, (tx) => tx.query('select require_device()'))).rejects.toThrow(
      'rejected: device revoked',
    );
  });

  it('logs insert, update and delete in change_log with increasing seq', async () => {
    await as(db, owner, async (tx) => {
      await seedCatalog(tx);
      await tx.query(insertVariant());
    });
    await as(db, owner, (tx) => tx.query(`update variants set price_sen = 500 where id = 'v1'`));
    await db.query(`delete from variants where id = 'v1'`);
    const log = await as(db, owner, (tx) =>
      tx.query<{ seq: string; op: string }>(
        `select seq::text as seq, op from change_log where table_name = 'variants' and row_id = 'v1' order by seq`,
      ),
    );
    expect(log.rows.map((r) => r.op)).toEqual(['upsert', 'upsert', 'delete']);
    const seqs = log.rows.map((r) => Number(r.seq));
    expect(seqs[0]! < seqs[1]! && seqs[1]! < seqs[2]!).toBe(true);
  });

  it('rejects a voucher code that is not normalised', async () => {
    await expect(
      as(db, owner, (tx) =>
        tx.query(
          `insert into vouchers (id, code, kind, min_spend_sen, expires_at, max_uses, used_count, active)
           values ('vc1', ' rm5off', '{"type":"amount","sen":500}', 0, null, 1, 0, true)`,
        ),
      ),
    ).rejects.toThrow(/vouchers_code_check/);
  });

  it('rejects a negative price', async () => {
    await expect(
      as(db, owner, async (tx) => {
        await seedCatalog(tx);
        await tx.query(insertVariant(-1));
      }),
    ).rejects.toThrow(/variants_price_sen_check/);
  });
});
