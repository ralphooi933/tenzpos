import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PaymentTypes } from '../../../src/backoffice/ui/screens/PaymentTypes';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('Payment types screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  it('is a writing route under Settings', () => {
    expect(ROUTES.find((r) => r.path === '/settings/payment-types')).toMatchObject({ label: 'Payment types', writes: true });
    expect(JSON.stringify(NAV)).toContain('/settings/payment-types');
  });

  it('lists the types, adds one and turns one off', async () => {
    const user = userEvent.setup();
    renderBo(<PaymentTypes />, deps);
    expect(await screen.findByText('DuitNow')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '+ Add payment type' }));
    await user.type(screen.getByLabelText('Name'), 'Bank transfer');
    await user.selectOptions(screen.getByLabelText('Kind'), 'bank_transfer');
    await user.click(screen.getByLabelText(/Ask for a reference/));
    await user.click(screen.getByRole('button', { name: 'Save payment type' }));
    expect((await screen.findAllByText('Bank transfer')).length).toBeGreaterThan(1);
    const row = (await db.query(`select kind, needs_reference, active from payment_types where name = 'Bank transfer'`)).rows[0];
    expect(row).toEqual({ kind: 'bank_transfer', needs_reference: true, active: true });
    await user.click(screen.getByRole('button', { name: 'Turn off Card' }));
    expect(await screen.findByRole('button', { name: 'Turn on Card' })).toBeInTheDocument();
  });

  it('shows the reason when a type cannot be saved', async () => {
    const user = userEvent.setup();
    renderBo(<PaymentTypes />, deps);
    await screen.findByText('DuitNow');
    await user.click(screen.getByRole('button', { name: '+ Add payment type' }));
    await user.type(screen.getByLabelText('Name'), 'cash');
    await user.click(screen.getByRole('button', { name: 'Save payment type' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/another payment type/i);
  });
});
