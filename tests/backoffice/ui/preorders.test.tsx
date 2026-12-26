import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Preorders } from '../../../src/backoffice/ui/screens/Preorders';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { cancelPreorder, createPreorder, updatePreorder } from '../../../src/backoffice/services/preorders';
import { mytInstant } from '../../../src/domain';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('Pre-orders screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  let staffId: string;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    const boot = await bootOwner(db);
    deps = boot.deps;
    staffId = boot.staffId;
    await db.exec(`
      insert into categories (id, name) values ('c1', 'Bread');
      insert into items (id, name, category_id) values ('i1', 'Loaf', 'c1');
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen)
        values ('v1', 'L-1', 'i1', 'c1', 'Plain', 1000, 400);
    `);
  });

  const seed = (customer: string, date: string, time: string) =>
    createPreorder(deps, {
      staffId,
      customerName: customer,
      phone: '0123',
      pickupAt: mytInstant(date, time)!,
      notes: '',
      lines: [{ variantId: 'v1', qty: 1 }],
      paymentMethod: 'card',
    });
  const row = (name: string) => screen.getByRole('row', { name: new RegExp(name) });

  it('is registered as a route', () => {
    expect(ROUTES.find((r) => r.path === '/preorders')?.label).toBe('Pre-orders');
  });

  it('lists today, upcoming and past orders under their tabs', async () => {
    await seed('Todd', '2026-11-25', '18:00');
    await seed('Uma', '2026-11-27', '09:00');
    await seed('Pat', '2026-11-20', '09:00');
    const user = userEvent.setup();
    renderBo(<Preorders />, deps);
    await screen.findByRole('row', { name: /Todd/ });
    expect(screen.queryByRole('row', { name: /Uma/ })).toBeNull();
    await user.click(screen.getByRole('tab', { name: 'Upcoming' }));
    await screen.findByRole('row', { name: /Uma/ });
    expect(screen.queryByRole('row', { name: /Todd/ })).toBeNull();
    await user.click(screen.getByRole('tab', { name: 'Past' }));
    await screen.findByRole('row', { name: /Pat/ });
  });

  it('prices a promotion and shows the total before saving, then shows the receipt number', async () => {
    await db.exec(`
      insert into campaigns (id, name, starts_at, ends_at, active)
        values ('cmp1', '10% off', '2026-11-01T00:00:00Z', '2026-12-31T00:00:00Z', true);
      insert into promotions (id, campaign_id, name, discount_type, rule, scope)
        values ('pr1', 'cmp1', '10% off', 'item_discount', '{"type":"percent_off","bp":1000}', '{"kind":"items","variantIds":["v1"],"categoryIds":[]}')`);
    const user = userEvent.setup();
    renderBo(<Preorders />, deps);
    await screen.findByRole('table');
    await user.click(screen.getByRole('button', { name: 'New pre-order' }));
    const form = await screen.findByRole('form', { name: 'New pre-order form' });
    await waitFor(() => expect(within(form).getByRole('option', { name: /Loaf Plain/ })).toBeTruthy());
    await user.type(within(form).getByLabelText('Customer'), 'Aisyah');
    await user.type(within(form).getByLabelText('Phone'), '0123');
    await user.selectOptions(within(form).getByLabelText('Item'), 'v1');
    await user.clear(within(form).getByLabelText('Quantity'));
    await user.type(within(form).getByLabelText('Quantity'), '2');
    await user.click(within(form).getByRole('button', { name: 'Add item' }));
    await waitFor(() => expect(form.textContent).toContain('Total RM 18.00'));
    expect(form.textContent).toContain('Promotion discount -RM 2.00');
    await user.click(within(form).getByRole('button', { name: 'Save pre-order' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('BO-000001'));
    expect((await db.query(`select total_sen from sales where source = 'preorder'`)).rows).toEqual([{ total_sen: 1800 }]);
  });

  it('a stale edit says it changed elsewhere and reloads with the new values', async () => {
    const r = await seed('Todd', '2026-11-25', '18:00');
    const user = userEvent.setup();
    renderBo(<Preorders />, deps);
    await screen.findByRole('row', { name: /Todd/ });
    await user.click(screen.getByRole('button', { name: 'Edit Todd' }));
    const form = await screen.findByRole('form', { name: 'Edit pre-order form' });
    // Someone else (a tablet, or another browser) edits the order after this screen loaded it.
    expect(await updatePreorder(deps, r.preorderId, 1, { notes: 'Gluten free' })).toEqual({ status: 'ok' });
    await user.type(within(form).getByLabelText('Notes'), 'Extra icing');
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Changed elsewhere, reloaded'));
    await waitFor(() => expect(row('Todd').textContent).toContain('Gluten free'));
    expect((await db.query(`select notes from preorders where id = $1`, [r.preorderId])).rows).toEqual([{ notes: 'Gluten free' }]);
  });

  it('cancel asks for a reason and the refund method, then refunds', async () => {
    const r = await seed('Todd', '2026-11-25', '18:00');
    const user = userEvent.setup();
    renderBo(<Preorders />, deps);
    await screen.findByRole('row', { name: /Todd/ });
    await user.click(screen.getByRole('button', { name: 'Cancel Todd' }));
    const form = await screen.findByRole('form', { name: 'Cancel pre-order form' });
    const method = within(form).getByLabelText('Refund method') as HTMLSelectElement;
    await waitFor(() => expect(method.value).toBe('card'));
    expect([...method.options].map((o) => o.text)).toEqual(['Cash', 'Card']);
    await user.click(within(form).getByRole('button', { name: 'Cancel order and refund' }));
    expect((await screen.findByRole('alert')).textContent).toContain('reason');
    await user.type(within(form).getByLabelText('Reason'), 'No show');
    await user.click(within(form).getByRole('button', { name: 'Cancel order and refund' }));
    await waitFor(() => expect(row('Todd').textContent).toContain('cancelled'));
    expect((await db.query(`select status from preorders where id = $1`, [r.preorderId])).rows).toEqual([{ status: 'cancelled' }]);
    expect((await db.query(`select method, total_sen from refunds`)).rows).toEqual([{ method: 'card', total_sen: 1000 }]);
  });

  it('marks an order ready from its row', async () => {
    const r = await seed('Todd', '2026-11-25', '18:00');
    const user = userEvent.setup();
    renderBo(<Preorders />, deps);
    await screen.findByRole('row', { name: /Todd/ });
    await user.click(screen.getByRole('button', { name: 'Mark ready Todd' }));
    await waitFor(() => expect(row('Todd').textContent).toContain('ready'));
    expect((await db.query(`select status, version from preorders where id = $1`, [r.preorderId])).rows).toEqual([
      { status: 'ready', version: 2 },
    ]);
  });

  it('shows a refused tablet change on the pre-order row', async () => {
    const r = await seed('Todd', '2026-11-25', '18:00');
    await seed('Uma', '2026-11-25', '19:00');
    await db.query(`insert into owner_flags (kind, device_id, record_id, detail) values ('preorder_conflict', 'T1', $1, '{}')`, [r.preorderId]);
    renderBo(<Preorders />, deps);
    await screen.findByRole('row', { name: /Todd/ });
    await waitFor(() => expect(row('Todd').textContent).toContain('A tablet change was refused'));
    expect(row('Uma').textContent).not.toContain('A tablet change was refused');
  });

  // An unpaid order as the counter would push it: no sale, the priced lines kept, the amount due.
  const seedUnpaid = async (customer: string, date: string, time: string, dueSen: number) => {
    const id = `UNPAID-${customer}`;
    await db.query(
      `insert into preorders (id, device_id, customer_name, phone, pickup_at, notes, status, lines, sale_id, version,
                              created_at, updated_at, staff_id, frozen_lines, due_sen)
       values ($1, 'T1', $2, '0123', $3, '', 'open', $4::jsonb, null, 1, now(), now(), $5, $6::jsonb, $7)`,
      [
        id,
        customer,
        mytInstant(date, time),
        JSON.stringify([{ variant_id: 'v1', qty: 1, item_name: 'Loaf', variant_name: 'Plain', unit_cost_sen: 400 }]),
        staffId,
        JSON.stringify([{ line_id: 'L1', variant_id: 'v1', qty: 1, unit_price_sen: dueSen, promotion_id: null, promotion_discount_sen: 0 }]),
        dueSen,
      ],
    );
    return id;
  };

  it('badges each order Paid or Not paid with the amount due', async () => {
    await seed('Todd', '2026-11-25', '18:00');
    await seedUnpaid('Uma', '2026-11-25', '19:00', 1200);
    renderBo(<Preorders />, deps);
    await screen.findByRole('row', { name: /Todd/ });
    expect(row('Todd').textContent).toContain('Paid');
    expect(row('Todd').textContent).not.toContain('Not paid');
    expect(row('Uma').textContent).toContain('Not paid RM 12.00');
  });

  it('marks an open order past its pickup day in red for follow-up, paid or not', async () => {
    await seedUnpaid('Pat', '2026-11-20', '09:00', 1200);
    await seed('Quinn', '2026-11-21', '09:00');
    const user = userEvent.setup();
    renderBo(<Preorders />, deps);
    await screen.findByRole('table');
    await user.click(screen.getByRole('tab', { name: 'Past' }));
    await screen.findByRole('row', { name: /Pat/ });
    const flags = screen.getAllByText('Not collected — follow up with customer');
    expect(flags).toHaveLength(2);
    for (const f of flags) expect(f.className).toMatch(/text-danger/);
    expect(row('Pat').textContent).toContain('0123');
  });

  it('the Cancelled tab shows who cancelled, when and why', async () => {
    // An unpaid cancel is the logged kind: the server records who, when and why on the order.
    const id = await seedUnpaid('Vic', '2026-11-26', '10:00', 1200);
    expect(await cancelPreorder(deps, { id, baseVersion: 1, staffId, reason: 'No show' })).toEqual({ status: 'ok' });
    await seed('Wren', '2026-11-26', '11:00');
    const user = userEvent.setup();
    renderBo(<Preorders />, deps);
    await screen.findByRole('table');
    await user.click(screen.getByRole('tab', { name: 'Cancelled' }));
    await screen.findByRole('row', { name: /Vic/ });
    expect(screen.queryByRole('row', { name: /Wren/ })).toBeNull();
    // The cancel time is the database clock, so only its shape is checked.
    expect(row('Vic').textContent).toMatch(/Cancelled by Owner on \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}: No show/);
  });

  it('cancelling an unpaid order asks only for a reason and refunds nothing', async () => {
    const id = await seedUnpaid('Ned', '2026-11-28', '10:00', 1200);
    const user = userEvent.setup();
    renderBo(<Preorders />, deps);
    await screen.findByRole('table');
    await user.click(screen.getByRole('tab', { name: 'Upcoming' }));
    await screen.findByRole('row', { name: /Ned/ });
    await user.click(screen.getByRole('button', { name: 'Cancel Ned' }));
    const form = await screen.findByRole('form', { name: 'Cancel pre-order form' });
    expect(within(form).queryByLabelText('Refund method')).toBeNull();
    await user.type(within(form).getByLabelText('Reason'), 'Changed mind');
    await user.click(within(form).getByRole('button', { name: 'Cancel order' }));
    await waitFor(() => expect(row('Ned').textContent).toContain('cancelled'));
    expect((await db.query(`select status from preorders where id = $1`, [id])).rows).toEqual([{ status: 'cancelled' }]);
    expect((await db.query(`select count(*)::int as n from refunds`)).rows).toEqual([{ n: 0 }]);
  });
});
