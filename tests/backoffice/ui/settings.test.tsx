import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Settings } from '../../../src/backoffice/ui/screens/Settings';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import { ShopProvider } from '../../../src/backoffice/ui/ShopContext';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('Settings screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.query(
      `update settings set business_name = 'Roti Kita', payment_methods = array['cash','duitnow'], footer_message = 'Thank you!'`,
    );
  });

  const preview = () => (screen.getByLabelText('Receipt preview') as HTMLElement).textContent ?? '';
  const settingsRow = async () => (await db.query<Record<string, unknown>>('select * from settings')).rows[0]!;

  it('saves the order types and the service charge, and refuses no order type', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    const form = await screen.findByRole('form', { name: 'Order types form' });
    const types = await within(form).findByRole('group', { name: 'Order types' });
    expect(within(types).getByRole('checkbox', { name: 'Takeaway' })).toBeChecked();
    expect(within(types).getByRole('checkbox', { name: 'Dine in' })).not.toBeChecked();
    expect(within(form).getByLabelText('Service charge (%)')).toHaveValue('0');

    await user.click(within(types).getByRole('checkbox', { name: 'Takeaway' }));
    await user.click(within(form).getByRole('button', { name: 'Save order types' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('at least one order type');

    await user.click(within(types).getByRole('checkbox', { name: 'Takeaway' }));
    await user.click(within(types).getByRole('checkbox', { name: 'Dine in' }));
    await user.clear(within(form).getByLabelText('Service charge (%)'));
    await user.type(within(form).getByLabelText('Service charge (%)'), '10');
    await user.click(within(form).getByRole('checkbox', { name: 'Charge SST on the service charge' }));
    await user.click(within(form).getByRole('button', { name: 'Save order types' }));
    await within(form).findByText('Order types saved');
    expect(await settingsRow()).toMatchObject({
      order_types: ['takeaway', 'dine_in'],
      service_charge_bp: 1000,
      service_charge_order_types: ['dine_in'],
      sst_on_service_charge: true,
      business_name: 'Roti Kita',
    });
  });

  it('is registered as a route', () => {
    expect(ROUTES.find((r) => r.path === '/settings')?.label).toBe('Settings');
  });

  it('starts the receipt header from the shop name when none is saved yet', async () => {
    await db.query(`update settings set business_name = ''`);
    renderBo(
      <ShopProvider
        value={{ shopId: 's', shopName: 'Kopi Corner', whoami: null, billingOn: false, readOnly: false, refresh: async () => undefined, switchShop: async () => undefined }}
      >
        <Settings />
      </ShopProvider>,
      deps,
    );
    expect(await screen.findByLabelText('Business name')).toHaveValue('Kopi Corner');
    expect(preview()).toContain('Kopi Corner');
  });

  it('keeps a saved business name over the shop name', async () => {
    renderBo(
      <ShopProvider
        value={{ shopId: 's', shopName: 'Kopi Corner', whoami: null, billingOn: false, readOnly: false, refresh: async () => undefined, switchShop: async () => undefined }}
      >
        <Settings />
      </ShopProvider>,
      deps,
    );
    expect(await screen.findByLabelText('Business name')).toHaveValue('Roti Kita');
  });

  it('has the five sections and the printer note', async () => {
    renderBo(<Settings />, deps);
    await screen.findByLabelText('Business name');
    for (const name of ['Business and receipt', 'SST', 'Receipt extras', 'Report email and send time']) {
      expect(screen.getByRole('heading', { name })).toBeInTheDocument();
    }
    expect(screen.getByText(/printer address is set on the tablet/i)).toBeInTheDocument();
  });

  it('loads the stored values and shows the live preview', async () => {
    renderBo(<Settings />, deps);
    expect(await screen.findByLabelText('Business name')).toHaveValue('Roti Kita');
    expect(preview()).toContain('Roti Kita');
    expect(preview()).toContain('Thank you!');
  });

  it('changes the preview as the owner types a business name', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    const name = await screen.findByLabelText('Business name');
    await user.clear(name);
    await user.type(name, 'Kedai Roti Abu');
    expect(preview()).toContain('Kedai Roti Abu');
    expect(preview()).not.toContain('Roti Kita');
  });

  it('re-wraps the preview when the width changes to 48', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    await screen.findByLabelText('Business name');
    const longest = () => Math.max(...preview().split('\n').map((l) => l.length));
    expect(longest()).toBe(32);
    await user.selectOptions(screen.getByLabelText('Receipt width'), '48');
    expect(longest()).toBe(48);
  });

  it('shows the accountant note and the SST number in the preview only when SST is on', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    await screen.findByLabelText('Business name');
    expect(screen.queryByText(/accountant/i)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('SST number'), 'W10-1234');
    expect(preview()).not.toContain('W10-1234');
    await user.click(screen.getByLabelText('Charge SST'));
    expect(screen.getByText(/accountant/i)).toBeInTheDocument();
    expect(preview()).toContain('SST No: W10-1234');
  });

  it('warns about SST on without a number, but still saves', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    await screen.findByLabelText('Business name');
    await user.click(screen.getByLabelText('Charge SST'));
    expect(screen.getByText(/no SST number/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save business settings' }));
    await screen.findByText('Saved');
    expect((await settingsRow()).sst_enabled).toBe(true);
  });

  it('saves the settings row, converting the percent to basis points, and logs a change for the tablet', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    const name = await screen.findByLabelText('Business name');
    await user.clear(name);
    await user.type(name, 'Kedai Roti Abu');
    await user.type(screen.getByLabelText('SSM number'), '202001012345');
    await user.selectOptions(screen.getByLabelText('Receipt width'), '48');
    await user.click(screen.getByLabelText('Charge SST'));
    const rate = screen.getByLabelText('SST rate (%)');
    await user.clear(rate);
    await user.type(rate, '8');
    await user.type(screen.getByLabelText('SST number'), 'W10-1234');
    await user.click(screen.getByRole('button', { name: 'Save business settings' }));
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(await settingsRow()).toMatchObject({
      business_name: 'Kedai Roti Abu',
      ssm_no: '202001012345',
      receipt_width: 48,
      sst_enabled: true,
      sst_rate_bp: 800,
      sst_no: 'W10-1234',
    });
    const log = await db.query(`select op from change_log where table_name = 'settings' order by seq desc limit 1`);
    expect(log.rows).toEqual([{ op: 'upsert' }]);
  });

  it('refuses an SST rate that is not a percentage, without saving', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    await screen.findByLabelText('Business name');
    await user.click(screen.getByLabelText('Charge SST'));
    const rate = screen.getByLabelText('SST rate (%)');
    await user.clear(rate);
    await user.type(rate, 'abc');
    expect(screen.getByRole('alert')).toHaveTextContent(/rate/i);
    await user.click(screen.getByRole('button', { name: 'Save business settings' }));
    expect((await settingsRow()).sst_enabled).toBe(false);
    await user.clear(rate);
    await user.type(rate, '101');
    expect(screen.getByRole('alert')).toHaveTextContent(/rate/i);
  });

  it('accepts a zero SST rate', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    await screen.findByLabelText('Business name');
    await user.click(screen.getByLabelText('Charge SST'));
    const rate = screen.getByLabelText('SST rate (%)');
    await user.clear(rate);
    await user.type(rate, '0');
    await user.click(screen.getByRole('button', { name: 'Save business settings' }));
    await screen.findByText('Saved');
    expect((await settingsRow()).sst_rate_bp).toBe(0);
  });

  it('saves the name-alt switch and the footer QR, and draws the QR in the preview', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    await screen.findByLabelText('Business name');
    await user.click(screen.getByLabelText(/Show the second-language name/));
    await user.type(screen.getByLabelText(/Footer QR code/), 'https://example.com/r');
    expect(screen.getByRole('img', { name: 'QR code preview' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save business settings' }));
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(await settingsRow()).toMatchObject({ show_name_alt: true, receipt_qr_text: 'https://example.com/r' });
  });

  it('requires a business name', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    const name = await screen.findByLabelText('Business name');
    await user.clear(name);
    await user.click(screen.getByRole('button', { name: 'Save business settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/business name/i);
    expect((await settingsRow()).business_name).toBe('Roti Kita');
  });

  it('warns when the footer is longer than two lines', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    await screen.findByLabelText('Business name');
    await user.type(screen.getByLabelText('Footer message'), 'x'.repeat(70));
    expect(screen.getByText(/footer message is longer than 2 lines/i)).toBeInTheDocument();
  });

  it('saves the report emails and send time, and creates the row on first load', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    const emails = await screen.findByLabelText('Report emails');
    expect(screen.getByLabelText('Send time (Malaysia time)')).toHaveValue('21:30');
    await user.type(emails, ' Owner@Shop.example.com , wife@shop.example.com ');
    const time = screen.getByLabelText('Send time (Malaysia time)');
    await user.clear(time);
    await user.type(time, '20:45');
    await user.click(screen.getByRole('button', { name: 'Save report settings' }));
    expect(await screen.findByText('Report settings saved')).toBeInTheDocument();
    const r = await db.query(`select emails, send_time from report_settings`);
    expect(r.rows).toEqual([{ emails: ['owner@shop.example.com', 'wife@shop.example.com'], send_time: '20:45' }]);
  });

  it('shows a bad email or time inline and saves nothing', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    const emails = await screen.findByLabelText('Report emails');
    await user.type(emails, 'not-an-email');
    await user.click(screen.getByRole('button', { name: 'Save report settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/not a valid email/i);
    await user.clear(emails);
    const time = screen.getByLabelText('Send time (Malaysia time)');
    await user.clear(time);
    await user.type(time, '9:5');
    await user.click(screen.getByRole('button', { name: 'Save report settings' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/HH:MM/));
    expect((await db.query<{ emails: string[] }>('select emails from report_settings')).rows).toEqual([{ emails: [] }]);
  });

  it('shows a saved email list back as one comma-separated line', async () => {
    await db.query(
      `insert into report_settings (id, emails, send_time) values ('report', array['a@example.com','b@example.com'], '07:00')`,
    );
    renderBo(<Settings />, deps);
    expect(await screen.findByLabelText('Report emails')).toHaveValue('a@example.com, b@example.com');
    expect(screen.getByLabelText('Send time (Malaysia time)')).toHaveValue('07:00');
  });
});

describe('Settings screen: operating days', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.query(`update settings set business_name = 'Roti Kita'`);
  });

  const storedDays = async () =>
    (await db.query<{ closed_weekdays: number[]; holidays: string[] }>(
      `select closed_weekdays, holidays::text[] as holidays from settings`,
    )).rows[0]!;

  it('lists the seven weekdays Monday first, all open by default, and stores the unticked ones as closed', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    const group = await screen.findByRole('group', { name: 'Operating days' });
    const names = within(group).getAllByRole('checkbox').map((c) => c.closest('label')!.textContent);
    expect(names).toEqual(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']);
    expect(within(group).getAllByRole('checkbox').every((c) => (c as HTMLInputElement).checked)).toBe(true);
    await user.click(within(group).getByLabelText('Sunday'));
    await user.click(within(group).getByLabelText('Saturday'));
    await user.click(screen.getByRole('button', { name: 'Save operating days' }));
    expect(await screen.findByText('Operating days saved')).toBeInTheDocument();
    expect((await storedDays()).closed_weekdays).toEqual([0, 6]);
  });

  it('adds a holiday, removes it, and saves the list', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    await user.type(await screen.findByLabelText('Closed date'), '2026-12-25');
    await user.click(screen.getByRole('button', { name: 'Add closed date' }));
    expect(screen.getByRole('list', { name: 'Closed dates' }).textContent).toContain('25/12/2026');
    await user.type(screen.getByLabelText('Closed date'), '2027-01-01');
    await user.click(screen.getByRole('button', { name: 'Add closed date' }));
    await user.click(screen.getByRole('button', { name: 'Remove 25/12/2026' }));
    expect(screen.getByRole('list', { name: 'Closed dates' }).textContent).not.toContain('25/12/2026');
    await user.click(screen.getByRole('button', { name: 'Save operating days' }));
    await screen.findByText('Operating days saved');
    expect((await storedDays()).holidays).toEqual(['2027-01-01']);
  });

  it('refuses a holiday with no date chosen and saves nothing', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    await screen.findByLabelText('Closed date');
    await user.click(screen.getByRole('button', { name: 'Add closed date' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Choose the closed date/);
    expect((await storedDays()).holidays).toEqual([]);
  });

  it('shows the operating days already saved', async () => {
    await db.query(`update settings set closed_weekdays = array[1]::smallint[], holidays = array['2026-12-25']::date[]`);
    renderBo(<Settings />, deps);
    const group = await screen.findByRole('group', { name: 'Operating days' });
    expect((within(group).getByLabelText('Monday') as HTMLInputElement).checked).toBe(false);
    expect((within(group).getByLabelText('Sunday') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole('list', { name: 'Closed dates' }).textContent).toContain('25/12/2026');
  });
});
