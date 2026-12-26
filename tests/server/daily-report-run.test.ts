import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { formatRM } from '../../src/domain/money';
import { buildReport } from '../../supabase/functions/_shared/report/build.ts';
import { createResendClient } from '../../supabase/functions/_shared/report/resend.ts';
import { runScheduled, type RunDeps } from '../../supabase/functions/_shared/report/run.ts';
import type { ReportSnapshot } from '../../supabase/functions/_shared/report/types.ts';
import { resetFixtureSeq, seedRefund, seedSale } from '../backoffice/reportFixtures';
import { seedPushServer } from './fixtures';
import { DEFAULT_SHOP, sharedServer } from './harness';

const SQL: Record<string, string> = {
  report_claim: 'select report_claim($1::uuid, $2::date, $3, $4, $5, $6::timestamptz) as r',
  report_finish: 'select report_finish($1::uuid, $2::date, $3, $4, $5, $6::jsonb, $7, $8::text[]) as r',
  report_snapshot: 'select report_snapshot($1::uuid, $2::date, $3::timestamptz) as r',
};
const ORDER: Record<string, string[]> = {
  report_claim: ['p_shop', 'p_date', 'p_kind', 'p_data_hash', 'p_allow_new', 'p_now'],
  report_finish: ['p_shop', 'p_date', 'p_version', 'p_status', 'p_error', 'p_response', 'p_data_hash', 'p_warnings'],
  report_snapshot: ['p_shop', 'p_date', 'p_now'],
};

/** The run's dependencies wired to the real SQL functions (as service_role) and a recording Resend. */
function realDeps(db: PGlite, nowIso: () => string, bodies: Array<Record<string, unknown>>): RunDeps {
  const fetchMock = (async (_u: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: `em_${bodies.length}` }), { status: 200 });
  }) as typeof fetch;
  return {
    shopId: DEFAULT_SHOP,
    now: () => new Date(nowIso()),
    from: 'Bakery <reports@example.com>',
    email: createResendClient({ apiKey: 're_TEST_SENTINEL_KEY', fetch: fetchMock }),
    log: () => undefined,
    getSettings: async () => {
      const r = await db.query<{ emails: string[]; send_time: string }>(`select emails, send_time from report_settings where id = 'report'`);
      return { emails: r.rows[0]!.emails, sendTime: r.rows[0]!.send_time };
    },
    firstReportDate: async () =>
      (await db.query<{ d: string | null }>(`select to_char(min(business_date), 'YYYY-MM-DD') as d from report_runs`)).rows[0]!.d,
    rpc: async (name, args) =>
      db.transaction(async (tx) => {
        await tx.exec('set local role service_role');
        // The edge function adds p_shop to every call; the test shop stands in for it.
        const full: Record<string, unknown> = { p_shop: DEFAULT_SHOP, ...args };
        const params = ORDER[name]!.map((k) => (k === 'p_response' && full[k] !== null ? JSON.stringify(full[k]) : full[k]));
        const r = await tx.query<{ r: unknown }>(SQL[name]!, params);
        await tx.exec('reset role');
        return r.rows[0]!.r;
      }),
  };
}

describe('daily report run against the real SQL functions', () => {
  let db: PGlite;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    await seedPushServer(db);
  });

  const settings = () =>
    db.exec(`
      insert into settings (id, business_name) values ('settings', 'Test Bakery');
      insert into report_settings (id, emails, send_time) values ('report', '{owner@example.com,partner@example.com}', '21:30');`);

  /** The earlier days of the catch-up window were delivered already, so only the days under test are new. */
  const deliveredBefore = () =>
    db.exec(`insert into report_runs (business_date, version, kind, status, attempts, data_hash)
      select d::date, 1, 'scheduled', 'sent', 1, 'h' from generate_series('2026-11-20'::date, '2026-11-26'::date, '1 day') d`);

  it('three overlapping scheduled runs at 21:31 MYT send exactly one email holding the real total', async () => {
    await settings();
    await deliveredBefore();
    await seedSale(db, { id: 'A', at: '2026-11-27T04:00:00Z', lines: [{ qty: 2, netSen: 900 }, { qty: 1, netSen: 450 }] });

    const bodies: Array<Record<string, unknown>> = [];
    const deps = realDeps(db, () => '2026-11-27T13:31:00Z', bodies);
    await Promise.all([runScheduled(deps), runScheduled(deps), runScheduled(deps)]);

    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.to).toEqual(['owner@example.com', 'partner@example.com']);
    expect(String(bodies[0]!.html)).toContain(formatRM(1350));
    expect(String(bodies[0]!.text)).toContain(formatRM(1350));
    const rows = (await db.query<{ business_date: string; status: string; version: number }>(
      `select to_char(business_date, 'YYYY-MM-DD') as business_date, status, version from report_runs where business_date = '2026-11-27'`,
    )).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ business_date: '2026-11-27', version: 1 });
    expect(['sent', 'incomplete']).toContain(rows[0]!.status);
  });

  it('a real day with SST, cash rounding and a refund reaches the report with the exact net figures', async () => {
    await settings();
    // A: RM10.00 + SST 0.80, rounded down 0.03 (cash). B: RM5.00 + SST 0.40, rounded up 0.02 (tng).
    await seedSale(db, { id: 'A', at: '2026-11-27T04:00:00Z', method: 'cash', roundingSen: -3, lines: [{ netSen: 1000, sstSen: 80, costSen: 300 }] });
    await seedSale(db, { id: 'B', at: '2026-11-27T05:00:00Z', method: 'tng', roundingSen: 2, lines: [{ netSen: 500, sstSen: 40, costSen: 100 }] });
    // The whole of A is refunded the same day, with its SST and its rounding.
    await seedRefund(db, { id: 'R1', saleId: 'A', at: '2026-11-27T06:00:00Z', method: 'cash', roundingSen: -3, lines: [{ qty: 1, netSen: 1000, sstSen: 80, costSen: 300 }] });

    const snap = (await db.query<{ r: ReportSnapshot }>(
      `select report_snapshot('${DEFAULT_SHOP}'::uuid, '2026-11-27'::date, '2026-11-27T13:30:00Z'::timestamptz) as r`,
    )).rows[0]!.r;
    expect(snap.summary).toMatchObject({ salesSen: 1619, refundsSen: 1077, netSen: 542, sstSen: 40, roundingSen: 2 });

    const model = buildReport(snap, { now: new Date('2026-11-27T13:30:00Z') });
    const row = (heading: string, label: string) => model.sections.find((s) => s.heading === heading)!.rows.find((r) => r.label === label)!.value;
    expect(row('Tax and rounding', 'SST')).toBe(formatRM(40));
    expect(row('Tax and rounding', 'Rounding')).toBe(formatRM(2));
    expect(row('Sales', 'Net sales')).toBe(formatRM(542));
    expect(row('Payments (net of refunds)', 'Cash')).toBe(formatRM(0));
    expect(row('Payments (net of refunds)', "Touch 'n Go")).toBe(formatRM(542));
    expect(JSON.stringify(model)).not.toMatch(/NaN|undefined/);
  });

  it('after day D is delivered, opening a shift and moving stock on D+1 does not trigger an updated report', async () => {
    await settings();
    await deliveredBefore();
    await seedSale(db, { id: 'A', at: '2026-11-27T04:00:00Z' });
    let now = '2026-11-27T13:31:00Z'; // 21:31 MYT on D
    const bodies: Array<Record<string, unknown>> = [];
    const deps = realDeps(db, () => now, bodies);
    await runScheduled(deps);
    expect(bodies).toHaveLength(1);

    // 00:01 and 00:02 MYT on D+1: a shift opens and stock moves (it also sells v1 below zero).
    await db.exec(`
      insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen) values ('s2', 'T1', '2026-11-27T16:01:00Z', 'stf1', 5000);
      insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at, staff_id)
        values ('mm1', 'T1', 'v1', 'sale', -50, 200, '2026-11-27T16:02:00Z', 'stf1');`);
    now = '2026-11-27T16:05:00Z'; // 00:05 MYT on D+1, D is still being re-checked
    await runScheduled(deps);
    expect(bodies).toHaveLength(1);
    expect((await db.query(`select version from report_runs where business_date = '2026-11-27'`)).rows).toHaveLength(1);
  });
});
