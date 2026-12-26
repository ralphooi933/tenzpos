// A row or more in every other part of the shop (tables, orders, kitchen, bookings, purchasing, recipes, stock takes,
// transfers, events, vouchers, promotions), written straight into the tablet's database so its own triggers run.
import type { Solo } from './move-kit';

export async function addEverything({ db, shop }: Solo): Promise<void> {
  const id = () => crypto.randomUUID();
  const s = shop.shopId;
  const one = async (sql: string) => (await db.query<{ v: string }>(sql, [s])).rows[0]!.v;
  const outlet = await one('select id::text as v from outlets where shop_id = $1 and is_default');
  const owner = await one(`select id as v from staff where shop_id = $1 and role = 'owner'`);
  const variant = await one(`select id as v from variants where shop_id = $1 order by name limit 1`);
  const sale = await one(`select id as v from sales where shop_id = $1 order by receipt_no limit 1`);
  const shift = await one(`select id as v from shifts where shop_id = $1 limit 1`);
  const [second, voucher, campaign, promo, supplier, po, poLine, receipt, ingredient, recipe, area, table, booking, deposit, order, line, station, ticket, take, transfer, event] =
    Array.from({ length: 21 }, id);
  const at = '2026-01-05T04:00:00Z';
  const run = (sql: string, args: unknown[]) => db.query(sql, args);
  await run(`insert into outlets (shop_id, id, name, code) values ($1, $2, 'Second', 'B2')`, [s, second]);
  await run(`insert into vouchers (shop_id, id, code, kind, max_uses) values ($1, $2, 'HELLO', '{"type":"amount","amountSen":100}', 5)`, [s, voucher]);
  await run(`insert into campaigns (shop_id, id, name, starts_at) values ($1, $2, 'Raya', $3)`, [s, campaign, at]);
  await run(`insert into promotions (shop_id, id, name, rule, scope, campaign_id, discount_type) values ($1, $2, 'Ten off', '{"type":"percent_off","bp":1000}', $3, $4, 'item_discount')`,
    [s, promo, JSON.stringify({ kind: 'items', variantIds: [variant], categoryIds: [] }), campaign]);
  await run(`insert into suppliers (shop_id, id, name) values ($1, $2, 'Flour man')`, [s, supplier]);
  await run(`insert into ingredients (shop_id, id, name, base_unit) values ($1, $2, 'Flour', 'g')`, [s, ingredient]);
  await run(`insert into recipes (shop_id, id, variant_id, yield_qty, use_mode) values ($1, $2, $3, 1, 'when_sold')`, [s, recipe, variant]);
  await run(`insert into recipe_lines (shop_id, recipe_id, ingredient_id, qty) values ($1, $2, $3, 50)`, [s, recipe, ingredient]);
  await run(`insert into ingredient_movements (shop_id, outlet_id, ingredient_id, type, qty, created_by_label) values ($1, $2, $3, 'supplier_in', 1000, 'Aina')`, [s, outlet, ingredient]);
  await run(`insert into purchase_orders (shop_id, id, po_no, supplier_id, outlet_id) values ($1, $2, 1, $3, $4)`, [s, po, supplier, outlet]);
  await run(`insert into purchase_order_lines (shop_id, id, po_id, line_no, qty_ordered, unit_cost_sen, variant_id, sold_by, line_kind, description) values ($1, $2, $3, 1, 10, 100, $4, 'unit', 'variant', 'Coffee')`, [s, poLine, po, variant]);
  await run(`insert into purchase_receipts (shop_id, id, po_id, receipt_no, request_id, payload_hash, outlet_id) values ($1, $2, $3, 1, $4, 'h', $5)`, [s, receipt, po, id(), outlet]);
  await run(`insert into purchase_receipt_lines (shop_id, receipt_id, po_line_id, variant_id, qty, unit_cost_sen, line_kind) values ($1, $2, $3, $4, 1, 100, 'variant')`, [s, receipt, poLine, variant]);
  await run(`insert into po_counters (shop_id, last_no) values ($1, 1)`, [s]);
  await run(`insert into floor_areas (shop_id, id, outlet_id, name) values ($1, $2, $3, 'Inside')`, [s, area, outlet]);
  await run(`insert into dining_tables (shop_id, id, outlet_id, area_id, name) values ($1, $2, $3, $4, 'T1')`, [s, table, outlet, area]);
  await run(`insert into reservations (shop_id, id, outlet_id, table_id, name, party_size, at, device_id, created_at, created_by) values ($1, $2, $3, $4, 'Lim', 2, $5, 'T1', $5, $6)`, [s, booking, outlet, table, at, owner]);
  await run(`insert into deposits (shop_id, id, reservation_id, outlet_id, sen, method, receipt_no, shift_id, device_id, taken_at, taken_by) values ($1, $2, $3, $4, 2000, 'cash', 'D-T1-1', $5, 'T1', $6, $7)`, [s, deposit, booking, outlet, shift, at, owner]);
  await run(`insert into deposit_events (shop_id, id, deposit_id, outlet_id, kind, sen, method, staff_id, device_id, created_at) values ($1, $2, $3, $4, 'taken', 2000, 'cash', $5, 'T1', $6)`, [s, id(), deposit, outlet, owner, at]);
  await run(`insert into preorders (shop_id, id, device_id, customer_name, phone, pickup_at, status, lines, version, created_at, updated_at, staff_id, outlet_id, due_sen, frozen_lines) values ($1, $2, 'T1', 'Tan', '0123456789', $3, 'open', $4, 1, $3, $3, $5, $6, 400, $4)`,
    [s, id(), at, JSON.stringify([{ lineId: id(), variantId: variant, qty: 1, unitPriceSen: 400 }]), owner, outlet]);
  await run(`insert into open_orders (shop_id, id, outlet_id, table_id, device_id, opened_by, created_at) values ($1, $2, $3, $4, 'T1', $5, $6)`, [s, order, outlet, table, owner, at]);
  await run(`insert into open_order_lines (shop_id, id, order_id, variant_id, item_name, variant_name, qty, unit_price_sen, staff_id, device_id, added_at) values ($1, $2, $3, $4, 'Coffee', 'Hot', 2, 400, $5, 'T1', $6)`, [s, line, order, variant, owner, at]);
  await run(`insert into open_order_voids (shop_id, id, order_id, line_id, qty, reason, staff_id, device_id, created_at) values ($1, $2, $3, $4, 1, 'changed mind', $5, 'T1', $6)`, [s, id(), order, line, owner, at]);
  await run(`insert into kitchen_stations (shop_id, id, outlet_id, name) values ($1, $2, $3, 'Bar')`, [s, station, outlet]);
  await run(`insert into kitchen_item_routes (shop_id, outlet_id, item_id, station_id) select $1, $2, item_id, $3 from variants where id = $4`, [s, outlet, station, variant]);
  await run(`insert into kitchen_tickets (shop_id, id, outlet_id, station_id, kind, number, sent_at, order_id) values ($1, $2, $3, $4, 'new', '1', $5, $6)`, [s, ticket, outlet, station, at, order]);
  await run(`insert into kitchen_ticket_lines (shop_id, id, ticket_id, src, line_id, kind, name, qty) values ($1, $2, $3, 'order', $4, 'new', 'Coffee', 2)`, [s, id(), ticket, line]);
  await run(`insert into stock_takes (shop_id, id, take_no, outlet_id) values ($1, $2, 1, $3)`, [s, take, outlet]);
  await run(`insert into stock_take_lines (shop_id, stocktake_id, line_no, variant_id, sold_by, line_kind, description) values ($1, $2, 1, $3, 'unit', 'variant', 'Coffee')`, [s, take, variant]);
  await run(`insert into stocktake_counters (shop_id, last_no) values ($1, 1)`, [s]);
  await run(`insert into stock_transfers (shop_id, id, transfer_no, from_outlet_id, to_outlet_id) values ($1, $2, 1, $3, $4)`, [s, transfer, outlet, second]);
  await run(`insert into stock_transfer_lines (shop_id, transfer_id, line_no, qty, variant_id, sold_by, line_kind, description) values ($1, $2, 1, 2, $3, 'unit', 'variant', 'Coffee')`, [s, transfer, variant]);
  await run(`insert into transfer_counters (shop_id, last_no) values ($1, 1)`, [s]);
  await run(`insert into events (shop_id, id, name, starts_on, ends_on, status, device_id, started_at) values ($1, $2, 'Bazaar', '2026-01-05', '2026-01-06', 'running', 'T1', $3)`, [s, event, at]);
  await run(`insert into event_items (shop_id, id, event_id, variant_id, price_sen) values ($1, $2, $3, $4, 500)`, [s, `${event}:${variant}`, event, variant]);
  // Supplier bills: a bank account, an approved bill with its photo, and a payment.
  const [bill, bankPay, photo] = Array.from({ length: 3 }, id);
  await run(`insert into supplier_banks (shop_id, supplier_id, bank_name, account_name, account_no) values ($1, $2, 'Maybank', 'Flour man', '5123456789')`, [s, supplier]);
  await run(`insert into ap_bills (shop_id, id, kind, supplier_id, number, bill_date, total_sen, request_id) values ($1, $2, 'bill', $3, 'F-1', '2026-01-05', 500, $4)`, [s, bill, supplier, id()]);
  await run(`insert into ap_photos (shop_id, id, ap_bill_id, request_id, page, mime, size_bytes, quality) values ($1, $2, $3, $4, 1, 'image/jpeg', 300000, 'good')`, [s, photo, bill, id()]);
  await run(`insert into ap_photo_data (shop_id, ap_photo_id, data) values ($1, $2, $3)`, [s, photo, `/9j/${'A'.repeat(399996)}`]);
  await run(`update ap_bills set status = 'approved', photos_at_approval = 1 where shop_id = $1 and id = $2`, [s, bill]);
  await run(`insert into ap_payments (shop_id, id, supplier_id, pay_date, method, total_sen, request_id) values ($1, $2, $3, '2026-01-06', 'bank', 200, $4)`, [s, bankPay, supplier, id()]);
  await run(`insert into ap_allocations (shop_id, ap_bill_id, ap_payment_id, amount_sen) values ($1, $2, $3, 200)`, [s, bill, bankPay]);
  await run(`insert into owner_flags (shop_id, kind, record_id, device_id, detail) values ($1, 'test', $2, 'T1', $3)`, [s, sale, JSON.stringify({ saleId: sale })]);
}
