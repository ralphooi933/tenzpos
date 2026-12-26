import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { Gateway } from '../../../src/backoffice/data/gateway';
import type { BoDeps } from '../../../src/backoffice/deps';
import {
  confirmationText, deleteHistory, deviceBlockers, latestPurgeDate, loadHistoryScope, rangesCover,
  EXPORT_FIRST, WRONG_PIN,
} from '../../../src/backoffice/services/history';
import { ValidationError } from '../../../src/counter/services/errors';
import { sharedServer } from '../../server/harness';
import { bootOwner, OWNER_PIN } from '../helpers';
import { resetFixtureSeq, seedRefund, seedSale } from '../reportFixtures';

const BEFORE = '2026-11-20';
const CONFIRM = confirmationText(BEFORE);
const ALL = [{ from: '2026-11-01', to: '2026-11-19' }];

describe('history service', () => {
  let db: PGlite;
  let deps: BoDeps;
  let staffId: string;
  let rpcCalls: string[];
  const server = sharedServer();

  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    ({ deps, staffId } = await bootOwner(db));
    // Count the server functions the service calls.
    rpcCalls = [];
    const base = deps.gw;
    const gw: Gateway = { ...base, rpc: (name, args) => (rpcCalls.push(name), base.rpc(name, args)) };
    deps = { ...deps, gw };
    // Two sales on 10 Nov MYT (the first at 01:00 MYT, which is 9 Nov in UTC), one new sale.
    await seedSale(db, { id: 's1', at: '2026-11-09T17:00:00Z' });
    await seedSale(db, { id: 's2', at: '2026-11-15T03:00:00Z' });
    await seedSale(db, { id: 's3', at: '2026-11-21T03:00:00Z' });
  });

  const addDevice = async (id: string, report: { at: string | null; pending?: number; problems?: number }) => {
    await db.query(`insert into auth.users (id, email) values (gen_random_uuid(), $1)`, [`${id}@t.local`]);
    await db.query(
      `insert into app_users (user_id, role, device_id) select id, 'device', $1 from auth.users where email = $2`,
      [id, `${id}@t.local`],
    );
    if (report.at) {
      await db.query(`insert into device_status (device_id, reported_at, pending_actions, problems) values ($1, $2, $3, $4)`, [
        id, report.at, report.pending ?? 0, report.problems ?? 0,
      ]);
    }
  };
  const FRESH = '2026-11-25T01:50:00Z'; // ten minutes before the test clock
  const sales = async () => (await db.query<{ id: string }>(`select id from sales order by id`)).rows.map((r) => r.id);

  describe('latestPurgeDate and rangesCover', () => {
    it('the latest date is yesterday in MYT', () => {
      expect(latestPurgeDate(new Date('2026-11-25T02:00:00Z'))).toBe('2026-11-24');
      expect(latestPurgeDate(new Date('2026-11-24T17:00:00Z'))).toBe('2026-11-24'); // 01:00 MYT on the 25th
    });

    it('covers a range from one, adjacent or overlapping exports, and not across a gap', () => {
      expect(rangesCover([{ from: '2026-11-01', to: '2026-11-19' }], '2026-11-10', '2026-11-19')).toBe(true);
      expect(rangesCover([{ from: '2026-11-10', to: '2026-11-14' }, { from: '2026-11-15', to: '2026-11-19' }], '2026-11-10', '2026-11-19')).toBe(true);
      expect(rangesCover([{ from: '2026-11-10', to: '2026-11-16' }, { from: '2026-11-14', to: '2026-11-19' }], '2026-11-10', '2026-11-19')).toBe(true);
      expect(rangesCover([{ from: '2026-11-10', to: '2026-11-14' }, { from: '2026-11-16', to: '2026-11-19' }], '2026-11-10', '2026-11-19')).toBe(false);
      expect(rangesCover([{ from: '2026-11-11', to: '2026-11-19' }], '2026-11-10', '2026-11-19')).toBe(false);
      expect(rangesCover([{ from: '2026-11-10', to: '2026-11-18' }], '2026-11-10', '2026-11-19')).toBe(false);
      expect(rangesCover([], '2026-11-10', '2026-11-19')).toBe(false);
      expect(rangesCover([], '2026-11-20', '2026-11-19')).toBe(true); // nothing to export
    });
  });

  describe('loadHistoryScope', () => {
    it('finds the earliest sale date in MYT and counts what would go', async () => {
      await seedSale(db, { id: 'sPre', at: '2026-11-12T03:00:00Z', source: 'preorder' });
      await db.query(
        `insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id)
         values ('po1', 'T1', 'A', '0', now(), 'ready', '[]', 'sPre', 1, now(), now(), 'x')`,
      );
      await seedRefund(db, { id: 'r1', saleId: 's2', at: '2026-11-22T03:00:00Z', lines: [{ qty: 1, netSen: 450, costSen: 200 }], approvedBy: staffId });
      const scope = await loadHistoryScope(deps, BEFORE);
      expect(scope.earliestSaleDate).toBe('2026-11-10');
      expect(scope.salesToDelete).toBe(1); // s1 only: s2 is refunded later, sPre is an open pre-order, s3 is new
      expect(scope.blockers).toEqual([]);
    });

    it('counts with one server call and reads neither refunds nor pre-orders in bulk', async () => {
      const base = deps.gw;
      const selects: string[] = [];
      const gw: Gateway = { ...base, select: (t, q) => (selects.push(t), base.select(t, q)) };
      rpcCalls.length = 0;
      expect((await loadHistoryScope({ ...deps, gw }, BEFORE)).salesToDelete).toBe(2);
      expect(rpcCalls.filter((n) => n.startsWith('bo_count'))).toEqual(['bo_count_sales_before']);
      expect(selects).not.toContain('refunds');
      expect(selects).not.toContain('preorders');
    });

    it('has no earliest date and zero sales on an empty server', async () => {
      await db.exec(`delete from sale_lines; delete from sales`);
      expect(await loadHistoryScope(deps, BEFORE)).toMatchObject({ earliestSaleDate: null, salesToDelete: 0 });
    });

    it('lists every blocking reason as readable text', async () => {
      await addDevice('T1', { at: null });
      await addDevice('T2', { at: '2026-11-23T01:00:00Z' });
      await addDevice('T3', { at: FRESH, pending: 2 });
      await addDevice('T4', { at: FRESH, problems: 1 });
      await addDevice('T5', { at: FRESH });
      const scope = await loadHistoryScope(deps, BEFORE);
      expect(scope.devices.map((d) => d.deviceId)).toEqual(['T1', 'T2', 'T3', 'T4', 'T5']);
      expect(scope.blockers).toEqual([
        'Tablet T1 has never reported: open the tablet and tap Sync now first',
        'Tablet T2 last reported more than 15 minutes ago: open the tablet and tap Sync now first',
        'Tablet T3 still has 2 unsynced records',
        'Tablet T4 has 1 sync problems to resolve',
      ]);
    });

    it('ignores a revoked tablet', async () => {
      await addDevice('T1', { at: null });
      await db.query(`update app_users set revoked_at = now() where device_id = 'T1'`);
      expect((await loadHistoryScope(deps, BEFORE)).blockers).toEqual([]);
    });

    it('blocks a date that is today, in the future or not a date', async () => {
      for (const d of ['2026-11-25', '2099-01-01', '2026-02-30', 'abc']) {
        expect((await loadHistoryScope(deps, d)).blockers).toContain('Choose a date before today');
      }
    });

    it('deviceBlockers says nothing for a clean fleet', () => {
      expect(deviceBlockers([], new Date())).toEqual([]);
    });
  });

  describe('deleteHistory gates', () => {
    const args = (over: Record<string, unknown> = {}) => ({
      beforeDate: BEFORE, ownerPin: OWNER_PIN, typedConfirmation: CONFIRM, staffId, exportedRanges: ALL, ...over,
    });

    it('a wrong PIN fails before the server function is called', async () => {
      await expect(deleteHistory(deps, args({ ownerPin: '000000' }))).rejects.toThrow(WRONG_PIN);
      expect(rpcCalls).toEqual([]);
      expect(await sales()).toHaveLength(3);
    });

    it('wrong typed text fails before the server function is called', async () => {
      await expect(deleteHistory(deps, args({ typedConfirmation: 'delete history' }))).rejects.toBeInstanceOf(ValidationError);
      await expect(deleteHistory(deps, args({ typedConfirmation: `${CONFIRM} ` }))).rejects.toThrow('exactly');
      expect(rpcCalls).toEqual([]);
    });

    it('missing export coverage fails before the server function is called', async () => {
      await expect(deleteHistory(deps, args({ exportedRanges: [] }))).rejects.toThrow(EXPORT_FIRST);
      await expect(deleteHistory(deps, args({ exportedRanges: [{ from: '2026-11-11', to: '2026-11-19' }] }))).rejects.toThrow(EXPORT_FIRST);
      await expect(deleteHistory(deps, args({ exportedRanges: [{ from: '2026-11-01', to: '2026-11-18' }] }))).rejects.toThrow(EXPORT_FIRST);
      expect(rpcCalls).toEqual([]);
      expect(await sales()).toHaveLength(3);
    });

    it('a date of today or later fails before the server function is called', async () => {
      await expect(deleteHistory(deps, args({ beforeDate: '2026-11-25', typedConfirmation: confirmationText('2026-11-25') }))).rejects.toThrow('before today');
      expect(rpcCalls).toEqual([]);
    });

    it('with all three gates right it calls the server function once and deletes', async () => {
      const r = await deleteHistory(deps, args());
      expect(rpcCalls).toEqual(['bo_delete_history']);
      expect(r.counts).toMatchObject({ sales: 2 });
      expect(await sales()).toEqual(['s3']);
    });

    it('needs no export when there are no sales to cover', async () => {
      await db.exec(`delete from sale_lines; delete from sales`);
      expect((await deleteHistory(deps, args({ exportedRanges: [] }))).counts).toBeDefined();
      expect(rpcCalls).toEqual(['bo_delete_history']);
    });

    it('accepts the PIN of any active owner', async () => {
      const { hashPin } = await import('../../../src/shared/pinHash');
      await db.query(`insert into staff (id, name, role, pin, active) values ('own2', 'Second', 'owner', $1::jsonb, true)`, [
        JSON.stringify(await hashPin('654321', 1000)),
      ]);
      expect((await deleteHistory(deps, args({ ownerPin: '654321' }))).counts).toBeDefined();
    });

    it('a device that has not synced is shown as readable text and nothing is deleted', async () => {
      await addDevice('T1', { at: new Date().toISOString(), pending: 2 });
      await expect(deleteHistory(deps, args())).rejects.toThrow('The tablet has unsynced data');
      expect(await sales()).toHaveLength(3);
    });
  });
});
