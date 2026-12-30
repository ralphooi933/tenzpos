import { describe, expect, it } from 'vitest';
import { as, DEFAULT_SHOP, errorOf, fx, prng, randomUUID, report, rows, rpc, sum, world, type Json, type World } from './s6-kit';
import { act, action, bo, book, dep, deposit, drawer, paidWith, ref, sameOutlet, sell, settle, take, today } from './s6-res';

const w = world();
const R = () => ['2026-12-01', today()] as const;
const depReport = async (x: World) => {
  const rs = (await report(x, 'deposits', ...R())).rows as any[];
  return {
    taken: sum(rs, (r) => r.takenSen), applied: sum(rs, (r) => r.appliedSen), refunded: sum(rs, (r) => r.refundedSen),
    forfeited: sum(rs, (r) => r.forfeitedSen), held: rs.length ? rs.at(-1).heldSen : 0, conflicts: sum(rs, (r) => r.conflicts),
  };
};
const salesTotals = async (x: World) => {
  const rs = (await report(x, 'sales_summary', ...R())).rows as any[];
  return { net: sum(rs, (r) => r.netSen), sst: sum(rs, (r) => r.sstSen), rev: sum(rs, (r) => r.revenueSen), profit: sum(rs, (r) => r.profitSen), bills: sum(rs, (r) => r.bills) };
};
const status = async (x: World, a: Json, dev: string) => errorOf(act(x, a, dev));

describe('deposits', () => {
  it('taking or forfeiting a deposit is never a sale, SST or points', async () => {
    const pts = async () => JSON.stringify(await rows(w, `select count(*)::int n from sales`)) + JSON.stringify((await rows(w, `select tablename from pg_tables where schemaname='public' and tablename like '%points%' or tablename='member_ledger'`)));
    const before = [await salesTotals(w), await pts()];
    await book(w, 'r1'); await take(w, 'r1', 'd1');
    expect([await salesTotals(w), await pts()]).toEqual(before);
    await act(w, settle('no_show', 'r1', 'd1', 'forfeit'));
    expect([await salesTotals(w), await pts()]).toEqual(before);
    expect(await depReport(w)).toEqual({ taken: 5000, applied: 0, refunded: 0, forfeited: 5000, held: 0, conflicts: 0 });
    expect(await drawer(w, 'sh1')).toBe(5000);
    for (const name of ['sales_by_payment', 'sales_by_item', 'tax', 'sales_by_staff']) expect(JSON.stringify(await report(w, name, ...R()))).not.toContain('5000');
  });

  it('a bill smaller than the deposit refunds the rest exactly; bigger pays the balance', async () => {
    await book(w, 'r1'); await take(w, 'r1', 'd1', 5000); await act(w, action('seat', ref('r1')));
    await sell(w, paidWith('s1', 'd1', 900));
    expect(await dep(w, 'd1')).toMatchObject({ status: 'applied', sale_id: 's1' });
    expect(await depReport(w)).toEqual({ taken: 5000, applied: 900, refunded: 4100, forfeited: 0, held: 0, conflicts: 0 });
    expect(await drawer(w, 'sh1')).toBe(900);
    expect(await salesTotals(w)).toMatchObject({ net: 900, bills: 1 });
    await book(w, 'r2'); await take(w, 'r2', 'd2', 500);
    await sell(w, paidWith('s2', 'd2', 500));
    expect(await drawer(w, 'sh1')).toBe(900 + 500 + 400);
    const pay = (await report(w, 'sales_by_payment', ...R())).rows as any[];
    expect(pay.map((r) => [r.key, r.netSen]).sort()).toEqual([['cash', 400], ['deposit', 1400]]);
    const dash = await rpc<any>(w, w.owner, `bo_dashboard($1::date, $2::date, '00:00', '23:59')`, [...R()]);
    expect(sum(dash.byMethod as any[], (m) => m.billNettSen)).toBe(1800);
  });

  it('voiding a sale that used a deposit leaves drawer, reports and deposit consistent', async () => {
    await book(w, 'r1'); await take(w, 'r1', 'd1', 500);
    await sell(w, paidWith('s1', 'd1', 500));
    const v = fx.refundAction('v1', 's1', [['s1-l0', 1], ['s1-l1', 1]], { is_void: true, total_before_rounding_sen: 900, total_sen: 900, created_at: new Date().toISOString() });
    await fx.push(w.db, w.t1, 'sync_push_refund', v);
    expect(await drawer(w, 'sh1')).toBe(0);
    expect(await salesTotals(w)).toMatchObject({ net: 0 });
    expect(await dep(w, 'd1')).toMatchObject({ status: 'applied' });
    const pay = (await report(w, 'sales_by_payment', ...R())).rows as any[];
    expect(sum(pay, (r) => r.netSen)).toBe(0);
    const dash = await rpc<any>(w, w.owner, `bo_dashboard($1::date, $2::date, '00:00', '23:59')`, [...R()]);
    console.log('dashboard after void', JSON.stringify(dash.byMethod.map((m: any) => [m.method, m.billNettSen, m.voidCount])), dash.totals.billNettSen);
    expect(sum(dash.byMethod as any[], (m) => m.billNettSen)).toBe(dash.totals.billNettSen);
    // the deposit is used: neither tablet nor back office can give it back again without a flag
    await act(w, settle('settle', 'r1', 'd1', 'refund', 'T1', 500));
    expect((await depReport(w)).conflicts).toBeGreaterThan(0);
  });

  // Money given back at the counter is kept however its approval looks by the time it syncs (a role or PIN changed at the
  // office), and said, as a refund is. What no honest tablet sends is still refused.
  it('a refund without a provable manager approval is flagged; a made-up one is refused', async () => {
    await book(w, 'r1'); await take(w, 'r1', 'd1');
    await w.db.exec(`insert into staff (id, name, role, pin) values ('cash1', 'Cashier', 'staff', '{}'), ('sup1','Sup','staff','{}');
      update staff set role_id = (select r.id from shop_roles r where r.shop_id = staff.shop_id and r.preset = 'cashier') where id = 'cash1';`);
    await fx.enrollKeys(w.db, 'cash1');
    const good = () => settle('settle', 'r1', 'd1', 'refund');
    const refused: [string, Json][] = [];
    const a2 = good(); delete a2.approval_proof; delete a2.approved_by; refused.push(['no approver', a2]);
    const a5 = good(); (a5.settle as Json).sen = 100; refused.push(['amount changed after proof', a5]);
    refused.push(['settle on seat', settle('seat', 'r1', 'd1', 'forfeit')]);
    refused.push(['settle on save', settle('save', 'r1', 'd1', 'refund')]);
    refused.push(['settle on take', settle('take', 'r1', 'd1', 'refund')]);
    const a10 = good(); (a10.settle as Json).shift_id = 'sh2'; refused.push(['other tablet drawer', a10]);
    const a11 = good(); a11.approved_by = 'nobody'; refused.push(['approver the shop never had', a11]);
    const bad: string[] = [];
    for (const [n, a] of refused) {
      const e = await status(w, a, 'T1');
      if ((await dep(w, 'd1')).status !== 'held') { bad.push(`${n}: settled! ${e}`); break; }
    }
    // settle given as an array or string is ignored, not applied
    for (const s of [[{ id: 'd1', kind: 'refund' }], 'refund', null]) await status(w, action('cancel', ref('r1'), { settle: s }), 'T1');
    expect((await dep(w, 'd1')).status).toBe('held');
    expect(bad).toEqual([]);

    const flagged: [string, (r: string, d: string) => Json][] = [
      ['no proof', (r, d) => { const a = settle('settle', r, d, 'refund'); delete a.approval_proof; return a; }],
      ['bad mac', (r, d) => { const a = settle('settle', r, d, 'refund'); (a.approval_proof as Json).mac = 'AAAA'; return a; }],
      ['cashier approves', (r, d) => settle('settle', r, d, 'refund', 'T1', 5000, 'cash1')],
      ['proof replayed on another action', (r, d) => { const a = settle('settle', r, d, 'refund'); a.action_id = randomUUID(); return a; }],
    ];
    for (const [i, [name, make]] of flagged.entries()) {
      const r = `r${i + 2}`, d = `d${i + 2}`;
      await book(w, r); await take(w, r, d);
      await act(w, make(r, d));
      expect({ name, status: (await dep(w, d)).status }).toEqual({ name, status: 'refunded' });
      const said = await rows(w, `select kind from owner_flags where record_id = '${r}' and kind in ('approval_unverified', 'no_permission')`);
      expect({ name, said: said.length > 0 }).toEqual({ name, said: true });
    }
  });

  it('proof amount is bound to the deposit, not to what the tablet says it is', async () => {
    await book(w, 'r1'); await take(w, 'r1', 'd1', 50000);
    // a manager approved "5 sen back"; the server refunds the whole RM500
    const e = await status(w, settle('settle', 'r1', 'd1', 'refund', 'T1', 5), 'T1');
    const ev = await rows(w, `select sen from deposit_events where kind = 'refunded'`);
    console.log('g3-05', e, ev);
    expect(e).toMatch(/approval proof invalid/);
    expect(ev).toEqual([]);
    expect((await dep(w, 'd1')).status).toBe('held');
  });

  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`g3-race seed ${seed}: two offline tablets apply, forfeit and refund the same deposits in any order`, async () => {
      await sameOutlet(w);
      const r = prng(seed);
      const N = 6;
      const queues: Record<'T1' | 'T2', { label: string; run: () => Promise<unknown> }[]> = { T1: [], T2: [] };
      let sales = 0;
      const planned: { dev: 'T1' | 'T2'; kind: string; d: number; sen: number; cash: boolean }[] = [];
      const deps: { sen: number; method: string }[] = [];
      for (let i = 0; i < N; i++) {
        const sen = [500, 900, 2000][r(3)]!;
        const method = r(3) === 0 ? 'card' : 'cash';
        deps.push({ sen, method });
        await book(w, `r${i}`); await take(w, `r${i}`, `d${i}`, sen, 'T1', { method });
        for (const dev of ['T1', 'T2'] as const) {
          const kind = ['apply', 'forfeit', 'refund', 'none', 'noshow'][r(5)]!;
          if (kind === 'none') continue;
          planned.push({ dev, kind, d: i, sen, cash: method === 'cash' });
          if (kind === 'apply') {
            const used = Math.min(sen, 900);
            const a = paidWith(`s${sales++}`, `d${i}`, used, dev, used < 900 ? 'cash' : method);
            queues[dev].push({ label: `apply d${i}`, run: () => sell(w, a, dev) });
          } else {
            const a = settle(kind === 'noshow' ? 'no_show' : 'settle', `r${i}`, `d${i}`, kind === 'refund' ? 'refund' : 'forfeit', dev, sen);
            queues[dev].push({ label: `${kind} d${i}`, run: () => act(w, a, dev) });
          }
        }
      }
      const order: string[] = [];
      while (queues.T1.length || queues.T2.length) {
        const dev = !queues.T1.length ? 'T2' : !queues.T2.length ? 'T1' : r(2) ? 'T1' : 'T2';
        const q = queues[dev].shift()!;
        order.push(`${dev}:${q.label}`);
        await q.run();
        if (r(4) === 0) await errorOf(q.run()); // resent after a lost answer
      }
      // model
      const state = deps.map(() => 'held');
      let applied = 0, refunded = 0, forfeited = 0;
      const cash: Record<string, number> = { sh1: 0, sh2: 0 };
      for (let i = 0; i < N; i++) if (deps[i]!.method === 'cash') cash.sh1! += deps[i]!.sen;
      for (const o of order) {
        const [dev, rest] = o.split(':') as ['T1' | 'T2', string];
        const [kind, d] = rest.split(' d') as [string, string];
        const i = Number(d); const dp = deps[i]!; const sh = dev === 'T1' ? 'sh1' : 'sh2';
        const ok = state[i] === 'held';
        if (kind === 'apply') {
          const used = Math.min(dp.sen, 900);
          if (used < 900) cash[sh]! += 900 - used; else if (dp.method === 'cash') cash[sh]! += 900 - used;
          const back = dp.sen - used;
          if (back && dp.method === 'cash') cash[sh]! -= back;
          refunded += back;
          if (ok) { applied += used; state[i] = 'applied'; }
        } else if (kind === 'refund') {
          refunded += dp.sen; if (dp.method === 'cash') cash[sh]! -= dp.sen;
          if (ok) state[i] = 'refunded';
        } else if (ok) { forfeited += dp.sen; state[i] = 'forfeited'; }
      }
      const got = await depReport(w);
      const held = sum(deps.filter((_, i) => state[i] === 'held'), (x) => x.sen);
      const taken = sum(deps, (x) => x.sen);
      expect({ ...got, conflicts: 0 }).toEqual({ taken, applied, refunded, forfeited, held, conflicts: 0 });
      expect((await rows(w, `select id, status from deposits order by id`)).map((x) => x.status)).toEqual(state);
      expect({ sh1: await drawer(w, 'sh1'), sh2: await drawer(w, 'sh2') }).toEqual(cash);
    });
  }

  it('deposit method, amount and ownership checks', async () => {
    await book(w, 'r1'); await book(w, 'r2');
    const bad: string[] = [];
    for (const m of ['credit', 'deposit', 'nope', '']) {
      const e = await errorOf(take(w, 'r1', `m-${m || 'blank'}`, 5000, 'T1', { method: m }));
      if (e.startsWith('ANSWERED')) bad.push(`method '${m}' accepted`);
    }
    for (const sen of [0, -500, 3, 100000005, 1.5]) if ((await errorOf(take(w, 'r1', `a${sen}`, sen))).startsWith('ANSWERED')) bad.push(`sen ${sen}`);
    await take(w, 'r1', 'd1');
    if ((await errorOf(act(w, settle('settle', 'r2', 'd1', 'refund')))).startsWith('ANSWERED')) bad.push('settled via another reservation');
    // tablet at the other outlet
    if ((await errorOf(act(w, settle('settle', 'r1', 'd1', 'refund', 'T2'), 'T2'))).startsWith('ANSWERED')) bad.push('other outlet settled');
    expect((await dep(w, 'd1')).status).toBe('held');
    expect(bad).toEqual([]);
  });

  it('a sale at another outlet or with a made-up deposit is at least flagged', async () => {
    await book(w, 'r1'); await take(w, 'r1', 'd1', 900);
    await sell(w, paidWith('s-other', 'd1', 900, 'T2'), 'T2');
    const [s1] = await rows(w, `select review_flags, outlet_id from sales where id = 's-other'`);
    await sell(w, paidWith('s-fake', 'nope', 900));
    const [s2] = await rows(w, `select review_flags from sales where id = 's-fake'`);
    console.log('other outlet', s1.review_flags, await dep(w, 'd1'), 'fake', s2.review_flags);
    expect(s2.review_flags.join()).toContain('deposit_unknown');
    expect(s1.review_flags.length).toBeGreaterThan(0);
  });

  it('back office: a deposit settles once; cash refund refused; needs refund permission; held one blocks cancel', async () => {
    await book(w, 'r1'); await take(w, 'r1', 'd1', 5000);
    await book(w, 'r2'); await take(w, 'r2', 'd2', 5000, 'T1', { method: 'card' });
    const ba = (p: Json, u = w.owner) => rpc(w, u, 'bo_reservation_action($1::jsonb)', [JSON.stringify(p)]);
    expect(await errorOf(ba({ id: 'r1', action: 'settle', settle: 'refund', deposit_id: 'd1' }))).toMatch(/at the counter/);
    expect(await errorOf(ba({ id: 'r1', action: 'cancel' }))).toMatch(/refund or forfeit/);
    expect(await errorOf(ba({ id: 'r1', action: 'settle', settle: 'refund', deposit_id: 'd2' }))).toMatch(/unknown deposit/);
    await ba({ id: 'r2', action: 'settle', settle: 'refund', deposit_id: 'd2' });
    expect(await errorOf(ba({ id: 'r2', action: 'settle', settle: 'refund', deposit_id: 'd2' }))).toMatch(/already settled/);
    expect(await errorOf(ba({ id: 'r2', action: 'settle', settle: 'forfeit', deposit_id: 'd2' }))).toMatch(/already settled/);
    const u = await fx.one<{ id: string }>(w.db, `insert into auth.users (id, email) values (gen_random_uuid(), 'm@x.y') returning id`);
    await w.db.query(`insert into shop_roles (id, shop_id, name, permissions) values ('rr', $1, 'rr', array['reservations'])`, [DEFAULT_SHOP]);
    await w.db.query(`insert into shop_members (shop_id, user_id, role, role_id) values ($1, $2, 'manager', 'rr')`, [DEFAULT_SHOP, u.id]);
    expect(await errorOf(ba({ id: 'r1', action: 'settle', settle: 'forfeit', deposit_id: 'd1' }, u.id))).toMatch(/permission/);
    for (const who of [w.ownerB, w.t1, null]) expect(await errorOf(ba({ id: 'r1', action: 'settle', settle: 'forfeit', deposit_id: 'd1' }, who!))).not.toMatch(/^ANSWERED/);
    expect((await dep(w, 'd1')).status).toBe('held');
    for (const t of ['deposits', 'deposit_events', 'reservations']) {
      const e = await errorOf(as(w.db, w.ownerB, async (tx) => (await tx.query(`select * from ${t}`)).rows));
      expect(e).toMatch(/permission denied|ANSWERED \[\]/);
    }
  });

  it('the daily report deposits section agrees with the deposits report', async () => {
    await book(w, 'r1'); await take(w, 'r1', 'd1', 5000);
    await book(w, 'r2'); await take(w, 'r2', 'd2', 2000); await act(w, settle('cancel', 'r2', 'd2', 'refund', 'T1', 2000));
    const [s] = await rows(w, `select report_snapshot($1, $2::date) r`, [DEFAULT_SHOP, today()]);
    console.log(JSON.stringify(s.r.deposits));
    expect(s.r.deposits).toEqual({ takenSen: 7000, appliedSen: 0, refundedSen: 2000, forfeitedSen: 0, heldSen: 5000 });
  });

  it('lapsed shop: tablet deposit actions already made offline, and back office writes', async () => {
    await book(w, 'r1'); await take(w, 'r1', 'd1', 5000);
    await w.db.query(`update shops set plan = 'starter', plan_status = 'canceled', trial_ends_at = null, current_period_end = now() - interval '60 days' where id = $1`, [DEFAULT_SHOP]);
    const tries: [string, () => Promise<unknown>][] = [
      ['book', () => book(w, 'r9')],
      ['take', () => take(w, 'r1', 'd9')],
      ['seat', () => act(w, action('seat', ref('r1')))],
      ['refund', () => act(w, settle('settle', 'r1', 'd1', 'refund'))],
      ['bo save', () => bo({ ...w } as World, 'bo_save_reservation', { outlet_id: w.A, name: 'x', party_size: 2, at: new Date().toISOString() })],
      ['bo forfeit', () => bo(w, 'bo_reservation_action', { id: 'r1', action: 'settle', settle: 'forfeit', deposit_id: 'd1' })],
      ['bo settings', () => bo(w, 'bo_save_reservation_settings', { sitting_minutes: 60 })],
    ];
    const bad: string[] = [];
    for (const [n, f] of tries) {
      const e = await errorOf(f());
      console.log('lapsed', n, e.slice(0, 120));
    }
    const [c] = await rows(w, `select (select count(*)::int from reservations) r, (select count(*)::int from deposits) d, (select status from deposits where id='d1') s`);
    expect(c).toEqual({ r: 1, d: 1, s: 'held' });
    expect(bad).toEqual([]);
  });
});
