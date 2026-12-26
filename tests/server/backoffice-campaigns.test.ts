import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, as, sharedServer } from './harness';

interface Change { table: string; id: string; op: string; row: Record<string, unknown> | null }

describe('campaigns on the server', () => {
  let db: PGlite;
  let owner: string;
  let device: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    owner = await addUser(db, 'owner');
    device = await addUser(db, 'device', 'T1');
  });

  const insertCampaign = (tx: { query: PGlite['query'] }, over: Record<string, unknown> = {}) => {
    const c = { id: 'c1', days: null as number[] | null, st: null as string | null, et: null as string | null, ...over };
    const custom = c.days !== null || c.st !== null || c.et !== null;
    return tx.query(
      `insert into campaigns (id, name, starts_at, ends_at, days_of_week, start_time, end_time, time_limitation_type)
       values ($1, 'Raya', '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', $2, $3, $4, $5)`,
      [c.id, c.days, c.st, c.et, custom ? 'custom' : 'all_time'],
    );
  };
  const insertPromo = (tx: { query: PGlite['query'] }, id: string, campaignId: string) =>
    tx.query(
      `insert into promotions (id, name, rule, scope, campaign_id, discount_type)
       values ($1, 'P', '{"type":"percent_off","bp":1000}', '{"kind":"cart"}', $2, 'bill_discount')`,
      [id, campaignId],
    );

  it('lets the owner create, update and delete a campaign', async () => {
    await as(db, owner, (tx) => insertCampaign(tx));
    await as(db, owner, (tx) => tx.query(`update campaigns set active = false where id = 'c1'`));
    expect((await db.query<{ active: boolean }>(`select active from campaigns`)).rows[0]!.active).toBe(false);
    await as(db, owner, (tx) => tx.query(`delete from campaigns where id = 'c1'`));
    expect((await db.query(`select 1 from campaigns`)).rows).toHaveLength(0);
  });

  it('refuses a tablet and anon writing, and anon reading', async () => {
    await expect(as(db, device, (tx) => insertCampaign(tx))).rejects.toThrow(/row-level security/);
    await expect(as(db, null, (tx) => insertCampaign(tx))).rejects.toThrow(/permission denied/);
    await expect(as(db, null, (tx) => tx.query(`select * from campaigns`))).rejects.toThrow(/permission denied/);
    await insertCampaign(db);
    expect((await as(db, device, (tx) => tx.query(`select 1 from campaigns`))).rows).toHaveLength(0);
  });

  it('checks the schedule', async () => {
    await expect(insertCampaign(db, { days: [] })).rejects.toThrow(/campaigns_days_of_week_nonempty/);
    await expect(insertCampaign(db, { st: '09:00' })).rejects.toThrow(/campaigns_time_pair/);
    await expect(insertCampaign(db, { st: '18:00', et: '09:00' })).rejects.toThrow(/campaigns_time_order/);
    await expect(insertCampaign(db, { st: '9am', et: '18:00' })).rejects.toThrow(/campaigns_start_time_check/);
    await expect(
      db.query(`insert into campaigns (id, name, starts_at, ends_at) values ('x', 'X', '2026-12-01T00:00:00Z', '2026-11-01T00:00:00Z')`),
    ).rejects.toThrow(/campaigns_window_check/);
    await expect(
      db.query(`insert into campaigns (id, name, starts_at, ends_at) values ('x', ' ', '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z')`),
    ).rejects.toThrow(/check/);
    await insertCampaign(db, { days: [1, 2], st: '09:00', et: '18:00' });
  });

  it('allows a campaign that never ends and one that ends the day it starts', async () => {
    await db.query(`insert into campaigns (id, name, starts_at) values ('n', 'Never', '2026-11-01T00:00:00Z')`);
    await db.query(`insert into campaigns (id, name, starts_at, ends_at) values ('e', 'Same', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`);
    expect((await db.query<{ ends_at: string | null }>(`select ends_at from campaigns where id = 'n'`)).rows[0]!.ends_at).toBeNull();
  });

  it('keeps the time limitation type in step with the schedule columns', async () => {
    await expect(
      db.query(`insert into campaigns (id, name, starts_at, time_limitation_type, days_of_week) values ('x', 'X', '2026-11-01T00:00:00Z', 'all_time', array[1])`),
    ).rejects.toThrow(/campaigns_time_limitation/);
    await expect(
      db.query(`insert into campaigns (id, name, starts_at, time_limitation_type) values ('x', 'X', '2026-11-01T00:00:00Z', 'custom')`),
    ).rejects.toThrow(/campaigns_time_limitation/);
    await expect(
      db.query(`insert into campaigns (id, name, starts_at, time_limitation_type) values ('x', 'X', '2026-11-01T00:00:00Z', 'sometimes')`),
    ).rejects.toThrow(/check/);
  });

  it('checks description, trigger, audience, location and image', async () => {
    const base = `insert into campaigns (id, name, starts_at, %c) values ('x', 'X', '2026-11-01T00:00:00Z', %v)`;
    const ins = (col: string, val: string) => db.query(base.replace('%c', col).replace('%v', val));
    await expect(ins('description', `'${'x'.repeat(501)}'`)).rejects.toThrow(/check/);
    await ins('description', `'${'x'.repeat(500)}'`);
    await db.query(`delete from campaigns`);
    await expect(ins('trigger_type', `'on_payment'`)).rejects.toThrow(/check/);
    await expect(ins('target_audience_type', `'vip'`)).rejects.toThrow(/check/);
    await expect(ins('target_audience_config', `'[]'::jsonb`)).rejects.toThrow(/check/);
    await expect(ins('location_scope', `'selected'`)).rejects.toThrow(/campaigns_location_check/);
    await expect(ins('promotion_image', `'  '`)).rejects.toThrow(/check/);
    await db.query(`insert into campaigns (id, name, starts_at, location_scope, location_ids, target_audience_type, promotion_image)
                    values ('y', 'Y', '2026-11-01T00:00:00Z', 'selected', array['kl'], 'member_segment', 'https://x.test/a.png')`);
  });

  it('lets a tablet pull campaigns, and the conditions that belong to them', async () => {
    await insertCampaign(db);
    await insertPromo(db, 'p1', 'c1');
    const page = (await as(db, device, (tx) => tx.query<{ r: { changes: Change[] } }>(`select sync_pull(0::bigint) as r`))).rows[0]!.r;
    const camp = page.changes.find((c) => c.table === 'campaigns');
    expect(camp).toMatchObject({
      id: 'c1', op: 'upsert',
      row: { name: 'Raya', active: true, is_draft: false, time_limitation_type: 'all_time', target_audience_type: 'all', trigger_type: 'making_order' },
    });
    expect(page.changes.find((c) => c.table === 'promotions')!.row).toMatchObject({
      campaign_id: 'c1', discount_type: 'bill_discount', display_order: 0, optional_settings: {},
    });
  });

  it('deletes a campaign’s conditions with it, and syncs every deletion', async () => {
    await insertCampaign(db);
    await insertCampaign(db, { id: 'c2' });
    await insertPromo(db, 'p1', 'c1');
    await insertPromo(db, 'p2', 'c1');
    await insertPromo(db, 'p3', 'c2');
    const cursor = (await db.query<{ m: string }>(`select max(seq)::text as m from change_log`)).rows[0]!.m;
    await as(db, owner, (tx) => tx.query(`delete from campaigns where id = 'c1'`));
    expect((await db.query(`select id from promotions order by id`)).rows).toEqual([{ id: 'p3' }]);
    const page = (await as(db, device, (tx) => tx.query<{ r: { changes: Change[] } }>(`select sync_pull($1::bigint) as r`, [cursor]))).rows[0]!.r;
    expect(page.changes.filter((c) => c.op === 'delete').map((c) => `${c.table}:${c.id}`).sort()).toEqual([
      'campaigns:c1', 'promotions:p1', 'promotions:p2',
    ]);
  });
});
