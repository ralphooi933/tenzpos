import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BankCheckScreen } from '../../../src/backoffice/ui/books/BankCheck';
import { Expenses } from '../../../src/backoffice/ui/books/Expenses';
import { DrawerCash } from '../../../src/backoffice/ui/books/DrawerCash';
import { PaySuppliers } from '../../../src/backoffice/ui/books/PaySuppliers';
import type { BoDeps } from '../../../src/backoffice/deps';
import { apInfo, approveBill, dueBills, listPayments, newRequestId, saveDraft } from '../../../src/backoffice/services/ap';
import { enableBooks, updateBooks } from '../../../src/backoffice/services/books';
import { addBankAccount, bankCheck, addExpense, drawerCash, importStatement, moneyOverview } from '../../../src/backoffice/services/moneyBooks';
import { saveSupplier } from '../../../src/backoffice/services/purchasing';
import { DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(() => {
  cleanup();
  localStorage.clear();
  window.location.hash = '';
});

describe('one way to pay a supplier, on the screens', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  const owedBill = async () => {
    await saveSupplier(deps, { name: 'Tepung Sdn Bhd' });
    const info = await apInfo(deps);
    const d = await saveDraft(deps, {
      requestId: newRequestId(), kind: 'bill', supplierId: info.suppliers[0]!.id, supplierName: '', number: 'INV-1', date: '2026-11-02', dueDate: '',
      totalSen: 1000, sstSen: 0, einvoiceUuid: '', note: '', receiptIds: [], poId: null, items: [],
      lines: [{ accountId: info.accounts.find((a) => a.systemKey === 'grni')!.id, amountSen: 1000, description: '' }],
    });
    await approveBill(deps, d.id, 1, { own: true });
  };
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.query(`insert into app.books_entitlements (shop_id) values ($1) on conflict do nothing`, [DEFAULT_SHOP]);
    await enableBooks(deps, '2026-11-01', 1);
    await owedBill();
  });

  it('goes from the drawer to the bill, with the cash already chosen', async () => {
    const user = userEvent.setup();
    await db.query(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen) values ('sh1', 'T1', '2026-11-01T01:00:00Z', 'staff-owner', 0)`);
    await db.query(`insert into cash_movements (id, device_id, shift_id, kind, sen, reason, staff_id, created_at)
      values ('m1', 'T1', 'sh1', 'cash_out', 700, 'flour', 'staff-owner', now())`);
    await updateBooks(deps);
    const first = renderBo(<DrawerCash />, deps);
    await user.click(await screen.findByRole('button', { name: 'Paid a supplier' }));
    expect(window.location.hash).toBe('#/books/pay');
    first.unmount();
    renderBo(<PaySuppliers />, deps);
    expect(await screen.findByText(/taken out of the drawer on/)).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Who did you pay?'), 'Tepung Sdn Bhd');
    await user.click(await screen.findByRole('button', { name: /Record RM\s*7\.00 paid/ }));
    expect(await screen.findByText('Payments recorded')).toBeInTheDocument();
    expect((await dueBills(deps)).aging.totalSen).toBe(300);
    expect((await drawerCash(deps)).items).toEqual([]);
    await updateBooks(deps);
    expect((await moneyOverview(deps)).pots!.unexplainedSen).toBe(0);
  });

  it('goes from the statement to the bill, and the payment is matched, from the chosen account', async () => {
    const user = userEvent.setup();
    await addBankAccount(deps, 'r1', 'Maybank', '', '');
    const second = (await addBankAccount(deps, 'r2', 'CIMB', '', '')).id;
    const today = (await moneyOverview(deps)).today;
    await importStatement(deps, second, [{ date: today, description: 'TRANSFER OUT', amount_sen: -1000, balance_sen: null } as never]);
    const first = renderBo(<BankCheckScreen />, deps);
    await user.selectOptions(await screen.findByLabelText(/Bank account|Account/), second);
    await user.click(await screen.findByRole('button', { name: 'Sort it out' }));
    await user.selectOptions(screen.getByLabelText('What was it?'), 'supplier');
    await user.click(screen.getByRole('button', { name: 'Choose the bill it paid' }));
    first.unmount();
    renderBo(<PaySuppliers />, deps);
    await user.selectOptions(await screen.findByLabelText('Who did you pay?'), 'Tepung Sdn Bhd');
    await user.click(await screen.findByRole('button', { name: /Record RM\s*10\.00 paid/ }));
    expect(await screen.findByText('Payments recorded')).toBeInTheDocument();
    expect((await listPayments(deps))[0]).toMatchObject({ bankName: 'CIMB' });
    expect(await bankCheck(deps, second, today)).toMatchObject({ bankOnlyCount: 0, bookOnlySen: 0 });
  });

  it('adds a receipt photo to an expense and shows it', async () => {
    const user = userEvent.setup();
    await addExpense(deps, { requestId: newRequestId(), date: (await moneyOverview(deps)).today, amountSen: 900, category: 'rent', paidFrom: 'own' });
    renderBo(<Expenses />, deps);
    await user.click(await screen.findByRole('button', { name: 'Add the receipt photo' }));
    // The picker shrinks real pictures on a canvas, which this environment does not have; a PDF goes through as it is.
    const pdf = new File(['%PDF-1.4 receipt'], 'receipt.pdf', { type: 'application/pdf' });
    Object.defineProperty(pdf, 'arrayBuffer', { value: async () => new TextEncoder().encode('%PDF-1.4 receipt').buffer });
    await user.upload(screen.getByLabelText('Photo of the receipt'), pdf);
    await user.click(await screen.findByRole('button', { name: 'Show the receipt' }));
    expect(await screen.findByRole('link', { name: 'Save the PDF' })).toBeInTheDocument();
  });

  it('lets a receipt photo that never arrived be added again', async () => {
    const user = userEvent.setup();
    const pdf = new File(['%PDF-1.4 receipt'], 'receipt.pdf', { type: 'application/pdf' });
    Object.defineProperty(pdf, 'arrayBuffer', { value: async () => new TextEncoder().encode('%PDF-1.4 receipt').buffer });
    await addExpense(deps, { requestId: newRequestId(), date: (await moneyOverview(deps)).today, amountSen: 900, category: 'rent', paidFrom: 'own' });
    renderBo(<Expenses />, deps);
    await user.click(await screen.findByRole('button', { name: 'Add the receipt photo' }));
    await user.upload(screen.getByLabelText('Photo of the receipt'), pdf);
    const show = await screen.findByRole('button', { name: 'Show the receipt' });
    await db.exec("set session_replication_role = replica; delete from ap_photo_data; update ap_photos set pending = true; set session_replication_role = origin;");
    await user.click(show);
    expect(await screen.findByRole('alert')).toHaveTextContent('has not finished arriving');
    await user.click(screen.getByRole('button', { name: 'Add the receipt photo' }));
    await user.upload(screen.getByLabelText('Photo of the receipt'), pdf);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    await user.click(await screen.findByRole('button', { name: 'Show the receipt' }));
    expect(await screen.findByRole('link', { name: 'Save the PDF' })).toBeInTheDocument();
  });
});
