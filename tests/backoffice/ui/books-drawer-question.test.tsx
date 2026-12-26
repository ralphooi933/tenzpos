// "Was this money taken out before or after that count?": every money form asks it where the books cannot know, pre-selects
// nothing, and does not save until it is answered.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { randomUUID } from 'node:crypto';
import { ArCustomers } from '../../../src/backoffice/ui/books/ArCustomers';
import { Assets } from '../../../src/backoffice/ui/books/Assets';
import { BankCheckScreen } from '../../../src/backoffice/ui/books/BankCheck';
import { Expenses } from '../../../src/backoffice/ui/books/Expenses';
import { MoneyPots } from '../../../src/backoffice/ui/books/MoneyPots';
import { PaySuppliers } from '../../../src/backoffice/ui/books/PaySuppliers';
import { apInfo, approveBill, newRequestId, saveDraft } from '../../../src/backoffice/services/ap';
import { enableBooks, updateBooks } from '../../../src/backoffice/services/books';
import { addBankAccount } from '../../../src/backoffice/services/moneyBooks';
import { addAsset } from '../../../src/backoffice/services/booksReports';
import { saveSupplier } from '../../../src/backoffice/services/purchasing';
import { formatDateDMY } from '../../../src/domain';
import type { BoDeps } from '../../../src/backoffice/deps';
import { DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(() => { cleanup(); localStorage.clear(); });

let db: PGlite;
let deps: BoDeps;
const server = sharedServer();
const user = userEvent.setup();
const day = (ago: number) => new Date(Date.now() + 8 * 3_600_000 - ago * 86_400_000).toISOString().slice(0, 10);
const rows = async (sql: string) => (await db.query<Record<string, unknown>>(sql)).rows;
beforeEach(async () => {
  db = server();
  deps = { ...(await bootOwner(db)).deps, newId: () => randomUUID() };
  await db.query(`insert into app.books_entitlements (shop_id) values ($1) on conflict do nothing`, [DEFAULT_SHOP]);
  await enableBooks(deps, day(40), 1);
  // Yesterday's shift counted RM500, and none has opened since.
  await db.query(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen)
    values ('s', 'T1', '${day(1)}T01:00:00Z', 'staff-owner', 50000, '${day(1)}T10:00:00Z', 'staff-owner', 50000, 50000)`);
});

const ask = (way: 'taken out' | 'put in') => `The drawer was last counted on ${formatDateDMY(day(1))}. Was this money ${way} before or after that count?`;
const question = (way: 'taken out' | 'put in') => screen.findByRole('group', { name: ask(way) });
const button = (name: 'Before the count' | 'After the count') => screen.getByRole('button', { name });
const MISSING = 'To save, first choose "Before the count" or "After the count".';
/** The question is on screen, nothing is pressed, and saving waits for it. */
async function mustAnswer(way: 'taken out' | 'put in', save: () => HTMLElement) {
  await question(way);
  expect(button('Before the count')).toHaveAttribute('aria-pressed', 'false');
  expect(button('After the count')).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByText(MISSING)).toBeInTheDocument();
  expect(save()).toBeDisabled();
}
async function answer(name: 'Before the count' | 'After the count', save: () => HTMLElement) {
  await user.click(button(name));
  expect(button(name)).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByText(MISSING)).toBeNull();
  await waitFor(() => expect(save()).toBeEnabled());
  await user.click(save());
}

const expenseForm = async () => {
  renderBo(<Expenses />, deps);
  await user.selectOptions(await screen.findByLabelText('What was it for?'), 'other');
  await user.click(within(screen.getByRole('button', { name: 'Save expense' }).closest('form')!).getByRole('button', { name: 'The cash drawer' }));
};
const saveExpense = () => screen.getByRole('button', { name: 'Save expense' });

describe('an expense from the drawer', () => {
  it.each(['Before the count', 'After the count'] as const)('asks, and keeps the date typed when answered "%s"', async (said) => {
    await expenseForm();
    await user.type(screen.getByLabelText('Amount (RM)'), '40');
    await mustAnswer('taken out', saveExpense);
    await answer(said, saveExpense);
    await waitFor(async () => expect(await rows('select after_shift_id, expense_date::text as d from expenses'))
      .toEqual([{ after_shift_id: said === 'After the count' ? 's' : null, d: day(0) }]));
  });

  it('asks again after a save, and only while the date and amount still fit the answer', async () => {
    await expenseForm();
    const amount = () => screen.getByLabelText('Amount (RM)');
    await user.type(amount(), '40');
    await question('taken out');
    await user.click(button('After the count'));
    // Another amount that fits: the answer stays. More than was left: "after" cannot be chosen, and why is said.
    await user.clear(amount());
    await user.type(amount(), '41');
    expect(button('After the count')).toHaveAttribute('aria-pressed', 'true');
    await user.clear(amount());
    await user.type(amount(), '600');
    expect(button('After the count')).toBeDisabled();
    expect(screen.getByText('Only RM 500.00 was left after that count.')).toBeInTheDocument();
    expect(saveExpense()).toBeDisabled();
    await user.click(button('Before the count'));
    expect(saveExpense()).toBeEnabled();
    // A date before the count: nothing to ask.
    const date = screen.getByLabelText('Date');
    await user.clear(date);
    await user.type(date, day(3));
    await waitFor(() => expect(screen.queryByRole('group', { name: ask('taken out') })).toBeNull());
    expect(saveExpense()).toBeEnabled();
    await user.click(saveExpense());
    await waitFor(async () => expect(await rows('select after_shift_id from expenses')).toEqual([{ after_shift_id: null }]));
    await screen.findByText('Saved.');
    // The next one is asked afresh.
    await user.selectOptions(screen.getByLabelText('What was it for?'), 'other');
    await user.click(within(saveExpense().closest('form')!).getByRole('button', { name: 'The cash drawer' }));
    await user.type(amount(), '40');
    await mustAnswer('taken out', saveExpense);
  });

  it('is answered by picking a till record or the closing from the list', async () => {
    await db.query(`insert into cash_movements (id, device_id, shift_id, kind, sen, reason, staff_id, created_at) values ('m', 'T1', 's', 'cash_out', 9000, 'ice', 'staff-owner', '${day(1)}T04:00:00Z')`);
    await expenseForm();
    await user.type(screen.getByLabelText('Amount (RM)'), '40');
    await mustAnswer('taken out', saveExpense);
    const list = screen.getByLabelText('Which till record was it? (optional)') as HTMLSelectElement;
    await user.selectOptions(list, 'i:cash:m');
    expect(button('Before the count')).toHaveAttribute('aria-pressed', 'true');
    expect(saveExpense()).toBeEnabled();
    await user.selectOptions(list, 'after:s');
    expect(button('After the count')).toHaveAttribute('aria-pressed', 'true');
  });

  it('asks nothing when the till has a cash-out of exactly this amount', async () => {
    await db.query(`insert into cash_movements (id, device_id, shift_id, kind, sen, reason, staff_id, created_at) values ('m', 'T1', 's', 'cash_out', 4000, 'ice', 'staff-owner', '${day(1)}T04:00:00Z')`);
    await expenseForm();
    await user.type(screen.getByLabelText('Amount (RM)'), '40');
    await waitFor(() => expect(screen.getByLabelText('Which till record was it? (optional)')).toHaveValue('i:cash:m'));
    expect(screen.queryByText(/before or after that count/)).toBeNull();
    expect(saveExpense()).toBeEnabled();
  });

  it('two helpers paid RM80 each from one cash-out of RM160: nothing is taken as after closing', async () => {
    await db.query(`insert into cash_movements (id, device_id, shift_id, kind, sen, reason, staff_id, created_at) values ('m', 'T1', 's', 'cash_out', 16000, 'helpers', 'staff-owner', '${day(1)}T04:00:00Z')`);
    await expenseForm();
    await user.type(screen.getByLabelText('Amount (RM)'), '80');
    await mustAnswer('taken out', saveExpense);
    expect(screen.getByLabelText('Which till record was it? (optional)')).toHaveValue('');
  });

  it('asks nothing while a shift is open, and chooses nothing', async () => {
    await db.query(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen) values ('o', 'T1', '${day(0)}T00:30:00Z', 'staff-owner', 50000)`);
    await expenseForm();
    await user.type(screen.getByLabelText('Amount (RM)'), '40');
    expect(await screen.findByLabelText('Which till record was it? (optional)')).toHaveValue('');
    expect(screen.queryByText(/before or after that count/)).toBeNull();
    expect(saveExpense()).toBeEnabled();
  });
});

describe('two outlets that both closed lately', () => {
  const pasar = async (ago: number, counted = 50000) => {
    await db.query(`insert into outlets (shop_id, name, code, created_at) values ($1, 'Pasar', 'TWO', '2000-01-01')`, [DEFAULT_SHOP]);
    await db.query(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen, outlet_id)
      select 'p', 'T2', '${day(ago)}T01:00:00Z', 'staff-owner', 50000, '${day(ago)}T09:00:00Z', 'staff-owner', ${counted}, 50000, id from outlets where shop_id = $1 and code = 'TWO'`, [DEFAULT_SHOP]);
  };
  const main = async () => (await rows(`select name from outlets where is_default`))[0]!.name as string;
  const both = async (way: string) => screen.findByRole('group', {
    name: `The drawers were last counted on ${formatDateDMY(day(1))} (${await main()}) and ${formatDateDMY(day(2))} (Pasar). Was this money ${way} before those counts, or after one of them?`,
  });
  const press = (name: string | RegExp) => screen.getByRole('button', { name });
  const MANY = 'To save, first choose "Before the counts" or one of the "After the count" choices.';

  it('one button each; saving waits for one of them', async () => {
    await pasar(2);
    await expenseForm();
    await user.type(screen.getByLabelText('Amount (RM)'), '40');
    await both('taken out');
    expect(screen.getByText(MANY)).toBeInTheDocument();
    expect(saveExpense()).toBeDisabled();
    for (const name of ['Before the counts', `After the count at ${await main()}`, 'After the count at Pasar']) expect(press(name)).toHaveAttribute('aria-pressed', 'false');
    await user.click(press('After the count at Pasar'));
    expect(press('After the count at Pasar')).toHaveAttribute('aria-pressed', 'true');
    await user.click(saveExpense());
    await waitFor(async () => expect(await rows('select after_shift_id, expense_date::text as d from expenses')).toEqual([{ after_shift_id: 'p', d: day(0) }]));
  });

  it('an outlet with too little left says why; a date before its count leaves it out', async () => {
    await pasar(2, 3000);
    await expenseForm();
    await user.type(screen.getByLabelText('Amount (RM)'), '40');
    await both('taken out');
    expect(press('After the count at Pasar')).toBeDisabled();
    expect(screen.getByText('Only RM 30.00 was left after the count at Pasar.')).toBeInTheDocument();
    await user.click(press('Before the counts'));
    expect(saveExpense()).toBeEnabled();
    // The day before the main outlet's count: only Pasar's is left to ask about, and the answer still fits.
    const date = screen.getByLabelText('Date');
    await user.clear(date);
    await user.type(date, day(2));
    await waitFor(() => expect(screen.getByRole('group', { name: /^The drawer was last counted on .* \(at Pasar\)/ })).toBeInTheDocument());
    expect(press('Before the count')).toHaveAttribute('aria-pressed', 'true');
    // Back again: the answer was given about both counts, so it still fits.
    await user.clear(date);
    await user.type(date, day(0));
    await both('taken out');
    expect(press('Before the counts')).toHaveAttribute('aria-pressed', 'true');
  });

  it('a count short by exactly the amount at one of them is chosen; at both, they are asked', async () => {
    await pasar(2, 46000);
    await expenseForm();
    await user.type(screen.getByLabelText('Amount (RM)'), '40');
    await waitFor(() => expect(screen.getByLabelText('Which till record was it? (optional)')).toHaveValue('i:count:p'));
    expect(screen.queryByRole('group', { name: /last counted on/ })).toBeNull();
    cleanup();
    await db.query(`update shifts set counted_cash_sen = 46000 where id = 's'`);
    await updateBooks(deps);
    await expenseForm();
    await user.type(screen.getByLabelText('Amount (RM)'), '40');
    await both('taken out');
    expect(screen.getByLabelText('Which till record was it? (optional)')).toHaveValue('');
  });
});

describe('the other money forms ask the same', () => {
  it('a customer paying cash', async () => {
    await deps.gw.rpc('bo_ar_write', { p: { op: 'customer_save', request_id: randomUUID(), name: 'Maju', terms_days: 30 } });
    renderBo(<ArCustomers />, deps);
    await user.click(await screen.findByRole('button', { name: /Maju/ }));
    await user.click(await screen.findByRole('button', { name: 'Record a payment' }));
    await user.selectOptions(screen.getByLabelText(/How/), 'cash');
    await user.type(screen.getByLabelText('Amount received, RM'), '30');
    const save = () => screen.getByRole('button', { name: 'Save payment' });
    await mustAnswer('put in', save);
    await answer('After the count', save);
    await waitFor(async () => expect(await rows('select after_shift_id from ar_receipts')).toEqual([{ after_shift_id: 's' }]));
  });

  it('money moved, asked again when it goes the other way', async () => {
    renderBo(<MoneyPots />, deps);
    const panel = (await screen.findByText('Move money')).closest('section') ?? document.body;
    const groups = () => within(panel as HTMLElement).getAllByRole('button', { name: 'The drawer' });
    await user.click(groups()[0]!);
    await user.click(screen.getByRole('button', { name: 'The owner takes it' }));
    await user.type(within(panel as HTMLElement).getByLabelText('Amount (RM)'), '40');
    const save = () => within(panel as HTMLElement).getByRole('button', { name: 'Save' });
    await mustAnswer('taken out', save);
    await user.click(button('After the count'));
    await user.click(screen.getByRole('button', { name: 'My own money' }));
    await user.click(groups()[1]!);
    await mustAnswer('put in', save);
    await answer('Before the count', save);
    await waitFor(async () => expect(await rows('select after_shift_id from money_moves')).toEqual([{ after_shift_id: null }]));
  });

  it('equipment bought, and equipment sold', async () => {
    renderBo(<Assets />, deps);
    await user.click(await screen.findByRole('button', { name: 'Add equipment or a vehicle' }));
    await user.type(screen.getByLabelText('What it is'), 'Oven');
    await user.selectOptions(screen.getByLabelText('How was it paid?'), 'cash');
    await user.type(screen.getByLabelText('What it cost, RM'), '90');
    const save = () => screen.getByRole('button', { name: 'Save' });
    await mustAnswer('taken out', save);
    await answer('After the count', save);
    await waitFor(async () => expect(await rows('select after_shift_id from fixed_assets')).toEqual([{ after_shift_id: 's' }]));
    await user.click(await screen.findByRole('button', { name: 'Sold it or threw it out' }));
    const got = screen.getByLabelText(/Money you got for it/);
    await user.clear(got);
    await user.type(got, '20');
    await user.selectOptions(screen.getByLabelText('Where the money went'), 'cash');
    const confirm = () => screen.getByRole('button', { name: 'Confirm' });
    await mustAnswer('put in', confirm);
    await answer('Before the count', confirm);
    await waitFor(async () => expect(await rows('select proceeds_to, proceeds_after_shift_id from fixed_assets')).toEqual([{ proceeds_to: 'cash', proceeds_after_shift_id: null }]));
  });

  it('a supplier paid from the drawer, asked again for the next payment', async () => {
    await saveSupplier(deps, { name: 'Tepung Sdn Bhd' });
    const supplier = (await rows('select id from suppliers'))[0]!.id as string;
    const account = (await apInfo(deps)).accounts[0]!.id;
    const bill = await saveDraft(deps, {
      requestId: newRequestId(), kind: 'bill', supplierId: supplier, supplierName: 'Tepung Sdn Bhd', number: '1', date: day(1), dueDate: '',
      totalSen: 9000, sstSen: 0, einvoiceUuid: '', note: '', lines: [{ accountId: account, amountSen: 9000, description: 'flour' }], receiptIds: [], poId: null, items: [],
    });
    const version = (await rows('select version from ap_bills'))[0]!.version as number;
    await approveBill(deps, bill.id, version, { own: true });
    renderBo(<PaySuppliers />, deps);
    await user.selectOptions(await screen.findByLabelText('Who did you pay?'), 'Tepung Sdn Bhd');
    await user.selectOptions(screen.getByLabelText('How was it paid?'), 'cash_drawer');
    const paying = screen.getByLabelText(/Paying on bill/);
    fireEvent.change(paying, { target: { value: '40' } });
    const save = () => screen.getByRole('button', { name: /Record RM.* paid/ });
    await mustAnswer('taken out', save);
    await answer('After the count', save);
    await waitFor(async () => expect(await rows('select after_shift_id from ap_payments')).toEqual([{ after_shift_id: 's' }]));
  });

  it('a line of the bank statement: cash taken out for the drawer', async () => {
    await addBankAccount(deps, randomUUID(), 'Maybank', '', '');
    renderBo(<BankCheckScreen />, deps);
    const [y, m, d] = day(0).split('-');
    const csv = `Date,Description,Debit,Credit,Balance\n${d}/${m}/${y},ATM,30.00,,99.00\n`;
    const file = new File([csv], 'a.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode(csv).buffer });
    await user.upload(await screen.findByLabelText('Statement file (CSV)'), file);
    await user.click(await screen.findByRole('button', { name: 'Upload 1 lines' }));
    await user.click(await screen.findByRole('button', { name: 'Sort it out' }));
    await user.selectOptions(screen.getByLabelText('What was it?'), 'cash');
    const save = () => screen.getByRole('button', { name: 'Record it' });
    await mustAnswer('put in', save);
    await answer('After the count', save);
    await waitFor(async () => expect(await rows('select after_shift_id from money_moves')).toEqual([{ after_shift_id: 's' }]));
  });
});
