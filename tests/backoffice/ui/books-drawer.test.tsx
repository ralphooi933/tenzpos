// Drawer money on the screens: the till record is optional, one that fits is chosen already (the question asked otherwise is in
// books-drawer-question.test.tsx), and the list of money still to explain takes each answer. A new first day and a statement with no direction are asked about before anything is saved.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { randomUUID } from 'node:crypto';
import { ArCustomers } from '../../../src/backoffice/ui/books/ArCustomers';
import { BankCheckScreen } from '../../../src/backoffice/ui/books/BankCheck';
import { BooksOverview } from '../../../src/backoffice/ui/books/BooksOverview';
import { BooksOpening } from '../../../src/backoffice/ui/books/BooksOpening';
import { Expenses } from '../../../src/backoffice/ui/books/Expenses';
import { DrawerCash } from '../../../src/backoffice/ui/books/DrawerCash';
import { EventProfitScreen } from '../../../src/backoffice/ui/books/EventProfit';
import { arCustomer, recordPayment } from '../../../src/backoffice/services/booksAr';
import { addAsset, assetList } from '../../../src/backoffice/services/booksReports';
import { enableBooks, saveOpening, updateBooks } from '../../../src/backoffice/services/books';
import { addBankAccount } from '../../../src/backoffice/services/moneyBooks';
import type { BoDeps } from '../../../src/backoffice/deps';
import { DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(() => { cleanup(); localStorage.clear(); });

let db: PGlite;
let deps: BoDeps;
const server = sharedServer();
const user = userEvent.setup();
beforeEach(async () => {
  db = server();
  deps = { ...(await bootOwner(db)).deps, newId: () => randomUUID() };
  await db.query(`insert into app.books_entitlements (shop_id) values ($1) on conflict do nothing`, [DEFAULT_SHOP]);
});
const shift = (day: string) =>
  db.query(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen)
    values ('sh1', 'T1', $1, 'staff-owner', 0, $2, 'staff-owner', 5000, 5000)`, [`2026-11-${day}T01:00:00Z`, `2026-11-${day}T10:00:00Z`]);
const cash = (id: string, sen: number, reason: string) =>
  db.query(`insert into cash_movements (id, device_id, shift_id, kind, sen, reason, staff_id, created_at) values ($1, 'T1', 'sh1', 'cash_in', $2, $3, 'staff-owner', '2026-11-10T04:00:00Z')`, [id, sen, reason]);
const customer = async () =>
  (await deps.gw.rpc<{ id: string }>('bo_ar_write', { p: { op: 'customer_save', request_id: randomUUID(), name: 'Maju', terms_days: 30 } })).id;
const rows = async (sql: string) => (await db.query<Record<string, unknown>>(sql)).rows;
const LABEL = 'Which till record was it? (optional)';

describe('a customer pays cash', () => {
  const open = async () => {
    renderBo(<ArCustomers />, deps);
    await user.click(await screen.findByRole('button', { name: /Maju/ }));
    await user.click(await screen.findByRole('button', { name: 'Record a payment' }));
    await user.selectOptions(screen.getByLabelText(/How was it paid|How/), 'cash');
  };
  beforeEach(async () => {
    await enableBooks(deps, '2026-11-01', 1);
    await customer();
    await shift('10');
    await cash('in1', 5000, 'Maju paid');
    await cash('in2', 700, 'coins');
  });
  const links = () => rows('select movement_id, sen::int as sen from books_links');

  it('has the cash-in of that amount chosen already', async () => {
    await open();
    await user.clear(screen.getByLabelText('Date received'));
    await user.type(screen.getByLabelText('Date received'), '2026-11-11');
    await user.type(screen.getByLabelText('Amount received, RM'), '50');
    await waitFor(() => expect(screen.getByLabelText(LABEL)).toHaveValue('i:cash:in1'));
    await user.click(screen.getByRole('button', { name: 'Save payment' }));
    await waitFor(async () => expect(await links()).toEqual([{ movement_id: 'in1', sen: 5000 }]));
  });
  it('asks when no cash-in fits: put in after the last count', async () => {
    await open();
    await user.type(screen.getByLabelText('Amount received, RM'), '30');
    await user.click(await screen.findByRole('button', { name: 'After the count' }));
    await user.click(screen.getByRole('button', { name: 'Save payment' }));
    await waitFor(async () => expect(await rows('select after_shift_id from ar_receipts')).toEqual([{ after_shift_id: 'sh1' }]));
    expect(await links()).toEqual([]);
  });
  it('put in before the count: not recorded at the till', async () => {
    await open();
    await user.type(screen.getByLabelText('Amount received, RM'), '30');
    await user.click(await screen.findByRole('button', { name: 'Before the count' }));
    expect(screen.getByLabelText(LABEL)).toHaveValue('');
    await user.click(screen.getByRole('button', { name: 'Save payment' }));
    await waitFor(async () => expect(await rows('select after_shift_id from ar_receipts')).toEqual([{ after_shift_id: null }]));
    expect(await links()).toEqual([]);
  });
});

describe('cancelling a customer\'s cash payment', () => {
  const open = async (date: string) => {
    await enableBooks(deps, '2026-11-05', 1);
    await recordPayment(deps, { requestId: randomUUID(), customerId: await customer(), date, method: 'cash', reference: '', amountSen: 5000, allocations: [] });
    renderBo(<ArCustomers />, deps);
    await user.click(await screen.findByRole('button', { name: /Maju/ }));
    await user.click(await screen.findByRole('button', { name: 'Cancel RCT-000001' }));
  };
  it('inside the books: only a reason, the till says if cash went back', async () => {
    await open('2026-11-10');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByText('Did you hand the money back?')).toBeNull();
  });
  it('from before the books started: asks if the money was handed back', async () => {
    await open('2026-11-01');
    await user.type(screen.getByLabelText('Why'), 'order fell through');
    await user.click(screen.getByRole('button', { name: /Yes, I gave it back/ }));
    await user.click(screen.getByRole('button', { name: 'Cancel the payment' }));
    await waitFor(async () => expect(await rows('select handed_back from ar_receipts')).toEqual([{ handed_back: true }]));
  });
});

describe('explaining a cash-in', () => {
  beforeEach(async () => { await enableBooks(deps, '2026-11-01', 1); await shift('10'); await cash('in1', 5000, 'from Maju'); });
  const items = async () => (await rows(`select 1 from books_links where movement_id = 'in1'`)).length;

  it('as a customer\'s payment', async () => {
    const c = await customer();
    renderBo(<DrawerCash />, deps);
    await user.click((await screen.findAllByRole('button', { name: "A customer's payment" }))[0]!);
    await screen.findByText('Maju (owes RM 0.00)');
    await user.selectOptions(screen.getByLabelText('Who paid?'), c);
    await user.click(screen.getByRole('button', { name: 'Save payment' }));
    await waitFor(async () => expect(await items()).toBe(1));
    expect((await arCustomer(deps, c)).receipts).toMatchObject([{ amountSen: 5000 }]);
  });
  it('as equipment sold', async () => {
    await addAsset(deps, { requestId: randomUUID(), name: 'Old oven', category: 'equipment', boughtDate: '2026-11-02', costSen: 9000, residualSen: 0, lifeMonths: 12, paidFrom: 'bank', note: '' } as never);
    renderBo(<DrawerCash />, deps);
    await user.click((await screen.findAllByRole('button', { name: 'Equipment sold' }))[0]!);
    await within(screen.getByLabelText('What was sold?')).findByText('Old oven');
    await user.selectOptions(screen.getByLabelText('What was sold?'), 'Old oven');
    await user.click(screen.getByRole('button', { name: 'Save the sale' }));
    await waitFor(async () => expect(await items()).toBe(1));
    expect(await assetList(deps)).toMatchObject([{ disposedDate: '2026-11-10', proceedsSen: 5000 }]);
  });
  it('as a customer when there is none yet: says where to add one', async () => {
    renderBo(<DrawerCash />, deps);
    await user.click((await screen.findAllByRole('button', { name: "A customer's payment" }))[0]!);
    expect(await screen.findByRole('link', { name: 'Add the customer first' })).toHaveAttribute('href', '#/books/customers');
  });
});

describe('asked before anything is saved', () => {
  it('a new first day cancels starting balances', async () => {
    await enableBooks(deps, '2026-11-10', 1);
    await deps.gw.rpc('bo_books_write', { p: { op: 'disable' } });
    renderBo(<BooksOverview />, deps);
    const day = await screen.findByLabelText('Record from');
    expect(screen.queryByText(/cancels your starting balances/)).toBeNull();
    await user.clear(day);
    await user.type(day, '2026-11-01');
    expect(screen.getByText(/cancels your starting balances/)).toBeInTheDocument();
  });
  it('which way the amounts of a statement go, when nothing in the file says it', async () => {
    await enableBooks(deps, '2026-11-01', 1);
    await addBankAccount(deps, randomUUID(), 'Maybank', '', '');
    renderBo(<BankCheckScreen />, deps);
    const csv = 'Date,Description,Amount\n03/11/2026,TNB,10.00\n04/11/2026,RENT,5.00\n';
    const file = new File([csv], 'nov.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode(csv).buffer });
    await user.upload(await screen.findByLabelText('Statement file (CSV)'), file);
    const way = await screen.findByLabelText('No column says which way: every amount is');
    expect(screen.queryByRole('button', { name: /^Upload 2 lines/ })?.hasAttribute('disabled') ?? true).toBe(true);
    await user.selectOptions(way, 'out');
    await user.click(screen.getByRole('button', { name: /Upload 2 lines/ }));
    expect(await screen.findByText('2 lines added.')).toBeInTheDocument();
    expect(await rows('select amount_sen::int as s from bank_lines order by line_date')).toEqual([{ s: -1000 }, { s: -500 }]);
  });
});

describe('a statement with a DR/CR column the person leaves out', () => {
  it('asks which way the amounts without a sign go, and keeps the ones with a minus', async () => {
    await enableBooks(deps, '2026-11-01', 1);
    await addBankAccount(deps, randomUUID(), 'Maybank', '', '');
    renderBo(<BankCheckScreen />, deps);
    const csv = 'Date,Description,Amount,Balance,DR/CR\n03/11/2026,TNB,-10.00,10.00,DR\n04/11/2026,SALE,5.00,15.00,DR\n';
    const file = new File([csv], 'nov.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode(csv).buffer });
    await user.upload(await screen.findByLabelText('Statement file (CSV)'), file);
    await user.selectOptions(await screen.findByLabelText('DR/CR or D/K column, if there is one'), '');
    const way = await screen.findByLabelText('Amounts without + or - are all');
    expect(screen.getByRole('button', { name: /Upload/ })).toBeDisabled();
    await user.selectOptions(way, 'in');
    await user.click(screen.getByRole('button', { name: /Upload 2 lines/ }));
    expect(await screen.findByText('2 lines added.')).toBeInTheDocument();
    expect(await rows('select amount_sen::int as s from bank_lines order by line_date')).toEqual([{ s: -1000 }, { s: 500 }]);
  });
});

describe('a stall owner without the add-on writes down a cost', () => {
  it('paid from the drawer with nothing at the till: saved after one answer', async () => {
    await db.query(`delete from app.books_entitlements`);
    await db.query(`update settings set edition = 'event' where shop_id = $1`, [DEFAULT_SHOP]);
    await db.query(`insert into events (id, shop_id, device_id, name, starts_on, ends_on, status, started_at, ended_at) values ('ev1', $1, 'T1', 'Bazaar', '2026-11-10', '2026-11-10', 'ended', now(), now())`, [DEFAULT_SHOP]);
    await shift('10');
    renderBo(<EventProfitScreen />, deps);
    await user.selectOptions(await screen.findByLabelText('What was it for?'), 'helpers');
    await user.click(within(screen.getByRole('button', { name: 'Save expense' }).closest('form')!).getByRole('button', { name: /drawer/i }));
    await user.type(screen.getByLabelText('Amount (RM)'), '80');
    await user.click(await screen.findByRole('button', { name: 'Before the count' }));
    await user.click(screen.getByRole('button', { name: 'Save expense' }));
    expect(await screen.findByText('Helpers RM 80.00')).toBeInTheDocument();
  });
});

describe('money taken after the last count', () => {
  const day = (ago: number) => new Date(Date.now() + 8 * 3_600_000 - ago * 86_400_000).toISOString().slice(0, 10);
  /** A shift so many days ago that counted RM500. */
  const closed = (id: string, ago: number) => db.query(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen)
    values ('${id}', 'T1', '${day(ago)}T01:00:00Z', 'staff-owner', 50000, '${day(ago)}T10:00:00Z', 'staff-owner', 50000, 50000)`);
  const expense = async (rm: string) => {
    renderBo(<Expenses />, deps);
    await user.selectOptions(await screen.findByLabelText('What was it for?'), 'other');
    const form = screen.getByRole('button', { name: 'Save expense' }).closest('form')!;
    await user.click(within(form).getByRole('button', { name: 'The cash drawer' }));
    await user.type(screen.getByLabelText('Amount (RM)'), rm);
  };
  const after = async () => user.click(await screen.findByRole('button', { name: 'After the count' }));
  const save = async () => {
    await user.click(screen.getByRole('button', { name: 'Save expense' }));
    await waitFor(async () => expect(await rows('select 1 from expenses')).toHaveLength(1));
    return (await rows('select after_shift_id, expense_date::text as d from expenses'))[0];
  };

  it('answered, keeps the date typed; cash follows and nothing is left unexplained', async () => {
    await enableBooks(deps, day(10), 1);
    await closed('s', 5);
    await expense('40');
    await after();
    expect(await save()).toEqual({ after_shift_id: 's', d: day(0) });
    await updateBooks(deps);
    cleanup();
    renderBo(<DrawerCash />, deps);
    expect(await screen.findByText('Nothing to explain.')).toBeInTheDocument();
    expect(screen.queryByText(/more in the drawer than explained/)).toBeNull();
  });
  it('is still asked about months after the last shift', async () => {
    await enableBooks(deps, day(120), 1);
    await closed('s', 90);
    await expense('40');
    await after();
    expect(screen.getByLabelText(LABEL)).toHaveValue('after:s');
  });
  it('cannot be "after" for more than was left, and "before" saves it', async () => {
    await enableBooks(deps, day(10), 1);
    await closed('s', 5);
    await expense('600');
    expect(await screen.findByRole('button', { name: 'After the count' })).toBeDisabled();
    expect(screen.getByText('Only RM 500.00 was left after that count.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Before the count' }));
    expect(await save()).toMatchObject({ after_shift_id: null });
  });
  it('is not asked about while a shift opened since is still running', async () => {
    await enableBooks(deps, day(10), 1);
    await closed('s', 5);
    await db.query(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen) values ('o', 'T1', '${day(1)}T01:00:00Z', 'staff-owner', 50000)`);
    await expense('40');
    await waitFor(() => expect(screen.getByLabelText(LABEL)).toHaveValue(''));
    expect(screen.queryByRole('button', { name: 'After the count' })).toBeNull();
  });
  it('is not offered for a closing from before the books started', async () => {
    await closed('s', 1);
    await enableBooks(deps, day(0), 1);
    await expense('40');
    expect(within(await screen.findByLabelText(LABEL)).queryByRole('option', { name: /After closing/ })).toBeNull();
    expect(await save()).toMatchObject({ after_shift_id: null });
    expect(await rows(`select 1 from journal_entries where source_type = 'expense'`)).toHaveLength(1);
  });
  it('is not offered when cancelling a payment from before the start, and "I did not give it back" puts a wrong yes right', async () => {
    await closed('s', 3);
    await enableBooks(deps, day(10), 1);
    await recordPayment(deps, { requestId: randomUUID(), customerId: await customer(), date: day(15), method: 'cash', reference: '', amountSen: 5000, allocations: [] });
    renderBo(<ArCustomers />, deps);
    await user.click(await screen.findByRole('button', { name: /Maju/ }));
    await user.click(await screen.findByRole('button', { name: 'Cancel RCT-000001' }));
    await user.click(screen.getByRole('button', { name: /Yes, I gave it back/ }));
    expect(within(await screen.findByLabelText(LABEL)).queryByRole('option', { name: /After closing/ })).toBeNull();
    await user.type(screen.getByLabelText('Why'), 'x');
    await user.click(screen.getByRole('button', { name: 'Cancel the payment' }));
    await user.click(await screen.findByRole('button', { name: 'I did not give it back' }));
    await waitFor(async () => expect(await rows('select handed_back from ar_receipts')).toEqual([{ handed_back: false }]));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'I did not give it back' })).toBeNull());
  });
});

describe('the first float differs from the typed opening cash', () => {
  it('the opening balances screen says so and offers to correct it', async () => {
    await enableBooks(deps, '2026-11-01', 1);
    await saveOpening(deps, { cash: 6000 });
    await shift('10'); // opened with nothing
    renderBo(<BooksOpening />, deps);
    expect(await screen.findByText(/You typed RM 60.00 for cash, but the till first opened with RM 0.00/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Correct the cash to RM 0.00' }));
    await user.click(screen.getByRole('button', { name: 'Save opening balances' }));
    await waitFor(() => expect(screen.queryByText(/You typed/)).toBeNull());
  });
});

describe('which closing is chosen, and when none is', () => {
  const day = (ago: number) => new Date(Date.now() + 8 * 3_600_000 - ago * 86_400_000).toISOString().slice(0, 10);
  /** A shift so many days ago in the main outlet, or in a second one. */
  const shiftAt = (id: string, ago: number, o: { second?: boolean; open?: boolean; float?: number; expected?: number; counted?: number } = {}) =>
    db.query(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen, outlet_id)
      select $1, $2, $3::timestamptz, 'staff-owner', $4::int, $5::timestamptz, $6, $7::int, $8::int, id from outlets where shop_id = $9 and (code = 'TWO') = $10`,
    [id, o.second ? 'T2' : 'T1', `${day(ago)}T01:00:00Z`, o.float ?? 50000, o.open ? null : `${day(ago)}T10:00:00Z`, o.open ? null : 'staff-owner',
      o.open ? null : o.counted ?? 50000, o.open ? null : o.expected ?? 50000, DEFAULT_SHOP, !!o.second]);
  const secondOutlet = () => db.query(`insert into outlets (shop_id, name, code, created_at) values ($1, 'Pasar', 'TWO', '2000-01-01')`, [DEFAULT_SHOP]);
  const asked = () => screen.queryByRole('button', { name: 'After the count' });
  /** Types a cost from the drawer and says what was then chosen. */
  const cost = async (rm: string) => {
    renderBo(<Expenses />, deps);
    await user.selectOptions(await screen.findByLabelText('What was it for?'), 'other');
    await user.click(within(screen.getByRole('button', { name: 'Save expense' }).closest('form')!).getByRole('button', { name: 'The cash drawer' }));
    await user.type(screen.getByLabelText('Amount (RM)'), rm);
    await screen.findByLabelText(LABEL);
    await new Promise((r) => setTimeout(r, 300));
    return (screen.getByLabelText(LABEL) as HTMLSelectElement).value;
  };

  it('none while another outlet is open, though one outlet stopped long ago', async () => {
    await secondOutlet();
    await enableBooks(deps, day(120), 1);
    await shiftAt('old', 90, { second: true });
    await shiftAt('a', 0, { open: true });
    expect(await cost('50')).toBe('');
    expect(asked()).toBeNull();
  });
  it('never an older closing when the latest has not enough left', async () => {
    await secondOutlet();
    await enableBooks(deps, day(120), 1);
    await shiftAt('old', 90, { second: true });
    await shiftAt('a', 1, { counted: 4000, expected: 4000 });
    expect(await cost('50')).toBe('');
    expect(asked()).toBeDisabled();
    expect(screen.getByText('Only RM 40.00 was left after that count.')).toBeInTheDocument();
  });
  it('asks about the latest one, named with its outlet, when the other outlet stopped long ago', async () => {
    await secondOutlet();
    await enableBooks(deps, day(120), 1);
    await shiftAt('old', 90, { second: true });
    await shiftAt('a', 1);
    expect(await cost('50')).toBe('');
    expect(screen.getByRole('group', { name: /The drawer was last counted on .* \(at .+\)\. Was this money taken out before or after that count\?/ })).toBeInTheDocument();
    await user.click(asked()!);
    expect(screen.getByLabelText(LABEL)).toHaveValue('after:a');
  });
  it('asks about both when two outlets closed the same evening, and chooses neither', async () => {
    await secondOutlet();
    await enableBooks(deps, day(10), 1);
    await shiftAt('a', 1);
    await shiftAt('b', 1, { second: true });
    expect(await cost('50')).toBe('');
    expect(screen.getAllByRole('option', { name: /After closing on/ })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: /After the count at/ })).toHaveLength(2);
  });
  it('the short count itself on the last day of an event: the cost explains it and the cash is right', async () => {
    await enableBooks(deps, day(10), 1);
    await shiftAt('a', 0, { float: 58000, expected: 58000, counted: 50000 });
    expect(await cost('80')).toBe('i:count:a');
    expect(screen.getByText(/Chosen for you: the till counted short by the same amount on/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save expense' }));
    await waitFor(async () => expect(await rows('select after_shift_id from expenses')).toEqual([{ after_shift_id: null }]));
    await updateBooks(deps);
    expect(await rows(`select a.system_key as k, sum(l.debit_sen - l.credit_sen)::int as sen from journal_lines l
      join books_accounts a on a.id = l.account_id where a.system_key in ('cash', 'drawer_open') group by 1 order by 1`))
      .toEqual([{ k: 'cash', sen: 50000 }, { k: 'drawer_open', sen: 0 }]);
    cleanup();
    renderBo(<DrawerCash />, deps);
    expect(await screen.findByText('Nothing to explain.')).toBeInTheDocument();
  });
  it('asked when the count is short by a different amount', async () => {
    await enableBooks(deps, day(10), 1);
    await shiftAt('a', 0, { float: 58000, expected: 58000, counted: 50000 });
    expect(await cost('30')).toBe('');
    expect(screen.queryByText(/Chosen for you/)).toBeNull();
    expect(asked()).not.toBeNull();
  });
});
