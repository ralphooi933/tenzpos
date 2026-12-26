import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BillPhotos } from '../../../src/backoffice/ui/books/BillPhotos';
import { Bills } from '../../../src/backoffice/ui/books/Bills';
import { PaySuppliers } from '../../../src/backoffice/ui/books/PaySuppliers';
import { SupplierStatements } from '../../../src/backoffice/ui/books/SupplierStatements';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { apInfo, dueBills, listPhotos, newRequestId, saveDraft } from '../../../src/backoffice/services/ap';
import { enableBooks } from '../../../src/backoffice/services/books';
import { saveSupplier } from '../../../src/backoffice/services/purchasing';
import { DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('Supplier bill screens', () => {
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

  it('are behind their permissions', () => {
    for (const [path, permission] of [['/books/bills', 'bookkeeping'], ['/books/pay', 'bookkeeping'], ['/books/statements', 'bookkeeping'], ['/purchasing/bills', 'purchasing']]) {
      expect(ROUTES.find((r) => r.path === path)).toMatchObject({ permission });
    }
  });

  it('enters a bill, approves it after the owner confirms, pays it and shows the statement', async () => {
    const user = userEvent.setup();
    const first = renderBo(<Bills />, deps);
    await user.click(await screen.findByRole('button', { name: '+ Add a bill' }));
    await user.selectOptions(screen.getByLabelText('Supplier'), 'Tepung Sdn Bhd');
    await user.type(screen.getByLabelText('Invoice number'), 'INV-7');
    await user.type(screen.getByLabelText('Total, with SST'), '125.50');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose what it was for.');
    await user.selectOptions(screen.getByLabelText('For what'), 'Goods already received in the app');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const approve = await screen.findByRole('button', { name: 'Approve this bill' });
    expect(approve).toBeDisabled();
    await user.click(screen.getByLabelText('I entered this myself and have checked it against the paper'));
    await user.click(approve);
    expect(await screen.findByText(/entered and approved by the same person/)).toBeInTheDocument();
    expect(first.container.textContent).not.toMatch(/debit|compliant/i);
    first.unmount();

    const second = renderBo(<PaySuppliers />, deps);
    await user.selectOptions(await screen.findByLabelText('Who did you pay?'), 'Tepung Sdn Bhd');
    await user.click(screen.getByRole('button', { name: /Record RM\s*125\.50 paid/ }));
    expect(await screen.findByText('Payments recorded')).toBeInTheDocument();
    expect((await dueBills(deps)).aging.totalSen).toBe(0);
    second.unmount();

    renderBo(<SupplierStatements />, deps);
    await user.selectOptions(await screen.findByLabelText('Supplier'), 'Tepung Sdn Bhd');
    const tick = await screen.findByLabelText('On their statement: Bill INV-7');
    await user.click(tick);
    expect(await screen.findByLabelText('On their statement: Bill INV-7')).toBeChecked();
    expect((await apInfo(deps)).suppliers[0]!.owedSen).toBe(0);
  });

  it('keeps a readable photo at once, and an unclear one only when asked, which the approver accepts with a reason', async () => {
    const user = userEvent.setup();
    const d = await saveDraft(deps, {
      requestId: newRequestId(), kind: 'bill', supplierId: null, supplierName: 'Kedai Telur', number: '1', date: '2026-02-01', dueDate: '',
      totalSen: 100, sstSen: 0, einvoiceUuid: '', note: '', lines: [], receiptIds: [], poId: null, items: [],
    });
    const data = btoa(String.fromCharCode(0xff, 0xd8, 0xff, 1, 2, 3));
    let quality: 'good' | 'unclear' = 'unclear';
    renderBo(<BillPhotos billId={d.id} draft canAccept prepare={async () => ({ mime: 'image/jpeg', data, quality, problem: quality === 'good' ? '' : 'Too dark.' })} />, deps);
    const file = new File(['x'], 'bill.jpg', { type: 'image/jpeg' });
    await user.upload(await screen.findByLabelText('Add a page (photo or PDF)'), file);
    expect(await screen.findByText('Retake: Too dark.')).toBeInTheDocument();
    expect((await listPhotos(deps, d.id)).rows).toEqual([]);
    await user.click(screen.getByRole('button', { name: /Keep it anyway/ }));
    await user.type(await screen.findByLabelText('Why accept page 1?'), 'Faded paper');
    await user.click(screen.getByRole('button', { name: 'Accept page 1' }));
    expect(await screen.findByText(/accepted by .*Faded paper/)).toBeInTheDocument();
    quality = 'good';
    await user.upload(screen.getByLabelText('Add a page (photo or PDF)'), file);
    expect(await screen.findByText('Good')).toBeInTheDocument();
    expect((await listPhotos(deps, d.id)).rows).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Show page 2' }));
    expect(await screen.findByAltText('Page 2 of the bill')).toHaveAttribute('src', `data:image/jpeg;base64,${data}`);
  });
});
