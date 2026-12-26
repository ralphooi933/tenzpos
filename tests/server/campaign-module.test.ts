import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { addUser, as, sharedServer } from './harness';
import { upgradeLegacyPromotions, type LegacyCampaign, type LegacyPromotion } from '../../src/domain/promotions/legacy';
import { saleAction, push, shift, shiftAction, line, type Json } from './fixtures';

const SUPABASE_DIR = join(import.meta.dirname, '..', '..', 'supabase');
const MIGRATION = '20261203000700_campaign_module.sql';

/** A server on every migration before the campaign module, so old-shape rows can be seeded first. */
async function bootBefore(): Promise<{ db: PGlite; run: () => Promise<void> }> {
  const db = new PGlite();
  await db.exec(readFileSync(join(SUPABASE_DIR, 'tests', 'auth_shim.sql'), 'utf8'));
  const dir = join(SUPABASE_DIR, 'migrations');
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files.filter((x) => x < MIGRATION)) await db.exec(readFileSync(join(dir, f), 'utf8'));
  return { db, run: async () => void (await db.exec(readFileSync(join(dir, MIGRATION), 'utf8'))) };
}

const T = (d: string) => `${d}T00:00:00Z`;

describe('campaign module migration of existing data', () => {
  let db: PGlite;
  let cursor: string;
  const legacyPromos: LegacyPromotion[] = [];
  const legacyCamps: LegacyCampaign[] = [];
  beforeAll(async () => {
    const boot = await bootBefore();
    db = boot.db;
    let promo = (id: string, o: { rule: unknown; scope: unknown; s?: string; e?: string; days?: number[] | null; st?: string | null; et?: string | null; active?: boolean; camp?: string | null }) =>
      db.query(
        `insert into promotions (id, name, rule, scope, starts_at, ends_at, days_of_week, start_time, end_time, active, campaign_id)
         values ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8, $9, $10, $11)`,
        [id, `Name ${id}`, JSON.stringify(o.rule), JSON.stringify(o.scope), T(o.s ?? '2026-11-01'), T(o.e ?? '2026-12-01'),
         o.days ?? null, o.st ?? null, o.et ?? null, o.active ?? true, o.camp ?? null],
      );
    const origPromo = promo;
    promo = async (id, o) => {
      legacyPromos.push({
        id, name: `Name ${id}`, rule: o.rule as LegacyPromotion['rule'], scope: o.scope as LegacyPromotion['scope'],
        startsAt: T(o.s ?? '2026-11-01'), endsAt: T(o.e ?? '2026-12-01'), daysOfWeek: o.days ?? null,
        startTime: o.st ?? null, endTime: o.et ?? null, active: o.active ?? true, campaignId: o.camp ?? null,
      });
      return origPromo(id, o);
    };
    const pct = { type: 'percent_off', bp: 1000 };
    const cart = { kind: 'cart' };
    const items = { kind: 'items', variantIds: ['v1'], categoryIds: [] };
    // standalone ones
    await promo('s1', { rule: pct, scope: cart, days: [1, 2], st: '09:00', et: '18:00' });
    await promo('s2', { rule: { type: 'buy_x_get_y', buyQty: 2, freeQty: 1 }, scope: items, active: false });
    await promo('s3', { rule: { type: 'bundle_price', qty: 3, sen: 900 }, scope: items });
    await promo('s4', { rule: { type: 'fixed_price', sen: 100 }, scope: items });
    await promo('s5', { rule: { type: 'amount_off', sen: 50 }, scope: items });
    // inside an old campaign K (10-20 Nov, every day) and K2 (inactive)
    await db.query(
      `insert into campaigns (id, name, starts_at, ends_at, active) values
         ('K', 'Raya', '${T('2026-11-10')}', '${T('2026-11-20')}', true),
         ('K2', 'Off campaign', '${T('2026-11-01')}', '${T('2026-12-01')}', false),
         ('K3', 'Empty campaign', '${T('2026-11-01')}', '${T('2026-12-01')}', true)`,
    );
    legacyCamps.push(
      { id: 'K', name: 'Raya', startsAt: T('2026-11-10'), endsAt: T('2026-11-20'), daysOfWeek: null, startTime: null, endTime: null, active: true },
      { id: 'K2', name: 'Off campaign', startsAt: T('2026-11-01'), endsAt: T('2026-12-01'), daysOfWeek: null, startTime: null, endTime: null, active: false },
      { id: 'K3', name: 'Empty campaign', startsAt: T('2026-11-01'), endsAt: T('2026-12-01'), daysOfWeek: [2, 3, 4], startTime: '10:00', endTime: '20:00', active: true },
    );
    await promo('k1', { rule: pct, scope: cart, camp: 'K' }); // wider than K: stays
    await promo('k2', { rule: pct, scope: cart, camp: 'K', s: '2026-11-12', e: '2026-11-15' }); // narrower: own campaign
    await promo('k3', { rule: pct, scope: cart, camp: 'K', active: false }); // was off: own campaign, off
    await promo('k4', { rule: pct, scope: cart, camp: 'K', s: '2026-12-05', e: '2026-12-10' }); // never overlaps: off
    await promo('k5', { rule: pct, scope: cart, camp: 'K2' }); // campaign off: own campaign, off
    await promo('k6', { rule: pct, scope: cart, camp: 'K', days: [1], st: '08:00', et: '12:00' }); // runs only Mondays 08-12 inside K
    await promo('k7', { rule: pct, scope: cart, camp: 'K3', days: [1, 2, 3] });
    await db.query(`update campaigns set days_of_week = array[2, 3, 4], start_time = '10:00', end_time = '20:00' where id = 'K3'`);
    cursor = (await db.query<{ m: string }>(`select max(seq)::text as m from change_log`)).rows[0]!.m;
    await boot.run();
  }, 120_000);
  afterAll(async () => {
    await db?.close();
  });

  const camp = async (id: string) => (await db.query<Record<string, unknown>>(`select * from campaigns where id = $1`, [id])).rows[0]!;
  const cond = async (id: string) => (await db.query<Record<string, unknown>>(`select * from promotions where id = $1`, [id])).rows[0]!;
  const iso = (v: unknown) => new Date(v as string).toISOString();

  it('gives every standalone promotion its own campaign with the same name, dates, days, window and switch', async () => {
    expect(await camp('cmp-s1')).toMatchObject({
      name: 'Name s1', active: true, is_draft: false, time_limitation_type: 'custom', days_of_week: [1, 2],
      start_time: '09:00', end_time: '18:00', target_audience_type: 'all', trigger_type: 'making_order',
    });
    expect(iso((await camp('cmp-s1')).starts_at)).toBe('2026-11-01T00:00:00.000Z');
    expect(iso((await camp('cmp-s1')).ends_at)).toBe('2026-12-01T00:00:00.000Z');
    expect(await camp('cmp-s2')).toMatchObject({ active: false, time_limitation_type: 'all_time', days_of_week: null });
    expect((await cond('s1')).campaign_id).toBe('cmp-s1');
  });

  it('matches the tablet-side upgrade (Dexie v7) for the same old data: campaign id and schedule per condition', async () => {
    const up = upgradeLegacyPromotions(legacyPromos, legacyCamps, '2026-11-02T00:00:00.000Z');
    const sql = (await db.query<Record<string, unknown>>(
      `select p.id as pid, p.campaign_id, c.starts_at, c.ends_at, c.days_of_week, c.start_time, c.end_time, c.active
       from promotions p join campaigns c on c.id = p.campaign_id order by p.id`,
    )).rows;
    expect(sql).toHaveLength(legacyPromos.length);
    for (const r of sql) {
      const dp = up.promotions.find((x) => x.id === r.pid)!;
      expect(dp.campaignId, `campaign of ${r.pid}`).toBe(r.campaign_id);
      const dc = up.campaigns.find((x) => x.id === dp.campaignId)!;
      expect(
        { s: new Date(dc.startsAt).toISOString(), e: new Date(dc.endsAt!).toISOString(), d: dc.daysOfWeek, st: dc.startTime, et: dc.endTime, a: dc.active },
        `schedule of ${r.pid}`,
      ).toEqual({ s: iso(r.starts_at), e: iso(r.ends_at), d: r.days_of_week, st: r.start_time, et: r.end_time, a: r.active });
    }
    // the same set of campaigns exists on both sides
    const sqlIds = (await db.query<{ id: string }>(`select id from campaigns order by id`)).rows.map((x) => x.id);
    expect(up.campaigns.map((x) => x.id).sort()).toEqual(sqlIds);
  });

  it('sets the discount type from the old rule and scope', async () => {
    const types = Object.fromEntries((await db.query<{ id: string; discount_type: string }>(`select id, discount_type from promotions`)).rows.map((r) => [r.id, r.discount_type]));
    expect(types).toMatchObject({
      s1: 'bill_discount', s2: 'bxgy_mixed', s3: 'combo', s4: 'different_price', s5: 'item_discount', k1: 'bill_discount',
    });
  });

  it('turns freeQty into getQty with a free reward and leaves the other rules alone', async () => {
    expect((await cond('s2')).rule).toEqual({ type: 'buy_x_get_y', buyQty: 2, getQty: 1, reward: { type: 'free' } });
    expect((await cond('s3')).rule).toEqual({ type: 'bundle_price', qty: 3, sen: 900 });
    expect((await cond('s1')).rule).toEqual({ type: 'percent_off', bp: 1000 });
    expect((await cond('s1')).optional_settings).toEqual({});
  });

  it('keeps a promotion in its campaign when it ran at least as widely and was on', async () => {
    expect((await cond('k1')).campaign_id).toBe('K');
    expect(await camp('K')).toMatchObject({ name: 'Raya', active: true, time_limitation_type: 'all_time' });
    expect((await camp('K')).starts_at).toBeDefined();
  });

  it('moves a narrower promotion to its own campaign with the overlap', async () => {
    expect((await cond('k2')).campaign_id).toBe('cmp-k2');
    const c = await camp('cmp-k2');
    expect(iso(c.starts_at)).toBe('2026-11-12T00:00:00.000Z');
    expect(iso(c.ends_at)).toBe('2026-11-15T00:00:00.000Z');
    expect(c.active).toBe(true);
  });

  it('keeps a switched-off promotion off, and a promotion in an off campaign in that (off) campaign', async () => {
    expect((await camp('cmp-k3')).active).toBe(false);
    expect((await cond('k3')).campaign_id).toBe('cmp-k3');
    expect((await cond('k5')).campaign_id).toBe('K2');
    expect((await camp('K2')).active).toBe(false);
  });

  it('switches off a promotion whose schedule never overlaps its campaign, keeping its own dates', async () => {
    const c = await camp('cmp-k4');
    expect(c.active).toBe(false);
    expect(iso(c.starts_at)).toBe('2026-12-05T00:00:00.000Z');
  });

  it('intersects days and hours', async () => {
    // k6: Mondays 08-12 inside K (every day, no window) -> Mondays 08-12, inside Nov 10-20
    expect(await camp('cmp-k6')).toMatchObject({ days_of_week: [1], start_time: '08:00', end_time: '12:00', time_limitation_type: 'custom', active: true });
    expect(iso((await camp('cmp-k6')).starts_at)).toBe('2026-11-10T00:00:00.000Z');
    // k7: days 1-3 inside K3 (days 2-4, 10:00-20:00) -> days 2-3, 10:00-20:00
    expect(await camp('cmp-k7')).toMatchObject({ days_of_week: [2, 3], start_time: '10:00', end_time: '20:00', active: true });
  });

  it('keeps old campaigns that now have no conditions, as they were', async () => {
    expect(await camp('K3')).toMatchObject({ name: 'Empty campaign', active: true });
    expect((await db.query(`select 1 from promotions where campaign_id = 'K3'`)).rows).toHaveLength(0);
  });

  it('numbers conditions inside each campaign from 0', async () => {
    const r = (await db.query<{ campaign_id: string; display_order: number }>(`select campaign_id, display_order from promotions order by campaign_id, display_order`)).rows;
    expect(r.every((x) => x.display_order === 0)).toBe(true);
  });

  it('leaves no promotion without a campaign and drops the old schedule columns', async () => {
    expect((await db.query(`select 1 from promotions where campaign_id is null`)).rows).toHaveLength(0);
    const cols = await db.query(
      `select 1 from information_schema.columns where table_name = 'promotions' and column_name in ('starts_at','ends_at','days_of_week','start_time','end_time','active')`,
    );
    expect(cols.rows).toHaveLength(0);
  });

  it('tells the tablets: every migrated row is in the change log after the old cursor', async () => {
    const r = await db.query<{ table_name: string; row_id: string }>(
      `select table_name, row_id from change_log where seq > $1::bigint`, [cursor],
    );
    const ids = new Set(r.rows.map((x) => `${x.table_name}:${x.row_id}`));
    for (const id of ['campaigns:cmp-s1', 'promotions:s1', 'promotions:k2', 'campaigns:cmp-k2']) expect(ids.has(id)).toBe(true);
  });

  it('migrates empty data too (a server with no promotions)', async () => {
    const boot = await bootBefore();
    await boot.run();
    expect((await boot.db.query(`select 1 from campaigns`)).rows).toHaveLength(0);
    await boot.db.close();
  }, 60_000);

  it('stops the deploy when a promotion fits no discount type, rather than losing it', async () => {
    const boot = await bootBefore();
    await boot.db.query(
      `insert into promotions (id, name, rule, scope, starts_at, ends_at)
       values ('bad', 'Bad', '{"type":"bundle_price","qty":2,"sen":1}', '{"kind":"cart"}', '${T('2026-11-01')}', '${T('2026-12-01')}')`,
    );
    await expect(boot.run()).rejects.toThrow(/no discount type fits/);
    await boot.db.close();
  }, 60_000);
});

describe('bo_save_campaign and bo_campaign_analytics', () => {
  let db: PGlite;
  let owner: string;
  let device: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    owner = await addUser(db, 'owner');
    device = await addUser(db, 'device', 'T1');
  });

  const campaign = (over: Json = {}): Json => ({
    id: 'k1', name: 'Raya', starts_at: T('2026-11-01'), ends_at: T('2026-12-01'), time_limitation_type: 'all_time',
    target_audience_type: 'all', location_scope: 'all', active: true, is_draft: false, ...over,
  });
  const bill = (id: string, over: Json = {}): Json => ({
    id, name: id, discount_type: 'bill_discount', rule: { type: 'percent_off', bp: 1000 }, scope: { kind: 'cart' }, optional_settings: {}, ...over,
  });
  const save = (c: Json, conds: Json[], user: string | null = owner) =>
    as(db, user, async (tx) => (await tx.query<{ r: { campaign: Json; conditions: Json[] } }>(`select bo_save_campaign($1::jsonb, $2::jsonb) as r`, [JSON.stringify(c), JSON.stringify(conds)])).rows[0]!.r);
  const rows = async (sql: string) => (await db.query<Record<string, unknown>>(sql)).rows;

  it('creates the campaign and its conditions in array order', async () => {
    const r = await save(campaign(), [bill('a'), bill('b', { rule: { type: 'amount_off', sen: 50 } }), bill('c', { rule: { type: 'amount_off', sen: 70 } })]);
    expect(r.campaign).toMatchObject({ id: 'k1', name: 'Raya', is_draft: false, active: true });
    expect(r.conditions.map((c) => [c.id, c.display_order])).toEqual([['a', 0], ['b', 1], ['c', 2]]);
    expect(await rows(`select id, display_order from promotions order by display_order`)).toEqual([
      { id: 'a', display_order: 0 }, { id: 'b', display_order: 1 }, { id: 'c', display_order: 2 },
    ]);
  });

  it('replaces the conditions: updates listed ids, adds new ones, deletes the rest, and reorders', async () => {
    await save(campaign(), [bill('a'), bill('b'), bill('c')]);
    const r = await save(campaign({ name: 'Raya 2' }), [bill('c', { name: 'C!' }), bill('d')]);
    expect(r.conditions.map((c) => [c.id, c.name, c.display_order])).toEqual([['c', 'C!', 0], ['d', 'd', 1]]);
    expect((await rows(`select name from campaigns`))[0]).toEqual({ name: 'Raya 2' });
    expect((await rows(`select id from promotions order by id`)).map((x) => x.id)).toEqual(['c', 'd']);
  });

  it('is atomic: a bad condition rolls back the campaign change and the other conditions', async () => {
    await save(campaign(), [bill('a'), bill('b')]);
    await expect(
      save(campaign({ name: 'Changed' }), [bill('a', { name: 'A2' }), bill('z', { rule: { type: 'percent_off', bp: 0 } })]),
    ).rejects.toThrow(/promotions_config_valid/);
    expect((await rows(`select name from campaigns`))[0]).toEqual({ name: 'Raya' });
    expect((await rows(`select id, name from promotions order by id`))).toEqual([{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }]);
  });

  it('is atomic for a bad campaign too', async () => {
    await expect(save(campaign({ ends_at: T('2026-10-01') }), [bill('a')])).rejects.toThrow(/campaigns_window_check/);
    expect(await rows(`select 1 from campaigns`)).toHaveLength(0);
    expect(await rows(`select 1 from promotions`)).toHaveLength(0);
  });

  it('refuses to take a condition from another campaign', async () => {
    await save(campaign({ id: 'k1' }), [bill('a')]);
    await expect(save(campaign({ id: 'k2' }), [bill('a')])).rejects.toThrow(/belongs to another campaign/);
    expect((await rows(`select campaign_id from promotions where id = 'a'`))[0]).toEqual({ campaign_id: 'k1' });
    expect(await rows(`select 1 from campaigns where id = 'k2'`)).toHaveLength(0);
  });

  it('needs a condition unless it is a draft, and rejects duplicate ids or a missing id', async () => {
    await expect(save(campaign(), [])).rejects.toThrow(/at least one discount condition/);
    await save(campaign({ id: 'd', is_draft: true, active: false }), []);
    expect(await rows(`select 1 from campaigns where id = 'd'`)).toHaveLength(1);
    await expect(save(campaign({ id: 'e' }), [bill('x'), bill('x')])).rejects.toThrow(/duplicate condition id/);
    await expect(save(campaign({ id: '' }), [bill('y')])).rejects.toThrow(/campaign id is required/);
    await expect(save(campaign({ id: 'f' }), [{ ...bill('y'), id: '' }])).rejects.toThrow(/bad condition/);
  });

  it('keeps a never-ending campaign never-ending', async () => {
    const r = await save(campaign({ ends_at: null }), [bill('a')]);
    expect(r.campaign.ends_at).toBeNull();
  });

  it('saving a draft with no conditions deletes the old ones', async () => {
    await save(campaign(), [bill('a')]);
    await save(campaign({ is_draft: true, active: false }), []);
    expect(await rows(`select 1 from promotions`)).toHaveLength(0);
  });

  it('is owner-only: a tablet and anon are refused', async () => {
    await expect(save(campaign(), [bill('a')], device)).rejects.toThrow();
    await expect(save(campaign(), [bill('a')], null)).rejects.toThrow(/permission denied/);
    expect(await rows(`select 1 from campaigns`)).toHaveLength(0);
  });

  it('puts every change in the change log for the tablets', async () => {
    await save(campaign(), [bill('a'), bill('b')]);
    const cursor = (await db.query<{ m: string }>(`select max(seq)::text as m from change_log`)).rows[0]!.m;
    await save(campaign(), [bill('a', { name: 'A2' })]);
    const page = (await as(db, device, (tx) => tx.query<{ r: { changes: Array<{ table: string; id: string; op: string }> } }>(`select sync_pull($1::bigint) as r`, [cursor]))).rows[0]!.r;
    const seen = page.changes.map((c) => `${c.table}:${c.id}:${c.op}`);
    expect(seen).toContain('promotions:a:upsert');
    expect(seen).toContain('promotions:b:delete');
    expect(seen).toContain('campaigns:k1:upsert');
  });

  describe('analytics', () => {
    const calc = (id: string, user: string | null = owner) =>
      as(db, user, async (tx) => (await tx.query<{ r: Json }>(`select bo_campaign_analytics($1) as r`, [id])).rows[0]!.r);

    async function sell(t1: string, id: string, over: Json, lines: Json[]): Promise<void> {
      const a = saleAction(id, over);
      a.lines = lines;
      expect((await push(db, t1, 'sync_push_sale', a)).status).toBe('ok');
    }

    it('counts the sales, revenue, discount and units of a campaign, and nothing from others', async () => {
      const t1 = device;
      await db.exec(`
        insert into categories (id, name) values ('c1', 'Bread');
        insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1');
        insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen)
          values ('v1', 'LOAF-1', 'i1', 'c1', 'Whole', 450, 200);
        insert into staff (id, name, role, pin) values ('own1', 'Owner', 'owner', '{}'), ('stf1', 'Staff', 'staff', '{}');
        update staff set role_id = (select r.id from shop_roles r where r.shop_id = staff.shop_id and r.preset = 'manager') where role = 'staff';`);
      await push(db, t1, 'sync_push_shift', shiftAction(shift(), 0));
      await save(campaign({ id: 'k1' }), [bill('pi', { discount_type: 'item_discount', rule: { type: 'percent_off', bp: 1000 }, scope: { kind: 'items', variantIds: ['v1'], categoryIds: [] } }), bill('pb')]);
      await save(campaign({ id: 'k2' }), [bill('zz', { discount_type: 'item_discount', rule: { type: 'percent_off', bp: 1000 }, scope: { kind: 'items', variantIds: ['v1'], categoryIds: [] } })]);

      // S1: item discount of 45 on one loaf under pi (qty 2 on that line: 90)
      await sell(t1, 's1', { promotion_discount_sen: 90, total_before_rounding_sen: 810, total_sen: 810, tendered_sen: 1000, change_sen: 190, applied_promotion_ids: ['pi'] }, [
        line('s1', 0, { qty: 2, gross_sen: 900, promotion_id: 'pi', promotion_discount_sen: 90, net_sen: 810 }),
      ]);
      // S2: bill discount 90 under pb, spread over two lines
      await sell(t1, 's2', { promotion_discount_sen: 90, total_before_rounding_sen: 810, total_sen: 810, tendered_sen: 1000, change_sen: 190, applied_promotion_ids: ['pb'], cart_promotion_id: 'pb' }, [
        line('s2', 0, { cart_discount_sen: 45, net_sen: 405 }),
        line('s2', 1, { cart_discount_sen: 45, net_sen: 405 }),
      ]);
      // S3: another campaign's condition
      await sell(t1, 's3', { promotion_discount_sen: 45, total_before_rounding_sen: 855, total_sen: 855, tendered_sen: 1000, change_sen: 145, applied_promotion_ids: ['zz'] }, [
        line('s3', 0, { promotion_id: 'zz', promotion_discount_sen: 45, net_sen: 405 }),
        line('s3', 1),
      ]);
      // S4: no promotion
      await sell(t1, 's4', {}, [line('s4', 0), line('s4', 1)]);

      expect(await calc('k1')).toEqual({ salesCount: 2, revenueSen: 1620, discountSen: 180, unitsDiscounted: 2 });
      expect(await calc('k2')).toEqual({ salesCount: 1, revenueSen: 855, discountSen: 45, unitsDiscounted: 1 });
    });

    it('has zeros for an unknown or empty campaign and is owner-only', async () => {
      expect(await calc('nope')).toEqual({ salesCount: 0, revenueSen: 0, discountSen: 0, unitsDiscounted: 0 });
      await save(campaign(), [bill('a')]);
      expect(await calc('k1')).toEqual({ salesCount: 0, revenueSen: 0, discountSen: 0, unitsDiscounted: 0 });
      await expect(calc('k1', device)).rejects.toThrow();
      await expect(calc('k1', null)).rejects.toThrow(/permission denied/);
    });
  });
});
