import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { formatReceipt, formatDepositRows, tableClashes, depositNeeded, splitDeposit } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import { verifyApproverPin } from '../../../src/counter/services/pin';
import { receiptInputFromSale } from '../../../src/counter/services/receipt';
import {
  closeReservation, depositSlip, heldDeposits, listReservations, saveReservation, seatReservation, storeReservations, takeDeposit,
} from '../../../src/counter/services/reservations';
import { emptyBuyer } from '../../../src/domain/einvoice';
import { completeSale } from '../../../src/counter/services/sales';
import { toServer } from '../../../src/counter/sync/mapping';
import { closeShift, openShift, shiftCashEvents } from '../../../src/counter/services/shift';
import { fullResync } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { cashBreakdown } from '../../../src/domain/cash';
import { addUser, sharedServer } from '../../server/harness';
import { cartOf, testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from '../sync/pgliteTransport';

/* Stage 6c end to end: a tablet's reservations and deposits through the outbox to the server and back. */
type T = ReturnType<typeof testDeps>;
let deps: T;
let server: PGlite;
let device: string;
let aina: string;
const sharedPg = sharedServer();
const OWNER_PIN = '111111';

beforeEach(async () => {
  deps = { ...testDeps(new Date().toISOString()), newId: () => randomUUID() } as T;
  aina = (await seedDemo(deps)).staffIds[0]!;
  server = sharedPg();
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db);
  await fullResync(deps, pgliteTransport(server, device));
  await openShift(deps, aina, 10000);
  // The demo's cashier has no role with reservations; give one so the server agrees.
  await server.query(`update staff set role_id = (select r.id from shop_roles r where r.shop_id = staff.shop_id and r.preset = 'manager') where id = $1`, [aina]);
});

const sync = () => fullResync(deps, pgliteTransport(server, device));
const push = async () => {
  const r = await pushOutbox(deps, pgliteTransport(server, device), 'T1');
  expect(r.problems).toBe(0);
  expect(r.stoppedBy).toBe('done');
};
const rows = async <X>(sql: string) => (await server.query<X>(sql)).rows;
const owner = async () => {
  const staff = await verifyApproverPin(deps, OWNER_PIN, ['reservations', 'refund']);
  return staff.id;
};
const tomorrow = () => new Date(deps.now().getTime() + 86_400_000).toISOString();
const book = (over: Partial<Parameters<typeof saveReservation>[1]> = {}) =>
  saveReservation(deps, { staffId: aina, tableId: null, name: 'Mei', phone: '012-345 6789', partySize: 4, at: tomorrow(), note: '', ...over });
const drawer = async () => {
  const shift = (await deps.db.shifts.toArray())[0]!;
  return cashBreakdown(shift.openingFloatSen, await shiftCashEvents(deps, shift.id));
};

describe('reservations on the tablet', () => {
  it('keeps only the masked phone once sent, and the server keeps the number', async () => {
    const r = await book();
    expect(r.phoneMask).toBe('012-***-6789');
    expect(JSON.stringify(await deps.db.reservations.toArray())).not.toContain('123456789');
    await push();
    await sync();
    expect(JSON.stringify([await deps.db.reservations.toArray(), await deps.db.outbox.toArray()])).not.toContain('123456789');
    expect(await rows(`select phone, status from reservations`)).toEqual([{ phone: '+60123456789', status: 'booked' }]);
    expect((await listReservations(deps))[0]!.phoneMask).toBe('012-***-6789');
  });

  it('counts a cash deposit in the drawer, applies it on the bill and returns the rest', async () => {
    const r = await book();
    await takeDeposit(deps, { id: r.id, staffId: aina, sen: 1000, method: 'cash' });
    expect(await drawer()).toMatchObject({ deposits: 1000, cashSales: 0, expected: 11000 });
    expect(await heldDeposits(deps)).toEqual([]); // not until the party is seated
    await seatReservation(deps, { id: r.id, staffId: aina, tableId: null });
    const held = (await heldDeposits(deps))[0]!;
    // RM4.50 bill against RM10.00: RM5.50 goes back.
    const { sale, lines } = await completeSale(deps, {
      requestId: randomUUID(), staffId: aina, cart: cartOf([{ variantId: 'croissant', qty: 1 }], 'cash'), tenderedSen: 0,
      deposit: { reservationId: r.id, depositId: held.deposit.id },
    });
    expect(sale).toMatchObject({ depositSen: 450, depositReturnedSen: 550, tenderedSen: 0, changeSen: 0 });
    expect(await drawer()).toMatchObject({ cashSales: 0, depositRefunds: 550, expected: 10450 });
    const text = formatReceipt(receiptInputFromSale(sale, lines, (await deps.db.settings.get('settings'))!, 'Aina', false), 32).join('\n');
    expect(text).toContain('Deposit paid');
    expect(text).toContain('Deposit returned');
    expect(text).not.toContain('Tendered');
    await push();
    await sync();
    expect(await rows(`select status from deposits`)).toEqual([{ status: 'applied' }]);
    expect(await rows(`select total_sen, deposit_sen, review_flags from sales`)).toEqual([{ total_sen: 450, deposit_sen: 450, review_flags: [] }]);
    expect((await closeShift(deps, aina, 10450)).differenceSen).toBe(0);
    await push();
  });

  it('takes a deposit off its own reservation bill only', async () => {
    await deps.db.floorAreas.add({ id: 'a', name: 'Inside', sortOrder: 0 });
    await deps.db.floorTables.add({ id: 't1', areaId: 'a', name: '5', seats: 4, posX: 0, posY: 0 });
    const r = await book({ tableId: 't1' });
    await takeDeposit(deps, { id: r.id, staffId: aina, sen: 1000, method: 'cash' });
    const d = (await listReservations(deps))[0]!.deposits[0]!;
    const pay = () => completeSale(deps, {
      requestId: randomUUID(), staffId: aina, cart: cartOf([{ variantId: 'croissant', qty: 1 }], 'cash'), tenderedSen: 1000,
      deposit: { reservationId: r.id, depositId: d.id },
    });
    await expect(pay()).rejects.toThrow(/not seated/);
    await seatReservation(deps, { id: r.id, staffId: aina, tableId: null });
    // A walk-in sale is not that table's order.
    await expect(pay()).rejects.toThrow(/another table/);
    expect(await deps.db.sales.count()).toBe(0);
  });

  it('takes the balance on top of a card deposit', async () => {
    const r = await book();
    await takeDeposit(deps, { id: r.id, staffId: aina, sen: 500, method: 'card', paymentRef: 'A1' });
    await seatReservation(deps, { id: r.id, staffId: aina, tableId: null });
    const d = (await heldDeposits(deps))[0]!.deposit;
    const { sale } = await completeSale(deps, {
      requestId: randomUUID(), staffId: aina, cart: cartOf([{ variantId: 'croissant', qty: 3 }], 'cash'), tenderedSen: 1000,
      deposit: { reservationId: r.id, depositId: d.id },
    });
    expect(sale).toMatchObject({ depositSen: 500, tenderedSen: 1000, changeSen: 150 });
    expect((await drawer()).expected).toBe(10850);
    await push();
  });

  it('refunds by the way the deposit was paid, with a manager, and keeps a no-show deposit', async () => {
    const a = await book();
    await takeDeposit(deps, { id: a.id, staffId: aina, sen: 2000, method: 'card' });
    await expect(closeReservation(deps, { id: a.id, staffId: aina, op: 'cancel' })).rejects.toThrow(/Refund or keep/);
    await expect(closeReservation(deps, { id: a.id, staffId: aina, op: 'cancel', settle: 'refund' })).rejects.toThrow(/manager/);
    await closeReservation(deps, { id: a.id, staffId: aina, op: 'cancel', settle: 'refund', approvedBy: await owner() });
    expect((await drawer()).expected).toBe(10000);
    const b = await book({ name: 'Raj' });
    await takeDeposit(deps, { id: b.id, staffId: aina, sen: 3000, method: 'cash' });
    await closeReservation(deps, { id: b.id, staffId: aina, op: 'no_show', settle: 'forfeit', approvedBy: await owner() });
    expect((await drawer()).expected).toBe(13000);
    await push();
    await sync();
    expect(await rows(`select method, status from deposits order by sen`)).toEqual([
      { method: 'card', status: 'refunded' }, { method: 'cash', status: 'forfeited' },
    ]);
    expect(await rows(`select 1 from sales`)).toHaveLength(0);
  });

  it('prints a deposit slip that says it is not a sale', async () => {
    const r = await book();
    const d = await takeDeposit(deps, { id: r.id, staffId: aina, sen: 2000, method: 'cash' });
    const text = formatDepositRows(await depositSlip(deps, (await listReservations(deps))[0]!, d, 'Aina'), 32).map((x) => x.text).join('\n');
    expect(text).toContain('DEPOSIT RECEIPT');
    expect(text).toContain('RM 20.00');
    expect(text).toMatch(/not a sales\s+receipt/);
  });
});

describe('reservation rules', () => {
  const at = '2026-12-25T11:00:00.000Z';
  it('warns about a table booked within one sitting, never a cancelled or another table', () => {
    const others = [
      { id: 'a', tableId: 't1', at: '2026-12-25T12:00:00.000Z', status: 'booked' as const },
      { id: 'b', tableId: 't1', at: '2026-12-25T12:30:00.000Z', status: 'booked' as const },
      { id: 'c', tableId: 't1', at, status: 'cancelled' as const },
      { id: 'd', tableId: 't2', at, status: 'seated' as const },
    ];
    expect(tableClashes(others, { tableId: 't1', at }, 90).map((r) => r.id)).toEqual(['a']);
    expect(tableClashes(others, { id: 'a', tableId: 't1', at }, 90)).toEqual([]);
    expect(tableClashes(others, { tableId: null, at }, 90)).toEqual([]);
  });

  it('asks a deposit from the party size set, and splits it against a bill', () => {
    const s = { sittingMinutes: 90, depositPartySize: 6, defaultDepositSen: 5000 };
    expect([depositNeeded(5, s), depositNeeded(6, s), depositNeeded(9, { ...s, depositPartySize: null })]).toEqual([false, true, false]);
    expect(splitDeposit(900, 5000)).toEqual({ appliedSen: 900, returnedSen: 4100, dueSen: 0 });
    expect(splitDeposit(9000, 5000)).toEqual({ appliedSen: 5000, returnedSen: 0, dueSen: 4000 });
  });
});

describe('unreadable rows and characters', () => {
  it('leaves out a reservation that cannot be read instead of failing the pull', async () => {
    const row = { id: 'r1', table_id: null, name: 'Mei', party_size: 2, note: '', status: 'booked', created_at: tomorrow(), deposits: [] };
    await storeReservations(deps, { rows: [{ ...row, id: 'bad', at: 'infinity' }, { ...row, at: tomorrow() }] });
    expect((await listReservations(deps)).map((x) => x.id)).toEqual(['r1']);
  });

  it('removes characters the server cannot read from buyer details already in the queue', () => {
    const buyer = { ...emptyBuyer(), name: 'A\u0000li\ud83d\uFFFF \ud83d\ude00' };
    const { payload } = toServer({ kind: 'sale', sale: { id: 's', buyer, summary: {} }, lines: [], movements: [] } as never, 'T1');
    expect((payload as { buyer: { name: string } }).buyer.name).toBe('Ali \ud83d\ude00');
  });
});
