import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { generateVoucherCode, listVouchers, saveVoucher, type VoucherInput } from '../../../src/backoffice/services/vouchers';
import { saveCategory, saveItem, saveVariant, setClearance } from '../../../src/backoffice/services/catalog';
import { ValidationError } from '../../../src/counter/services/errors';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner } from '../helpers';

describe('vouchers service', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  const voucher = (over: Partial<VoucherInput> = {}): VoucherInput => ({
    code: 'SAVE5',
    kind: { type: 'amount', sen: 500 },
    minSpendSen: 0,
    expiresAt: null,
    maxUses: 10,
    active: true,
    ...over,
  });

  async function seed() {
    const cat = await saveCategory(deps, { name: 'Bread', sortOrder: 1, active: true });
    const item = await saveItem(deps, { name: 'Loaf', categoryId: cat.id, sortOrder: 1, active: true });
    const base = await saveVariant(deps, {
      itemId: item.id, name: 'Whole', priceSen: 500, costSen: 200, lowStockThreshold: 0, active: true,
    });
    const clearance = (await setClearance(deps, base.id, { priceSen: 200 }))!;
    return { base, clearance };
  }

  it('stores the code trimmed and upper-case, and lists it with a zero used count', async () => {
    const saved = await saveVoucher(deps, voucher({ code: ' save5 ' }));
    expect(saved).toMatchObject({ code: 'SAVE5', usedCount: 0, maxUses: 10, active: true });
    expect((await db.query('select code from vouchers')).rows).toEqual([{ code: 'SAVE5' }]);
    expect(await listVouchers(deps)).toEqual([saved]);
  });

  it('rejects a second voucher with the same code in any case', async () => {
    await saveVoucher(deps, voucher());
    const err = await saveVoucher(deps, voucher({ code: 'save5' })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe('Code already used');
    expect((await db.query('select 1 from vouchers')).rows).toHaveLength(1);
  });

  it('maps a server unique violation that slips past the pre-check to the same message', async () => {
    await saveVoucher(deps, voucher());
    const real = deps.gw.select.bind(deps.gw);
    vi.spyOn(deps.gw, 'select').mockImplementation(async (t, o) =>
      t === 'vouchers' && o?.filters?.some((f) => f.col === 'code') ? [] : real(t, o),
    );
    await expect(saveVoucher(deps, voucher({ id: 'other' }))).rejects.toThrow('Code already used');
  });

  it('keeps the same code when editing its own voucher', async () => {
    const a = await saveVoucher(deps, voucher());
    const b = await saveVoucher(deps, voucher({ id: a.id, minSpendSen: 2000 }));
    expect(b).toMatchObject({ id: a.id, code: 'SAVE5', minSpendSen: 2000 });
  });

  it('leaves used_count to the server on an edit', async () => {
    const a = await saveVoucher(deps, voucher());
    await db.query(`update vouchers set used_count = 3 where id = $1`, [a.id]);
    const b = await saveVoucher(deps, voucher({ id: a.id, maxUses: 20, active: false }));
    expect(b.usedCount).toBe(3);
    const r = await db.query(`select used_count, max_uses, active from vouchers`);
    expect(r.rows).toEqual([{ used_count: 3, max_uses: 20, active: false }]);
  });

  it('never sends used_count in an edit', async () => {
    const a = await saveVoucher(deps, voucher());
    const upsert = vi.spyOn(deps.gw, 'upsert');
    await saveVoucher(deps, voucher({ id: a.id }));
    expect(Object.keys(upsert.mock.calls[0]![1][0]!)).not.toContain('used_count');
  });

  it('refuses maxUses below the current used count', async () => {
    const a = await saveVoucher(deps, voucher());
    await db.query(`update vouchers set used_count = 3 where id = $1`, [a.id]);
    await expect(saveVoucher(deps, voucher({ id: a.id, maxUses: 2 }))).rejects.toThrow(/below the 3 already used/);
    await saveVoucher(deps, voucher({ id: a.id, maxUses: 3 }));
  });

  it.each<[string, Partial<VoucherInput>, string]>([
    ['blank code', { code: '  ' }, 'Code is required'],
    ['percent over 100', { kind: { type: 'percent', bp: 10001 } }, 'bp must be'],
    ['percent zero', { kind: { type: 'percent', bp: 0 } }, 'bp must be'],
    ['fractional amount', { kind: { type: 'amount', sen: 5.5 } }, 'sen must be'],
    ['zero uses', { maxUses: 0 }, 'maxUses must be'],
    ['negative min spend', { minSpendSen: -1 }, 'minSpendSen must be'],
    ['bad expiry', { expiresAt: 'tomorrow' }, 'expiresAt must be'],
  ])('rejects %s before any write', async (_n, over, msg) => {
    const upsert = vi.spyOn(deps.gw, 'upsert');
    const err = await saveVoucher(deps, voucher(over)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toContain(msg);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('saves a percent voucher and a free-item voucher on a real variant', async () => {
    const { base } = await seed();
    await saveVoucher(deps, voucher({ code: 'TEN', kind: { type: 'percent', bp: 1000 } }));
    const f = await saveVoucher(deps, voucher({ code: 'FREE', kind: { type: 'free_item', variantId: base.id } }));
    expect(f.kind).toEqual({ type: 'free_item', variantId: base.id });
  });

  it('rejects a free-item voucher for an unknown or clearance variant', async () => {
    const { clearance } = await seed();
    await expect(saveVoucher(deps, voucher({ kind: { type: 'free_item', variantId: 'nope' } }))).rejects.toThrow(/Unknown variant/);
    await expect(
      saveVoucher(deps, voucher({ kind: { type: 'free_item', variantId: clearance.id } })),
    ).rejects.toThrow(/clearance/i);
  });

  it('keeps an expiry instant', async () => {
    const s = await saveVoucher(deps, voucher({ expiresAt: '2026-12-31T15:59:00.000Z' }));
    expect(s.expiresAt).toBe('2026-12-31T15:59:00.000Z');
  });

  describe('generateVoucherCode', () => {
    it('gives 8 characters from the unambiguous alphabet', () => {
      expect(generateVoucherCode(() => 0)).toBe('AAAAAAAA');
      expect(generateVoucherCode(() => 0.999999)).toBe('99999999');
      expect(generateVoucherCode()).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
    });
  });
});
