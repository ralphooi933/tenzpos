import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Einvoice } from '../../../src/backoffice/ui/screens/Einvoice';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';
import { resetFixtureSeq, seedSale } from '../reportFixtures';

const zip = vi.hoisted(() => ({ broken: false }));
vi.mock('../../../src/backoffice/services/zip', async (original) => {
  const real = await original<typeof import('../../../src/backoffice/services/zip')>();
  return {
    ...real,
    zipFiles: (files: Parameters<typeof real.zipFiles>[0]) => {
      if (zip.broken) throw new Error('could not build the zip');
      return real.zipFiles(files);
    },
  };
});

afterEach(() => {
  cleanup();
  zip.broken = false;
});

describe('E-invoice screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps; // the clock is 25 November 2026
    resetFixtureSeq();
    await seedSale(db, { id: 's1', at: '2026-10-24T04:00:00Z', lines: [{ netSen: 1200 }] });
    await seedSale(db, { id: 's2', at: '2026-10-23T04:00:00Z', lines: [{ netSen: 500 }] });
  });

  it('is a route behind the einvoice permission that a lapsed shop can still open', () => {
    const route = ROUTES.find((r) => r.path === '/einvoice')!;
    expect(route).toMatchObject({ permission: 'einvoice' });
    expect(route.writes).toBeFalsy();
    expect(JSON.stringify(NAV)).toContain('/einvoice');
  });

  it('asks for the business details, takes a buyer, exports, and warns before exporting again', async () => {
    const downloads: Array<{ name: string; blob: Blob }> = [];
    const user = userEvent.setup();
    const { container } = renderBo(<Einvoice download={(name, blob) => { downloads.push({ name, blob }); }} />, deps);
    expect(screen.getByLabelText('Month')).toHaveValue('2026-10');
    expect(await screen.findByText(/Missing: business name/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export files' })).toBeDisabled();
    expect(container.textContent!.toLowerCase()).not.toContain('compliant');

    await user.click(screen.getByRole('button', { name: 'Fill in' }));
    const form = within(await screen.findByRole('form', { name: 'Business details' }));
    for (const [label, value] of [
      ['Registered business name', 'Roti Sdn Bhd'], ['TIN', 'C1111111111'], ['Registration number', '202001000001'],
      ['MSIC code (5 digits)', '107'], ['Business activity', 'Bakery'], ['Phone', '+6055550000'], ['Address', '1 Jalan Satu'],
      ['City', 'Ipoh'], ['Postcode', '30000'],
    ] as const) await user.type(form.getByLabelText(label), value);
    await user.selectOptions(form.getByLabelText('State'), '08');
    await user.click(form.getByRole('button', { name: 'Save business details' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('MSIC');
    await user.type(form.getByLabelText('MSIC code (5 digits)'), '11');
    await user.click(form.getByRole('button', { name: 'Save business details' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Saved');

    await user.click(screen.getByRole('tab', { name: 'Buyer details' }));
    await user.type(screen.getByLabelText('Find a receipt'), 'T1-000001');
    await user.click(await screen.findByRole('button', { name: 'Buyer of T1-000001' }));
    const buyer = within(await screen.findByRole('form', { name: 'Buyer of T1-000001' }));
    await user.type(buyer.getByLabelText('Buyer name'), 'Encik Ali');
    await user.selectOptions(buyer.getByLabelText('ID type'), 'NRIC');
    await user.type(buyer.getByLabelText('ID number'), '881122334455');
    await user.click(buyer.getByRole('button', { name: 'Save buyer' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Saved the buyer');

    // Incomplete: the export names the sale and offers to fix it.
    await user.click(screen.getByRole('tab', { name: 'Export' }));
    expect(await screen.findByText(/phone missing; address missing/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Fix buyer details' }));
    const again = within(await screen.findByRole('form', { name: 'Buyer of T1-000001' }));
    expect(again.getByLabelText('Buyer name')).toHaveValue('Encik Ali');
    await user.type(again.getByLabelText('Phone'), '0123456789');
    await user.type(again.getByLabelText('Address'), '9 Jalan Dua');
    await user.type(again.getByLabelText('City'), 'Ipoh');
    await user.selectOptions(again.getByLabelText('State'), '08');
    await user.click(again.getByRole('button', { name: 'Save buyer' }));
    await screen.findByRole('status');

    await user.click(screen.getByRole('tab', { name: 'Export' }));
    const table = await screen.findByRole('table');
    expect(within(table).getByText('CONS-202610-MAIN')).toBeInTheDocument();
    expect(within(table).getByText('Encik Ali')).toBeInTheDocument();
    expect(screen.getByText(/Net total RM 17.00/)).toHaveTextContent('The sales report shows RM 17.00');
    await user.click(screen.getByRole('button', { name: 'Export files' }));
    expect(await screen.findByText(/Exported 2 documents to einvoice_2026-10\.zip/)).toBeInTheDocument();
    expect(downloads).toHaveLength(1);
    expect(await screen.findByText('Earlier exports')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Export files' }));
    expect(screen.getByText(/2 receipts here were exported before/)).toHaveTextContent('Nothing has changed since');
    expect(downloads).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Export again' }));
    await screen.findByText(/Exported 2 documents/);
    expect(downloads).toHaveLength(2);

    await user.click(screen.getByRole('tab', { name: 'Buyer details' }));
    await user.click(await screen.findByRole('button', { name: 'Buyer of T1-000001' }));
    expect(await screen.findByText(/has been exported, so its buyer details can no longer change/)).toBeInTheDocument();
  });

  const saveDetails = () => deps.gw.rpc('bo_einvoice_settings_save', { p: {
    supplier_name: 'Roti Sdn Bhd', tin: 'C1111111111', reg_type: 'BRN', reg_no: '202001000001', sst_no: '', ttx_no: '',
    msic_code: '10711', business_activity: 'Bakery', tax_type: '02', address1: '1 Jalan Satu', address2: '', city: 'Ipoh',
    postcode: '30000', state_code: '08', email: '', phone: '+6055550000',
  } });
  const exports = async () => (await db.query(`select 1 from einvoice_exports`)).rows.length;

  it('records nothing when the files cannot be built', async () => {
    await saveDetails();
    const user = userEvent.setup();
    renderBo(<Einvoice download={() => {}} />, deps);
    zip.broken = true;
    await user.click(await screen.findByRole('button', { name: 'Export files' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not build the zip');
    expect(await exports()).toBe(0);
  });

  it('a failed download can be tried again without exporting twice', async () => {
    await saveDetails();
    const user = userEvent.setup();
    const names: string[] = [];
    let fail = true;
    renderBo(<Einvoice download={(name) => {
      if (fail) throw new Error('download blocked');
      names.push(name);
    }} />, deps);
    await user.click(await screen.findByRole('button', { name: 'Export files' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('download blocked');
    expect(await exports()).toBe(1);
    fail = false;
    await user.click(await screen.findByRole('button', { name: 'Download the files again' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Exported');
    expect(names).toEqual(['einvoice_2026-10.zip']);
    expect(await exports()).toBe(1);
  });
});
