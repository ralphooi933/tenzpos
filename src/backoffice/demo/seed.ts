// DEMO ONLY: sample café data written through the real tables and sync_* functions.
import type { PGlite, Transaction } from '@electric-sql/pglite';
import { hashPin } from '../../shared/pinHash';
import { approvalAmount, makeApprovalProof } from '../../counter/sync/approval';

export const DEMO_SHOP_ID = '00000000-0000-4000-8000-0000000000e1';
export const DEMO_OWNER_ID = '00000000-0000-4000-8000-0000000000a1';
const DEVICE_USER_ID = '00000000-0000-4000-8000-0000000000d1';
const MALL_DEVICE_USER_ID = '00000000-0000-4000-8000-0000000000d2';
export const DEMO_OWNER_PIN = '123456';
const DEVICE = 'T1';
/** Bump when the sample data changes: it is part of the demo database name, so saved browsers reseed. */
export const DEMO_SEED_VERSION = 'seed13';

type Json = Record<string, unknown>;

interface DemoItem {
  name: string;
  variants: Array<[string, number, number]>;
  ingredients?: string;
  addons?: Array<[string, number]>;
}

const CATALOG: Array<{ cat: string; items: DemoItem[] }> = [
  { cat: 'Breads', items: [
    { name: 'White Loaf', ingredients: 'Wheat flour, water, yeast, salt, sugar, butter. Contains gluten and milk.', variants: [['Whole', 450, 200], ['Half', 250, 110]] },
    { name: 'Wholemeal Loaf', variants: [['Whole', 550, 260]] },
    { name: 'Baguette', variants: [['Each', 400, 170]] },
  ] },
  { cat: 'Buns', items: [
    { name: 'Red Bean Bun', variants: [['Each', 200, 80]] },
    { name: 'Sausage Bun', variants: [['Each', 250, 110]] },
    { name: 'Butter Bun', variants: [['Each', 180, 70]] },
    { name: 'Cream Bun', ingredients: 'Wheat flour, milk, eggs, butter, sugar, vanilla cream. Contains gluten, egg and milk.', variants: [['Each', 220, 90]] },
    { name: 'Muffin', ingredients: 'Wheat flour, eggs, butter, sugar. Chocolate adds cocoa. Contains gluten, egg and milk.', variants: [['Original', 600, 250], ['Chocolate', 700, 300]] },
  ] },
  { cat: 'Cakes', items: [
    { name: 'Chocolate Cake', variants: [['Slice', 650, 280], ['Whole', 4500, 2100]] },
    { name: 'Butter Cake', variants: [['Slice', 450, 180]] },
    { name: 'Cheesecake', ingredients: 'Cream cheese, biscuit base, eggs, sugar. Contains gluten, egg and milk.', variants: [['Slice', 750, 340]] },
  ] },
  { cat: 'Cookies', items: [
    { name: 'Choc Chip Cookie', variants: [['Each', 300, 110]] },
    { name: 'Butter Cookies', variants: [['Tin', 1800, 800]] },
    { name: 'Oat Cookie', variants: [['Each', 280, 100]] },
  ] },
  { cat: 'Drinks', items: [
    { name: 'Iced Coffee', ingredients: 'Espresso, ice, milk, sugar.', variants: [['Cup', 800, 300]],
      addons: [['Sugar', 0], ['Milk', 100], ['Oat milk', 200]] },
  ] },
];

function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function asUser<T>(db: PGlite, userId: string, fn: (tx: Transaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.exec('set local role authenticated');
    await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [userId]);
    const r = await fn(tx);
    await tx.exec('reset role');
    return r;
  });
}

/** The owner's approval key (from the PIN set below); the demo refunds are approved by the owner and signed with it. */
let ownerKey: Uint8Array | null = null;

async function push(db: PGlite, fn: string, payload: Json, approveAs?: { kind: string; approver: string }, userId: string = DEVICE_USER_ID): Promise<void> {
  const body: Json = { action_id: crypto.randomUUID(), ...payload };
  if (approveAs && ownerKey) {
    const proof = makeApprovalProof(ownerKey, approveAs.kind, { shopId: DEMO_SHOP_ID, deviceId: DEVICE }, body.action_id as string, approvalAmount(approveAs.kind, body), approveAs.approver, Date.now());
    body.approval_proof = { device_id: DEVICE, approver_id: proof.approverId, ts: proof.ts, mac: proof.mac };
  }
  try {
    await asUser(db, userId, (tx) => tx.query(`select ${fn}($1::jsonb)`, [JSON.stringify(body)]));
  } catch (e) {
    throw new Error(`Demo seed: ${fn} failed: ${String(e)} ${JSON.stringify(payload).slice(0, 400)}`);
  }
}

interface V { id: string; itemName: string; name: string; price: number; cost: number }

const defaultOutletId = async (db: PGlite): Promise<string> =>
  (await db.query<{ id: string }>(`select id from outlets where shop_id = $1 and is_default`, [DEMO_SHOP_ID])).rows[0]!.id;

/** Fills an empty (just-migrated) server with a believable café. `now` anchors every date. */
export async function seedDemo(db: PGlite, now: Date = new Date()): Promise<void> {
  const iso = (ms: number) => new Date(ms).toISOString();
  const H = 3_600_000;
  const D = 24 * H;
  const rand = rng(42);

  // Users: the signed-in owner and one tablet.
  await db.query(`insert into auth.users (id, email) values ($1, 'owner@demo.local'), ($2, 'counter@demo.local')`, [
    DEMO_OWNER_ID, DEVICE_USER_ID,
  ]);
  // One shop; rows written here with no JWT land in it (app.default_shop). The owner is its member, the tablet is bound to it.
  await db.query(`insert into shops (id, name, slug, plan, plan_status) values ($1, 'Demo Café', 'demo-cafe', 'selfhost', 'active')`, [DEMO_SHOP_ID]);
  await db.query(`select set_config('app.default_shop', $1, false)`, [DEMO_SHOP_ID]);
  // The server honours app.default_shop only when this session asks for it (the demo is one superuser session).
  await db.query(`select set_config('app.allow_default_shop', 'on', false)`);
  await db.query(`insert into shop_members (shop_id, user_id, role) values ($1, $2, 'owner')`, [DEMO_SHOP_ID, DEMO_OWNER_ID]);
  await db.query(`insert into app_users (shop_id, user_id, role, device_id) values ($1, $2, 'device', $3)`, [DEMO_SHOP_ID, DEVICE_USER_ID, DEVICE]);

  // Staff with PINs (owner 123456, Aina 111111, Raj 222222).
  const staff: Array<[string, string, string, string]> = [
    ['stf-owner', 'Mei Ling (Owner)', 'owner', DEMO_OWNER_PIN],
    ['stf-aina', 'Aina', 'staff', '111111'],
    ['stf-raj', 'Raj', 'staff', '222222'],
  ];
  for (const [id, name, role, pin] of staff) {
    const hash = await hashPin(pin, 1000);
    if (id === 'stf-owner' && hash.proofKeyB64) ownerKey = Uint8Array.from(atob(hash.proofKeyB64), (c) => c.charCodeAt(0));
    await db.query(`insert into staff (id, name, role, pin) values ($1, $2, $3, $4::jsonb)`, [id, name, role, JSON.stringify(hash)]);
  }

  await db.query(
    `insert into settings (id, business_name, ssm_no, address, phone, footer_message, payment_methods, sst_enabled, sst_rate_bp)
     values ('settings', 'Demo Café', '202001000001', '12 Jalan Contoh, 50000 Kuala Lumpur', '03-1234 5678',
             'Thank you, see you again!', array['cash', 'duitnow', 'tng', 'card'], true, 600)`,
  );

  // Catalog.
  const variants: V[] = [];
  let ci = 0;
  for (const c of CATALOG) {
    const cid = `cat-${ci}`;
    await db.query(`insert into categories (id, name, sort_order) values ($1, $2, $3)`, [cid, c.cat, ci++]);
    let ii = 0;
    for (const it of c.items) {
      const iid = `${cid}-i${ii}`;
      await db.query(`insert into items (id, name, category_id, sort_order, ingredients) values ($1, $2, $3, $4, $5)`, [
        iid, it.name, cid, ii++, it.ingredients ?? null,
      ]);
      let ai = 0;
      for (const [aname, aprice] of it.addons ?? []) {
        await db.query(`insert into item_addons (id, item_id, name, price_sen, sort_order) values ($1, $2, $3, $4, $5)`, [
          `${iid}-a${ai}`, iid, aname, aprice, ai++,
        ]);
      }
      let vi = 0;
      for (const [vname, price, cost] of it.variants) {
        const vid = `${iid}-v${vi++}`;
        const sku = `${c.cat.slice(0, 2).toUpperCase()}${ci}${ii}${vi}`;
        await db.query(
          `insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold)
           values ($1, $2, $3, $4, $5, $6, $7, 5)`,
          [vid, sku, iid, cid, vname, price, cost],
        );
        variants.push({ id: vid, itemName: it.name, name: vname, price, cost });
      }
    }
  }

  // Two campaigns: weekend treats (two conditions, ends in 60 days) and evening buns (never ends).
  const from = iso(now.getTime() - 30 * D);
  const to = iso(now.getTime() + 60 * D);
  await db.query(
    `insert into campaigns (id, name, description, starts_at, ends_at, time_limitation_type, days_of_week, start_time, end_time)
     values ('camp-weekend', 'Weekend treats', 'Cakes and buns on Saturday and Sunday', $1, $2, 'custom', array[0, 6], null, null),
            ('camp-evening', 'Evening buns', 'Three buns for less after 5pm', $1, null, 'custom', null, '17:00', '20:00')`,
    [from, to],
  );
  const cakeCat = 'cat-2';
  await db.query(
    `insert into promotions (id, campaign_id, name, discount_type, display_order, rule, scope, optional_settings) values
       ('promo-cake', 'camp-weekend', 'Cakes 10% off', 'item_discount', 0, '{"type":"percent_off","bp":1000}',
        jsonb_build_object('kind', 'items', 'variantIds', '[]'::jsonb, 'categoryIds', jsonb_build_array($1::text)), '{}'),
       ('promo-bun-b2g1', 'camp-weekend', 'Buy 2 get 1 free: buns', 'bxgy_same', 1,
        '{"type":"bxgy_same","buyQty":2,"getQty":1,"reward":{"type":"free"}}',
        jsonb_build_object('kind', 'items', 'variantIds', jsonb_build_array($2::text), 'categoryIds', '[]'::jsonb),
        '{"maxSets":2}'),
       ('promo-evening', 'camp-evening', 'Evening buns: 3 for RM5', 'combo', 0, '{"type":"bundle_price","qty":3,"sen":500}',
        jsonb_build_object('kind', 'items', 'variantIds', jsonb_build_array($2::text, $3::text), 'categoryIds', '[]'::jsonb), '{}')`,
    [cakeCat, 'cat-1-i0-v0', 'cat-1-i1-v0'],
  );
  await db.query(
    `insert into vouchers (id, code, kind, min_spend_sen, expires_at, max_uses) values
       ('vch-1', 'WELCOME5', '{"type":"amount","sen":500}', 2000, $1, 50),
       ('vch-2', 'LOYAL10', '{"type":"percent","bp":1000}', 0, null, 100)`,
    [to],
  );

  // Loyalty: on, two tiers, and a few members.
  await db.query(
    `insert into loyalty_settings (id, enabled, earn_points_per_rm, redeem_points_per_rm, min_redeem_points, expiry_months)
     values ('loyalty', true, 1, 100, 100, 12)`,
  );
  await db.query(
    `insert into member_tiers (id, name, min_spend_sen, multiplier_bp) values
       ('tier-silver', 'Silver', 50000, 12500), ('tier-gold', 'Gold', 200000, 15000)`,
  );
  await db.query(
    `insert into members (id, phone, name, email, joined_on, marketing_consent, created_at) values
       ('mem-1', '+60123456789', 'Aisyah Rahman', 'aisyah@example.com', $1::date, true, $2),
       ('mem-2', '+60198765432', 'Tan Wei Ming', null, $1::date, false, $2),
       ('mem-3', '+60171112233', 'Siti Nurhaliza', null, $1::date, true, $2)`,
    [iso(now.getTime() - 2 * D).slice(0, 10), iso(now.getTime() - 2 * D)],
  );
  await db.query(
    `insert into points_ledger (id, member_id, request_id, kind, points, note) values
       ('demo-pl-1', 'mem-1', 'demo-pl-1', 'adjust', 320, 'Welcome points'),
       ('demo-pl-2', 'mem-2', 'demo-pl-2', 'adjust', 120, 'Welcome points')`,
  );
  await db.query(
    `insert into credit_ledger (id, member_id, request_id, kind, amount_sen, method, note) values
       ('demo-cl-1', 'mem-1', 'demo-cl-1', 'topup', 5000, 'cash', 'Top-up')`,
  );

  // Stock in a week ago.
  let mv = 0;
  const stockIn = (variantId: string, type: string, qty: number, at: number, cost: number | null, extra: Json = {}) =>
    db.query(
      `insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at, staff_id, supplier_name, reason)
       values ($1, $2, $3, $4, $5, $6, $7, 'stf-owner', $8, $9)`,
      [`demo-mv-${++mv}`, DEVICE, variantId, type, qty, cost, iso(at), (extra.supplier as string) ?? null, (extra.reason as string) ?? null],
    );
  for (const v of variants) {
    const baked = v.itemName.includes('Bun') || v.itemName.includes('Cookie') || v.itemName.includes('Loaf');
    await stockIn(v.id, baked ? 'baked_in' : 'supplier_in', 60 + Math.floor(rand() * 40), now.getTime() - 8 * D, v.cost, baked ? {} : { supplier: 'Sweet Supplies Sdn Bhd' });
  }
  await stockIn(variants[0]!.id, 'disposal', -3, now.getTime() - 2 * D, null, { reason: 'Stale' });

  // Two weeks of shifts and sales in Malaysia time (UTC+8): shop hours 07:30-20:00, busy 08:00-10:00 and
  // 15:00-18:00. Sales are pushed the way a tablet does, with SST on every line.
  const MIN = 60_000;
  const midnightMyt = (() => {
    const m = new Date(now.getTime() + 8 * H);
    return Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), m.getUTCDate()) - 8 * H;
  })();
  /** UTC ms of a Malaysia-time clock reading, `dayOffset` days from today (negative = past). */
  const myt = (dayOffset: number, hh: number, mm: number) => midnightMyt + dayOffset * D + (hh * 60 + mm) * MIN;
  const SST_BP = 600;
  const roundCash = (t: number) => { const r = t % 5; return r <= 2 ? -r : 5 - r; };
  const vf = (item: string, variant: string) => variants.find((v) => v.itemName === item && v.name === variant)!;
  const sstOf = (net: number) => Math.floor((net * SST_BP + 5000) / 10000);

  interface SpecLine { v: V; qty: number; promo?: { id: string; sen: number }; addons?: Array<{ addonId: string; name: string; priceSen: number }> }
  interface SaleRec {
    id: string; method: string; total: number; tbr: number; adj: number; at: number; shiftId: string | null; staffId: string;
    lines: Array<{ id: string; variantId: string; qty: number; net: number; sst: number; cost: number }>;
  }
  const methods = ['cash', 'cash', 'cash', 'duitnow', 'tng', 'card'];
  let sale = 0;
  const makeSale = async (
    spec: { at: number; staffId: string; shiftId: string | null; method: string; lines: SpecLine[]; source?: 'counter' | 'preorder'; preorderId?: string; at_device?: { id: string; userId: string } },
  ): Promise<SaleRec> => {
    const id = `demo-sale-${++sale}`;
    const dev = spec.at_device?.id ?? DEVICE;
    const lines: Json[] = [];
    const movements: Json[] = [];
    const recs: SaleRec['lines'] = [];
    let subtotal = 0, promo = 0, sstTotal = 0, net = 0;
    spec.lines.forEach((sl, l) => {
      const unit = sl.v.price + (sl.addons ?? []).reduce((a, x) => a + x.priceSen, 0);
      const gross = sl.qty * unit;
      const lp = sl.promo?.sen ?? 0;
      const lnet = gross - lp;
      const sst = sstOf(lnet);
      subtotal += gross; promo += lp; sstTotal += sst; net += lnet;
      recs.push({ id: `${id}-l${l}`, variantId: sl.v.id, qty: sl.qty, net: lnet, sst, cost: sl.v.cost });
      lines.push({
        id: `${id}-l${l}`, device_id: dev, sale_id: id, line_index: l, item_name: sl.v.itemName, variant_name: sl.v.name,
        manual_discount_reason: null, line_id: `ln${l}`, variant_id: sl.v.id, qty: sl.qty, unit_price_sen: unit,
        unit_cost_sen: sl.v.cost, gross_sen: gross, promotion_id: sl.promo?.id ?? null, promotion_discount_sen: lp,
        manual_discount_sen: 0, cart_discount_sen: 0, net_sen: lnet, sst_rate_bp: SST_BP, sst_sen: sst, addons: sl.addons ?? [],
      });
      if (!spec.preorderId) {
        movements.push({
          id: `${id}-m${l}`, device_id: dev, variant_id: sl.v.id, type: 'sale', qty: -sl.qty, unit_cost_sen: sl.v.cost,
          created_at: iso(spec.at), request_id: null, staff_id: spec.staffId, ref_id: id, supplier_name: null, reason: null,
        });
      }
    });
    const tbr = net + sstTotal;
    const adj = spec.method === 'cash' ? roundCash(tbr) : 0;
    const total = tbr + adj;
    const tendered = spec.method === 'cash' ? Math.ceil(total / 1000) * 1000 : total;
    await push(db, 'sync_push_sale', {
      sale: {
        id, device_id: dev, request_id: `req-${id}`, receipt_no: `${dev}-${String(sale).padStart(6, '0')}`,
        shift_id: spec.shiftId, staff_id: spec.staffId, created_at: iso(spec.at), source: spec.source ?? 'counter',
        preorder_id: spec.preorderId ?? null, payment_method: spec.method,
        payment_ref: spec.method === 'cash' || spec.method === 'card' ? null : `REF${1000 + sale}`,
        tendered_sen: tendered, change_sen: tendered - total, subtotal_sen: subtotal, promotion_discount_sen: promo,
        voucher_discount_sen: 0, manual_discount_sen: 0, sst_sen: sstTotal, total_before_rounding_sen: tbr,
        rounding_adjustment_sen: adj, total_sen: total, voucher_code: null, voucher_status: 'none',
        applied_promotion_ids: [...new Set(spec.lines.flatMap((x) => (x.promo ? [x.promo.id] : [])))],
        cart_promotion_id: null, manual_discount_reasons: [], status: 'completed',
      },
      lines, movements,
    }, undefined, spec.at_device?.userId ?? DEVICE_USER_ID);
    return { id, method: spec.method, total, tbr, adj, at: spec.at, shiftId: spec.shiftId, staffId: spec.staffId, lines: recs };
  };

  let refundNo = 0;
  /** A void (every unit, sale marked voided) or a partial refund of one unit of the first line with 2+ units. */
  const refund = async (s: SaleRec, kind: 'void' | 'partial', at: number): Promise<number> => {
    const id = `demo-refund-${++refundNo}`;
    const picked = kind === 'void' ? s.lines.map((l) => ({ l, q: l.qty })) : s.lines.filter((l) => l.qty >= 2).slice(0, 1).map((l) => ({ l, q: 1 }));
    if (picked.length === 0) return 0;
    const rl = picked.map(({ l, q }) => ({
      device_id: DEVICE, sale_line_id: l.id, qty: q, net_sen: Math.floor((l.net * q) / l.qty),
      sst_sen: Math.floor((l.sst * q) / l.qty), cost_sen: l.cost * q, restock: true,
    }));
    const tbr = rl.reduce((a, x) => a + x.net_sen + x.sst_sen, 0);
    const adj = s.method === 'cash' ? roundCash(tbr) : 0;
    await push(db, 'sync_push_refund', {
      refund: {
        id, device_id: DEVICE, request_id: `req-${id}`, sale_id: s.id, shift_id: s.shiftId, staff_id: s.staffId,
        approved_by: 'stf-owner', reason: kind === 'void' ? 'Customer changed their mind' : 'One item was squashed',
        method: s.method, is_void: kind === 'void', total_before_rounding_sen: tbr, rounding_adjustment_sen: adj,
        total_sen: tbr + adj, created_at: iso(at),
      },
      refund_lines: rl,
      movements: picked.map(({ l, q }, i) => ({
        id: `${id}-m${i}`, device_id: DEVICE, variant_id: l.variantId, type: 'refund_return', qty: q, unit_cost_sen: l.cost,
        created_at: iso(at), request_id: null, staff_id: s.staffId, ref_id: id, supplier_name: null, reason: null,
      })),
    }, { kind: 'refund', approver: 'stf-owner' });
    return tbr + adj;
  };

  /** A minute of the day inside shop hours (450 = 07:30 .. 1199), busier in the morning and mid-afternoon peaks. */
  const pickMinute = (): number => {
    const r = rand();
    if (r < 0.4) return 480 + Math.floor(rand() * 120);
    if (r < 0.75) return 900 + Math.floor(rand() * 180);
    return 450 + Math.floor(rand() * 750);
  };
  const dowOf = (day: number) => new Date(myt(-day, 0, 0) + 8 * H).getUTCDay();
  const weekendDays = [1, 2, 3, 4, 5, 6, 7, 8].filter((d) => dowOf(d) === 0 || dowOf(d) === 6);
  const voids = new Set([23, 61, 97]);
  const partials = new Set([40, 120]);

  const cashierIds = ['stf-aina', 'stf-raj'];
  const redBean = vf('Red Bean Bun', 'Each');
  const cakeSlice = vf('Chocolate Cake', 'Slice');
  const coffee = vf('Iced Coffee', 'Cup');
  const butterBun = vf('Butter Bun', 'Each');
  const milk = { addonId: 'cat-4-i0-a1', name: 'Milk', priceSen: 100 };

  for (let day = 13; day >= 0; day--) {
    const shiftId = `demo-sh-${day}`;
    const staffId = cashierIds[day % 2]!;
    const open = Math.min(myt(-day, 7, 0), now.getTime() - H);
    await push(db, 'sync_push_shift', {
      shift: { id: shiftId, device_id: DEVICE, opened_at: iso(open), opened_by: staffId, opening_float_sen: 20000,
        closed_at: null, closed_by: null, counted_cash_sen: null, expected_cash_sen: null, edited_by: null },
    });
    let cash = 20000;

    const dow = dowOf(day);
    const nSales = (dow === 0 || dow === 6 ? 13 : 9) + Math.floor(rand() * 5);
    const plan: Array<{ at: number; special?: SpecLine[] }> = [];
    for (let s = 0; s < nSales; s++) plan.push({ at: myt(-day, 0, 0) + pickMinute() * MIN });
    // Sales with promotions, and one with add-ons (Iced Coffee with milk).
    if (day === 3) plan.push({ at: myt(-3, 17, 40), special: [{ v: redBean, qty: 3, promo: { id: 'promo-evening', sen: 100 } }] });
    if (day === weekendDays[0]) plan.push({ at: myt(-day, 11, 20), special: [{ v: cakeSlice, qty: 2, promo: { id: 'promo-cake', sen: 130 } }] });
    if (day === weekendDays[1]) plan.push({ at: myt(-day, 10, 10), special: [{ v: redBean, qty: 3, promo: { id: 'promo-bun-b2g1', sen: 200 } }, { v: coffee, qty: 1 }] });
    if (day === 1) plan.push({ at: myt(-1, 9, 5), special: [{ v: coffee, qty: 2, addons: [milk] }, { v: butterBun, qty: 1 }] });
    plan.sort((a, b) => a.at - b.at);

    for (const p of plan) {
      if (p.at > now.getTime() - MIN) continue;
      const lines: SpecLine[] = p.special ?? [];
      if (!p.special) {
        const nLines = 1 + Math.floor(rand() * 3);
        for (let l = 0; l < nLines; l++) {
          lines.push({ v: variants[Math.floor(rand() * variants.length)]!, qty: 1 + Math.floor(rand() * 3) });
        }
        if (partials.has(sale + 1)) lines[0]!.qty = 2;
      }
      const method = methods[Math.floor(rand() * methods.length)]!;
      const rec = await makeSale({ at: p.at, staffId, shiftId, method, lines });
      if (method === 'cash') cash += rec.total;
      const kind = voids.has(sale) ? 'void' : partials.has(sale) ? 'partial' : null;
      if (kind) {
        const back = await refund(rec, kind, Math.min(p.at + 20 * MIN, now.getTime()));
        if (rec.method === 'cash') cash -= back;
      }
    }
    if (day > 0) {
      const closeAt = myt(-day, 20, 30);
      await push(db, 'sync_push_shift', {
        shift: { id: shiftId, device_id: DEVICE, opened_at: iso(open), opened_by: staffId, opening_float_sen: 20000,
          closed_at: iso(closeAt), closed_by: staffId, counted_cash_sen: cash, expected_cash_sen: cash, edited_by: null },
        base_version: 1,
      });
    }
  }

  // Pre-orders (pickup on quarter hours inside shop hours): three upcoming, one collected in the past.
  const cake = vf('Chocolate Cake', 'Whole');
  const loaf = vf('White Loaf', 'Whole');
  const poLine = (v: V, qty: number) => ({ variant_id: v.id, qty, item_name: v.itemName, variant_name: v.name });
  const frozen = (items: Array<[V, number]>) =>
    items.map(([v, q], i) => ({ line_id: `ln${i}`, variant_id: v.id, qty: q, unit_price_sen: v.price, promotion_id: null, promotion_discount_sen: 0 }));
  const unpaidPo = async (id: string, name: string, phone: string, pickup: number, notes: string, items: Array<[V, number]>) => {
    const t = iso(now.getTime() - 2 * H);
    await push(db, 'sync_push_preorder', {
      preorder: {
        id, device_id: DEVICE, customer_name: name, phone, pickup_at: iso(pickup), notes, status: 'open',
        lines: items.map(([v, q]) => poLine(v, q)), sale_id: null, version: 1, created_at: t, updated_at: t,
        staff_id: 'stf-aina', frozen_lines: frozen(items), due_sen: items.reduce((a, [v, q]) => a + v.price * q, 0),
      },
      movements: [],
    });
  };
  const paidPo = async (
    id: string, name: string, phone: string, pickup: number, notes: string, items: Array<[V, number]>,
    paidAt: number, method: string, collected: boolean,
  ) => {
    const rec = await makeSale({
      at: paidAt, staffId: 'stf-aina', shiftId: null, method, source: 'preorder', preorderId: id,
      lines: items.map(([v, qty]) => ({ v, qty })),
    });
    await push(db, 'sync_push_preorder', {
      preorder: {
        id, device_id: DEVICE, customer_name: name, phone, pickup_at: iso(pickup), notes,
        status: collected ? 'collected' : 'open', lines: items.map(([v, q]) => poLine(v, q)), sale_id: rec.id, version: 1,
        created_at: iso(paidAt), updated_at: iso(collected ? pickup : paidAt), staff_id: 'stf-aina', frozen_lines: null, due_sen: null,
      },
      movements: collected
        ? items.map(([v, q], i) => ({
            id: `${id}-m${i}`, device_id: DEVICE, variant_id: v.id, type: 'preorder_collect', qty: -q, unit_cost_sen: v.cost,
            created_at: iso(pickup), request_id: null, staff_id: 'stf-aina', ref_id: id, supplier_name: null, reason: null,
          }))
        : [],
    });
  };
  await unpaidPo('demo-po-1', 'Aisyah', '0123456789', myt(1, 9, 0), 'Happy birthday message please', [[cake, 1], [redBean, 6]]);
  await paidPo('demo-po-2', 'Mr Tan', '0129876543', myt(2, 15, 30), 'Slice the loaves', [[loaf, 4]], myt(-1, 14, 10), 'tng', false);
  await unpaidPo('demo-po-3', 'Puan Rohani', '0171112222', myt(4, 10, 15), 'For a kenduri, pack in two boxes', [[cake, 2], [butterBun, 12]]);
  await paidPo('demo-po-4', 'Siew Lan', '0165554444', myt(-2, 16, 45), '', [[cake, 1]], myt(-3, 14, 20), 'duitnow', true);

  // Purchasing: one supplier, a draft, a sent order and a partly received one (through the same RPCs the back office uses).
  const owner = <T,>(fn: string, p: Json) =>
    asUser(db, DEMO_OWNER_ID, async (tx) => (await tx.query<{ r: T }>(`select ${fn}($1::jsonb) as r`, [JSON.stringify(p)])).rows[0]!.r);
  const supplierId = (await owner<{ id: string }>('bo_supplier_save', {
    name: 'Sweet Supplies Sdn Bhd', contact_person: 'Ah Kow', phone: '012-3456789', email: 'sales@sweetsupplies.example', address: '1 Jalan Gula, Kuala Lumpur', notes: 'Delivers Tuesdays',
  })).id;
  await owner('bo_supplier_save', { name: 'Old Mill Flour', contact_person: 'Mr Lim', phone: '03-11112222', active: false });
  const buyLine = (v: V, qty: number) => ({ variant_id: v.id, qty, unit_cost_sen: v.cost });
  await owner('bo_po_save', { request_id: 'demo-po-req-1', supplier_id: supplierId, reference: 'Draft for next week', expected_date: iso(now.getTime() + 7 * D).slice(0, 10), lines: [buyLine(vf('Cheesecake', 'Slice'), 20)] });
  const sent = await owner<{ id: string }>('bo_po_save', { request_id: 'demo-po-req-2', supplier_id: supplierId, reference: 'INV-2041', expected_date: iso(now.getTime() + 2 * D).slice(0, 10), lines: [buyLine(vf('Chocolate Cake', 'Slice'), 30)] });
  await owner('bo_po_transition', { id: sent.id, action: 'send' });
  const part = await owner<{ id: string }>('bo_po_save', { request_id: 'demo-po-req-3', supplier_id: supplierId, reference: 'INV-2038', remark: 'Cold chain', lines: [buyLine(vf('Butter Cake', 'Slice'), 40), buyLine(vf('Cheesecake', 'Slice'), 10)] });
  await owner('bo_po_transition', { id: part.id, action: 'send' });
  const partLines = (await db.query<{ id: string }>(`select id from purchase_order_lines where po_id = $1 order by line_no`, [part.id])).rows;
  await owner('bo_po_receive', { po_id: part.id, request_id: 'demo-rcv-1', note: 'First delivery', lines: [{ po_line_id: partLines[0]!.id, qty: 25 }] });

  await db.query(
    `insert into device_status (device_id, reported_at, pending_actions, problems, app_version) values ($1, $2, 0, 0, '1.0.0')`,
    [DEVICE, iso(now.getTime() - 10 * 60_000)],
  );

  // Kitchen: two stations at the main outlet. Buns go to the hot counter (printed on T1), drinks to the bar.
  const kitchenOutlet = (await db.query<{ id: string }>(`select id from outlets where shop_id = $1 and is_default`, [DEMO_SHOP_ID])).rows[0]!.id;
  const station = async (name: string, printer: string | null, amber: number, red: number) =>
    (await owner<{ id: string }>('bo_save_kitchen_station', {
      outlet_id: kitchenOutlet, name, printer_device_id: printer, amber_min: amber, red_min: red,
    })).id;
  const hotCounter = await station('Hot counter', DEVICE, 10, 20);
  const drinksBar = await station('Drinks bar', null, 5, 10);
  const categoryId = (name: string) => `cat-${CATALOG.findIndex((c) => c.cat === name)}`;
  await owner('bo_save_kitchen_route', { outlet_id: kitchenOutlet, category_id: categoryId('Buns'), station_id: hotCounter });
  await owner('bo_save_kitchen_route', { outlet_id: kitchenOutlet, category_id: categoryId('Drinks'), station_id: drinksBar });

  // A second outlet: the shop sells from a mall kiosk as well. Its tablet T2 has its own stock and two days of shifts and sales;
  // items, prices, promotions and members are shared with the main outlet.
  const MALL_DEVICE = 'T2';
  const mallId = (
    await db.query<{ id: string }>(
      `insert into outlets (shop_id, name, code, address, phone, sort_order)
       values ($1, 'Demo Café - Mall', 'MALL', 'Lot 3, Level 1, Contoh Mall, 47500 Subang Jaya', '03-8765 4321', 1) returning id`,
      [DEMO_SHOP_ID],
    )
  ).rows[0]!.id;
  await db.query(`insert into auth.users (id, email) values ($1, 'mall@demo.local')`, [MALL_DEVICE_USER_ID]);
  await db.query(`insert into app_users (shop_id, user_id, role, device_id) values ($1, $2, 'device', $3)`, [DEMO_SHOP_ID, MALL_DEVICE_USER_ID, MALL_DEVICE]);
  // (A new tablet starts at the default outlet; this one has always been at the mall.)
  await db.query(`update device_outlet_assignments set outlet_id = $1 where device_id = $2 and shop_id = $3`, [mallId, MALL_DEVICE, DEMO_SHOP_ID]);
  for (const v of variants) {
    await db.query(
      `insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at, staff_id, outlet_id)
       values ($1, $2, $3, 'supplier_in', $4, $5, $6, 'stf-owner', $7)`,
      [`demo-mall-mv-${v.id}`, DEVICE, v.id, 20 + Math.floor(rand() * 20), v.cost, iso(now.getTime() - 5 * D), mallId],
    );
  }
  const mallDev = { id: MALL_DEVICE, userId: MALL_DEVICE_USER_ID };
  for (const day of [2, 1]) {
    const shiftId = `demo-mall-sh-${day}`;
    const open = myt(-day, 9, 0);
    const mallShift = (extra: Json, base?: number) =>
      push(db, 'sync_push_shift', {
        shift: { id: shiftId, device_id: MALL_DEVICE, opened_at: iso(open), opened_by: 'stf-raj', opening_float_sen: 10000,
          closed_at: null, closed_by: null, counted_cash_sen: null, expected_cash_sen: null, edited_by: null, ...extra },
        ...(base ? { base_version: base } : {}),
      }, undefined, MALL_DEVICE_USER_ID);
    await mallShift({});
    let cash = 10000;
    for (const [h, m, qty] of [[10, 15, 2], [13, 40, 3], [16, 5, 1]] as const) {
      const rec = await makeSale({
        at: myt(-day, h, m), staffId: 'stf-raj', shiftId, method: 'cash', at_device: mallDev,
        lines: [{ v: variants[Math.floor(rand() * variants.length)]!, qty }],
      });
      cash += rec.total;
    }
    await mallShift({ closed_at: iso(myt(-day, 19, 30)), closed_by: 'stf-raj', counted_cash_sen: cash, expected_cash_sen: cash }, 1);
  }
  await db.query(
    `insert into device_status (device_id, reported_at, pending_actions, problems, app_version) values ($1, $2, 0, 0, '1.0.0')`,
    [MALL_DEVICE, iso(now.getTime() - 25 * 60_000)],
  );

  // Dine-in with a few tables and QR ordering on: one order waiting for staff, one turned down.
  await db.query(`update settings set order_types = '{takeaway,dine_in}' where shop_id = $1`, [DEMO_SHOP_ID]);
  const floorId = (await owner<{ id: string }>('bo_save_floor_area', { outlet_id: await defaultOutletId(db), name: 'Inside' })).id;
  for (const [i, name] of ['1', '2', '3', '4'].entries()) {
    await owner('bo_save_table', { area_id: floorId, name, seats: 4, pos_x: i % 2, pos_y: Math.floor(i / 2) });
  }
  await owner('bo_qr_save_settings', { enabled: true, auto_accept: false, max_lines: 20, max_qty: 20, max_pending: 3 });
  const qr = await owner<{ tables: Array<{ name: string; token: string }> }>('bo_qr_overview', { outlet_id: await defaultOutletId(db) });
  const order = async (table: string, requestId: string, customer: string, lines: Json[]) => {
    const token = qr.tables.find((t) => t.name === table)!.token;
    await db.transaction(async (tx) => {
      await tx.exec('set local role anon');
      await tx.query(`select set_config('request.jwt.claim.sub', '', true)`);
      await tx.query('select qr_place_order($1::jsonb)', [JSON.stringify({ token, request_id: requestId, customer_name: customer, lines })]);
      await tx.exec('reset role');
    });
  };
  await order('2', 'demo-qr-order-0001', 'Ben', [{ variant_id: vf('Chocolate Cake', 'Slice').id, qty: 1 }]);
  const turnedDown = (await db.query<{ id: string }>('select id from qr_orders where shop_id = $1', [DEMO_SHOP_ID])).rows[0]!.id;
  await asUser(db, DEVICE_USER_ID, (tx) => tx.query('select qr_decide($1::jsonb)', [
    JSON.stringify({ id: turnedDown, accept: false, reason: 'The cake has just run out', staff_id: 'stf-aina' }),
  ]));
  await order('3', 'demo-qr-order-0002', 'Farah', [
    { variant_id: coffee.id, qty: 2, addons: [milk.addonId], remark: 'Less sugar' },
    { variant_id: butterBun.id, qty: 2 },
  ]);

  // Reservations: bookings today and ahead, one with a deposit held, one no-show whose deposit was kept.
  const today = myt(0, 0, 0);
  await owner('bo_save_reservation_settings', { sitting_minutes: 90, deposit_party_size: 6, default_deposit_sen: 5000 });
  const mainOutlet = await defaultOutletId(db);
  const booking = async (dayOffset: number, hh: number, name: string, phone: string, party: number, note: string) =>
    (await owner<{ id: string }>('bo_save_reservation', {
      outlet_id: mainOutlet, table_id: null, name, phone, party_size: party, at: iso(today + dayOffset * D + hh * H), note,
    })).id;
  const depositOn = async (reservationId: string, id: string, sen: number, n: number) => {
    await push(db, 'sync_push_reservation', {
      op: 'take', staff_id: 'stf-owner', at: iso(now.getTime() - H), reservation: { id: reservationId, device_id: DEVICE },
      deposit: { id, device_id: DEVICE, sen, method: 'duitnow', payment_ref: `DN-${n}`, receipt_no: `${DEVICE}-D00000${n}`,
        shift_id: 'demo-sh-0', created_at: iso(now.getTime() - H) },
    });
  };
  await booking(0, 19, 'Tan family', '+60123456701', 4, 'Window seat if free');
  await depositOn(await booking(1, 12, 'Nurul', '+60123456702', 8, 'Birthday, bring the cake at 1pm'), 'demo-dep-1', 5000, 1);
  await booking(3, 10, 'Mr Lim', '+60123456703', 2, '');
  const missed = await booking(-1, 18, 'Kumar', '+60123456704', 6, '');
  await depositOn(missed, 'demo-dep-2', 3000, 2);
  await push(db, 'sync_push_reservation', {
    op: 'no_show', staff_id: 'stf-owner', at: iso(now.getTime() - 30 * MIN), reservation: { id: missed, device_id: DEVICE },
    settle: { id: 'demo-dep-2', device_id: DEVICE, kind: 'forfeit', sen: 3000, shift_id: 'demo-sh-0', created_at: iso(now.getTime() - 30 * MIN) },
    approved_by: 'stf-owner',
  }, { kind: 'reservation', approver: 'stf-owner' });

  // Transfers between the two outlets: one in every state (through the same RPCs the back office uses), the received one 2 pieces short.
  const defaultOutlet = (await db.query<{ id: string }>(`select id from outlets where shop_id = $1 and is_default`, [DEMO_SHOP_ID])).rows[0]!.id;
  const tline = (name: string, variant: string, qty: number) => ({ variant_id: vf(name, variant).id, qty });
  const trDraft = (n: number, remark: string, lines: Json[]) => owner<{ id: string }>('bo_transfer_save', { request_id: `demo-tr-req-${n}`, from_outlet_id: defaultOutlet, to_outlet_id: mallId, remark, lines });
  await trDraft(1, 'For next weekend', [tline('Cheesecake', 'Slice', 6)]);
  const trSent = await trDraft(2, 'Top up the kiosk', [tline('Butter Cake', 'Slice', 8)]);
  await owner('bo_transfer_send', { id: trSent.id, request_id: 'demo-tr-send-2' });
  const trDone = await trDraft(3, 'Weekly top-up', [tline('Chocolate Cake', 'Slice', 10)]);
  await owner('bo_transfer_send', { id: trDone.id, request_id: 'demo-tr-send-3' });
  const trLine = (await db.query<{ id: string }>(`select id from stock_transfer_lines where transfer_id = $1`, [trDone.id])).rows[0]!;
  await owner('bo_transfer_receive', { id: trDone.id, request_id: 'demo-tr-recv-3', note: 'Two crushed in the box', lines: [{ line_id: trLine.id, qty: 8 }] });
  const trCancel = await trDraft(4, 'Not needed after all', [tline('Cheesecake', 'Slice', 2)]);
  await owner('bo_transfer_cancel', { id: trCancel.id, request_id: 'demo-tr-cancel-4', reason: 'Not needed' });

  // A stock-take of the main outlet, part-way: two items counted, the rest still to do.
  const take = await owner<{ id: string }>('bo_stocktake_save', { request_id: 'demo-st-req-1', outlet_id: defaultOutlet, remark: 'Monthly count' });
  const takeLines = (await owner<{ lines: Array<{ id: string; variantId: string }> }>('bo_stocktake_get', { id: take.id, reveal: true })).lines;
  const first = takeLines.slice(0, 2);
  const onHand = async (variantId: string) =>
    Number((await db.query<{ n: string }>(`select coalesce(sum(qty), 0) as n from stock_movements where outlet_id = $1 and variant_id = $2`, [defaultOutlet, variantId])).rows[0]!.n);
  await owner('bo_stocktake_count', { id: take.id, lines: [
    { line_id: first[0]!.id, counted_qty: await onHand(first[0]!.variantId) },
    { line_id: first[1]!.id, counted_qty: Math.max((await onHand(first[1]!.variantId)) - 1, 0) },
  ] });

  // Ingredients and recipes: a few real bakery staples, bought in sacks and bottles, with one recipe used when baked (the White Loaf)
  // and one used when sold (the Iced Coffee is made to order). Stock comes in through the back-office RPC; the usage then comes from a
  // baking and a sale going through the same triggers a real tablet's actions do.
  const ingredient = async (name: string, code: string, unit: string, low: number, puName: string, puSize: number, costSen: number, stock: number) => {
    const id = (await owner<{ id: string }>('bo_ingredient_save', {
      name, code, base_unit: unit, low_stock_threshold: low, purchase_unit_name: puName, purchase_unit_size: puSize, cost_per_purchase_unit_sen: costSen,
    })).id;
    if (stock > 0) await owner('bo_ingredient_move', { request_id: `demo-ing-in-${code}`, ingredient_id: id, kind: 'stock_in', qty: stock, supplier_name: 'Old Mill Flour', outlet_id: defaultOutlet });
    return id;
  };
  const flour = await ingredient('Bread flour', 'FLR', 'g', 10000, '25 kg bag', 25000, 8500, 50000);
  const sugar = await ingredient('Sugar', 'SUG', 'g', 2000, '1 kg bag', 1000, 450, 12000);
  const butter = await ingredient('Butter', 'BUT', 'g', 1000, '1 kg block', 1000, 3800, 800);
  const yeast = await ingredient('Instant yeast', 'YST', 'g', 200, '500 g pack', 500, 2200, 1500);
  await ingredient('Eggs', 'EGG', 'piece', 60, 'tray of 30', 30, 1050, 180);
  const milkIng = await ingredient('Fresh milk', 'MLK', 'ml', 3000, '1 L carton', 1000, 780, 9000);
  const beans = await ingredient('Espresso beans', 'ESP', 'g', 1000, '1 kg bag', 1000, 6500, 4000);
  await owner('bo_recipe_save', { variant_id: vf('White Loaf', 'Whole').id, yield_qty: 4, use_mode: 'when_baked', note: 'One batch makes 4 loaves',
    lines: [{ ingredient_id: flour, qty: 2000 }, { ingredient_id: sugar, qty: 80 }, { ingredient_id: butter, qty: 120 }, { ingredient_id: yeast, qty: 24 }] });
  await owner('bo_recipe_save', { variant_id: vf('Iced Coffee', 'Cup').id, yield_qty: 1, use_mode: 'when_sold', note: 'Made to order',
    lines: [{ ingredient_id: beans, qty: 18 }, { ingredient_id: milkIng, qty: 150 }, { ingredient_id: sugar, qty: 8 }] });
  // Yesterday: a batch of 20 loaves baked at the main outlet, and 3 iced coffees sold.
  await db.query(
    `insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id, outlet_id)
     values ('demo-bake-1', $1, $2, 'baked_in', 20, $3, 'stf-owner', $4)`,
    [DEVICE, vf('White Loaf', 'Whole').id, iso(myt(-1, 6, 30)), defaultOutlet],
  );
  await makeSale({ at: myt(-1, 11, 10), staffId: 'stf-aina', shiftId: null, method: 'cash', lines: [{ v: vf('Iced Coffee', 'Cup'), qty: 3 }] });

  // E-invoice: the shop's details, and two recent sales whose customer asked for an e-invoice (made-up numbers).
  await owner('bo_einvoice_settings_save', {
    supplier_name: 'Demo Cafe Sdn Bhd', tin: 'C1234567890', reg_type: 'BRN', reg_no: '202001000001', sst_no: 'W10-1808-32000000',
    msic_code: '10711', business_activity: 'Bakery and cafe', tax_type: '02', address1: '12 Jalan Contoh', city: 'Kuala Lumpur',
    postcode: '50000', state_code: '14', email: 'owner@demo.local', phone: '+60312345678',
  });
  const wanted = (await db.query<{ id: string }>(
    `select id from sales where shop_id = $1 and source = 'counter' and status = 'completed' and total_sen > 0
       and not exists (select 1 from refunds r where r.sale_id = sales.id) order by created_at desc, id limit 2`, [DEMO_SHOP_ID])).rows;
  const demoBuyers = [
    { name: 'Syarikat Contoh Sdn Bhd', tin: 'C9876543210', id_type: 'BRN', id_no: '201901000002', phone: '+60123456789',
      email: 'accounts@example.com', address1: '8 Jalan Sampel', city: 'Petaling Jaya', postcode: '46000', state_code: '10' },
    { name: 'Tan Sample', id_type: 'NRIC', id_no: '900101015555', phone: '+60198765432', address1: '3 Lorong Contoh',
      city: 'Kuala Lumpur', postcode: '50400', state_code: '14' },
  ];
  for (const [n, sale] of wanted.entries()) await owner('bo_einvoice_buyer_save', { sale_id: sale.id, ...demoBuyers[n] });

}
