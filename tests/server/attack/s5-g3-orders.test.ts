import { describe, expect, it } from 'vitest';
import { as, bo, dev, errorOf, line, orderAction, orderLine, randomUUID, rows, rpc, saleAction, voidRow, world, body, place, type Json } from './s5-kit';
import { refundAction, shift, shiftAction } from '../fixtures';

const w = world();
const user = (d: string) => (d === 'T2' ? w.t2 : w.t1);

function payment(id: string, orderId: string, items: Array<[string, number]>, d = 'T1', price = 450): Json {
  const units = items.reduce((a, [, q]) => a + q, 0);
  const total = price * units;
  const a = saleAction(id, {
    device_id: d, shift_id: d === 'T1' ? 'sh1' : null, payment_method: 'card', tendered_sen: null, change_sen: null,
    subtotal_sen: total, total_before_rounding_sen: total, total_sen: total, open_order_id: orderId,
    open_order_items: items.map(([line_id, qty]) => ({ line_id, qty })), order_type: 'dine_in',
  });
  const sale = a.sale as Json;
  sale.receipt_no = (sale.receipt_no as string).replace('T1-', `${d}-`);
  a.lines = [line(id, 0, { device_id: d, qty: units, unit_price_sen: price, gross_sen: total, net_sen: total })];
  a.movements = [];
  return a;
}
const floor = (d = 'T1') => rpc<any>(w, user(d), 'sync_floor()');
const flags = async (sale: string) => (await rows(w, 'select review_flags from sales where id = $1', [sale]))[0].review_flags as string[];
const status = async (id: string) => (await rows(w, 'select status from open_orders where id = $1', [id]))[0].status;
const oa = (d: string, id: string, lines: Json[], voids: Json[], table: string, over: Json = {}) => {
  const a = orderAction(w, id, lines.map((l) => ({ ...l, device_id: d })), voids.map((v) => ({ ...v, device_id: d })), table, over);
  (a.order as Json).device_id = d;
  return a;
};
const send = (d: string, id: string, lines: Json[] = [], voids: Json[] = [], table = w.tables[0]!) =>
  dev(w, 'sync_push_order', oa(d, id, lines, voids, table), user(d));

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return (n: number) => {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return s % n;
  };
}

interface MLine { qty: number; variant: string; voided: number; paid: number }
interface MOrder { table: string; status: string; into?: string; lines: Map<string, MLine> }

describe('g3 open orders, two tablets', () => {
  it('g3-01 two offline payments of the same units in either order keep both sales and flag the second', async () => {
    for (const [i, first] of ['T1', 'T2'].entries()) {
      const o = `o${i}`;
      await send('T1', o, [orderLine(`l${i}`, 'v1', 2)]);
      const second = first === 'T1' ? 'T2' : 'T1';
      await dev(w, 'sync_push_sale', payment(`a${i}`, o, [[`l${i}`, 2]], first), user(first));
      await dev(w, 'sync_push_sale', payment(`b${i}`, o, [[`l${i}`, 2]], second), user(second));
      expect(await flags(`a${i}`)).not.toContain('paid_twice');
      expect(await flags(`b${i}`)).toContain('paid_twice');
      expect(await status(o)).toBe('closed');
    }
  });

  it('g3-02 a payment listing the same line twice, and one for lines of another table\'s order, are flagged', async () => {
    await send('T1', 'o1', [orderLine('l1')]);
    await send('T1', 'o2', [orderLine('l2')], [], w.tables[1]);
    await dev(w, 'sync_push_sale', payment('s1', 'o1', [['l1', 1], ['l1', 1]]));
    expect(await flags('s1')).toContain('paid_twice');
    await dev(w, 'sync_push_sale', payment('s2', 'o1', [['l2', 1]]));
    expect(await flags('s2')).toContain('open_order_unknown');
    expect(await status('o2')).toBe('open');
  });

  it('g3-03 void then pay and pay then void of the same unit: never both silently', async () => {
    await send('T1', 'o1', [orderLine('l1')]);
    await send('T2', 'o1', [], [voidRow('v1x', 'l1')]);
    await dev(w, 'sync_push_sale', payment('s1', 'o1', [['l1', 1]]));
    expect(await flags('s1')).toContain('paid_twice');
    await send('T1', 'o2', [orderLine('l2')], [], w.tables[1]);
    await dev(w, 'sync_push_sale', payment('s2', 'o2', [['l2', 1]]));
    expect(await errorOf(send('T2', 'o2', [], [voidRow('v2x', 'l2')], w.tables[1]))).toMatch(/nothing left/);
  });

  it('g3-04 a paid-up order that an offline tablet adds to opens again beside the table\'s new order, nothing lost', async () => {
    await send('T1', 'o1', [orderLine('l1')]);
    await dev(w, 'sync_push_sale', payment('s1', 'o1', [['l1', 1]]));
    await send('T1', 'o2', [orderLine('l2')]);
    await send('T2', 'o1', [orderLine('l3')]);
    const f = await floor();
    expect(f.orders.map((o: any) => o.id).sort()).toEqual(['o1', 'o2']);
    expect(await status('o1')).toBe('open');
  });

  it('g3-05 rounds, voids and payments that arrive after a merge (and a second merge) land on the live order', async () => {
    await send('T1', 'a', [orderLine('l1', 'v1', 2)]);
    await send('T1', 'b', [orderLine('l2')], [], w.tables[1]);
    await send('T1', 'c', [orderLine('l3')], [], w.tables[2]);
    const merge = async (s: string, t: string) => {
      const v = async (id: string) => (await rows(w, 'select version from open_orders where id = $1', [id]))[0].version;
      await dev(w, 'order_merge', { source_id: s, target_id: t, source_version: await v(s), target_version: await v(t), staff_id: 'stf1' });
    };
    await merge('a', 'b');
    await merge('b', 'c');
    await send('T2', 'a', [orderLine('l4')], [voidRow('vx', 'l1')]);
    await dev(w, 'sync_push_sale', payment('s1', 'a', [['l1', 1], ['l2', 1], ['l3', 1], ['l4', 1]], 'T2'), w.t2);
    expect(await flags('s1')).not.toContain('paid_twice');
    expect(await flags('s1')).not.toContain('open_order_unknown');
    expect(await status('c')).toBe('closed');
    expect((await floor()).orders).toEqual([]);
  });

  for (let seed = 1; seed <= 24; seed++) {
    it(`g3-06 random two-tablet run ${seed} matches the model`, async () => {
      const r = rng(seed * 7919);
      const model = new Map<string, MOrder>();
      const flagged = new Map<string, boolean>();
      const sent: Array<{ id: string; station: string }> = [];
      const voided: string[] = [];
      let n = 0;
      const live = (id: string): string => { let o = model.get(id); while (o?.status === 'merged') { id = o.into!; o = model.get(id); } return id; };
      const left = (l: MLine) => l.qty - l.voided - l.paid;
      const settle = (o: MOrder) => { if (o.status !== 'merged') o.status = o.lines.size > 0 && [...o.lines.values()].every((l) => left(l) <= 0) ? 'closed' : 'open'; };
      /* A tablet: its own copy of the open orders, and what it has not sent yet. */
      type Copy = { table: string; lines: Array<{ id: string; qty: number; voided: number; paid: number; variant: string }> };
      const tab = { T1: { copy: new Map<string, Copy>(), queue: [] as Array<() => Promise<void>>, own: new Set<string>() },
        T2: { copy: new Map<string, Copy>(), queue: [] as Array<() => Promise<void>>, own: new Set<string>() } };
      const refresh = async (d: 'T1' | 'T2') => {
        const f = await floor(d);
        const want = [...model].filter(([, o]) => o.status === 'open').map(([id, o]) => [id, o.table,
          [...o.lines].map(([lid, l]) => `${lid}:${l.qty}-${l.voided}-${l.paid}`).sort()]).sort();
        const got = f.orders.map((o: any) => [o.id, o.table_id, o.lines.map((l: any) =>
          `${l.id}:${l.qty}-${o.voids.filter((v: any) => v.line_id === l.id).reduce((a: number, v: any) => a + v.qty, 0)}-${o.paid[l.id] ?? 0}`).sort()]).sort();
        expect(got).toEqual(want);
        tab[d].copy = new Map(f.orders.map((o: any) => [o.id, { table: o.table_id, lines: o.lines.map((l: any) => ({
          id: l.id, qty: l.qty, variant: l.variant_id, paid: o.paid[l.id] ?? 0,
          voided: o.voids.filter((v: any) => v.line_id === l.id).reduce((a: number, v: any) => a + v.qty, 0) })) }]));
      };
      const flush = async (d: 'T1' | 'T2') => { while (tab[d].queue.length) await tab[d].queue.shift()!(); };

      const round = (d: 'T1' | 'T2') => {
        const me = tab[d];
        const existing = [...me.copy.keys()];
        const id = existing.length && r(3) ? existing[r(existing.length)]! : `o${++n}`;
        const table = me.copy.get(id)?.table ?? w.tables[r(3)]!;
        const lines = Array.from({ length: 1 + r(2) }, () => ({ id: `L${++n}`, qty: 1 + r(3), voided: 0, paid: 0, variant: r(2) ? 'v1' : 'v2' }));
        if (!me.copy.has(id)) { me.copy.set(id, { table, lines: [] }); me.own.add(id); }
        me.copy.get(id)!.lines.push(...lines);
        const tickets = r(2) ? [w.hot, w.drinks].map((s) => ({ id: randomUUID(), station_id: s, kind: 'new', number: `${d}-K${++n}`,
          line_ids: lines.filter((l) => (l.variant === 'v1' ? w.hot : w.drinks) === s).map((l) => l.id), void_ids: [],
          created_at: new Date().toISOString(), handled: true })).filter((t) => t.line_ids.length) : undefined;
        const action = oa(d, id, lines.map((l) => orderLine(l.id, l.variant, l.qty)), [], table, tickets ? { tickets: tickets.map((t) => ({ ...t, device_id: d })) } : {});
        me.queue.push(async () => {
          await dev(w, 'sync_push_order', action, user(d));
          let t = live(id);
          if (!model.has(t)) { model.set(t, { table, status: 'open', lines: new Map() }); }
          const o = model.get(t)!;
          for (const l of lines) { o.lines.set(l.id, { qty: l.qty, variant: l.variant, voided: 0, paid: 0 }); sent.push({ id: l.id, station: l.variant === 'v1' ? w.hot : w.drinks }); }
          settle(o);
          if (r(4) === 0) expect((await dev(w, 'sync_push_order', action, user(d))).status).toBe('duplicate');
        });
      };
      const pick = (d: 'T1' | 'T2') => {
        const open = [...tab[d].copy].filter(([, o]) => o.lines.some((l) => l.qty - l.voided - l.paid > 0));
        return open.length ? open[r(open.length)]! : null;
      };
      const voidOp = (d: 'T1' | 'T2') => {
        const p = pick(d);
        if (!p) return;
        const [id, o] = p;
        const ls = o.lines.filter((l) => l.qty - l.voided - l.paid > 0);
        const l = ls[r(ls.length)]!;
        const q = 1 + r(l.qty - l.voided - l.paid);
        l.voided += q;
        const vid = `V${++n}`;
        const action = oa(d, id, [], [voidRow(vid, l.id, q)], o.table);
        tab[d].queue.push(async () => {
          const got = await errorOf(dev(w, 'sync_push_order', action, user(d)));
          const t = live(id);
          const ml = model.get(t)?.lines.get(l.id);
          if (ml && q <= left(ml)) {
            expect(got).toMatch(/^ANSWERED/);
            ml.voided += q; voided.push(vid); settle(model.get(t)!);
          } else expect(got).toMatch(/rejected/);
        });
      };
      const pay = (d: 'T1' | 'T2') => {
        const p = pick(d);
        if (!p) return;
        const [id, o] = p;
        const items: Array<[string, number]> = [];
        const all = r(2) === 0;
        for (const l of o.lines) {
          const lf = l.qty - l.voided - l.paid;
          if (lf > 0 && (all || r(2))) { const q = all ? lf : 1 + r(lf); l.paid += q; items.push([l.id, q]); }
        }
        if (!items.length) return;
        const sid = `S${++n}`;
        const action = payment(sid, id, items, d);
        tab[d].queue.push(async () => {
          await dev(w, 'sync_push_sale', action, user(d));
          const mo = model.get(live(id));
          let twice = false;
          let unknown = !mo;
          if (mo) {
            for (const [lid, q] of items) { const ml = mo.lines.get(lid); if (!ml) unknown = true; else if (q > left(ml)) twice = true; }
            for (const [lid, q] of items) { const ml = mo.lines.get(lid); if (ml) ml.paid += q; }
            settle(mo);
          }
          const f = await flags(sid);
          expect([sid, f.includes('paid_twice'), f.includes('open_order_unknown')]).toEqual([sid, twice, unknown]);
          flagged.set(sid, twice || unknown);
        });
      };
      const moveOrMerge = async (d: 'T1' | 'T2') => {
        await flush(d);
        await refresh(d);
        const f = await floor(d);
        if (!f.orders.length) return;
        const s = f.orders[r(f.orders.length)];
        if (r(2) || f.orders.length < 2) {
          const to = w.tables[r(3)]!;
          await dev(w, 'order_move', { order_id: s.id, table_id: to, base_version: s.version, staff_id: 'stf1' }, user(d));
          model.get(s.id)!.table = to;
        } else {
          const others = f.orders.filter((o: any) => o.id !== s.id);
          const t = others[r(others.length)];
          await dev(w, 'order_merge', { source_id: s.id, target_id: t.id, source_version: s.version, target_version: t.version, staff_id: 'stf1' }, user(d));
          const src = model.get(s.id)!;
          const tgt = model.get(t.id)!;
          for (const [k, v] of src.lines) tgt.lines.set(k, v);
          src.lines = new Map(); src.status = 'merged'; src.into = t.id;
          settle(tgt);
        }
        await refresh(d);
      };

      for (let step = 0; step < 45; step++) {
        const d = r(2) ? 'T1' : 'T2';
        const what = r(12);
        if (what < 3) round(d);
        else if (what < 5) voidOp(d);
        else if (what < 7) { if (r(2)) pay(d); else { const p = pick(d); if (p && tab[d].own.has(p[0])) pay(d); } }
        else if (what < 9) await moveOrMerge(d);
        else { await flush(d); await refresh(d); }
      }
      await flush('T1');
      await flush('T2');
      await refresh('T1');

      // Kitchen: every line accepted by the server is on exactly one "new" ticket, at its station; every accepted void on one "void" ticket.
      const got = (await rows(w, `select l.line_id, k.station_id from kitchen_ticket_lines l join kitchen_tickets k on k.id = l.ticket_id where l.kind = 'new' and l.src = 'order'`))
        .map((x) => `${x.line_id}@${x.station_id}`).sort();
      expect(got).toEqual(sent.map((s) => `${s.id}@${s.station}`).sort());
      const gotVoid = (await rows(w, `select void_id from kitchen_ticket_lines where kind = 'void'`)).map((x) => x.void_id).sort();
      expect(gotVoid).toEqual([...voided].sort());
      // No empty tickets.
      expect((await rows(w, `select k.id from kitchen_tickets k where not exists (select 1 from kitchen_ticket_lines l where l.ticket_id = k.id)`)).length).toBe(0);
    });
  }

  it('g3-07 a shift closed over open tables offline (opened and closed before syncing) is flagged', async () => {
    await send('T1', 'o1', [orderLine('l1', 'v1', 1, { added_at: '2026-11-21T03:00:00.000Z' })]);
    const closed = shift('sh9', { closed_at: new Date().toISOString(), closed_by: 'stf1', counted_cash_sen: 0, expected_cash_sen: 0 });
    await dev(w, 'sync_push_shift', shiftAction(closed));
    const f = await rows(w, `select kind from owner_flags where record_id = 'sh9'`);
    expect(f.map((x) => x.kind)).toContain('shift_open_orders');
  });

  it('g3-08 a second shift close flag cannot be hidden by naming any id as the approver', async () => {
    await send('T1', 'o1', [orderLine('l1')]);
    await dev(w, 'sync_push_shift', { ...shiftAction(shift('sh1', { closed_at: new Date().toISOString(), closed_by: 'stf1', counted_cash_sen: 0, expected_cash_sen: 0 }), 1), orders_override_by: 'nobody' });
    expect((await rows(w, `select kind from owner_flags where record_id = 'sh1' and kind = 'shift_open_orders'`)).length).toBe(1);
  });

  it('g3-09 a move or merge with a version from before a payment is refused', async () => {
    await send('T1', 'o1', [orderLine('l1', 'v1', 2)]);
    await send('T1', 'o2', [orderLine('l2')], [], w.tables[1]);
    const before = (await floor()).orders;
    const v = (id: string) => before.find((o: any) => o.id === id).version;
    await dev(w, 'sync_push_sale', payment('s1', 'o1', [['l1', 1]]));
    expect(await errorOf(dev(w, 'order_move', { order_id: 'o1', table_id: w.tables[2], base_version: v('o1'), staff_id: 'stf1' }))).toMatch(/changed/);
    expect(await errorOf(dev(w, 'order_merge', { source_id: 'o2', target_id: 'o1', source_version: v('o2'), target_version: v('o1'), staff_id: 'stf1' }))).toMatch(/changed/);
  });

  it('g3-10 a QR order accepted on two tablets at once, onto a table with an offline tablet\'s order, gives the lines once', async () => {
    await place(w, body(w));
    const id = (await rows(w, 'select id from qr_orders'))[0].id;
    await Promise.all([dev(w, 'qr_decide', { id, accept: true, staff_id: 'stf1' }), dev(w, 'qr_decide', { id, accept: true, staff_id: 'stf1' }, w.t2)]);
    expect((await rows(w, 'select 1 from open_order_lines')).length).toBe(1);
    await send('T2', 'offline', [orderLine('l9')]);
    expect((await floor()).orders.length).toBe(2);
    expect((await rows(w, `select 1 from kitchen_ticket_lines where kind = 'new'`)).length).toBe(2);
  });

  it('g3-11 voiding the sale that paid a table puts its lines back to pay', async () => {
    await send('T1', 'o1', [orderLine('l1')]);
    await dev(w, 'sync_push_sale', payment('s1', 'o1', [['l1', 1]]));
    const void_ = refundAction('r1', 's1', [['s1-l0', 1]], { is_void: true, method: 'card' });
    (void_ as Json).movements = [];
    await dev(w, 'sync_push_refund', void_);
    expect((await rows(w, 'select 1 from refunds')).length).toBe(1);
    expect(await status('o1')).toBe('open');
    expect((await floor()).orders[0].paid).toEqual({});
    // The food was already sent: the void cooks nothing again and cancels nothing.
    expect((await rows(w, 'select kind from kitchen_tickets')).map((t: any) => t.kind)).toEqual(['new']);
  });

  it('g3-11b voiding one part of a split bill puts only that part back', async () => {
    await send('T1', 'o1', [orderLine('l1', 'v1', 3)]);
    await dev(w, 'sync_push_sale', payment('s1', 'o1', [['l1', 1]]));
    await dev(w, 'sync_push_sale', payment('s2', 'o1', [['l1', 2]]));
    const void_ = refundAction('r1', 's1', [['s1-l0', 1]], { is_void: true, method: 'card' });
    (void_ as Json).movements = [];
    await dev(w, 'sync_push_refund', void_);
    expect(await status('o1')).toBe('open');
    expect((await floor()).orders[0].paid).toEqual({ l1: 2 });
    await dev(w, 'sync_push_sale', payment('s3', 'o1', [['l1', 1]]));
    expect(await flags('s3')).not.toContain('paid_twice');
    expect(await status('o1')).toBe('closed');
  });
});
void as; void bo;
