// Attack: work the server does for every shop, and what one shop's imported data does to it.
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { boot, boss, type Kit, type Row } from './m1-kit';

let k: Kit;
beforeAll(async () => {
  k = await boot();
});

const day = '2026-01-01T00:00:00Z';
const member = (id: string, n: number): Row => ({ id, phone: `+601${String(10_000_000 + n)}`, name: 'M', notes: '', points_balance: 1, credit_balance_sen: 0,
  lifetime_spend_sen: 0, joined_on: '2026-01-01', marketing_consent: false, active: true, created_at: day, updated_at: day });
const points = (m: string, more: Row = {}): Row => ({ id: randomUUID(), member_id: m, request_id: randomUUID(), kind: 'earn', points: 1, expires_at: '2026-02-01T00:00:00Z', note: '', created_at: day, ...more });
const outlet = (): Row => ({ id: randomUUID(), name: 'O', code: 'O', address: '', phone: '', active: true, is_default: true, sort_order: 0, created_at: day, updated_at: day });

/** Is the lock that every change-logging write in every shop needs (7420001) held now? */
// The lock is one per shop since 20261225622000, so what is asked is whether the lock ANOTHER shop's write needs is held,
// or the old one for the whole server.
const CHANGE_LOCK = `select count(*)::int as n from pg_locks where locktype = 'advisory' and granted
  and ((classid = 7420001 and objsubid = 2 and objid::bigint = (hashtext($1)::bigint & 4294967295)) or (objid = 7420001 and objsubid = 1))`;

describe('the nightly points expiry', () => {
  it('does not keep every other shop from writing while it works through one shop', async () => {
    const { user, shop } = await k.newOwner();
    const N = 2000;
    const ids = Array.from({ length: N }, () => randomUUID());
    expect(await k.run(user, shop, { staff: [boss()], members: ids.map(member), points_ledger: ids.map((m) => points(m)) })).toMatchObject({ ok: true });
    const neighbour = (await k.newOwner('Neighbour')).shop;
    let held = -1;
    let ms = 0;
    await k.db.transaction(async (tx) => {
      const t0 = performance.now();
      await tx.query('select app.run_points_expiry()');
      ms = performance.now() - t0;
      held = (await tx.query<{ n: number }>(CHANGE_LOCK, [neighbour])).rows[0]!.n;
    });
    console.log(`M1: expiry took ${(ms / N).toFixed(3)} ms a member; one file can hold about 700,000 of them: ${Math.round(ms / N * 700)} s with the lock held`);
    // Still held when the last shop is done: it was taken at the first expired member and is let go only at the commit.
    expect(held).toBe(0);
  });

  it('gets past endless and impossible dates (held up)', async () => {
    const { user, shop } = await k.newOwner();
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const r = await k.run(user, shop, { staff: [boss()], members: ids.map((id, i) => ({ ...member(id, 5000 + i), points_balance: [2147483647, -2147483648, 5][i], created_at: 'infinity' })),
      points_ledger: [points(ids[0]!, { points: 2147483647, expires_at: '-infinity', created_at: 'infinity' }), points(ids[0]!, { points: 2147483647, expires_at: '-infinity' }),
        points(ids[1]!, { expires_at: '-infinity' }), points(ids[2]!, { expires_at: 'infinity' })],
      audit_log: [{ id: randomUUID(), at: 'infinity', action: 'x', entity: 'y' }, { id: randomUUID(), at: '-infinity', action: 'x', entity: 'y' }] });
    console.log('M1: endless dates accepted:', r.ok, r.problem, r.table);
    expect(r.ok).toBe(true);
    await k.db.query('select app.run_points_expiry()');
    await k.db.query('select app.audit_purge_all()');
    expect((await k.db.query('select * from audit_purge_runs where not ok')).rows).toEqual([]);
    await k.db.query('select public.report_snapshot($1, current_date, now())', [shop]).then(() => console.log('M1: report ok'), (e: Error) => console.log('M1: report fails:', e.message));
  });
});

describe('a commit and the shops beside it', () => {
  it('how long the change-log lock is held (measured)', async () => {
    const shop = (await k.newOwner()).shop;
    const t0 = performance.now();
    await k.db.transaction(async (tx) => {
      await tx.query(`insert into change_log (shop_id, table_name, row_id, op) select $1, 'members', gen_random_uuid()::text, 'upsert' from generate_series(1, 50000)`, [shop]);
      await tx.rollback();
    });
    const ms = performance.now() - t0;
    console.log(`M1: 50,000 change-log rows took ${Math.round(ms)} ms; 1,900,000 rows: ${Math.round(ms * 38 / 1000)} s with every shop's writes waiting`);
  });

  it('how long a file can make a commit last (measured), and that a refused one costs the same', async () => {
    const { user, shop } = await k.newOwner();
    const o = outlet();
    const sales = Array.from({ length: 18 }, (_, i) => ({ id: randomUUID(), request_id: randomUUID(), device_id: 'T1', receipt_no: `T1-${String(i + 1).padStart(6, '0')}`, staff_id: randomUUID(),
      created_at: day, source: 'counter', payment_method: 'cash', subtotal_sen: 0, promotion_discount_sen: 0, voucher_discount_sen: 0, manual_discount_sen: 0, sst_sen: 0, total_before_rounding_sen: 0,
      rounding_adjustment_sen: 0, total_sen: 0, voucher_status: 'none', manual_discount_reasons: [], status: 'completed', review_flags: [], outlet_id: o.id, order_type: 'takeaway', service_charge_sen: 0,
      service_charge_sst_sen: 0, deposit_sen: 0, applied_promotion_ids: Array.from({ length: 4600 }, () => randomUUID()) }));
    const mb = JSON.stringify(sales).length / 1024 / 1024;
    const u = await k.upload(user, shop, { staff: [boss()], outlets: [o], payment_types: [{ id: 'cash', name: 'Cash', kind: 'cash', opens_drawer: true, needs_reference: false, active: true, sort_order: 0, updated_at: day }], sales });
    const t0 = performance.now();
    const r = await k.call(user, 'bo_import_commit', u.args({}));
    const ms = performance.now() - t0;
    console.log('M1: commit answer', JSON.stringify({ ok: r.ok, problem: r.problem, table: r.table, differs: !!r.differences }), `${mb.toFixed(1)} MB took ${Math.round(ms)} ms; 400 MB: ${Math.round(ms / mb * 400 / 1000)} s`);
    expect(r.differences).toBeTruthy();
  });

  it('does not touch other callers’ rate counters inside its long transaction', async () => {
    const { user, shop } = await k.newOwner();
    const u = await k.upload(user, shop, { staff: [boss()] });
    await k.db.query(`insert into app.rate_counters values ('qr:menu:another-shops-table', now() - interval '2 days', 1)`);
    let hit = 0;
    for (let i = 0; i < 150; i++) {
      await k.db.transaction(async (tx) => {
        await tx.query('select setseed($1)', [i / 150]);
        await tx.exec('set local role authenticated');
        await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [user]);
        await tx.query('select public.bo_import_commit($1::jsonb)', [JSON.stringify(u.args({}).p)]);
        await tx.exec('reset role');
        if ((await tx.query(`select 1 from app.rate_counters where key = 'qr:menu:another-shops-table'`)).rows.length === 0) hit++;
        await tx.rollback();
      });
    }
    console.log(`M1: ${hit} of 150 commits held another shop's rate counter`);
    expect(hit).toBe(0);
  });
});

describe('removing an imported shop', () => {
  it('still works, also with a strange file (held up)', async () => {
    const { user, shop } = await k.newOwner('Gone');
    const other = await k.newOwner('Stays');
    const cat = randomUUID();
    const id = randomUUID();
    expect(await k.run(user, shop, { staff: [boss()], categories: [{ id: cat, name: 'c', sort_order: 0, active: true }], members: [member(id, 9000)], points_ledger: [points(id)] })).toMatchObject({ ok: true });
    const before = await k.picture(other.shop);
    await k.call(user, 'bo_request_shop_deletion', { p_confirm: 'Gone' });
    await k.db.query(`update app.shop_deletions set purge_after = now() - interval '1 day' where shop_id = $1`, [shop]);
    await k.db.query('select public.close_shop($1)', [shop]);
    await k.db.query(`update app.shop_deletions set retain_until = now() - interval '1 day' where shop_id = $1`, [shop]);
    await k.db.query('update app.deployment_config set purge_enabled = true');
    await k.db.query('select public.purge_shop($1)', [shop]);
    expect((await k.db.query('select 1 from shops where id = $1', [shop])).rows).toEqual([]);
    expect((await k.db.query('select 1 from app.import_jobs where shop_id = $1', [shop])).rows).toEqual([]);
    expect(await k.picture(other.shop)).toEqual(before);
  });
});
