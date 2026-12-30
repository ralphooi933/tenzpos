// Physical money, simulated with no database rules: ringgit goes in and out of two outlets' drawers, each used by two tablets
// taking turns, some typed at the till and some not, some written down at the back office and some never, in any order,
// before, during, between and without shifts, some of which run over midnight. Sales, refunds, deposits and top-ups are part
// of it. At the end the books' cash is what is really in the drawers, and "Drawer money not explained yet" is what that leaves
// after everything that was written down. Nothing here copies the database: a record is its amount, its day and which way it went.
import { beforeEach, describe, expect, it } from 'vitest';
import { cashAction, saleAction, shiftAction } from './fixtures';
import { ago, booksShop, dayOf, DEFAULT_SHOP, enable, postAll, push, q, randomUUID, unbalanced, write, type BooksShop } from './books-kit';
import { bill, pay, supplier } from './books-ap-kit';
import { bal, calls } from './books-refix-kit';
import { addUser, as, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
let s: BooksShop;
beforeEach(async () => { s = await booksShop(server()); });
const { money, ar, asset } = calls(() => s);
const rid = () => ({ request_id: randomUUID() });
const rng = (seed: number) => {
  let a = seed * 104729 + 7;
  const next = () => { a = (Math.imul(a, 48271) >>> 0) % 2147483647; return a / 2147483647; };
  for (let i = 0; i < 5; i += 1) next();
  return { int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), one: <T,>(l: readonly T[]): T => l[Math.floor(next() * l.length)]!, p: (x: number) => next() < x };
};

const OUT = ['expense', 'petty', 'owner', 'bank', 'supplier', 'equipment', 'handback'] as const;
const IN = ['customer', 'petty', 'owner', 'bank', 'sale'] as const;
type Outlet = 'A' | 'B';
type Dev = 'T1' | 'T2' | 'T3' | 'T4';
const TABLETS: Record<Outlet, [Dev, Dev]> = { A: ['T1', 'T2'], B: ['T3', 'T4'] };
/** `day` is days ago it opened; one that runs over midnight closes on the next day. */
interface Till { kind: 'sale' | 'refund' | 'deposit' | 'topup'; id: string; sen: number; day: number; hour: number }
interface Shift { id: string; dev: Dev; outlet: Outlet; day: number; over: boolean; float: number; expected: number; counted: number; wrong?: number; cash: Array<{ id: string; kind: 'cash_in' | 'cash_out'; sen: number; day: number; hour: number }>; till: Till[]; pushed?: boolean }
const closeDay = (x: Shift) => (x.over ? x.day - 1 : x.day);
/** `days` ago at an hour of the Malaysian day. */
const at = (days: number, hour: number) => new Date(Date.parse(`${dayOf(days)}T00:00:00Z`) + (hour - 8) * 3_600_000).toISOString();
interface Rec { kind: string; way: 1 | -1; sen: number; day: number; typed?: string; shift?: Shift; after?: Shift; of?: Rec; id?: string; done?: boolean }

function world(seed: number, till: boolean) {
  const r = rng(seed);
  const drawer: Record<Outlet, number> = { A: 100000, B: 30000 };
  const shifts: Shift[] = [];
  const recs: Rec[] = [];
  let n = 0;
  const flow = (outlet: Outlet, extra: { day: number; shift?: Shift; after?: Shift }): Rec | null => {
    const way: 1 | -1 = r.p(0.5) ? 1 : -1;
    let kind: string = way === 1 ? r.one(IN) : r.one(OUT);
    let sen = r.int(1, 60) * 100;
    let of: Rec | undefined;
    if (kind === 'handback') {
      of = recs.find((x) => x.kind === 'customer' && x.day > extra.day && !recs.some((y) => y.of === x));
      if (of) sen = of.sen; else kind = 'expense';
    }
    if (way === -1 && drawer[outlet] < sen) return null;
    drawer[outlet] += way * sen;
    return { kind, way, sen, of, ...extra };
  };
  // Before the shop first used the till.
  for (let i = r.int(1, 4); i > 0; i -= 1) {
    const x = flow('A', { day: r.int(53, 60) });
    if (x) recs.push(x);
  }
  if (till) {
    const days: Array<[number, Outlet]> = [[51, 'A']];
    for (let day = 48; day > 6; day -= r.int(2, 5)) days.push([day, r.p(0.6) ? 'A' : 'B']);
    days.push([4, 'A'], [2, 'B']);
    /** What the records written down against this count take out of it, less what they put in. */
    const takenOf = (x: Shift) => recs.filter((y) => y.after === x).reduce((a, y) => a - y.way * y.sen, 0);
    for (const [i, [day, outlet]] of days.entries()) {
      const x: Shift = { id: `h${++n}`, outlet, dev: r.one(TABLETS[outlet]), day, over: r.p(0.35), float: drawer[outlet], expected: drawer[outlet], counted: 0, cash: [], till: [] };
      /** A moment inside the shift: before or after midnight. */
      const when = () => (!x.over ? { day, hour: r.int(13, 19) } : r.p(0.5) ? { day, hour: 23 } : { day: day - 1, hour: 1 });
      const move = (sen: number) => { drawer[outlet] += sen; x.expected += sen; };
      for (let k = r.int(0, 3); k > 0; k -= 1) {
        const what = r.one(['sale', 'refund', 'deposit', 'topup'] as const);
        const id = `t${++n}`;
        const t = when();
        if (what === 'sale' || what === 'refund') {
          x.till.push({ kind: 'sale', id, sen: 900, ...t });
          move(900);
          if (what === 'refund') { x.till.push({ kind: 'refund', id, sen: -450, ...t }); move(-450); }
        } else {
          const sen = r.int(1, 30) * 100;
          x.till.push({ kind: what, id, sen, ...t });
          move(sen);
        }
      }
      for (let k = r.int(0, 4); k > 0; k -= 1) {
        const t = when();
        const rec = flow(outlet, { day: t.day, shift: x });
        if (!rec) continue;
        if (r.p(0.6)) {
          rec.typed = `m${++n}`;
          x.cash.push({ id: rec.typed, kind: rec.way === 1 ? 'cash_in' : 'cash_out', sen: rec.sen, ...t });
          x.expected += rec.way * rec.sen;
        }
        if (r.p(0.85)) recs.push(rec); // some are never written down
      }
      if (r.p(0.3) && drawer[outlet] > 1000) drawer[outlet] -= r.int(1, 9) * 100; // lost
      x.counted = drawer[outlet];
      if (r.p(0.25)) x.wrong = x.counted + r.int(1, 20) * 100; // first counted wrongly, then corrected
      shifts.push(x);
      // After closing: taken or put in, written down against that shift, or not written down at all.
      for (let k = r.int(0, 2); k > 0; k -= 1) {
        const rec = flow(outlet, { day: closeDay(x), after: x });
        if (!rec) continue;
        // A payment handed back is dated the day it is cancelled, so it is not done after closing here. And only money the
        // count covers can be named as taken from it (the server's one limit).
        if (rec.kind === 'handback' || takenOf(x) - rec.way * rec.sen > x.counted) { drawer[outlet] -= rec.way * rec.sen; continue; }
        // After a drawer's very last closing, only what is written down can ever be known.
        if (!days.slice(i + 1).some(([, o]) => o === outlet) || r.p(0.8)) recs.push(rec);
      }
      // Cash carried from this drawer into the other outlet's.
      const other: Outlet = outlet === 'A' ? 'B' : 'A';
      if (i > 0 && r.p(0.15) && x.counted - takenOf(x) >= 5000 && drawer[outlet] >= 5000 && days.slice(i + 1).some(([, o]) => o === other)) {
        drawer[outlet] -= 5000;
        drawer[other] += 5000;
        recs.push({ kind: 'carry', way: -1, sen: 5000, day: closeDay(x), after: x });
      }
    }
  }
  return { r, shifts, recs, drawer };
}

describe.each([[1, true], [2, true], [3, true], [4, true], [5, true], [6, true], [7, true], [8, false]] as Array<[number, boolean]>)('world %i', (seed, hasTill) => {
  it('the books hold the cash that is really there', async () => {
    const { r, shifts, recs, drawer } = world(seed, hasTill);
    await s.db.query(`insert into outlets (shop_id, name, code, created_at) values ($1, 'Two', 'TWO', '2000-01-01')`, [DEFAULT_SHOP]);
    const users: Record<Dev, string> = { T1: s.t1, T2: s.t2, T3: await addUser(s.db, 'device', 'T3'), T4: await addUser(s.db, 'device', 'T4') };
    await s.db.exec(`set session_replication_role = replica; delete from shifts; delete from device_outlet_assignments;
      insert into device_outlet_assignments (shop_id, device_id, outlet_id, from_at, acked_at)
      select o.shop_id, d, o.id, 'epoch', 'epoch' from outlets o, unnest(array['T1', 'T2', 'T3', 'T4']) d
       where o.shop_id = '${DEFAULT_SHOP}' and (o.code = 'TWO') = (d in ('T3', 'T4'));
      insert into members (shop_id, id, phone, name) values ('${DEFAULT_SHOP}', 'mem', '+60120000000', 'M');
      set session_replication_role = origin`);
    // In each outlet the two tablets take turns at one drawer.
    for (const [dev, other] of [['T2', 'T1'], ['T4', 'T3']]) await as(s.db, s.owner, (tx) => tx.query(`select bo_set_device_drawer('${dev}', '${other}')`));
    const outletId = `(select id from outlets where shop_id = '${DEFAULT_SHOP}' and (code = 'TWO') = `;
    const replica = (sql: string) => s.db.exec(`set session_replication_role = replica; ${sql}; set session_replication_role = origin`);
    let start = 45; // days ago
    let on = true;
    let opening = 0;
    await enable(s, start);
    const sup = await supplier(s);
    const cust = (await ar({ op: 'customer_save', ...rid(), name: 'Maju', terms_days: 30 })).id as string;

    /** What the till recorded by itself: [days ago, sen]. */
    const known: Array<[number, number]> = [];
    const user = (x: Shift) => users[x.dev];
    const body = (x: Shift, counted: number, edited: string | null) => ({ id: x.id, device_id: x.dev, opened_at: at(x.day, x.over ? 22 : 12), opened_by: 'stf1',
      opening_float_sen: x.float, closed_at: at(closeDay(x), x.over ? 2 : 20), closed_by: 'stf1', counted_cash_sen: counted, expected_cash_sen: x.expected, edited_by: edited });
    const sync = async (x: Shift) => {
      if (x.pushed) return;
      x.pushed = true;
      await push(s.db, user(x), 'sync_push_shift', shiftAction(body(x, x.wrong ?? x.counted, null)));
      for (const c of x.cash) await push(s.db, user(x), 'sync_push_cash', cashAction(c.id, { kind: c.kind, sen: c.sen, shift_id: x.id, device_id: x.dev, created_at: at(c.day, c.hour) }));
      const second = `${outletId}${x.outlet === 'B'})`;
      for (const t of x.till) {
        const when = at(t.day, t.hour);
        known.push([t.day, t.sen]);
        if (t.kind === 'sale') {
          const a: any = saleAction(t.id, { shift_id: x.id, device_id: x.dev, created_at: when, receipt_no: `${x.dev}-9${t.id.slice(1).padStart(5, '0')}` });
          for (const l of [...a.lines, ...a.movements]) { l.device_id = x.dev; if (l.created_at) l.created_at = when; }
          await push(s.db, user(x), 'sync_push_sale', a);
        } else if (t.kind === 'refund') {
          await replica(`insert into refunds (shop_id, id, device_id, request_id, sale_id, shift_id, staff_id, approved_by, reason, method, is_void, total_before_rounding_sen, rounding_adjustment_sen, total_sen, created_at, outlet_id)
            select '${DEFAULT_SHOP}', 'r${t.id}', '${x.dev}', 'r${t.id}', '${t.id}', '${x.id}', 'stf1', 'own1', 'x', 'cash', false, 450, 0, 450, '${when}', ${second};
            insert into refund_lines (shop_id, refund_id, device_id, sale_line_id, qty, net_sen, sst_sen, cost_sen, restock) values ('${DEFAULT_SHOP}', 'r${t.id}', '${x.dev}', '${t.id}-l0', 1, 450, 0, 200, true)`);
        } else if (t.kind === 'deposit') {
          await replica(`insert into deposit_events (shop_id, id, deposit_id, outlet_id, kind, sen, method, shift_id, staff_id, device_id, created_at)
            select '${DEFAULT_SHOP}', '${t.id}', 'd', ${second}, 'taken', ${t.sen}, 'cash', '${x.id}', 'stf1', '${x.dev}', '${when}'`);
        } else {
          await replica(`insert into credit_ledger (shop_id, id, member_id, request_id, kind, amount_sen, method, device_id, created_at)
            values ('${DEFAULT_SHOP}', '${t.id}', 'mem', '${t.id}', 'topup', ${t.sen}, 'cash', '${x.dev}', '${when}')`);
        }
      }
    };

    /** Writes one record down as `kind`; returns how to take it back. */
    const save = async (d: Rec, kind: string): Promise<() => Promise<unknown>> => {
      const link = d.after ? { after_shift_id: d.after.id } : d.typed && r.p(0.6) ? { link: { kind: 'cash', id: d.typed } } : {};
      if (d.after) await sync(d.after);
      else if (d.typed) await sync(d.shift!);
      const base = { ...rid(), date: dayOf(d.day), amount_sen: d.sen, ...link };
      const mv = async (from: string, to: string) => {
        const { id } = await money({ op: 'move_add', ...base, from, to });
        return () => money({ op: 'move_cancel', id, reason: 'x' });
      };
      if (kind === 'carry') return mv('cash', 'cash');
      if (kind === 'expense') { const { id } = await money({ op: 'expense_add', ...base, category: 'supplies', paid_from: 'drawer' }); return () => money({ op: 'expense_cancel', id, reason: 'x' }); }
      if (kind === 'supplier') {
        const b = await bill(s, sup, d.sen, { date: dayOf(d.day) });
        const p = await pay(s, sup, [[b, d.sen]], { method: 'cash_drawer', date: dayOf(d.day), ...link });
        return () => push(s.db, s.owner, 'bo_ap_write', { op: 'undo_payment', id: p.id, reason: 'x' });
      }
      if (kind === 'equipment') {
        const { id } = await asset({ op: 'asset_add', ...rid(), name: 'Mixer', category: 'equipment', bought_date: dayOf(d.day), cost_sen: d.sen, residual_sen: 0, life_months: 12, paid_from: 'cash', ...link });
        return () => asset({ op: 'asset_cancel', id, reason: 'x' });
      }
      if (kind === 'sale') {
        const { id } = await asset({ op: 'asset_add', ...rid(), name: 'Old oven', category: 'equipment', bought_date: dayOf(70), cost_sen: 100, residual_sen: 0, life_months: 600, paid_from: 'already' });
        await asset({ op: 'asset_dispose', id, date: dayOf(d.day), proceeds_sen: d.sen, proceeds_to: 'cash', ...link });
        return () => asset({ op: 'asset_undispose', id, reason: 'x' });
      }
      if (kind === 'customer') {
        const { id } = await ar({ op: 'receipt', customer_id: cust, method: 'cash', allocations: [], ...base });
        d.id = id;
        return () => ar({ op: 'receipt_cancel', receipt_id: id, reason: 'x' });
      }
      if (kind === 'handback') {
        await ar({ op: 'receipt_cancel', receipt_id: d.of!.id, reason: 'x', handed_back: true, ...(d.typed ? { link: { kind: 'cash', id: d.typed } } : {}) });
        return async () => undefined;
      }
      return d.way === 1 ? mv(kind, 'cash') : mv('cash', kind);
    };

    const verify = async (note: string) => {
      expect(await postAll(s), `${note} ${JSON.stringify(await q(s, 'select source_type, message from books_errors limit 3'))}`).toBe(0);
      const want = { cash: 0, drawer_open: 0, petty_cash: 0, bank: 0, customer_advances: 0, opening_difference: 0, suspense: 0 };
      // What the records written down took through the drawer, inside the books.
      let booked = 0;
      for (const d of recs) {
        if (!d.done) continue;
        if (d.kind === 'handback') {
          // Cancelling is dated today, inside the books; the payment itself only when its day is.
          booked -= d.sen;
          if (d.of!.day <= start) want.customer_advances += d.sen; else want.opening_difference += d.sen;
          continue;
        }
        if (d.day > start) continue;
        if (d.kind !== 'carry') booked += d.way * d.sen; // carried: out of one drawer and into the other
        if (d.kind === 'petty') want.petty_cash -= d.way * d.sen;
        if (d.kind === 'bank') want.bank -= d.way * d.sen;
        if (d.kind === 'customer') want.customer_advances -= d.sen;
      }
      // Cash is what is in the drawers of the outlets the books have heard of: a shift since the start, or one running over it.
      // A shop with no till has only what was written down.
      want.cash = opening + booked;
      if (hasTill) {
        want.cash = 0;
        let held = 0;
        let first = false; // a drawer whose first float since the start is compared with the opening cash
        for (const o of ['A', 'B'] as const) {
          const mine = shifts.filter((x) => x.outlet === o);
          const before = [...mine].reverse().find((x) => x.day > start);
          const since = mine.some((x) => x.day <= start);
          const runsOver = !!before && closeDay(before) <= start;
          if (since || runsOver) want.cash += drawer[o];
          if (since && !runsOver) first = true;
          if (runsOver) held += before!.float + [...before!.till, ...before!.cash.map((c) => ({ ...c, sen: c.kind === 'cash_in' ? c.sen : -c.sen }))]
            .filter((t) => t.day > start).reduce((a, t) => a + t.sen, 0);
        }
        // With a shift over the start the books hold that drawer whatever opening cash was typed. Only when another outlet's
        // drawer was closed at the start, and has not opened since, is the typed cash all there is to go by.
        const closed = (['A', 'B'] as const).some((o) => {
          const mine = shifts.filter((x) => x.outlet === o);
          const before = [...mine].reverse().find((x) => x.day > start);
          return !!before && closeDay(before) > start && !mine.some((x) => x.day <= start);
        });
        if (held && !first && closed) want.cash += opening - held;
      }
      want.drawer_open = -want.cash + booked + opening + known.filter(([d]) => d <= start).reduce((a, [, sen]) => a + sen, 0);
      want.opening_difference -= opening; // the other side of the starting cash
      const got = await bal(s, ...Object.keys(want));
      expect(got, `${note} start=${start}\n${JSON.stringify(recs.filter((d) => d.done).map((d) => [d.kind, d.way * d.sen, d.day, d.after?.id ?? '', d.typed ?? '']))}`)
        .toEqual(Object.fromEntries(Object.entries(want).map(([k, v]) => [k, v || 0])));
      expect(await unbalanced(s)).toEqual([]);
    };

    const locked = async () => q<{ month: string }>(s, `select month::text from (select distinct on (month) month, locked from books_period_events order by month, seq desc) x where locked`);
    const move = async (to: number) => {
      for (const x of await locked()) await write(s, { op: 'unlock', month: x.month, reason: 'x' });
      await enable(s, to); start = to; on = true;
    };

    const todo: Array<Rec | Shift> = [...recs, ...shifts];
    let step = 0;
    while (todo.length) {
      const d = todo.splice(r.int(0, todo.length - 1), 1)[0]!;
      if ('float' in d) {
        await sync(d);
        if (d.wrong !== undefined) { // the count corrected by the owner
          if (r.p(0.5)) await postAll(s);
          await push(s.db, user(d), 'sync_push_shift', shiftAction(body(d, d.counted, 'own1'), 1));
          d.wrong = undefined;
        }
        continue;
      }
      if (d.of && !d.of.done) { todo.push(d); continue; }
      // Equipment can only be written down inside the books.
      if ((d.kind === 'equipment' || d.kind === 'sale') && d.day > start) d.kind = 'owner';
      // A locked month takes no new records: it is unlocked first.
      for (const x of await locked()) if (x.month.slice(0, 7) === dayOf(d.day).slice(0, 7)) await write(s, { op: 'unlock', month: x.month, reason: 'x' });
      try {
        // First written down as the wrong thing, then taken back. A mistaken payment after the very last closing is left out:
        // only the next opening count can show that the money was never there.
        const tail = !!d.after && d.after === [...shifts].reverse().find((x) => x.outlet === d.after!.outlet);
        if (r.p(0.3) && d.kind !== 'carry' && d.kind !== 'handback' && !tail) {
          const wrong = d.way === 1 ? r.one(['petty', 'owner', 'customer'] as const) : r.one(['expense', 'petty', 'supplier'] as const);
          const back = await save(d, wrong);
          if (r.p(0.4)) await postAll(s);
          await back();
          d.id = undefined;
        }
        await save(d, d.kind);
      } catch (e) {
        throw new Error(`${(e as Error).message} | step ${step} start=${start} ${JSON.stringify({ ...d, after: d.after?.id, shift: d.shift?.id, of: d.of?.day })}`);
      }
      d.done = true;
      step += 1;
      if (r.p(0.1)) { if (on) await write(s, { op: 'disable' }); else await enable(s, start); on = !on; }
      if (r.p(0.15) && start < 62) await move(Math.min(62, start + r.int(1, 8)));
      else if (r.p(0.1) && start > 20 && !(await q(s, 'select 1 from journal_entries limit 1')).length) await move(start - r.int(1, 8));
      if (on && r.p(0.1)) {
        const month = `${dayOf(start).slice(0, 7)}-01`;
        if (month.slice(0, 7) !== dayOf(0).slice(0, 7) && !(await locked()).length) await write(s, { op: 'lock', month, reason: 'x' });
      }
      if (on && step % 8 === 0) await postAll(s);
    }
    await move(start);
    await verify('all in');
    // The first day moved back over everything, then the starting cash entered.
    if (start < 62) await move(62);
    await verify('moved back');
    opening = seed % 2 ? r.int(1, 2000) * 100 : 0;
    if (opening) await write(s, { op: 'opening', amounts: { cash: opening } });
    await verify('opening entered');
  });
});

describe('with any till history, every cash record can be saved', () => {
  it('whatever the counts, movements and links say', async () => {
    await enable(s, 60);
    const sup = await supplier(s);
    const cust = (await ar({ op: 'customer_save', ...rid(), name: 'Maju', terms_days: 30 })).id as string;
    const shift = (id: string, days: number, float: number, expected: number, counted: number | null) =>
      push(s.db, s.t1, 'sync_push_shift', shiftAction({ id, device_id: 'T1', opened_at: ago(days), opened_by: 'stf1', opening_float_sen: float,
        closed_at: ago(days).replace('T04', 'T12'), closed_by: 'stf1', counted_cash_sen: counted, expected_cash_sen: expected, edited_by: null }));
    const all = async (day: number, extra: Record<string, unknown> = {}) => {
      const base = () => ({ ...rid(), date: dayOf(day), amount_sen: 5000, ...extra });
      await money({ op: 'expense_add', ...base(), category: 'supplies', paid_from: 'drawer' });
      for (const [from, to] of [['cash', 'petty'], ['cash', 'bank'], ['cash', 'owner']]) await money({ op: 'move_add', ...base(), from, to });
      // Money in cannot name cash taken out, and the other way about: those are saved without the link.
      const into = () => ({ ...rid(), date: dayOf(day), amount_sen: 5000 });
      for (const from of ['petty', 'owner', 'bank']) await money({ op: 'move_add', ...into(), from, to: 'cash' });
      const b = await bill(s, sup, 5000, { date: dayOf(day) });
      await pay(s, sup, [[b, 5000]], { method: 'cash_drawer', date: dayOf(day), ...extra });
      const { id } = await ar({ op: 'receipt', customer_id: cust, method: 'cash', allocations: [], ...into() });
      await ar({ op: 'receipt_cancel', receipt_id: id, reason: 'x', handed_back: true, ...extra });
      await asset({ op: 'asset_add', ...rid(), name: 'Mixer', category: 'equipment', bought_date: dayOf(day), cost_sen: 5000, residual_sen: 0, life_months: 12, paid_from: 'cash', ...extra });
      const x = await asset({ op: 'asset_add', ...rid(), name: 'Old', category: 'equipment', bought_date: dayOf(90), cost_sen: 100, residual_sen: 0, life_months: 600, paid_from: 'already' });
      await asset({ op: 'asset_dispose', id: x.id, date: dayOf(day), proceeds_sen: 5000, proceeds_to: 'cash' });
    };
    await s.db.exec(`set session_replication_role = replica; delete from shifts; set session_replication_role = origin`);
    await all(20); // no till at all
    await shift('a', 10, 10000, 10000, 10000); // exact count: no shortage, no overage, no movements
    await all(10);
    await all(20); // before the first shift
    await shift('b', 8, 10000, 10000, 9000);
    await push(s.db, s.t1, 'sync_push_cash', cashAction('m1', { kind: 'cash_out', sen: 1000, shift_id: 'b', created_at: ago(8) }));
    // One movement and one count named by far more than they hold.
    for (let i = 0; i < 2; i += 1) await all(8, { link: { kind: 'cash', id: 'm1' } });
    for (let i = 0; i < 2; i += 1) await all(8, { link: { kind: 'count', id: 'b' } });
    await shift('c', 6, 10000, 10000, null); // never counted
    await all(6);
    expect(await postAll(s)).toBe(0);
    expect(await unbalanced(s)).toEqual([]);
  });
});
