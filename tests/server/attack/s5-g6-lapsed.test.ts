import { describe, expect, it } from 'vitest';
import { addAuthUser, body, bo, dev, DEFAULT_SHOP, errorOf, orderAction, orderLine, place, randomUUID, rows, rpc, saleAction, voidRow, world, type Json } from './s5-kit';

const w = world();

async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const { t } of await rows(w, `select tablename as t from pg_tables where schemaname = 'public' order by 1`)) {
    out[t] = (await rows(w, `select count(*) || ':' || coalesce(md5(string_agg(x::text, ',' order by x::text)), '') as h from "${t}" x`))[0].h;
  }
  return out;
}

describe('g6 a lapsed shop', () => {
  for (const [name, set] of [
    ['trial ended', `plan_status = 'trialing', trial_ends_at = now() - interval '8 days'`],
    ['past due', `plan_status = 'past_due', current_period_end = now() - interval '8 days'`],
  ] as const) {
    it(`g6 ${name}: every stage 5 write is refused and no row changes`, async () => {
      await dev(w, 'sync_push_order', orderAction(w, 'o1', [orderLine('l1', 'v1', 2)]));
      await dev(w, 'sync_push_order', orderAction(w, 'o2', [orderLine('l2')], [], w.tables[1]));
      await place(w, body(w));
      const q = (await rows(w, 'select id from qr_orders'))[0].id;
      const ticket = (await rows(w, `select id from kitchen_tickets limit 1`))[0].id;
      await addAuthUser(w.db, 'new@kitchen.local');
      await w.db.query(`update shops set ${set} where id = $1`, [DEFAULT_SHOP]);
      const before = await snapshot();
      const owner = (fn: string, p: Json) => () => bo(w, fn, p);
      const tablet = (fn: string, p: Json) => () => dev(w, fn, p);
      const tries: Array<[string, () => Promise<unknown>]> = [
        ['round', tablet('sync_push_order', orderAction(w, 'o1', [orderLine('l9')]))],
        ['new order', tablet('sync_push_order', orderAction(w, 'o9', [orderLine('l8')], [], w.tables[2]))],
        ['void', tablet('sync_push_order', orderAction(w, 'o1', [], [voidRow('x1', 'l1')]))],
        ['empty order', tablet('sync_push_order', orderAction(w, 'o7', [], [], w.tables[2]))],
        ['sale', tablet('sync_push_sale', saleAction('s1', { open_order_id: 'o1', open_order_items: [{ line_id: 'l1', qty: 1 }] }))],
        ['move', tablet('order_move', { order_id: 'o1', table_id: w.tables[2], base_version: 2, staff_id: 'stf1' })],
        ['merge', tablet('order_merge', { source_id: 'o1', target_id: 'o2', source_version: 2, target_version: 2, staff_id: 'stf1' })],
        ['qr accept', tablet('qr_decide', { id: q, accept: true, staff_id: 'stf1' })],
        ['qr reject', tablet('qr_decide', { id: q, accept: false, reason: 'no', staff_id: 'stf1' })],
        ['qr place', async () => { const r = await place(w, body(w)); if (!r.ok) throw new Error(r.error); }],
        ['print ack', tablet('kitchen_ack_print', { ticket_id: ticket })],
        ['kitchen mark', () => rpc(w, w.kds, 'kitchen_mark($1::jsonb)', [JSON.stringify({ ticket_id: ticket, done: true })])],
        ['area', owner('bo_save_floor_area', { outlet_id: w.outlet, name: 'Out' })],
        ['table', owner('bo_save_table', { area_id: w.area, name: '9' })],
        ['station', owner('bo_save_kitchen_station', { outlet_id: w.outlet, name: 'New' })],
        ['route', owner('bo_save_kitchen_route', { outlet_id: w.outlet, category_id: 'c1', station_id: w.drinks })],
        ['route delete', owner('bo_save_kitchen_route', { outlet_id: w.outlet, category_id: 'c1', station_id: null })],
        ['kitchen login', () => rpc(w, w.owner, `bo_provision_kitchen('new@kitchen.local', 'K9')`)],
        ['qr settings', owner('bo_qr_save_settings', { enabled: false, auto_accept: true, max_lines: 5, max_qty: 5, max_pending: 5 })],
        ['qr replace', owner('bo_qr_table', { table_id: w.tables[0], action: 'replace' })],
        ['qr sold out', owner('bo_qr_sold_out', { outlet_id: w.outlet, variant_id: 'v1', sold_out: true })],
      ];
      const passed: string[] = [];
      for (const [label, run] of tries) {
        const got = await errorOf(run());
        if (got.startsWith('ANSWERED')) passed.push(`${label} ${got.slice(0, 120)}`);
      }
      const after = await snapshot();
      const changed = Object.keys(before).filter((t) => before[t] !== after[t]);
      console.log('g6 passed', passed, 'changed', changed);
      expect({ passed, changed }).toEqual({ passed: [], changed: [] });
      // Reading still works for the owner and nothing is minted by looking.
      await errorOf(bo(w, 'bo_qr_overview', { outlet_id: w.outlet }));
      expect((await snapshot()).qr_tables).toBe(before.qr_tables);
    });
  }
});
void randomUUID;
