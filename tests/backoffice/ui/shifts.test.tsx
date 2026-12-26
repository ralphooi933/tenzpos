import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Shifts } from '../../../src/backoffice/ui/screens/Shifts';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';
import { resetFixtureSeq, seedSale } from '../reportFixtures';

afterEach(cleanup);

describe('Shifts screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    resetFixtureSeq();
    ({ deps } = await bootOwner(db));
    await db.exec(`
      insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, closed_at, closed_by, counted_cash_sen, expected_cash_sen, version)
        values ('sh1', 'T1', '2026-11-20T01:00:00Z', 'stf1', 10000, '2026-11-20T11:00:00Z', 'stf1', 10500, 10550, 2);
    `);
    await seedSale(db, { id: 'a', at: '2026-11-20T04:00:00Z', shiftId: 'sh1', lines: [{ qty: 2, netSen: 900 }] });
  });

  async function openShift(user: ReturnType<typeof userEvent.setup>) {
    renderBo(<Shifts />, deps);
    await user.click(await screen.findByRole('button', { name: /Review shift 20\/11\/2026/ }));
    return screen.findByRole('region', { name: 'Shift review' });
  }
  // The figure next to a label in the summary list (history columns can share a label's text).
  const valueOf = (review: HTMLElement, label: string) =>
    within(review).getAllByText(label).find((el) => el.tagName === 'DT')!.nextElementSibling;
  const edits = async () => (await db.query<{ reason: string; new_counted_sen: number }>(`select reason, new_counted_sen from shift_edits order by id`)).rows;

  it('is registered as a route', () => {
    expect(ROUTES.find((r) => r.path === '/staff/shifts')?.label).toBe('Shifts');
  });

  it('shows expected against counted, the difference and any mismatch with the stored figure', async () => {
    const user = userEvent.setup();
    const review = await openShift(user);
    // Float 10000 + cash sale 900 = 10900 recomputed; the tablet stored 10550, counted 10500.
    expect(valueOf(review, 'Expected (recomputed)')).toHaveTextContent('RM 109.00');
    expect(valueOf(review, 'Counted')).toHaveTextContent('RM 105.00');
    expect(valueOf(review, 'Difference')).toHaveTextContent('-RM 4.00');
    expect(within(review).getByRole('alert')).toHaveTextContent('The tablet stored RM 105.50, which differs from the recomputed figure by RM 3.50');
    expect(within(review).getByText('No edits yet.')).toBeInTheDocument();
  });

  it('asks for a reason, saves a counted-cash edit and adds it to the history', async () => {
    const user = userEvent.setup();
    const review = await openShift(user);
    await user.type(within(review).getByLabelText('Corrected counted cash'), '109.00');
    await user.click(within(review).getByRole('button', { name: 'Save edit' }));
    expect(await within(review).findByText('Enter a reason')).toBeInTheDocument();
    expect(await edits()).toEqual([]);
    await user.type(within(review).getByLabelText('Reason'), 'Recounted the drawer');
    await user.click(within(review).getByRole('button', { name: 'Save edit' }));
    const history = await within(review).findByRole('table', { name: 'Edit history' });
    await waitFor(() => expect(within(history).getByText('Recounted the drawer')).toBeInTheDocument());
    expect(await edits()).toEqual([{ reason: 'Recounted the drawer', new_counted_sen: 10900 }]);
    expect(valueOf(review, 'Counted')).toHaveTextContent('RM 109.00');
  });

  it('shows "Changed elsewhere, reloaded" when the shift moved on, and writes nothing', async () => {
    const user = userEvent.setup();
    const review = await openShift(user);
    // Version 3: the tablet or another browser tab got there first.
    await db.exec(`update shifts set opening_float_sen = 9000 where id = 'sh1'`);
    await db.exec(`delete from shift_edits`);
    await user.type(within(review).getByLabelText('Corrected counted cash'), '109.00');
    await user.type(within(review).getByLabelText('Reason'), 'Recount');
    await user.click(within(review).getByRole('button', { name: 'Save edit' }));
    expect(await within(review).findByText('Changed elsewhere, reloaded')).toBeInTheDocument();
    expect(await edits()).toEqual([]);
    // The review reloaded: the new float shows.
    await waitFor(() => expect(valueOf(review, 'Opening float')).toHaveTextContent('RM 90.00'));
  });

  it('does not offer editing an open shift: the form is replaced by a note', async () => {
    const user = userEvent.setup();
    await db.exec(`insert into shifts (id, device_id, opened_at, opened_by, opening_float_sen, version) values ('sh2', 'T1', '2026-11-22T01:00:00Z', 'stf1', 5000, 1)`);
    renderBo(<Shifts />, deps);
    await user.click(await screen.findByRole('button', { name: /Review shift 22\/11\/2026/ }));
    const review = await screen.findByRole('region', { name: 'Shift review' });
    expect(within(review).getByText('Open')).toBeInTheDocument();
    expect(within(review).queryByLabelText('Corrected counted cash')).toBeNull();
    expect(within(review).queryByLabelText('Corrected opening float')).toBeNull();
    expect(within(review).queryByRole('button', { name: 'Save edit' })).toBeNull();
    expect(within(review).getByText(/open shift cannot be edited/i)).toBeInTheDocument();
  });
});
