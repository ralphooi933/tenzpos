import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BillForm } from '../../../src/backoffice/ui/books/BillForm';
import { ExpenseForm } from '../../../src/backoffice/ui/books/ExpenseForm';
import type { BoDeps } from '../../../src/backoffice/deps';
import { apInfo } from '../../../src/backoffice/services/ap';
import { enableBooks } from '../../../src/backoffice/services/books';
import { moneyOverview } from '../../../src/backoffice/services/moneyBooks';
import { saveSupplier } from '../../../src/backoffice/services/purchasing';
import { clearQueue, queued } from '../../../src/shared/billQueue';
import type { Read } from '../../../src/shared/readText';
import { DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await clearQueue();
});

const file = new File(['x'], 'bill.jpg', { type: 'image/jpeg' });
const prepare = async () => ({ mime: 'image/jpeg' as const, data: btoa(String.fromCharCode(0xff, 0xd8, 0xff, 1)), quality: 'good' as const, problem: '' });
const read: Read = async () => ({
  text: 'TEPUNG SDN BHD\nTAX INVOICE\nInvoice No: INV-9\nDate: 03/02/2026\nSales Tax 10% 10.00\nTOTAL PAYABLE RM 110.00',
  confidence: 90,
});

describe('books forms filled from a photo', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.query(`insert into app.books_entitlements (shop_id) values ($1) on conflict do nothing`, [DEFAULT_SHOP]);
    await enableBooks(deps, '2026-01-01', 1);
    await saveSupplier(deps, { name: 'Tepung Sdn Bhd' });
  });

  it('fills a new bill with a known supplier, waits for each field to be checked, then saves it with its photo', async () => {
    const user = userEvent.setup();
    let saved = '';
    renderBo(<BillForm info={await apInfo(deps)} kind="bill" onSaved={(id) => { saved = id; }} onSupplierAdded={async () => undefined} prepare={prepare} read={read} />, deps);
    await user.type(await screen.findByLabelText('Invoice number'), 'MINE-1');
    await user.upload(screen.getByLabelText('Photo of page 1 (photo or PDF)'), file);
    expect(await screen.findByRole('button', { name: 'The total is right' })).toBeInTheDocument();
    expect(screen.getByLabelText('Invoice number')).toHaveValue('MINE-1');
    expect((screen.getByLabelText('Supplier') as HTMLSelectElement).selectedOptions[0]!.textContent).toBe('Tepung Sdn Bhd');
    expect(screen.getByLabelText('Total, with SST')).toHaveValue('110.00');
    expect(screen.getByLabelText('SST included in it (0 if none)')).toHaveValue('10.00');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Check what was read from the photo');
    expect(saved).toBe('');
    for (const name of ['supplier', 'date', 'total', 'SST']) await user.click(screen.getByRole('button', { name: `The ${name} is right` }));
    await user.selectOptions(screen.getByLabelText('For what'), 'Goods already received in the app');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await expect.poll(() => saved).not.toBe('');
    const waiting = await queued();
    expect(waiting.map((q) => [q.fn, q.bill, q.p.bill_id])).toEqual([['bo_ap_photo', saved, saved]]);
    const rows = await db.query<{ status: string; total_sen: string }>(`select status, total_sen from ap_bills where id = $1`, [saved]);
    expect(rows.rows[0]!.status).toBe('draft');
  });

  it('fills who was paid and the amount of an expense, and saves only once checked', async () => {
    const user = userEvent.setup();
    renderBo(<ExpenseForm overview={await moneyOverview(deps)} onSaved={() => undefined} prepare={prepare} read={read} />, deps);
    await user.selectOptions(await screen.findByLabelText('What was it for?'), screen.getAllByRole('option')[1]!);
    await user.click(screen.getByRole('button', { name: 'My own money' }));
    await user.upload(screen.getByLabelText('Photo of the receipt (optional)'), file);
    expect(await screen.findByRole('button', { name: 'The amount is right' })).toBeInTheDocument();
    expect(screen.getByLabelText('Amount (RM)')).toHaveValue('110.00');
    expect(screen.getByLabelText('Paid to (optional)')).toHaveValue('TEPUNG SDN BHD');
    const save = screen.getByRole('button', { name: 'Save expense' });
    expect(save).toBeDisabled();
    for (const name of ['amount', 'date', 'name paid']) await user.click(screen.getByRole('button', { name: `The ${name} is right` }));
    await user.click(save);
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    const rows = await db.query(`select 1 from expenses where amount_sen = 11000 and payee = 'TEPUNG SDN BHD'`);
    expect(rows.rows).toHaveLength(1);
  });
});
