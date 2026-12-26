import { describe, expect, it } from 'vitest';
import { bo, body, dev, errorOf, orderAction, orderLine, place, randomUUID, rows, rpc, saleAction, voidRow, world, type Json } from './s5-kit';
import { refundAction } from '../fixtures';

const w = world();
const sent = async (kind = 'new') =>
  (await rows(w, `select l.line_id || ':' || s.name as x from kitchen_ticket_lines l join kitchen_tickets k on k.id = l.ticket_id
     join kitchen_stations s on s.id = k.station_id where l.kind = $1 order by 1`, [kind])).map((r) => r.x as string);
const ticket = (station: string, over: Json = {}): Json => ({
  id: randomUUID(), device_id: 'T1', station_id: station, kind: 'new', number: 'T1-K1', line_ids: [], void_ids: [],
  created_at: new Date().toISOString(), handled: true, ...over,
});

describe('g5 kitchen tickets', () => {
  it('g5-01 a counter sale: tickets partly sent by the tablet, retried, then voided, reach each station once', async () => {
    const a = saleAction('s1');
    (a.lines as Json[])[1]!.variant_id = 'v2';
    (a.movements as Json[])[1]!.variant_id = 'v2';
    a.tickets = [ticket(w.hot, { line_ids: ['s1-l0', 's1-l0'] }), ticket(w.hot, { line_ids: ['s1-l0'] })];
    await dev(w, 'sync_push_sale', a);
    await dev(w, 'sync_push_sale', a);
    await dev(w, 'sync_push_sale', { ...a, action_id: randomUUID() }).catch(() => undefined);
    expect(await sent()).toEqual(['s1-l0:Hot', 's1-l1:Drinks']);
    const v = refundAction('r1', 's1', [['s1-l0', 1], ['s1-l1', 1]], { is_void: true });
    await dev(w, 'sync_push_refund', v);
    await dev(w, 'sync_push_refund', v);
    expect(await sent('void')).toEqual(['s1-l0:Hot', 's1-l1:Drinks']);
  });

  it('g5-02 routing changed between a round and its void: the void goes only to the station that got the line', async () => {
    await dev(w, 'sync_push_order', orderAction(w, 'o1', [orderLine('l1')]));
    await bo(w, 'bo_save_kitchen_route', { outlet_id: w.outlet, category_id: 'c1', station_id: w.drinks });
    // The tablet routes the void by today's settings.
    await dev(w, 'sync_push_order', orderAction(w, 'o1', [], [voidRow('x1', 'l1')], w.tables[0], {
      tickets: [ticket(w.drinks, { kind: 'void', void_ids: ['x1'] })] }));
    expect(await sent('void')).toEqual(['l1:Hot']);
  });

  it('g5-03 move, move back, merge and a second merge: each station is told, no line is re-cooked', async () => {
    await dev(w, 'sync_push_order', orderAction(w, 'a', [orderLine('l1', 'v1', 3), orderLine('l2', 'v2')]));
    await dev(w, 'sync_push_order', orderAction(w, 'b', [orderLine('l3')], [voidRow('x0', 'l3')], w.tables[1]));
    await dev(w, 'sync_push_order', orderAction(w, 'b', [orderLine('l4')], [], w.tables[1]));
    const ver = async (id: string) => (await rows(w, 'select version from open_orders where id = $1', [id]))[0].version;
    await dev(w, 'order_move', { order_id: 'a', table_id: w.tables[2], base_version: await ver('a'), staff_id: 'stf1' });
    await dev(w, 'order_merge', { source_id: 'a', target_id: 'b', source_version: await ver('a'), target_version: await ver('b'), staff_id: 'stf1' });
    await dev(w, 'sync_push_order', orderAction(w, 'a', [], [voidRow('x1', 'l1', 1)], w.tables[2]));
    expect(await sent()).toEqual(['l1:Hot', 'l2:Drinks', 'l3:Hot', 'l4:Hot']);
    expect(await sent('void')).toEqual(['l1:Hot', 'l3:Hot']);
    expect(await sent('moved')).toEqual(['l1:Hot', 'l1:Hot', 'l2:Drinks', 'l2:Drinks']);
    expect((await rows(w, `select distinct order_id from kitchen_tickets`)).map((r) => r.order_id)).toEqual(['b']);
  });

  it('g5-04 QR accept, retried and by a second tablet, tickets each line once; display-only and printer stations differ', async () => {
    await place(w, body(w, {}, [{ variant_id: 'v1', qty: 2 }, { variant_id: 'v2', qty: 1, remark: 'no sugar' }]));
    const id = (await rows(w, 'select id from qr_orders'))[0].id;
    for (const u of [w.t2, w.t1, w.t2]) await dev(w, 'qr_decide', { id, accept: true, staff_id: 'stf1' }, u);
    expect((await sent()).map((x) => x.split(':')[1]).sort()).toEqual(['Drinks', 'Hot']);
    const k = await rows(w, `select s.name, t.printed_at is null as waiting from kitchen_tickets t join kitchen_stations s on s.id = t.station_id order by 1`);
    expect(k).toEqual([{ name: 'Drinks', waiting: false }, { name: 'Hot', waiting: true }]);
    expect((await rpc<any>(w, w.t1, 'sync_kitchen()')).jobs).toHaveLength(1);
    expect((await rpc<any>(w, w.t2, 'sync_kitchen()')).jobs).toHaveLength(0);
  });

  it('g5-05 a round is not lost because its kitchen ticket is out of date (tablet moved outlet, old station)', async () => {
    const other = (await rows(w, `insert into outlets (shop_id, name, code) select shop_id, 'Second', 'S2' from outlets limit 1 returning id`))[0].id;
    const st = (await bo(w, 'bo_save_kitchen_station', { outlet_id: other, name: 'Far' })).id as string;
    const got = await errorOf(dev(w, 'sync_push_order', orderAction(w, 'o1', [orderLine('l1')], [], w.tables[0], {
      tickets: [ticket(st, { line_ids: ['l1'] })] })));
    console.log('g5-05', got);
    expect((await rows(w, 'select 1 from open_order_lines')).length).toBe(1);
  });

  it('g5-06 a remark or a name cannot put printer commands on a server-made ticket (tablet-made lines)', async () => {
    await dev(w, 'sync_push_order', orderAction(w, 'o1', [orderLine('l1', 'v1', 1, { note: 'a\u001dV\u0000b'.replace('\u0000', ''), item_name: 'Loaf\u001b@' })]));
    const state = await rpc<any>(w, w.t1, 'sync_kitchen()');
    const { formatKitchenRows } = await import('../../../src/domain');
    // eslint-disable-next-line no-control-regex
    expect(formatKitchenRows({ ...state.jobs[0], stationName: 'Hot' }, 32).map((r) => r.text).join('|')).not.toMatch(/[\u0000-\u0008\u000b-\u001f]/);
  });

  it('g5-07 the display: marking, undo and a void after done keep every ticket visible exactly once', async () => {
    await dev(w, 'sync_push_order', orderAction(w, 'o1', [orderLine('l1')]));
    const open = (await rpc<any>(w, w.kds, 'kitchen_state()')).open;
    await rpc(w, w.kds, 'kitchen_mark($1::jsonb)', [JSON.stringify({ ticket_id: open[0].id, done: true })]);
    await dev(w, 'sync_push_order', orderAction(w, 'o1', [], [voidRow('x1', 'l1')]));
    const s = await rpc<any>(w, w.kds, 'kitchen_state()');
    expect(s.open.map((t: any) => t.kind)).toEqual(['void']);
    expect(s.recall.map((t: any) => t.kind)).toEqual(['new']);
  });
});
