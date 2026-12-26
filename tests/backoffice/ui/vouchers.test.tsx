import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Vouchers } from '../../../src/backoffice/ui/screens/Vouchers';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import { listVouchers, saveVoucher } from '../../../src/backoffice/services/vouchers';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('Vouchers screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  async function openForm(user: ReturnType<typeof userEvent.setup>) {
    renderBo(<Vouchers />, deps);
    await user.click(await screen.findByRole('button', { name: 'New voucher' }));
    await screen.findByRole('form', { name: 'Voucher form' });
  }

  it('is registered as a route', () => {
    expect(ROUTES.find((r) => r.path === '/promotions/vouchers')?.label).toBe('Vouchers');
  });

  it('creates a percent voucher and lists it with a read-only used count', async () => {
    const user = userEvent.setup();
    await openForm(user);
    await user.type(screen.getByLabelText('Code'), ' welcome10 ');
    await user.selectOptions(screen.getByLabelText('Kind'), 'percent');
    await user.type(screen.getByLabelText('Percent off (%)'), '10');
    await user.clear(screen.getByLabelText('Max uses'));
    await user.type(screen.getByLabelText('Max uses'), '50');
    await user.click(screen.getByRole('button', { name: 'Save voucher' }));
    await waitFor(async () => expect(await listVouchers(deps)).toHaveLength(1));
    const [v] = await listVouchers(deps);
    expect(v).toMatchObject({
      code: 'WELCOME10',
      kind: { type: 'percent', bp: 1000 },
      minSpendSen: 0,
      expiresAt: null,
      maxUses: 50,
      usedCount: 0,
      active: true,
    });
    expect(await screen.findByText('WELCOME10')).toBeInTheDocument();
    expect(screen.getByText('Used 0 of 50')).toBeInTheDocument();
    expect(screen.queryByLabelText(/used count/i)).not.toBeInTheDocument();
  });

  it('shows the used count of an existing voucher and does not let it be edited', async () => {
    const a = await saveVoucher(deps, {
      code: 'USED3', kind: { type: 'amount', sen: 500 }, minSpendSen: 0, expiresAt: null, maxUses: 10, active: true,
    });
    await db.query(`update vouchers set used_count = 3 where id = $1`, [a.id]);
    const user = userEvent.setup();
    renderBo(<Vouchers />, deps);
    expect(await screen.findByText('Used 3 of 10')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit USED3' }));
    const max = screen.getByLabelText('Max uses');
    await user.clear(max);
    await user.type(max, '2');
    await user.click(screen.getByRole('button', { name: 'Save voucher' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/below the 3 already used/);
    await user.clear(max);
    await user.type(max, '12');
    await user.click(screen.getByRole('button', { name: 'Save voucher' }));
    await waitFor(async () => expect((await listVouchers(deps))[0]!.maxUses).toBe(12));
    expect((await listVouchers(deps))[0]!.usedCount).toBe(3);
  });

  it('fills a generated code', async () => {
    const user = userEvent.setup();
    await openForm(user);
    await user.click(screen.getByRole('button', { name: 'Generate code' }));
    expect((screen.getByLabelText('Code') as HTMLInputElement).value).toMatch(/^[A-Z2-9]{8}$/);
  });

  it('creates an amount voucher typed 5 as 500 sen with a minimum spend and a last valid day', async () => {
    const user = userEvent.setup();
    await openForm(user);
    await user.type(screen.getByLabelText('Code'), 'FIVE');
    await user.type(screen.getByLabelText('Amount off'), '5');
    await user.clear(screen.getByLabelText('Minimum spend'));
    await user.type(screen.getByLabelText('Minimum spend'), '20');
    await user.type(screen.getByLabelText('Last valid day (optional)'), '2026-12-31');
    await user.click(screen.getByRole('button', { name: 'Save voucher' }));
    await waitFor(async () => expect(await listVouchers(deps)).toHaveLength(1));
    expect((await listVouchers(deps))[0]).toMatchObject({
      kind: { type: 'amount', sen: 500 },
      minSpendSen: 2000,
      expiresAt: '2026-12-31T16:00:00.000Z',
    });
  });

  it('shows Code already used for a duplicate code', async () => {
    await saveVoucher(deps, {
      code: 'DUP', kind: { type: 'amount', sen: 500 }, minSpendSen: 0, expiresAt: null, maxUses: 10, active: true,
    });
    const user = userEvent.setup();
    await openForm(user);
    await user.type(screen.getByLabelText('Code'), 'dup');
    await user.type(screen.getByLabelText('Amount off'), '5');
    await user.click(screen.getByRole('button', { name: 'Save voucher' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Code already used');
    expect(await listVouchers(deps)).toHaveLength(1);
  });

  it('refuses an amount that is not a valid ringgit value before saving', async () => {
    const user = userEvent.setup();
    await openForm(user);
    await user.type(screen.getByLabelText('Code'), 'BAD');
    await user.type(screen.getByLabelText('Amount off'), 'abc');
    await user.click(screen.getByRole('button', { name: 'Save voucher' }));
    expect(await screen.findAllByText(/amount/i)).not.toHaveLength(0);
    expect(await listVouchers(deps)).toHaveLength(0);
  });
});
