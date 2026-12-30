// Ringgit in the drawers of a shop, day by day, with no rule of the database in it. What books-cash-random and
// books-drawer-sim leave out: equipment sold and bought for cash while months are locked and the till's records arrive late,
// a tablet moved to a new outlet half-way, one drawer that starts alone and a second that is added later, records before the
// first shift, the cancel and "I did not give it back", two shifts a day by two tablets.
// Truth: cash = what lies in the drawers. cash + drawer_open + opening_difference = what the till knew + what was written down.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { bill, pay, supplier } from './books-ap-kit';
import { at, bal, dayOf, DEFAULT_SHOP, enable, postAll, q, rid, setup, unbalanced, write } from './books-drawer-kit';
import { as } from './harness';

const k = setup();
beforeEach(async () => { await k.begin(); });
const rng = (seed: number) => { let x = (seed * 7919 + 13) % 233280; const f = () => { x = (x * 9301 + 49297) % 233280; return x / 233280; }; for (let i = 0; i < 9; i += 1) f(); return { f, n: (a: number, b: number) => a + Math.floor(f() * (b - a + 1)), p: (c: number) => f() < c, of: <T,>(l: readonly T[]) => l[Math.floor(f() * l.length)]! }; };
interface Paper { kind: string; way: 1 | -1; sen: number; day: number; after?: string; link?: string; late: boolean }
interface Sh { id: string; dev: 'T1' | 'T2'; out: 'A' | 'B'; from: [number, number]; to: [number, number]; float: number; exp: number; count: number; first?: number; cash: Array<[string, 1 | -1, number, [number, number]]>; tops: Array<[string, number, [number, number]]> }

// Seeds up to 6: one drawer in the outlet, which T1 and T2 share. From 7: T2 has its own drawer beside T1's ('B' below) in the
// same outlet, from the first day.
const seeds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
let late = 0;
afterAll(() => { process.stderr.write(`entries booked late because of locked months: ${late}\n`); expect(late).toBeGreaterThan(0); });
describe.each(seeds)('shop %i', (seed) => {
  it('the books hold what is in the drawers', async () => {
    const r = rng(seed);
    const tills = seed > 6;
    const START = 72; const later = seed % 2 ? 50 : START; // some switch the books on later and then move the start back
    const drawer = { A: 40000 + r.n(0, 90) * 100, B: 0 };
    const added = !tills && r.p(0.7) ? r.n(25, 40) : null; // days ago the second outlet opened and T2 moved there
    const atStart: Record<number, number> = {};
    const papers: Paper[] = []; const shifts: Sh[] = []; let n = 0;
    const known: Array<[number, number]> = [];
    const flow = (o: 'A' | 'B', day: number, extra: Partial<Paper> = {}) => {
      const way: 1 | -1 = r.p(0.45) ? 1 : -1; const sen = r.n(3, 80) * 100;
      if (way < 0 && drawer[o] < sen) return null;
      drawer[o] += way * sen;
      const kind = way > 0 ? r.of(['sold', 'sold', 'customer', 'petty', 'owner', 'bank', 'income']) : r.of(['equipment', 'equipment', 'expense', 'supplier', 'petty', 'owner', 'bank', 'oops']);
      return { kind, way, sen, day, late: r.p(0.3), ...extra } as Paper;
    };
    const firstDay = later === START ? r.n(60, 68) : 70;
    for (let d = 75; d >= 1; d -= 1) {
      for (const s of [START, later]) if (d === s) atStart[s] = drawer.A + drawer.B;
      if (d > firstDay) { if (d <= START && r.p(0.3)) { const x = flow('A', d); if (x) papers.push(x); } continue; }
      for (const o of ['A', 'B'] as const) {
        if (o === 'B' && !tills && (added === null || d > added)) continue;
        // The last days have a shift in each outlet, so nothing depends on a guess about the end.
        if (d > 2 && r.p(o === 'A' ? 0.45 : 0.6)) continue;
        if (d === 1 && o === 'B' && added === null && !tills) continue;
        const twice = !tills && o === 'A' && (added === null || d > added) && r.p(0.5);
        for (let turn = 0; turn < (twice ? 2 : 1); turn += 1) {
          const dev = o === 'B' ? 'T2' : turn ? 'T2' : 'T1';
          const midnight = !twice && d > 2 && r.p(0.3) && d !== START + 1 && d !== later + 1;
          const x: Sh = { id: `s${++n}`, dev, out: o, from: [d, turn ? 16 : 9], to: midnight ? [d - 1, 1] : [d, turn ? 22 : 15], float: 0, exp: 0, count: 0, cash: [], tops: [] };
          // Before opening, now and then somebody puts change in or takes some, and tells nobody.
          if (o === 'B' && !shifts.some((y) => y.out === 'B')) drawer.B += 20000; else if (r.p(0.1) && drawer[o] > 3000) drawer[o] -= 700;
          x.float = drawer[o]; x.exp = x.float;
          const when = (): [number, number] => (midnight && r.p(0.4) ? [d - 1, 0.5] : [d, x.from[1] + 1 + r.f() * 4]);
          for (let j = r.n(0, 4); j > 0; j -= 1) {
            const t = when();
            if (r.p(0.25)) { const sen = r.n(1, 9) * 1000; x.tops.push([`tp${++n}`, sen, t]); known.push([t[0], sen]); drawer[o] += sen; x.exp += sen; continue; }
            const p = flow(o, t[0]); if (!p) continue;
            if (r.p(0.6)) { const id = `m${++n}`; x.cash.push([id, p.way, p.sen, t]); x.exp += p.way * p.sen; p.link = id; }
            if (r.p(0.85)) papers.push(p);
          }
          if (r.p(0.2) && drawer[o] > 2000) drawer[o] -= r.n(1, 12) * 100; // lost
          x.count = drawer[o]; if (r.p(0.25)) x.first = x.count + r.of([-1, 1]) * r.n(1, 9) * 100;
          if (x.first !== undefined && x.first < 0) x.first = undefined;
          shifts.push(x);
          let left = x.count;
          for (let j = r.n(0, 2); j > 0 && !(twice && !turn); j -= 1) {
            const p = flow(o, x.to[0], { after: x.id }); if (!p) continue;
            if (left + p.way * p.sen < 0 || p.kind === 'oops') { drawer[o] -= p.way * p.sen; continue; }
            left += p.way * p.sen; papers.push(p);
          }
        }
      }
    }
    // --- the software
    if (!tills) await as(k.s.db, k.s.owner, (tx) => tx.query(`select bo_set_device_drawer('T2', 'T1')`));
    await k.replica(`insert into members (shop_id, id, phone, name) values ('${DEFAULT_SHOP}', 'm', '+60120000000', 'M')`);
    if (added !== null) await k.replica(`insert into outlets (shop_id, name, code, created_at) values ('${DEFAULT_SHOP}', 'Two', 'TWO', '${at(added, 1)}');
      insert into device_outlet_assignments (shop_id, device_id, outlet_id, from_at, acked_at) select shop_id, 'T2', id, '${at(added, 2)}', '${at(added, 2)}' from outlets where code = 'TWO'`);
    let start = later; let opening = atStart[start]! + (r.p(0.5) ? r.n(-9, 9) * 100 : 0);
    await enable(k.s, start); await write(k.s, { op: 'opening', amounts: { cash: opening } });
    const sup = await supplier(k.s); const cust = await k.customer();
    const bank = (await k.money({ op: 'bank_add', ...rid(), name: 'Main' })).id;
    const done: Paper[] = []; const oops: string[] = [];
    const locked = async () => (await q<{ m: string }>(k.s, 'select month::text as m from (select distinct on (month) month, locked from books_period_events order by month, seq desc) x where locked')).map((x) => x.m);
    const unlock = async (m?: string) => { for (const x of await locked()) if (!m || x === m) await write(k.s, { op: 'unlock', month: x, reason: 'x' }); };
    const sync = async (x: Sh) => {
      const late = x.cash.length > 0 && r.p(0.5);
      if (!late) await k.shift(x.id, x.dev, at(...x.from), x.float, at(...x.to), x.exp, x.first ?? x.count);
      else await k.shift(x.id, x.dev, at(...x.from), x.float, null, null, null);
      for (const [id, way, sen, t] of x.cash) await k.cash(id, x.id, x.dev, way > 0 ? 'cash_in' : 'cash_out', sen, at(...t));
      for (const [id, sen, t] of x.tops) await k.replica(`insert into credit_ledger (shop_id, id, member_id, request_id, kind, amount_sen, method, device_id, created_at) values ('${DEFAULT_SHOP}', '${id}', 'm', '${id}', 'topup', ${sen}, 'cash', '${x.dev}', '${at(...t)}')`);
      if (late) await k.shift(x.id, x.dev, at(...x.from), x.float, at(...x.to), x.exp, x.first ?? x.count);
    };
    const save = async (d: Paper) => {
      await unlock(`${dayOf(d.day).slice(0, 7)}-01`);
      if (d.day > start && (d.kind === 'sold' || d.kind === 'equipment' || d.kind === 'oops')) d.kind = 'owner';
      const base = { ...rid(), date: dayOf(d.day), amount_sen: d.sen, ...(d.after ? { after_shift_id: d.after } : d.link && r.p(0.7) ? { link: { kind: 'cash', id: d.link } } : {}) } as Record<string, unknown>;
      const { amount_sen: _, date: __, ...rest } = base; const link = { ...rest }; delete link.request_id;
      switch (d.kind) {
        case 'sold': { const a = await k.asset({ op: 'asset_add', ...rid(), name: 'Oven', category: 'equipment', bought_date: dayOf(100), cost_sen: r.n(1, 200) * 100, residual_sen: 0, life_months: 60, paid_from: 'already' });
          const sell = () => k.asset({ op: 'asset_dispose', id: a.id, date: dayOf(d.day), proceeds_sen: d.sen, proceeds_to: 'cash', ...link });
          await sell(); if (r.p(0.3)) { if (r.p(0.5)) await postAll(k.s); await k.asset({ op: 'asset_undispose', id: a.id, reason: 'x' }); await sell(); } break; }
        case 'equipment': await k.asset({ op: 'asset_add', ...rid(), name: 'Mixer', category: 'equipment', bought_date: dayOf(d.day), cost_sen: d.sen, residual_sen: 0, life_months: 24, paid_from: 'cash', ...link }); break;
        case 'expense': await k.money({ op: 'expense_add', ...base, category: 'supplies', paid_from: 'drawer' }); break;
        case 'supplier': { const b = await bill(k.s, sup, d.sen, { date: dayOf(d.day) }); await pay(k.s, sup, [[b, d.sen]], { method: 'cash_drawer', date: dayOf(d.day), ...link }); break; }
        case 'customer': await k.ar({ op: 'receipt', customer_id: cust, method: 'cash', allocations: [], ...base }); break;
        // Written down as an owner's taking; and beside it a payment that never happened, wrongly cancelled as handed back, then put right.
        case 'oops': { await k.move({ ...base, from: 'cash', to: 'owner' });
          const { id } = await k.ar({ op: 'receipt', customer_id: cust, method: 'cash', allocations: [], ...rid(), date: dayOf(d.day), amount_sen: 1100 });
          await k.ar({ op: 'receipt_cancel', receipt_id: id, reason: 'x', handed_back: true }); if (r.p(0.5)) await postAll(k.s); oops.push(id); break; }
        default: { const other = { [d.way > 0 ? 'from_bank_account_id' : 'to_bank_account_id']: bank }; const pot = d.kind === 'income' ? 'other_income' : d.kind;
          await k.move({ ...base, ...(d.kind === 'bank' ? other : {}), ...(d.way > 0 ? { from: pot, to: 'cash' } : { from: 'cash', to: pot }) }); }
      }
      done.push(d);
    };
    const check = async (note: string) => {
      expect(await postAll(k.s), JSON.stringify(await q(k.s, 'select source_type, message from books_errors limit 3'))).toBe(0);
      const inside = (d: number) => d <= start;
      const cash = drawer.A + drawer.B;
      const booked = done.filter((d) => inside(d.day)).reduce((a, d) => a + d.way * d.sen, 0) + known.filter(([d]) => inside(d)).reduce((a, [, s]) => a + s, 0);
      const got = await bal(k.s, 'cash', 'drawer_open', 'opening_difference');
      // One outlet when the first shift opened: what really lay in the drawer is the opening, whatever was typed.
      const first = shifts.find((x) => x.from[0] <= start)!;
      const before = done.filter((d) => d.day <= start && d.day > first.from[0]).reduce((a, d) => a + d.way * d.sen, 0);
      // Two tills: the first difference is money in the other drawer, unless that one is first opened over a week later.
      const second = shifts.find((x) => x.out !== first.out && x.from[0] <= start);
      const od = tills && second && first.from[0] - second.from[0] < 7 ? -opening : -(first.float - before);
      expect(got, `${note}, start ${start}, second outlet ${added}`).toEqual({ cash, drawer_open: booked - cash - od, opening_difference: od });
      expect(await unbalanced(k.s)).toEqual([]);
      const count = async () => (await q(k.s, 'select count(*)::int as n from journal_entries'))[0].n; const was = await count(); await postAll(k.s); expect(await count()).toBe(was);
    };
    const half = shifts.filter((x) => x.from[0] > 28); const rest = shifts.filter((x) => x.from[0] <= 28);
    for (const x of half) await sync(x);
    for (const d of papers.filter((p) => p.day > 28 && !p.late)) await save(d);
    await postAll(k.s);
    // The months that ended are locked; what comes in for them afterwards goes to an open day.
    for (const m of [...new Set(Array.from({ length: start }, (_, i) => dayOf(i + 1).slice(0, 7)))].sort()) if (m < dayOf(0).slice(0, 7)) await write(k.s, { op: 'lock', month: `${m}-01`, reason: 'x', accept_errors: true });
    for (const x of half.filter((y) => y.first !== undefined && r.p(0.6))) { await k.shift(x.id, x.dev, at(...x.from), x.float, at(...x.to), x.exp, x.count, x.cash.length ? undefined : 1).catch(() => k.replica(`update shifts set counted_cash_sen = ${x.count} where id = '${x.id}'`)); x.first = undefined; }
    for (const x of rest) await sync(x);
    for (const d of papers.filter((p) => !done.includes(p)).sort(() => r.f() - 0.5)) await save(d);
    for (const id of oops) await k.ar({ op: 'receipt_not_returned', receipt_id: id });
    for (const x of shifts.filter((y) => y.first !== undefined)) await k.replica(`update shifts set counted_cash_sen = ${x.count} where id = '${x.id}'`);
    await check('all in');
    late += (await q(k.s, 'select 1 from journal_entries where late')).length;
    if (start !== START) { await unlock(); start = START; opening = atStart[START]!; await enable(k.s, START); await write(k.s, { op: 'opening', amounts: { cash: opening } }); await check('start moved back'); }
  });
});
