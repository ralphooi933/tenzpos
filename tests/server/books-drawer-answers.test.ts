// Ringgit in the drawers, evening by evening, in the order things happen: one or two outlets, shifts over the start, a clean-up,
// the opening cash missing, right, wrong or as offered. The owner writes paperwork down, accepts what the money form has chosen,
// and answers its question truthfully. Cash and drawer money must be right every evening once everything is written down.
// No database rule is used in what is expected.
// The optional list is never touched.
// One case stays unknown, with two outlets: money taken after one outlet's count and written down while the other has a shift
// open. Nothing is asked then, so until the first outlet opens again the books' cash is out by exactly those records; the
// evenings are checked for exactly that difference.
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { saleAction, purgeProof } from './fixtures';
import { at, bal, dayOf, enable, postAll, push, q, setup, unbalanced, write } from './books-drawer-kit';
import { formSees, ownerSays } from './books-drawer-owner';

const k = setup();
/** The real call of the History screen. */
async function clean(days: number) {
  await k.s.db.exec(`insert into device_status (device_id, reported_at, pending_actions, problems) values ('T1', now(), 0, 0), ('T2', now(), 0, 0) on conflict do nothing`);
  await push(k.s.db, k.s.owner, 'bo_delete_history', purgeProof({ request_id: randomUUID(), staff_id: 'own1', before_date: dayOf(days), confirm: `DELETE HISTORY BEFORE ${dayOf(days)}` }));
}
beforeEach(async () => { await k.begin(); });
function rng(seed: number) {
  let a = (seed * 2654435761) >>> 0;
  const f = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { n: (lo: number, hi: number) => lo + Math.floor(f() * (hi - lo + 1)), p: (x: number) => f() < x, of: <T,>(l: readonly T[]) => l[Math.floor(f() * l.length)]! };
}
type Out = 'A' | 'B';
interface Doc { way: 1 | -1; sen: number; day: number; out: Out; when: 'day' | 'after' | 'before'; how: string; seq: number }
// Odd shops have one outlet, even ones two. More shops take proportionally longer (about 5 s each).
const SHOPS = 8;

describe.each(Array.from({ length: SHOPS }, (_, i) => i + 1))('shop %i', (seed) => {
  it('mornings, evenings and the end are right', async () => {
    const r = rng(seed); const outs: Out[] = seed % 2 ? ['A'] : ['A', 'B'];
    if (outs.length > 1) await k.twoOutlets();
    const START = 24; const drawer: Record<Out, number> = { A: 50000, B: outs.length > 1 ? 30000 : 0 };
    // Not to be known yet: money moved that nobody wrote down, or an outlet not opened since the start.
    const unknown = new Set<Out>(outs); let known = 0; let booked = 0; let n = 0; let trueStart = 0; let failed = '';
    // The order things happen in: a count's place, and whose drawer it counted.
    let seq = 0; const countedAt: Record<string, number> = {}; const drawerOf: Record<string, Out> = {};
    // Money taken after a count and never written down: not to be known until that outlet opens again.
    const hidden = new Set<Out>();
    // Money taken after a count, written down when nothing could be asked (see the top); and when each outlet last opened.
    const unasked: Record<Out, number> = { A: 0, B: 0 }; const openedAt: Partial<Record<Out, number>> = {};
    const cutDay = r.n(6, 14); const over = r.p(0.6); const openCash = r.of(['none', 'right', 'wrong', 'offered'] as const); let typed = false;
    const dev = (o: Out) => (o === 'A' ? 'T1' : 'T2') as 'T1' | 'T2';
    const state = () => bal(k.s, 'cash', 'drawer_open', 'opening_difference');
    const post = async () => { expect(await postAll(k.s), JSON.stringify(await q(k.s, 'select source_type, message from books_errors limit 3'))).toBe(0); expect(await unbalanced(k.s)).toEqual([]); };
    const write1 = async (d: Doc) => {
      // After a count: the one of the drawer the money moved in, if it did so later than that count.
      const dir = d.way < 0 ? 'out' : 'in';
      const chosen = await ownerSays(k, dir, d.sen, dayOf(d.day), (id) => drawerOf[id] === d.out && d.seq > countedAt[id]!);
      if (d.when === 'after' && (openedAt[d.out] ?? 0) < d.seq && !Object.keys(chosen).length && !(await formSees(k, dir, d.sen, dayOf(d.day))).ask.length) {
        expect(outs.length, 'with one outlet something is always asked, or the next shift has the difference').toBe(2);
        unasked[d.out] += d.way * d.sen;
      }
      const base = { date: dayOf(d.day), amount_sen: d.sen, ...chosen };
      if (d.way < 0 && r.p(0.6)) await k.expense(base); else await k.move(d.way < 0 ? { ...base, from: 'cash', to: r.of(['owner', 'petty']) } : { ...base, from: r.of(['owner', 'petty', 'other_income']), to: 'cash' });
      booked += d.way * d.sen;
    };
    const start = async () => { await enable(k.s, START); if (openCash === 'right' || openCash === 'wrong') { typed = true; await write(k.s, { op: 'opening', amounts: { cash: trueStart + (openCash === 'wrong' ? r.of([-1, 1]) * r.n(1, 90) * 100 : 0) } }); } };
    const carry: Partial<Record<Out, any>> = {}; let left: Doc[] = [];
    for (let d = 28; d >= 1; d -= 1) {
      if (d === START) { trueStart = drawer.A + drawer.B; await start(); if (carry.A) trueStart = carry.A.exp; /* what its till says: a cost not typed before midnight is found by the count, inside the books */ left = []; known = 0; booked = 0; for (const o of outs) unknown.add(o);  }
      if (d === cutDay) { await post(); await clean(r.of([d + 1, d + 3, d + 6])); }
      if (d === 12 && openCash === 'offered') { const o = await push(k.s.db, k.s.owner, 'bo_books', { op: 'opening' }) as any; await write(k.s, { op: 'opening', amounts: { cash: o.suggest.cash } }); typed = true; }
      if (d === 5 && openCash === 'wrong' && r.p(0.5)) await write(k.s, { op: 'opening', amounts: { cash: trueStart } });
      const docs: Doc[] = []; const opened: Out[] = [];
      const flow = (o: Out, when: Doc['when'], how: string, way: 1 | -1 = r.p(0.25) ? 1 : -1, sen = r.n(5, 80) * 100) => { if (way < 0 && drawer[o] < sen + 1000) return null; drawer[o] += way * sen; const x: Doc = { way, sen, day: d, out: o, when, how, seq: ++seq }; if (r.p(0.9)) docs.push(x); else if (when === 'after') hidden.add(o); return x; };
      const counted = (o: Out, id: string) => { countedAt[id] = ++seq; drawerOf[id] = o; };
      const closings: Array<() => Promise<void>> = [];
      for (const o of outs) {
        if (carry[o]) { const c = carry[o]; delete carry[o]; await k.shift(c.id, dev(o), at(c.day, 18), c.float, at(d, 2), c.exp, drawer[o], 1); counted(o, c.id); if (d > 3 && r.p(0.5)) continue; }
        if (d > 2 && r.p(0.35)) continue;
        // Before opening: something is taken or put in, and written down as that day's.
        if (d < START && r.p(0.2)) flow(o, 'before', 'before opening');
        const id = `s${++n}`; const float = drawer[o]; let exp = float; const late = d === START + 1 && over; const h = late ? 18 : 9;
        await k.shift(id, dev(o), at(d, h), float, null, null, null); opened.push(o); unknown.delete(o); hidden.delete(o); unasked[o] = 0; openedAt[o] = ++seq;
        for (let j = r.n(1, 3); j > 0; j -= 1) { const x: any = saleAction(`${id}x${j}`, { shift_id: id, device_id: dev(o), created_at: at(d, h + 1), receipt_no: `${dev(o)}-9${String(++n).padStart(5, '0')}` });
          for (const l of [...x.lines, ...x.movements]) { l.device_id = dev(o); if (l.created_at) l.created_at = at(d, h + 1); }
          await push(k.s.db, o === 'A' ? k.s.t1 : k.s.t2, 'sync_push_sale', x); drawer[o] += 900; exp += 900; known += 900; }
        for (let j = r.n(0, 3); j > 0; j -= 1) {
          const how = r.of(['typed', 'quiet', 'quiet', 'two in one', 'rounded']);
          if (how === 'typed') { const x = flow(o, 'day', how); if (x) { exp += x.way * x.sen; await k.cash(`m${++n}`, id, dev(o), x.way > 0 ? 'cash_in' : 'cash_out', x.sen, at(d, h + 2)); } }
          else if (how === 'two in one') { const x = flow(o, 'day', how, -1); const y = flow(o, 'day', how, -1); const s = (x?.sen ?? 0) + (y?.sen ?? 0); if (s) { exp -= s; await k.cash(`m${++n}`, id, dev(o), 'cash_out', s, at(d, h + 2)); } }
          else if (how === 'rounded') { const x = flow(o, 'day', how, -1); if (x) { exp -= x.sen + 50; await k.cash(`m${++n}`, id, dev(o), 'cash_out', x.sen + 50, at(d, h + 2)); } }
          else flow(o, 'day', how);
        }
        if (r.p(0.15) && drawer[o] > 3000) drawer[o] -= r.n(1, 9) * 100; // miscounted change
        if (late) { carry[o] = { id, float, exp, day: d }; continue; }
        const count = drawer[o]; closings.push(async () => { await k.shift(id, dev(o), at(d, h), float, at(d, h + 9), exp, count, 1); counted(o, id); });
      }
      // Yesterday's paperwork that was left lying is written down with the till open.
      for (const x of left) await write1(x); left = [];
      if (opened.length && d <= START && unknown.size === 0) {
        // With every till open: what they hold by their own records.
        await post(); const s = await state();
        const lost = (await q<any>(k.s, `select coalesce(sum(app.books_shift_end(shop_id, id)), 0)::int as n from (select distinct on (outlet_id) * from shifts order by outlet_id, opened_at desc) x`))[0].n;
        if (opened.length === outs.length) { if (s.cash !== lost) failed ||= `day ${d}: cash ${s.cash}, tills ${lost}`; }
      }
      for (const c of closings) await c();
      for (const o of outs) if (!carry[o] && opened.includes(o) && r.p(0.4)) flow(o, 'after', 'after closing');
      for (const x of docs) { if (r.p(0.25) && d > 1) left.push(x); else await write1(x); }
      if (d < START && unknown.size === 0 && left.length === 0 && hidden.size === 0) {
        await post(); const s = await state(); const real = drawer.A + drawer.B;
        const books = real - unasked.A - unasked.B;
        if (s.cash !== books) failed ||= `evening ${d}: books ${s.cash}, drawers ${real}, not asked about ${unasked.A + unasked.B}`;
        // Drawer money: everything that went through the drawers and no record explains.
        if (outs.length === 1 && s.drawer_open !== known + booked + trueStart - real) failed ||= `evening ${d}: drawer money ${s.drawer_open}, right ${known + booked + trueStart - real}`;
      }
    }
    // Next morning: every till opens with what really lies there.
    for (const o of outs) await k.shift(`z${o}`, dev(o), at(0, 0), drawer[o], null, null, null);
    for (const x of left) await write1(x);
    await post(); const s = await state();
    expect(failed).toBe('');
    expect(s.cash, `opening ${openCash}, over ${over}`).toBe(drawer.A + drawer.B);
    // One outlet: what lay in it as the books started is the opening, whatever was typed.
    if (outs.length === 1) expect(s, `opening ${openCash} ${typed}, over ${over}, clean ${cutDay}`).toEqual({ cash: drawer.A, drawer_open: known + booked + trueStart - drawer.A, opening_difference: -trueStart });
  });
});
