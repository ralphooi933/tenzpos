// A clock and two physical drawers, written from the design only. Differs from tests/server/books-cash-random.test.ts in what
// that one leaves out: real sales, refunds, deposits and top-ups; two tills open on the same day and over midnight; several
// shifts a day; paperwork dated on another day than the money moved; the books starting in the middle with the real opening
// cash; a corrected float; and the check at every stage, not only at the end.
import { beforeEach, describe, expect, it } from 'vitest';
import { bill, pay, supplier } from './books-ap-kit';
import { refundAction, saleAction, purgeProof } from './fixtures';
import { at, bal, dayOf, DEFAULT_SHOP, enable, postAll, push, q, randomUUID, rid, setup, unbalanced, write } from './books-drawer-kit';

const k = setup();
beforeEach(async () => { await k.begin(); await k.twoOutlets(); });
function rng(seed: number) {
  let a = (seed * 2654435761) >>> 0;
  const f = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { f, n: (lo: number, hi: number) => lo + Math.floor(f() * (hi - lo + 1)), p: (x: number) => f() < x, of: <T,>(l: readonly T[]) => l[Math.floor(f() * l.length)]! };
}
type Dev = 'T1' | 'T2';
interface Till { t: number; run(): Promise<unknown> }
interface Doc { way: 1 | -1; sen: number; day: number; after?: string; link?: string; carry?: boolean; saved?: boolean; undo?: () => Promise<unknown>; kind: string }
const HOUR = 1 / 24;

describe.each([2, 5, 8])('seed %i', (seed) => {
  it('cash is the two drawers, and what is left over is what nobody wrote down', async () => {
    const r = rng(seed);
    const have: Record<Dev, number> = { T1: 50000, T2: 30000 };
    const tills: Till[] = [];
    const docs: Doc[] = [];
    /** Sales, refunds, deposits and top-ups: what the till knows of by itself. [day, sen] */
    const known: Array<[number, number]> = [];
    const lost: Array<[number, number]> = []; // taken after the last closing and never written down: nobody can know
    let n = 0;
    /** What each shift's drawer held by the till's own records: the true float it opened with, and what was typed in it. */
    const seen: Record<string, { float: number; typed: Array<[number, number]> }> = {};
    // Physical cash at each midnight, for the opening balance.
    const moves: Array<[time: number, sen: number]> = [];
    const go = (dev: Dev, time: number, sen: number) => { have[dev] += sen; moves.push([time, sen]); };
    const first = 40;
    const iso = (t: number) => { const d = Math.floor(t); return at(first - d, (t - d) * 24); };
    const ago = (t: number) => first - Math.floor(t);
    const starts = [6, 14]; // the books start at midnight of these days: first the later, then the earlier
    const plan: Array<{ dev: Dev; from: number; to: number; id: string }> = [];
    for (const dev of ['T1', 'T2'] as const) {
      let t = dev === 'T1' ? 0.3 : r.n(0, 9) + 0.4;
      while (t < 36) {
        let to = t + r.n(2, 16) * HOUR;
        // Each till is left open over the midnight the books start, whichever of the two starts it is.
        const over = starts.find((s) => t < s && s - t < 2.5);
        if (over !== undefined) { t = over - 0.2; to = over + 0.1; }
        if (to <= t) { t = Math.floor(t) + 1.3; continue; }
        plan.push({ dev, from: t, to, id: `s${++n}` });
        t = to + (r.p(0.25) ? r.n(1, 3) * HOUR : r.n(6, 60) * HOUR);
      }
    }
    // One clock for both tills: what happens in the drawers, in order of time.
    type Ev = [number, () => void];
    const evs: Ev[] = [];
    for (const [i, x] of plan.entries()) {
      const later = plan.slice(i + 1).some((y) => y.dev === x.dev);
      let float = 0; let sentFloat = 0; let count = 0; let expected = 0;
      evs.push([x.from, () => { float = have[x.dev]; expected = float; seen[x.id] = { float, typed: [] }; const f = r.p(0.1) ? float + 700 : float; sentFloat = f;
        tills.push({ t: x.from, run: () => k.shift(x.id, x.dev, iso(x.from), f, null, null, null) });
        if (f !== float) fixes.push(() => k.replica(`update shifts set opening_float_sen = ${float} where id = '${x.id}'`)); }]);
      const span = x.to - x.from;
      for (let j = r.n(1, 5); j > 0; j -= 1) {
        const t = x.from + span * (0.05 + 0.9 * r.f());
        evs.push([t, () => {
          const what = r.of(['sale', 'refund', 'top', 'dep', 'in', 'out', 'out', 'quietin', 'quietout', 'loss'] as const);
          const id = `${x.id}x${j}`;
          const sen = r.n(2, 70) * 100;
          const till = (run: () => Promise<unknown>, d: number) => { go(x.dev, t, d); expected += d; seen[x.id]!.typed.push([t, d]); tills.push({ t, run }); };
          const doc = (way: 1 | -1, link?: string) => { if (r.p(0.85)) docs.push({ kind: r.of(way > 0 ? ['petty', 'owner', 'bank', 'income', 'customer', 'sold'] : ['expense', 'petty', 'owner', 'bank', 'supplier', 'asset']), way, sen, link, day: ago(t) + (r.p(0.3) ? -r.n(0, 3) : 0) }); };
          const user = () => (x.dev === 'T1' ? k.s.t1 : k.s.t2);
          if (what === 'sale' || what === 'refund') {
            known.push([ago(t), 900]);
            till(() => { const a: any = saleAction(id, { shift_id: x.id, device_id: x.dev, created_at: iso(t), receipt_no: `${x.dev}-9${String(++n).padStart(5, '0')}` });
              for (const l of [...a.lines, ...a.movements]) { l.device_id = x.dev; if (l.created_at) l.created_at = iso(t); }
              return push(k.s.db, user(), 'sync_push_sale', a); }, 900);
            if (what === 'refund') { known.push([ago(t), -450]); till(() => k.replica(`insert into refunds (shop_id, id, device_id, request_id, sale_id, shift_id, staff_id, approved_by, reason, method, is_void, total_before_rounding_sen, rounding_adjustment_sen, total_sen, created_at, outlet_id)
              select '${DEFAULT_SHOP}', 'r${id}', '${x.dev}', 'r${id}', '${id}', '${x.id}', 'stf1', 'own1', 'x', 'cash', false, 450, 0, 450, '${iso(t)}', (select id from outlets where shop_id = '${DEFAULT_SHOP}' order by (code = 'TWO') = ${x.dev === 'T2'} desc limit 1);
              insert into refund_lines (shop_id, refund_id, device_id, sale_line_id, qty, net_sen, sst_sen, cost_sen, restock) values ('${DEFAULT_SHOP}', 'r${id}', '${x.dev}', '${id}-l0', 1, 450, 0, 200, true)`), -450); }
          } else if (what === 'top') {
            known.push([ago(t), sen]);
            till(() => k.replica(`insert into credit_ledger (shop_id, id, member_id, request_id, kind, amount_sen, method, device_id, created_at) values ('${DEFAULT_SHOP}', '${id}', 'm', '${id}', 'topup', ${sen}, 'cash', '${x.dev}', '${iso(t)}')`), sen);
          } else if (what === 'dep') {
            known.push([ago(t), sen]);
            till(() => k.replica(`insert into deposit_events (shop_id, id, deposit_id, outlet_id, kind, sen, method, shift_id, staff_id, device_id, created_at) select '${DEFAULT_SHOP}', '${id}', 'd', (select id from outlets where shop_id = '${DEFAULT_SHOP}' order by (code = 'TWO') = ${x.dev === 'T2'} desc limit 1), 'taken', ${sen}, 'cash', '${x.id}', 'stf1', '${x.dev}', '${iso(t)}'`), sen);
          } else {
            const way = what === 'in' || what === 'quietin' ? 1 : -1;
            if (way < 0 && have[x.dev] < sen) return;
            if (what === 'in' || what === 'out') { till(() => k.cash(id, x.id, x.dev, way > 0 ? 'cash_in' : 'cash_out', sen, iso(t)), way * sen); doc(way, id); }
            else { go(x.dev, t, way * sen); if (what !== 'loss') doc(way); }
          }
        }]);
      }
      evs.push([x.to, () => {
        count = have[x.dev];
        const wrong = r.p(0.2) ? count + r.n(-10, 10) * 100 : count;
        const said = Math.max(0, wrong); const exp = expected;
        tills.push({ t: x.to, run: () => k.shift(x.id, x.dev, iso(x.from), sentFloat, iso(x.to), exp, said) });
        if (said !== count) fixes.push(() => k.shift(x.id, x.dev, iso(x.from), float, iso(x.to), exp, count, 2));
        let left = count;
        const next = plan.slice(i + 1).find((y) => y.dev === x.dev)?.from ?? 39;
        for (let j = r.n(0, 2); j > 0; j -= 1) {
          const way = r.p(0.25) ? 1 : -1; const sen = r.n(5, 90) * 100;
          if (way < 0 && left < sen) continue;
          // Known limit of the design: after the last closing only what is written down can be known.
          const written = !later || r.p(0.7);
          const t = Math.min(x.to + 0.4 * (next - x.to), Math.floor(x.to) + 0.995);
          go(x.dev, t, way * sen);
          if (written) { left += way * sen; docs.push({ kind: r.of(way > 0 ? ['petty', 'owner', 'sold'] : ['owner', 'bank', 'expense', 'supplier', 'asset']), way, sen, after: x.id, day: ago(x.to) }); }
          else left -= way < 0 ? sen : 0;
        }
        const other: Dev = x.dev === 'T1' ? 'T2' : 'T1';
        if (r.p(0.15) && left > 2000 && have[x.dev] > 2000 && plan.some((y) => y.dev === other && y.from > x.to + 0.001) && !plan.some((y) => y.dev === other && y.from <= x.to && y.to >= x.to)
            && !starts.some((s) => Math.floor(x.to) < s && s <= x.to + 0.5)) {
          go(x.dev, x.to, -2000); go(other, x.to, 2000);
          docs.push({ kind: 'carry', carry: true, way: -1, sen: 2000, after: x.id, day: ago(x.to) });
        }
      }]);
    }
    const fixes: Array<() => Promise<unknown>> = [];
    evs.sort((a, b) => a[0] - b[0]);
    for (const [, f] of evs) f();
    const cashAt = (start: number) => 80000 + moves.filter(([t]) => t < start).reduce((a, [, sen]) => a + sen, 0);

    // --- now the software ---
    let start = starts[1]!; // day number; days ago = first - start
    let opening = cashAt(start);
    await k.replica(`insert into members (shop_id, id, phone, name) values ('${DEFAULT_SHOP}', 'm', '+60120000000', 'M')`).catch(() => undefined);
    await enable(k.s, first - start);
    await write(k.s, { op: 'opening', amounts: { cash: opening } });
    const sup = await supplier(k.s); const cust = await k.customer();
    const bank = (await k.money({ op: 'bank_add', ...rid(), name: 'Main' })).id;
    const save = async (d: Doc) => {
      const link = d.after ? { after_shift_id: d.after } : d.link && r.p(0.6) ? { link: { kind: 'cash', id: d.link } } : {};
      const base = { ...rid(), date: dayOf(d.day), amount_sen: d.sen, ...link };
      const inside = d.day <= first - start;
      // A locked month takes no new records: it is unlocked first.
      await unlock(`${dayOf(d.day).slice(0, 7)}-01`);
      const mv = async (from: string, to: string) => { const x = await k.money({ op: 'move_add', ...base, from, to, from_bank_account_id: bank, to_bank_account_id: bank }); return () => k.money({ op: 'move_cancel', id: x.id, reason: 'x' }); };
      if (d.carry) return mv('cash', 'cash');
      if (d.kind === 'expense' || (d.kind === 'asset' && !inside)) { const x = await k.money({ op: 'expense_add', ...base, category: 'supplies', paid_from: 'drawer' }); return () => k.money({ op: 'expense_cancel', id: x.id, reason: 'x' }); }
      if (d.kind === 'supplier') { const b = await bill(k.s, sup, d.sen, { date: dayOf(d.day) }); const x = await pay(k.s, sup, [[b, d.sen]], { method: 'cash_drawer', date: dayOf(d.day), ...link }); return () => push(k.s.db, k.s.owner, 'bo_ap_write', { op: 'undo_payment', id: x.id, reason: 'x' }); }
      if (d.kind === 'asset') { const x = await k.asset({ op: 'asset_add', ...rid(), name: 'Mixer', category: 'equipment', bought_date: dayOf(d.day), cost_sen: d.sen, residual_sen: 0, life_months: 12, paid_from: 'cash', ...link }); return () => k.asset({ op: 'asset_cancel', id: x.id, reason: 'x' }); }
      if (d.kind === 'sold' && inside) {
        const x = await k.asset({ op: 'asset_add', ...rid(), name: 'Oven', category: 'equipment', bought_date: dayOf(100), cost_sen: 100, residual_sen: 0, life_months: 600, paid_from: 'already' });
        await k.asset({ op: 'asset_dispose', id: x.id, date: dayOf(d.day), proceeds_sen: d.sen, proceeds_to: 'cash', ...link });
        return () => k.asset({ op: 'asset_undispose', id: x.id, reason: 'x' });
      }
      if (d.kind === 'customer') { const x = await k.ar({ op: 'receipt', customer_id: cust, method: 'cash', allocations: [], ...base }); return () => k.ar({ op: 'receipt_cancel', receipt_id: x.id, reason: 'x' }); }
      return d.way > 0 ? mv(d.kind === 'income' ? 'other_income' : d.kind === 'sold' ? 'owner' : d.kind, 'cash') : mv('cash', d.kind);
    };
    const locked = async () => (await q<{ m: string }>(k.s, 'select month::text as m from (select distinct on (month) month, locked from books_period_events order by month, seq desc) x where locked')).map((x) => x.m);
    const unlock = async (m?: string) => { for (const x of await locked()) if (!m || x === m) await write(k.s, { op: 'unlock', month: x, reason: 'x' }); };
    const check = async (note: string) => {
      expect(await postAll(k.s), JSON.stringify(await q(k.s, 'select source_type, message from books_errors limit 3'))).toBe(0);
      const inside = (day: number) => day <= first - start;
      const booked = docs.filter((d) => d.saved && !d.carry && inside(d.day)).reduce((a, d) => a + d.way * d.sen, 0);
      const tillKnows = known.filter(([d]) => inside(d)).reduce((a, [, sen]) => a + sen, 0);
      const cash = have.T1 + have.T2;
      // With both tills open over the start, what their records say they held then stands for the opening cash, and the rest
      // of what was typed there is an opening difference. With one, the other's first float settles it.
      const over = plan.filter((x) => x.from < start && x.to >= start);
      const held = over.reduce((a, x) => a + seen[x.id]!.float + seen[x.id]!.typed.filter(([t]) => t < start).reduce((b, [, d]) => b + d, 0), 0);
      const apart = over.length === 2 ? opening - held : 0;
      const got = await bal(k.s, 'cash', 'drawer_open');
      expect(got, `${note}, ${over.length} over the start`).toEqual({ cash, drawer_open: opening + tillKnows + booked - cash - apart });
      expect(await unbalanced(k.s)).toEqual([]);
      const c = () => q(k.s, 'select count(*)::int as n from journal_entries');
      const before = await c(); await postAll(k.s); expect(await c()).toEqual(before);
    };
    // The till's records arrive late and in pieces, paperwork comes in any order (once its shift is there).
    tills.sort((a, b) => a.t - b.t);
    const half = Math.floor(tills.length * r.f());
    for (const x of tills.slice(0, half)) await x.run();
    await postAll(k.s);
    // The months that have ended are locked; what still arrives for them goes to an open day.
    for (const m of [...new Set(Array.from({ length: first - start }, (_, i) => dayOf(i + 1).slice(0, 7)))].sort()) if (m < dayOf(0).slice(0, 7)) await write(k.s, { op: 'lock', month: `${m}-01`, reason: 'x', accept_errors: true });
    for (const x of tills.slice(half)) await x.run();
    for (const x of fixes) { if (r.p(0.3)) await postAll(k.s); await x(); }
    const order = docs.map((d) => [r.f(), d] as const).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
    let i = 0;
    const early = order.filter((d) => d.after);
    for (const d of [...early, ...order.filter((x) => !x.after)]) {
      if (r.p(0.15) && !d.after) { const u = await save(d); if (r.p(0.4)) await postAll(k.s); await u(); }
      d.undo = await save(d); d.saved = true;
      i += 1;
      if (i === early.length) await check('money after closing written down');
      if (r.p(0.07)) { await write(k.s, { op: 'disable' }); await enable(k.s, first - start); }
    }
    await check('all in');
    await unlock();
    start = starts[0]!; opening = cashAt(start);
    await enable(k.s, first - start);
    await write(k.s, { op: 'opening', amounts: { cash: opening } });
    await check('start moved earlier');
    // History clean-up deletes every shift. The next one in each outlet is still compared with what its drawer was left with.
    await k.s.db.exec(`insert into device_status (device_id, reported_at, pending_actions, problems) values ('T1', now(), 0, 0), ('T2', now(), 0, 0) on conflict do nothing`);
    await push(k.s.db, k.s.owner, 'bo_delete_history', purgeProof({ request_id: randomUUID(), staff_id: 'own1', before_date: dayOf(1), confirm: `DELETE HISTORY BEFORE ${dayOf(1)}` }));
    expect(await q(k.s, 'select 1 from shifts')).toEqual([]);
    await check('history deleted');
    for (const dev of ['T1', 'T2'] as const) await k.shift(`after-${dev}`, dev, at(0, 0), have[dev], null, null, null);
    await check('opened again');
  });
});
