import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Stock } from '../../../src/backoffice/ui/screens/Stock';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { addUser, sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('Stock screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Bread');
      insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold)
        values ('va', 'A-1', 'i1', 'c1', 'Apple', 450, 200, 2),
               ('vb', 'B-1', 'i1', 'c1', 'Banana', 450, 200, 2),
               ('vc', 'C-1', 'i1', 'c1', 'Cherry', 450, 200, 2);
      insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id) values
        ('m1', 'T1', 'va', 'supplier_in', 15, now(), 'x'),
        ('m2', 'T1', 'vb', 'supplier_in', 1, now(), 'x'),
        ('m3', 'T1', 'vc', 'sale', -2, now(), 'x');
      insert into preorders (id, device_id, customer_name, phone, pickup_at, status, lines, sale_id, version, created_at, updated_at, staff_id)
        values ('p1', 'T1', 'A', '0', now(), 'open', '[{"variant_id":"va","qty":4,"item_name":"L","variant_name":"A"}]', 's1', 1, now(), now(), 'x');
    `);
  });

  const row = (name: string) => screen.getByRole('row', { name: new RegExp(name) });
  const cells = (name: string) => within(row(name)).getAllByRole('cell').map((c) => c.textContent);

  async function openAdjust(user: ReturnType<typeof userEvent.setup>, name: string) {
    renderBo(<Stock />, deps);
    await screen.findByRole('table');
    await user.click(screen.getByRole('button', { name: `Adjust Loaf — ${name}` }));
    await screen.findByRole('form', { name: 'Adjust stock form' });
  }
  const adjustments = async () =>
    (await db.query<{ variant_id: string; qty: number; reason: string }>(
      `select variant_id, qty, reason from stock_movements where type = 'adjustment'`,
    )).rows;

  it('is registered as a route', () => {
    expect(ROUTES.find((r) => r.path === '/stock')?.label).toBe('Stock');
  });

  it('shows on hand, reserved and available for each variant', async () => {
    renderBo(<Stock />, deps);
    await screen.findByRole('table');
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(
      expect.arrayContaining(['On hand', 'Reserved', 'Available']),
    );
    expect(cells('Apple')).toEqual(expect.arrayContaining(['15', '4', '11']));
  });

  it('names each row "Item — Variant"', async () => {
    renderBo(<Stock />, deps);
    await screen.findByRole('table');
    expect(row('Apple')).toHaveTextContent('Loaf — Apple');
  });

  describe('tablets', () => {
    const WARNING = /changes waiting to sync/i;
    beforeEach(async () => {
      await addUser(db, 'device', 'T1');
      await addUser(db, 'device', 'T2');
      await db.query(`insert into device_status values ('T1', '2026-11-25T01:30:00Z', 3, 0, null)`);
    });

    it('shows each tablet with its pending count and last-synced time', async () => {
      renderBo(<Stock />, deps);
      await screen.findByRole('table');
      const list = screen.getByRole('list', { name: 'Tablets' });
      expect(within(list).getByText('T1').closest('li')).toHaveTextContent('Synced 30 min ago, 3 waiting');
      expect(within(list).getByText('T2').closest('li')).toHaveTextContent('Never reported');
    });

    it('warns before Count to when a tablet has pending actions, and not for Change by', async () => {
      const user = userEvent.setup();
      await openAdjust(user, 'Apple');
      expect(screen.queryByText(WARNING)).toBeNull();
      await user.click(screen.getByRole('radio', { name: 'Count to' }));
      const warn = screen.getByText(WARNING);
      expect(warn).toHaveTextContent('T1 (3)');
      await user.click(screen.getByRole('radio', { name: 'Change by' }));
      expect(screen.queryByText(WARNING)).toBeNull();
    });

    it('does not warn once every tablet has nothing waiting', async () => {
      await db.exec(`update device_status set pending_actions = 0`);
      const user = userEvent.setup();
      await openAdjust(user, 'Apple');
      await user.click(screen.getByRole('radio', { name: 'Count to' }));
      expect(screen.queryByText(WARNING)).toBeNull();
    });

    it('ignores revoked tablets', async () => {
      await db.exec(`update app_users set revoked_at = now() where device_id = 'T1'`);
      const user = userEvent.setup();
      await openAdjust(user, 'Apple');
      await user.click(screen.getByRole('radio', { name: 'Count to' }));
      expect(screen.queryByText(WARNING)).toBeNull();
    });
  });

  it('highlights the low row and not the others', async () => {
    renderBo(<Stock />, deps);
    await screen.findByRole('table');
    expect(row('Banana')).toHaveAttribute('data-low', 'true');
    expect(row('Apple')).toHaveAttribute('data-low', 'false');
  });

  it('warns on negative stock and lists it first', async () => {
    renderBo(<Stock />, deps);
    await screen.findByRole('table');
    expect(within(row('Cherry')).getByText('Negative stock')).toBeInTheDocument();
    expect(within(row('Apple')).queryByText('Negative stock')).toBeNull();
    const first = screen.getAllByRole('row')[1]!;
    expect(first).toHaveTextContent('Cherry');
  });

  it('counts to 12 from 15 and posts -3', async () => {
    const user = userEvent.setup();
    await openAdjust(user, 'Apple');
    await user.click(screen.getByRole('radio', { name: 'Count to' }));
    await user.type(screen.getByLabelText('Counted quantity'), '12');
    expect(screen.getByText('Change: -3')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Reason'), 'Evening count');
    await user.click(screen.getByRole('button', { name: 'Save adjustment' }));
    await waitFor(async () => expect(await adjustments()).toEqual([{ variant_id: 'va', qty: -3, reason: 'Evening count' }]));
    await waitFor(() => expect(cells('Apple')).toEqual(expect.arrayContaining(['12'])));
    expect(screen.queryByRole('form', { name: 'Adjust stock form' })).toBeNull();
  });

  it('adds a signed change', async () => {
    const user = userEvent.setup();
    await openAdjust(user, 'Banana');
    await user.type(screen.getByLabelText('Quantity change'), '+6');
    await user.type(screen.getByLabelText('Reason'), 'Found a tray');
    await user.click(screen.getByRole('button', { name: 'Save adjustment' }));
    await waitFor(async () => expect(await adjustments()).toEqual([{ variant_id: 'vb', qty: 6, reason: 'Found a tray' }]));
  });

  it('refuses when stock moved since the screen loaded, and does not write', async () => {
    const user = userEvent.setup();
    await openAdjust(user, 'Apple');
    await user.click(screen.getByRole('radio', { name: 'Count to' }));
    await user.type(screen.getByLabelText('Counted quantity'), '12');
    await user.type(screen.getByLabelText('Reason'), 'Count');
    await db.query(
      `insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id) values ('m9', 'T1', 'va', 'sale', -1, now(), 'x')`,
    );
    await user.click(screen.getByRole('button', { name: 'Save adjustment' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Stock changed since you counted; reload');
    expect(await adjustments()).toEqual([]);
  });

  it('needs a reason, a whole number and a real change', async () => {
    const user = userEvent.setup();
    await openAdjust(user, 'Apple');
    await user.type(screen.getByLabelText('Quantity change'), '2');
    await user.click(screen.getByRole('button', { name: 'Save adjustment' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter a reason');
    await user.type(screen.getByLabelText('Reason'), 'x');
    await user.clear(screen.getByLabelText('Quantity change'));
    await user.type(screen.getByLabelText('Quantity change'), '1.5');
    await user.click(screen.getByRole('button', { name: 'Save adjustment' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('whole number');
    await user.click(screen.getByRole('radio', { name: 'Count to' }));
    await user.type(screen.getByLabelText('Counted quantity'), '15');
    await user.click(screen.getByRole('button', { name: 'Save adjustment' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('nothing to adjust');
    expect(await adjustments()).toEqual([]);
  });

  it('saves a low-stock level', async () => {
    const user = userEvent.setup();
    await openAdjust(user, 'Apple');
    const level = screen.getByLabelText('Low-stock level');
    await user.clear(level);
    await user.type(level, '20');
    await user.click(screen.getByRole('button', { name: 'Save level' }));
    await waitFor(async () =>
      expect((await db.query(`select low_stock_threshold from variants where id = 'va'`)).rows).toEqual([{ low_stock_threshold: 20 }]),
    );
    await waitFor(() => expect(row('Apple')).toHaveAttribute('data-low', 'true'));
  });

  it('rejects a bad low-stock level', async () => {
    const user = userEvent.setup();
    await openAdjust(user, 'Apple');
    const level = screen.getByLabelText('Low-stock level');
    await user.clear(level);
    await user.type(level, '-1');
    await user.click(screen.getByRole('button', { name: 'Save level' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('whole number');
    expect((await db.query(`select low_stock_threshold from variants where id = 'va'`)).rows).toEqual([{ low_stock_threshold: 2 }]);
  });

  it('lists the variant recent movements', async () => {
    const user = userEvent.setup();
    await openAdjust(user, 'Apple');
    const list = await screen.findByRole('list', { name: 'Recent movements' });
    expect(within(list).getByText(/supplier_in/)).toBeInTheDocument();
  });
});
