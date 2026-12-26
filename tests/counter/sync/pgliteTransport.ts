import type { PGlite } from '@electric-sql/pglite';
import type { PosDb } from '../../../src/counter/db/schema';
import { toSnake } from '../../../src/counter/sync/mapping';
import { TransientSyncError, classifySyncError, type SyncTransport } from '../../../src/counter/sync/transport';
import type { Deps } from '../../../src/counter/services/deps';
import { rememberApprovalKeyForTests, setApprovalScopeForTests } from '../../../src/counter/services/approvalKeys';
import { as, DEFAULT_SHOP } from '../../server/harness';
import { enrollKeys, testKey } from '../../server/fixtures';

export interface PgliteTransportOptions {
  /** 'fail-before': throw TransientSyncError without calling. 'drop-after': call, then throw it. */
  mode?: 'ok' | 'fail-before' | 'drop-after';
  /** How many calls fail in that mode before the transport behaves normally (default: all). */
  failTimes?: number;
}

/**
 * A SyncTransport straight onto a PGlite server, as the given API user. Each call runs
 * `select <name>(<arg> => $n, ...)` in one transaction; objects are sent as jsonb. Errors are
 * classified exactly as the Supabase transport classifies them.
 */
export function pgliteTransport(db: PGlite, userId: string, opts: PgliteTransportOptions = {}): SyncTransport & { calls: number } {
  const mode = opts.mode ?? 'ok';
  const failTimes = opts.failTimes ?? Infinity;
  let failures = 0;
  const t = {
    calls: 0,
    async rpc(name: string, args: Record<string, unknown>): Promise<unknown> {
      const fail = mode !== 'ok' && failures < failTimes;
      if (fail && mode === 'fail-before') {
        failures++;
        throw new TransientSyncError('simulated: network down');
      }
      if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`bad rpc name ${name}`);
      const keys = Object.keys(args);
      for (const k of keys) if (!/^[a-z_][a-z0-9_]*$/.test(k)) throw new Error(`bad arg name ${k}`);
      const sql = `select ${name}(${keys
        .map((k, i) => `${k} => $${i + 1}${typeof args[k] === 'object' && args[k] !== null ? '::jsonb' : ''}`)
        .join(', ')}) as r`;
      const values = keys.map((k) => (typeof args[k] === 'object' && args[k] !== null ? JSON.stringify(args[k]) : args[k]));
      t.calls++;
      let result: unknown;
      try {
        result = await as(db, userId, async (tx) => (await tx.query<{ r: unknown }>(sql, values)).rows[0]!.r);
      } catch (e) {
        throw classifySyncError(e instanceof Error ? e.message : String(e), { code: (e as { code?: string }).code });
      }
      if (fail && mode === 'drop-after') {
        failures++;
        throw new TransientSyncError('simulated: response lost after commit');
      }
      return result;
    },
  };
  return t;
}

async function insertRows(server: PGlite, table: string, rows: Record<string, unknown>[]): Promise<void> {
  for (const row of rows) {
    await server.query(
      `insert into ${table} select * from jsonb_populate_record(null::${table}, $1::jsonb || jsonb_build_object('updated_at', now()))`,
      [JSON.stringify(row)],
    );
  }
}

/** Copies the tablet's catalog, vouchers, staff and settings to the server, as the superuser. */
export async function seedServerFromDexie(server: PGlite, db: PosDb): Promise<void> {
  await insertRows(server, 'categories', (await db.categories.toArray()).map(toSnake));
  await insertRows(server, 'items', (await db.items.toArray()).map((i) => ({ sst_applicable: true, ...toSnake(i) })));
  // Clearance variants point at their base variant, so the base ones go first.
  const variants = (await db.variants.toArray()).sort((a, b) => Number(a.isClearance) - Number(b.isClearance));
  await insertRows(server, 'variants', variants.map((v) => ({ made_to_order: false, ...toSnake(v) })));
  await insertRows(server, 'campaigns', (await db.campaigns.toArray()).map(toSnake));
  await insertRows(server, 'promotions', (await db.promotions.toArray()).map(toSnake));
  await insertRows(server, 'vouchers', (await db.vouchers.toArray()).map(toSnake));
  await insertRows(server, 'staff', (await db.staff.toArray()).map((x) => {
    const { role_id: _r, ...row } = toSnake(x) as Record<string, unknown>;
    return row;
  }));
  // Every staff member has an approval key on the server, and this tablet has just had their PIN entered.
  const ids = (await db.staff.toArray()).map((x) => x.id);
  await enrollKeys(server, ...ids);
  for (const id of ids) rememberApprovalKeyForTests(id, testKey(id));
  setApprovalScopeForTests({ db } as Deps, DEFAULT_SHOP, (await db.settings.get('settings'))?.deviceId ?? 'T1');
  // Plain staff here act with a manager's rights, so the sync tests exercise the wire, not the role gates.
  await server.exec(`update staff set role_id = (select r.id from shop_roles r where r.shop_id = staff.shop_id and r.preset = 'manager') where role = 'staff'`);
  const s = await db.settings.get('settings');
  if (s) {
    const { deviceId: _d, sst, ...rest } = s;
    await insertRows(server, 'settings', [
      { order_types: ['takeaway'], service_charge_bp: 0, service_charge_order_types: ['dine_in'], sst_on_service_charge: false, edition: 'full', ...toSnake(rest), sst_enabled: sst.enabled, sst_rate_bp: sst.rateBp, sst_no: sst.sstNo },
    ]);
  }
}
