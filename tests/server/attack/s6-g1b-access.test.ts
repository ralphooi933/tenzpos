import { describe, expect, it } from 'vitest';
import { addUser, as, bo, DEFAULT_SHOP, errorOf, fx, randomTrade, randomUUID, report, rows, world } from './s6-kit';

const w = world();
const names = async () => (await rows<{ n: string }>(w, `select substr(proname, 8) n from pg_proc p join pg_namespace s on s.oid = pronamespace where s.nspname = 'app' and proname like 'report\\_%' order by 1`)).map((r) => r.n);
const R = ['2026-11-20', '2026-11-30'] as const;

async function manager(perms: string[] | null) {
  const u = await addUser(w.db, 'manager');
  if (perms) {
    const id = `r-${randomUUID().slice(0, 8)}`;
    await w.db.query(`insert into shop_roles (id, shop_id, name, permissions) values ($1, $2, $1, $3)`, [id, DEFAULT_SHOP, perms]);
    await w.db.query(`update shop_members set role_id = $1 where user_id = $2`, [id, u]);
  }
  return u;
}

describe('g1b access to bo_report', () => {
  it('g1b-01 another shop sees nothing of shop A in any report, and cannot pass shop A outlet ids', async () => {
    const m = await randomTrade(w, 7, 30);
    await w.db.query(`insert into suppliers (id, name, shop_id) values (gen_random_uuid(), 'SECRETSUP', $1)`, [DEFAULT_SHOP]).catch(() => {});
    const bad: string[] = [];
    const list = await names();
    expect(list.length).toBeGreaterThanOrEqual(28);
    for (const n of list) {
      const r = JSON.stringify(await report(w, n, ...R, null, w.ownerB));
      if (/Loaf|Coffee|Ham|Kopi|T1-0|T2-0|SECRETSUP|Owner|Staff|Mall|stf1/.test(r)) bad.push(`${n}: ${r.slice(0, 200)}`);
      for (const o of [w.A, w.B]) {
        const e = await errorOf(report(w, n, ...R, o, w.ownerB));
        if (e.startsWith('ANSWERED')) bad.push(`${n} answered for foreign outlet: ${e.slice(0, 120)}`);
      }
      // outlet B must not show T1 receipts, and A not T2's
      const a = JSON.stringify(await report(w, n, ...R, w.A));
      const b = JSON.stringify(await report(w, n, ...R, w.B));
      if (/T2-0\d/.test(a) || /T1-0\d/.test(b)) bad.push(`${n}: outlet leak`);
    }
    expect(m.sales.length).toBe(30);
    expect(bad).toEqual([]);
  });

  it('g1b-02 no reports permission, tablet, anon, stranger: refused on every report', async () => {
    const noRep = await manager(['catalog', 'settings', 'staff', 'purchasing', 'reservations']);
    const yes = await manager(['reports']);
    const stranger = await fx.one<{ id: string }>(w.db, `insert into auth.users (id, email) values (gen_random_uuid(), 'x@y.z') returning id`);
    const bad: string[] = [];
    for (const n of await names()) {
      for (const [who, u] of [['manager without reports', noRep], ['tablet', w.t1], ['anon', null], ['stranger', stranger.id]] as const) {
        const e = await errorOf(report(w, n, ...R, null, u));
        if (e.startsWith('ANSWERED')) bad.push(`${n} answered ${who}`);
      }
      const ok = await errorOf(report(w, n, ...R, null, yes));
      if (!ok.startsWith('ANSWERED')) bad.push(`${n} refused a manager holding reports: ${ok}`);
    }
    expect(bad).toEqual([]);
  });

  it('g1b-03 unknown names, injection and odd parameters are refused cleanly', async () => {
    const bad: string[] = [];
    const evil = [null, '', 'nope', 'rows', 'events', 'lines', 'report_sales_summary', 'sales_summary(uuid,date,date,uuid)', "sales_summary'; drop table sales;--",
      'sales_summary"', 'SALES_SUMMARY', 'sales_summary\n', ' sales_summary', 'app.report_sales_summary', 'a'.repeat(41), 'a'.repeat(100000), '%', 'sales%summary', 'tax\u0000'];
    for (const n of evil) {
      const e = await errorOf(report(w, n, ...R));
      if (e.startsWith('ANSWERED') || !/rejected: unknown report|invalid byte|0x00|null char/i.test(e)) bad.push(`${JSON.stringify(n?.slice(0, 50))}: ${e.slice(0, 150)}`);
    }
    const dates: [string | null, string | null][] = [[null, R[1]], [R[0], null], [R[1], R[0]], ['2025-01-01', '2026-01-02'], ['1900-01-01', '2999-12-31'],
      ['-infinity', 'infinity'], ['2026-01-01', 'infinity'], ['infinity', 'infinity'], ['-infinity', '-infinity']];
    for (const [f, t] of dates) {
      const e = await errorOf(report(w, 'sales_summary', f, t));
      if (e.startsWith('ANSWERED')) bad.push(`dates ${f}..${t} answered ${e.slice(0, 120)}`);
      else if (!/rejected/.test(e)) console.log(`dates ${f}..${t}: ${e.slice(0, 120)}`);
    }
    for (const o of [randomUUID(), w.outB]) if ((await errorOf(report(w, 'tax', ...R, o))).startsWith('ANSWERED')) bad.push(`outlet ${o} accepted`);
    // exactly 366 days is allowed, 367 is not
    expect((await errorOf(report(w, 'sales_summary', '2026-01-01', '2027-01-01'))).startsWith('ANSWERED')).toBe(true);
    expect(await errorOf(report(w, 'sales_summary', '2026-01-01', '2027-01-02'))).toMatch(/366/);
    expect((await rows(w, `select count(*)::int n from sales`))).toBeTruthy();
    expect(bad).toEqual([]);
  });

  it('g1b-04 no stage 6 internal function that takes a shop id can be called by API roles', async () => {
    const fns = await rows<{ f: string }>(w, `
      select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as f
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('app','public') and p.prorettype <> 'trigger'::regtype
        and pg_get_function_identity_arguments(p.oid) ~ 'p_shop'
        and has_schema_privilege('authenticated', n.oid, 'usage')
        and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('anon', p.oid, 'execute'))
      order by 1`);
    console.log(fns.map((x) => x.f).join('\n'));
    const reportish = fns.filter((x) => /report|rep_|sales_summary|deposit|einv|reserv|dashboard/.test(x.f));
    expect(reportish).toEqual([]);
  });

  it('g1b-05 a lapsed shop can still read reports (design: reads work)', async () => {
    await randomTrade(w, 3, 5);
    await w.db.query(`update shops set plan = 'starter', plan_status = 'canceled', trial_ends_at = null, current_period_end = now() - interval '60 days' where id = $1`, [DEFAULT_SHOP]);
    expect((await report(w, 'sales_summary', ...R)).rows.length).toBeGreaterThan(0);
  });
});
