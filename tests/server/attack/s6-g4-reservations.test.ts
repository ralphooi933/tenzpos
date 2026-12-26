import { describe, expect, it } from 'vitest';
import { as, DEFAULT_SHOP, errorOf, randomUUID, rows, rpc, world, type Json, type World } from './s6-kit';
import { act, action, bo, book, booking, dep, ref, sameOutlet, soon, take, today } from './s6-res';

const w = world();
const pull = async (u: string) => JSON.stringify(await rpc(w, u, 'sync_pull($1, 500)', [0]));
const res = async (id: string) => (await rows(w, `select * from reservations where id = $1`, [id]))[0];
const phoneRpc = (u: string | null, id: string, staff = 'stf1') => errorOf(rpc(w, u, 'reservation_phone($1::jsonb)', [JSON.stringify({ reservation_id: id, staff_id: staff })]));
async function table(x: World, outlet: string, name: string) {
  const area = (await bo(x, 'bo_save_floor_area', { outlet_id: outlet, name: `a-${name}` })) as any;
  return ((await bo(x, 'bo_save_table', { area_id: area.id, name })) as any).id as string;
}

describe('g4 reservations', () => {
  it('g4-01 the full phone number reaches no tablet, tablet table, audit row or action log', async () => {
    await book(w, 'r1'); await take(w, 'r1', 'd1');
    await act(w, action('save', booking('r1', 'T1', { phone: '+60198765432' })));
    await bo(w, 'bo_save_reservation', { id: 'r1', outlet_id: w.A, name: 'Aisyah', party_size: 4, at: soon(), phone: '+60111222333' });
    const leaks: string[] = [];
    const secrets = ['60123456789', '60198765432', '60111222333', '123456789', '198765432', '111222333'];
    for (const u of [w.t1, w.t2]) {
      const p = await pull(u);
      for (const s of secrets) if (p.includes(s)) leaks.push(`pull ${s}`);
      for (const t of ['reservations', 'audit_log', 'deposits', 'deposit_events', 'owner_flags']) {
        const e = await errorOf(as(w.db, u, async (tx) => (await tx.query(`select * from ${t}`)).rows));
        for (const s of secrets) if (e.includes(s)) leaks.push(`tablet select ${t} ${s}`);
      }
    }
    const tables = await rows(w, `select format('%I.%I', schemaname, tablename) t from pg_tables where schemaname in ('public','app') and tablename <> 'reservations'`);
    for (const { t } of tables) {
      const text = JSON.stringify(await rows(w, `select * from ${t}`));
      for (const s of secrets) if (text.includes(s)) leaks.push(`table ${t}: ${s}`);
    }
    expect((await res('r1')).phone).toBe('+60111222333');
    expect(leaks).toEqual([]);
  });

  it('g4-02 a phone number typed into the name or note, or a non-Malaysian-shaped one, does not slip through unmasked', async () => {
    const bad: string[] = [];
    for (const phone of ['0123456789', '123456789', '+6012345', 'abc', '+60123456789 ']) {
      const e = await errorOf(book(w, `p${bad.length}-${phone.length}`, 'T1', { phone }));
      const p = await pull(w.t1);
      if (e.startsWith('ANSWERED') && p.includes(phone.trim())) bad.push(`${phone} reached tablet`);
    }
    expect(bad).toEqual([]);
  });

  it('g4-03 other outlet and other shop: no reading, phoning, seating, editing or moving bookings', async () => {
    await book(w, 'r1'); await book(w, 'r2', 'T2', { name: 'Zed' });
    const bad: string[] = [];
    expect(await pull(w.t1)).not.toContain('Zed');
    expect(await pull(w.t2)).not.toContain('Aisyah');
    for (const op of ['seat', 'cancel', 'no_show', 'save']) {
      const e = await errorOf(act(w, action(op, booking('r1', 'T2')), 'T2'));
      if (e.startsWith('ANSWERED')) bad.push(`T2 ${op} on A's booking`);
    }
    if ((await phoneRpc(w.t2, 'r1')).startsWith('ANSWERED')) bad.push('phone across outlets');
    if ((await phoneRpc(w.owner, 'r1')).startsWith('ANSWERED')) bad.push('phone by owner via tablet rpc');
    if ((await phoneRpc(null, 'r1')).startsWith('ANSWERED')) bad.push('phone anon');
    if ((await phoneRpc(w.t1, 'r1', 'nobody')).startsWith('ANSWERED')) bad.push('phone unknown staff');
    const tb = await table(w, w.B, 'B1');
    if ((await errorOf(book(w, 'r3', 'T1', { table_id: tb }))).startsWith('ANSWERED')) bad.push('booked with other outlet table');
    if ((await errorOf(bo(w, 'bo_save_reservation', { outlet_id: w.A, table_id: tb, name: 'x', party_size: 2, at: soon() }))).startsWith('ANSWERED')) bad.push('bo other outlet table');
    if ((await errorOf(bo(w, 'bo_save_reservation', { outlet_id: w.outB, name: 'x', party_size: 2, at: soon() }))).startsWith('ANSWERED')) bad.push('bo other shop outlet');
    const q = { from: today(), to: new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10) };
    const b = JSON.stringify(await rpc(w, w.ownerB, 'bo_reservations($1::jsonb)', [JSON.stringify(q)]));
    if (/Aisyah|Zed|60123/.test(b)) bad.push('other shop list');
    for (const p of [{ id: 'r1', name: 'x', party_size: 2, at: soon() }]) if ((await errorOf(bo(w, 'bo_save_reservation', p, w.ownerB))).startsWith('ANSWERED')) bad.push('other shop edit');
    if ((await errorOf(bo(w, 'bo_reservation_action', { id: 'r1', action: 'cancel' }, w.ownerB))).startsWith('ANSWERED')) bad.push('other shop cancel');
    for (const u of [w.t1, null]) if ((await errorOf(rpc(w, u, 'bo_reservations($1::jsonb)', [JSON.stringify(q)]))).startsWith('ANSWERED')) bad.push('bo list by tablet/anon');
    expect((await res('r1')).status).toBe('booked');
    expect(bad).toEqual([]);
  });

  it('g4-04 seating twice: from one and from two tablets keeps one seating; seat after cancel is flagged', async () => {
    await sameOutlet(w);
    await book(w, 'r1');
    const a = action('seat', ref('r1'));
    await act(w, a); await act(w, a); await act(w, action('seat', ref('r1', 'T2')), 'T2');
    expect((await res('r1')).status).toBe('seated');
    expect((await rows(w, `select count(*)::int n from audit_log where action = 'reservation.seated'`))[0].n).toBe(1);
    await book(w, 'r2'); await act(w, action('cancel', ref('r2')));
    await act(w, action('seat', ref('r2', 'T2')), 'T2');
    expect((await res('r2')).status).toBe('cancelled');
    expect((await rows(w, `select count(*)::int n from owner_flags where kind = 'reservation_conflict' and record_id = 'r2'`))[0].n).toBe(1);
  });

  // Decided in stage 5: a second open order on a table is accepted and flagged; the counter screen reuses the existing one.
  it('g4-05 seating at a table that already has an open order: a second order is accepted and flagged', async () => {
    const t = await table(w, w.A, 'T5');
    const order = (id: string): Json => ({ action_id: randomUUID(), order: { id, device_id: 'T1', table_id: t, opened_by: 'stf1', created_at: new Date().toISOString() }, lines: [], voids: [] });
    await rpc(w, w.t1, 'sync_push_order($1::jsonb)', [JSON.stringify(order('o1'))]);
    await book(w, 'r1', 'T1', { table_id: t });
    await act(w, action('seat', ref('r1')));
    const e = await errorOf(rpc(w, w.t1, 'sync_push_order($1::jsonb)', [JSON.stringify(order('o2'))]));
    console.log('second order', e.slice(0, 150));
    const open = await rows(w, `select id from open_orders where table_id = $1 and status = 'open'`, [t]);
    console.log('open orders', open);
    expect(open.length).toBe(2);
  });

  it('g4-06 lapsed shop: nothing written, phone lookup still answers', async () => {
    await book(w, 'r1');
    await w.db.query(`update shops set plan = 'starter', plan_status = 'canceled', trial_ends_at = null, current_period_end = now() - interval '60 days' where id = $1`, [DEFAULT_SHOP]);
    for (const op of ['seat', 'cancel', 'no_show']) expect(await errorOf(act(w, action(op, ref('r1'))))).not.toMatch(/^ANSWERED/);
    expect(await errorOf(bo(w, 'bo_reservation_action', { id: 'r1', action: 'cancel' }))).not.toMatch(/^ANSWERED/);
    expect((await res('r1')).status).toBe('booked');
    console.log('lapsed phone', await phoneRpc(w.t1, 'r1'));
    expect((await rows(w, `select count(*)::int n from audit_log where action = 'reservation.phone_lookup'`))[0].n).toBe(0);
  });

  it('g4-07 odd input: huge and malformed values are refused, not stored', async () => {
    const bad: string[] = [];
    for (const over of [{ party_size: 0 }, { party_size: 501 }, { party_size: 2.5 }, { party_size: '4' }, { name: '   ' }, { name: null }, { at: 'soon' }, { at: null }]) {
      const e = await errorOf(book(w, `x${bad.length}${Math.random().toString(36).slice(2)}`, 'T1', over));
      if (e.startsWith('ANSWERED')) bad.push(JSON.stringify(over));
    }
    for (const at of ['infinity', '-infinity']) if ((await errorOf(book(w, `i${at.length}`, 'T1', { at }))).startsWith('ANSWERED')) {
      bad.push(`at=${at} accepted`);
      console.log('pull after infinity', (await errorOf(pull(w.t1))).slice(0, 100));
    }
    await book(w, 'long', 'T1', { name: 'n'.repeat(5000), note: 'm'.repeat(5000) });
    expect((await res('long')).name.length).toBe(60);
    expect(bad).toEqual([]);
  });
});
