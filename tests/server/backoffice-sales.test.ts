import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import { seedPushServer } from './fixtures';
import { resetFixtureSeq, seedRefund, seedSale } from '../backoffice/reportFixtures';

interface Page { rows: Array<{ id: string; refunded_sen: number; receipt_no: string }>; hasMore: boolean }

describe('bo_search_sales and bo_count_sales_before', () => {
  let db: PGlite;
  let owner: string;
  let t1: string;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    ({ owner, t1 } = await seedPushServer(db));
  });

  const noon = (d: string) => `${d}T04:00:00Z`; // 12:00 MYT
  const search = (args: Record<string, unknown> = {}, user: string | null = owner): Promise<Page> =>
    as(db, user, async (tx) =>
      (
        await tx.query<{ r: Page }>(
          `select bo_search_sales(p_from => $1::date, p_to => $2::date, p_text => $3, p_refunded_only => $4, p_limit => $5, p_offset => $6,
                                  p_method => $7, p_status => $8) as r`,
          [args.from ?? null, args.to ?? null, args.text ?? null, args.refundedOnly ?? false, args.limit ?? 50, args.offset ?? 0, args.method ?? null, args.status ?? null],
        )
      ).rows[0]!.r,
    );
  const ids = async (args: Record<string, unknown> = {}) => (await search(args)).rows.map((r) => r.id);
  const countBefore = (d: string, user: string | null = owner): Promise<number> =>
    as(db, user, async (tx) => (await tx.query<{ r: number }>(`select bo_count_sales_before($1::date) as r`, [d])).rows[0]!.r);

  describe('bo_search_sales', () => {
    it('takes MYT days inclusive, with the midnight edge on both sides', async () => {
      await seedSale(db, { id: 'before', at: '2026-11-19T15:59:59Z' });
      await seedSale(db, { id: 'start', at: '2026-11-19T16:00:00Z' });
      await seedSale(db, { id: 'late', at: '2026-11-21T15:59:59Z' });
      await seedSale(db, { id: 'next', at: '2026-11-21T16:00:00Z' });
      expect((await ids({ from: '2026-11-20', to: '2026-11-21' })).sort()).toEqual(['late', 'start']);
      expect((await ids({ from: '2026-11-22' })).sort()).toEqual(['next']);
      expect((await ids({ to: '2026-11-19' })).sort()).toEqual(['before']);
      expect((await ids()).length).toBe(4);
    });

    it('matches receipt number, voucher code, item name and variant name, once per sale, case-insensitively', async () => {
      await seedSale(db, { id: 'r', at: noon('2026-11-20'), receiptNo: 'T1-000777' });
      await seedSale(db, { id: 'v', at: noon('2026-11-20'), voucherCode: 'WELCOME10' });
      await seedSale(db, { id: 'i', at: noon('2026-11-20'), lines: [{ itemName: 'Croissant' }, { itemName: 'Croissant Mini' }] });
      await seedSale(db, { id: 'n', at: noon('2026-11-20'), lines: [{ itemName: 'Loaf', variantName: 'Chocolate half' }] });
      expect(await ids({ text: '0777' })).toEqual(['r']);
      expect(await ids({ text: 'welcome' })).toEqual(['v']);
      expect(await ids({ text: 'CROI' })).toEqual(['i']);
      expect(await ids({ text: 'chocolate' })).toEqual(['n']);
    });

    it('treats % _ and backslash in the text literally', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), lines: [{ itemName: '100% Wholemeal' }] });
      await seedSale(db, { id: 'b', at: noon('2026-11-20'), lines: [{ itemName: 'Loaf' }] });
      await seedSale(db, { id: 'c', at: noon('2026-11-20'), lines: [{ itemName: 'A\\B' }] });
      expect(await ids({ text: '%' })).toEqual(['a']);
      expect(await ids({ text: '_' })).toEqual([]);
      expect(await ids({ text: '\\' })).toEqual(['c']);
    });

    it('combines the range, text, method, status and refunded-only', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), method: 'cash', lines: [{ itemName: 'Croissant' }] });
      await seedSale(db, { id: 'b', at: noon('2026-11-20'), method: 'card', lines: [{ itemName: 'Croissant' }] });
      await seedSale(db, { id: 'c', at: noon('2026-11-25'), method: 'card', lines: [{ itemName: 'Croissant' }], status: 'voided' });
      await seedRefund(db, { id: 'r1', saleId: 'b', at: noon('2026-11-21'), lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
      expect(await ids({ text: 'croi', method: 'card' })).toEqual(['c', 'b']);
      expect(await ids({ text: 'croi', method: 'card', status: 'voided' })).toEqual(['c']);
      expect((await ids({ from: '2026-11-20', to: '2026-11-21', text: 'croi' })).sort()).toEqual(['a', 'b']);
      expect(await ids({ refundedOnly: true })).toEqual(['b']);
      expect(await ids({ refundedOnly: true, method: 'cash' })).toEqual([]);
    });

    it('gives the sum of refunds per sale', async () => {
      await seedSale(db, { id: 'a', at: noon('2026-11-20'), lines: [{ qty: 2, netSen: 900 }] });
      await seedRefund(db, { id: 'r1', saleId: 'a', at: noon('2026-11-21'), lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
      await seedRefund(db, { id: 'r2', saleId: 'a', at: noon('2026-11-21'), lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
      const p = await search();
      expect(p.rows[0]).toMatchObject({ id: 'a', refunded_sen: 900 });
    });

    it('pages newest first with hasMore and caps the page at 200', async () => {
      for (let i = 0; i < 25; i += 1) {
        await seedSale(db, { id: `s${String(i).padStart(2, '0')}`, at: new Date(Date.parse('2026-11-20T01:00:00Z') + i * 60_000).toISOString() });
      }
      const p1 = await search({ limit: 10 });
      const p3 = await search({ limit: 10, offset: 20 });
      expect(p1.rows.map((r) => r.id)).toEqual(['s24', 's23', 's22', 's21', 's20', 's19', 's18', 's17', 's16', 's15']);
      expect([p1.hasMore, p3.rows.length, p3.hasMore]).toEqual([true, 5, false]);
      expect((await search({ limit: 10 ** 5 })).rows).toHaveLength(25);
      expect((await search({ limit: 25 })).hasMore).toBe(false);
    });

    it('rejects a bad range, a device and anon', async () => {
      await expect(search({ from: '2026-11-21', to: '2026-11-20' })).rejects.toThrow('rejected: bad range');
      await expect(search({}, t1)).rejects.toThrow('rejected: not owner');
      await expect(search({}, null)).rejects.toThrow(/permission denied/);
    });
  });

  describe('bo_count_sales_before', () => {
    it('counts the sales a purge of that date would delete, as bo_delete_history would', async () => {
      await seedSale(db, { id: 'old1', at: '2026-11-18T03:00:00Z' });
      await seedSale(db, { id: 'old2', at: '2026-11-19T15:59:59Z' }); // 23:59:59 MYT on the 19th
      await seedSale(db, { id: 'edge', at: '2026-11-19T16:00:00Z' }); // 00:00 MYT on the 20th: kept
      await seedSale(db, { id: 'refLater', at: '2026-11-18T03:00:00Z' });
      await seedRefund(db, { id: 'r', saleId: 'refLater', at: '2026-11-21T03:00:00Z', lines: [{ qty: 1, netSen: 450, costSen: 200 }] });
      await seedSale(db, { id: 'preOpen', at: '2026-11-17T03:00:00Z', source: 'preorder' });
      await db.query(
        `insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id)
         values ('po', 'T1', 'A', '0', now(), 'ready', '[]', 'preOpen', 1, now(), now(), 'x')`,
      );
      await seedSale(db, { id: 'preDone', at: '2026-11-17T03:00:00Z', source: 'preorder' });
      await db.query(
        `insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id)
         values ('po2', 'T1', 'A', '0', now(), 'collected', '[]', 'preDone', 1, now(), now(), 'x')`,
      );
      expect(await countBefore('2026-11-20')).toBe(3); // old1, old2, preDone
      expect(await countBefore('2026-11-10')).toBe(0);
    });

    it('is owner only and rejects a null date', async () => {
      await expect(countBefore('2026-11-20', t1)).rejects.toThrow('rejected: not owner');
      await expect(countBefore('2026-11-20', null)).rejects.toThrow(/permission denied/);
      await expect(as(db, owner, (tx) => tx.query(`select bo_count_sales_before(null)`))).rejects.toThrow('rejected: bad date');
    });
  });
});
