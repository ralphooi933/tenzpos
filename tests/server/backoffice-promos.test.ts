import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { sharedServer } from './harness';

describe('backoffice promotion and voucher checks', () => {
  let db: PGlite;
  const server = sharedServer();
  beforeEach(() => {
    db = server();
  });

  beforeEach(async () => {
    await db.query(
      `insert into campaigns (id, name, starts_at, ends_at) values ('k1', 'K', '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    );
  });

  const promo = (over: Record<string, unknown> = {}) => {
    const p = {
      id: 'p1',
      campaign_id: 'k1' as string | null,
      discount_type: 'bill_discount',
      rule: { type: 'percent_off', bp: 1000 } as unknown,
      scope: { kind: 'cart' } as unknown,
      optional_settings: {} as unknown,
      ...over,
    };
    return db.query(
      `insert into promotions (id, campaign_id, name, discount_type, rule, scope, optional_settings)
       values ($1, $2, 'P', $3, $4::jsonb, $5::jsonb, $6::jsonb)`,
      [p.id, p.campaign_id, p.discount_type, JSON.stringify(p.rule), JSON.stringify(p.scope), JSON.stringify(p.optional_settings)],
    );
  };
  const items = (variantIds: string[] = ['v1']) => ({ kind: 'items', variantIds, categoryIds: [] });

  const voucher = (kind: unknown) =>
    db.query(`insert into vouchers (id, code, kind, max_uses) values ('v1', 'CODE1', $1::jsonb, 5)`, [JSON.stringify(kind)]);

  it('inserts a valid condition of every discount type', async () => {
    await promo();
    await promo({ id: 'p2', discount_type: 'item_discount', rule: { type: 'amount_off', sen: 50 }, scope: items() });
    await promo({ id: 'p3', discount_type: 'different_price', rule: { type: 'fixed_price', sen: 50 }, scope: items() });
    await promo({ id: 'p4', discount_type: 'bxgy_mixed', rule: { type: 'buy_x_get_y', buyQty: 2, getQty: 1 }, scope: items() });
    await promo({
      id: 'p5', discount_type: 'bxgy_same', rule: { type: 'bxgy_same', buyQty: 2, getQty: 1, reward: { type: 'percent', bp: 5000 } }, scope: items(),
    });
    await promo({
      id: 'p6', discount_type: 'bxgy_different',
      rule: { type: 'bxgy_different', buyQty: 1, getQty: 1, reward: { type: 'free' }, rewardVariantIds: ['v2'], rewardCategoryIds: [] },
      scope: items(),
    });
    await promo({ id: 'p7', discount_type: 'combo', rule: { type: 'bundle_price', qty: 3, sen: 900 }, scope: items() });
    await promo({
      id: 'p8', discount_type: 'combo',
      rule: { type: 'combo_fixed', sen: 600, slots: [{ variantIds: ['v1'], categoryIds: [] }, { variantIds: [], categoryIds: ['c'] }] },
      scope: items([]),
    });
    await promo({ id: 'p9', optional_settings: { maxSets: 2, minSpendSen: 1000, capSen: 500 } });
    expect((await db.query(`select id from promotions`)).rows).toHaveLength(9);
  });

  it('requires a campaign that exists', async () => {
    await expect(promo({ campaign_id: null })).rejects.toThrow(/null value|not-null/);
    await expect(promo({ campaign_id: 'nope' })).rejects.toThrow(/foreign key/);
  });

  it('rejects an unknown discount type, or one that does not fit the rule and scope', async () => {
    await expect(promo({ discount_type: 'nope' })).rejects.toThrow(/promotions_(config_valid|discount_type_check)/);
    await expect(promo({ discount_type: 'item_discount' })).rejects.toThrow(/promotions_config_valid/);
    await expect(promo({ discount_type: 'bill_discount', rule: { type: 'fixed_price', sen: 5 }, scope: { kind: 'cart' } })).rejects.toThrow(
      /promotions_config_valid/,
    );
  });

  it('rejects a rule or scope that is not an object with a type', async () => {
    await expect(promo({ rule: { bp: 100 } })).rejects.toThrow(/promotions_(config_valid|rule_shape)/);
    await expect(promo({ rule: [] })).rejects.toThrow(/promotions_(config_valid|rule_shape)/);
    await expect(promo({ rule: 'x' })).rejects.toThrow(/promotions_(config_valid|rule_shape)/);
    await expect(promo({ id: 'p9', scope: { variantIds: [] } })).rejects.toThrow(/promotions_(config_valid|scope_shape)/);
    await expect(promo({ id: 'p9', scope: 5 })).rejects.toThrow(/promotions_(config_valid|scope_shape)/);
  });

  it.each<[string, Record<string, unknown>]>([
    ['bp 0', { rule: { type: 'percent_off', bp: 0 } }],
    ['bp over 10000', { rule: { type: 'percent_off', bp: 10001 } }],
    ['fractional bp', { rule: { type: 'percent_off', bp: 10.5 } }],
    ['text bp', { rule: { type: 'percent_off', bp: 'ten' } }],
    ['missing bp', { rule: { type: 'percent_off' } }],
    ['zero amount', { rule: { type: 'amount_off', sen: 0 } }],
    ['unknown rule type', { rule: { type: 'mystery', bp: 100 } }],
    ['cart scope for an item type', { discount_type: 'item_discount', scope: { kind: 'cart' } }],
    ['empty items scope', { discount_type: 'item_discount', scope: items([]) }],
  ])('rejects a bad condition: %s', async (_n, over) => {
    await expect(promo(over)).rejects.toThrow(/promotions_config_valid|promotions_discount_type_check/);
  });

  it.each<[string, Record<string, unknown>]>([
    ['bxgy buy 0', { rule: { type: 'bxgy_same', buyQty: 0, getQty: 1, reward: { type: 'free' } } }],
    ['bxgy no reward', { rule: { type: 'bxgy_same', buyQty: 1, getQty: 1 } }],
    ['bxgy bad reward', { rule: { type: 'bxgy_same', buyQty: 1, getQty: 1, reward: { type: 'percent', bp: 0 } } }],
    ['bxgy negative fixed reward', { rule: { type: 'bxgy_same', buyQty: 1, getQty: 1, reward: { type: 'fixed_price', sen: -1 } } }],
    [
      'different with empty reward set',
      { discount_type: 'bxgy_different', rule: { type: 'bxgy_different', buyQty: 1, getQty: 1, reward: { type: 'free' }, rewardVariantIds: [], rewardCategoryIds: [] } },
    ],
    ['combo one slot', { discount_type: 'combo', scope: items([]), rule: { type: 'combo_fixed', sen: 1, slots: [{ variantIds: ['v1'], categoryIds: [] }] } }],
    [
      'combo empty slot',
      { discount_type: 'combo', scope: items([]), rule: { type: 'combo_fixed', sen: 1, slots: [{ variantIds: ['v1'], categoryIds: [] }, { variantIds: [], categoryIds: [] }] } },
    ],
    ['bundle qty 0', { discount_type: 'combo', rule: { type: 'bundle_price', qty: 0, sen: 1 } }],
  ])('rejects a bad bxgy or combo: %s', async (_n, over) => {
    await expect(promo({ discount_type: 'bxgy_same', scope: items(), ...over })).rejects.toThrow(/promotions_config_valid/);
  });

  it.each<[string, unknown]>([
    ['maxSets 0', { maxSets: 0 }],
    ['fractional maxSets', { maxSets: 1.5 }],
    ['negative min spend', { minSpendSen: -1 }],
    ['cap 0', { capSen: 0 }],
    ['unknown key', { surprise: 1 }],
    ['not an object', [1]],
    ['text value', { maxSets: 'two' }],
  ])('rejects bad optional settings: %s', async (_n, optional_settings) => {
    await expect(promo({ optional_settings })).rejects.toThrow(/promotions_optional_settings_valid/);
  });

  it('rejects a zero minimum spend (leave it out instead) and accepts an empty settings object', async () => {
    await expect(promo({ optional_settings: { minSpendSen: 0 } })).rejects.toThrow(/promotions_optional_settings_valid/);
    await promo({ id: 'p2', optional_settings: {} });
  });

  it('no longer has the old schedule columns on promotions', async () => {
    const r = await db.query<{ column_name: string }>(
      `select column_name from information_schema.columns where table_name = 'promotions' and column_name in ('starts_at','ends_at','days_of_week','start_time','end_time','active')`,
    );
    expect(r.rows).toEqual([]);
  });

  it('accepts the three voucher kinds and rejects any other', async () => {
    await voucher({ type: 'percent', bp: 500 });
    await db.query(`delete from vouchers`);
    await voucher({ type: 'amount', sen: 500 });
    await db.query(`delete from vouchers`);
    await voucher({ type: 'free_item', variantId: 'v' });
    await db.query(`delete from vouchers`);
    await expect(voucher({ type: 'x' })).rejects.toThrow(/vouchers_kind_type/);
    await expect(voucher({ sen: 5 })).rejects.toThrow(/vouchers_kind_type/);
    await expect(voucher('amount')).rejects.toThrow(/vouchers_kind_type/);
  });
});
