import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Members } from '../../../src/backoffice/ui/screens/Members';
import { Loyalty } from '../../../src/backoffice/ui/screens/Loyalty';
import { ShopProvider, type ShopValue } from '../../../src/backoffice/ui/ShopContext';
import { saveMember } from '../../../src/backoffice/services/members';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

/* Stage 3 finding: points and credit adjustments and manual expiry are owner-only, so a manager is not offered them. */
describe('owner-only member controls', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await saveMember(deps, { name: 'Aisyah', phone: '0123456789' });
  });

  const as = (role: 'owner' | 'manager', ui: React.ReactElement) => {
    const value: ShopValue = { shopId: 's', shopName: 'S', whoami: null, billingOn: false, readOnly: false, refresh: async () => undefined, switchShop: async () => undefined, role };
    return renderBo(<ShopProvider value={value}>{ui}</ShopProvider>, deps);
  };

  async function openMember() {
    const user = userEvent.setup();
    await user.click(await screen.findByText('Aisyah'));
    await screen.findByRole('region', { name: 'Member detail' });
  }

  it('the owner sees the adjust controls', async () => {
    as('owner', <Members />);
    await openMember();
    expect(screen.getByRole('button', { name: 'Adjust points' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply credit' })).toBeInTheDocument();
  });

  it('a manager sees the history and a plain note, not the controls', async () => {
    as('manager', <Members />);
    await openMember();
    expect(screen.queryByRole('button', { name: 'Adjust points' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Apply credit' })).toBeNull();
    expect(screen.getByText('Only the owner can adjust points or store credit.')).toBeInTheDocument();
    expect(screen.getByText('Points history')).toBeInTheDocument();
  });

  it('manual expiry is offered to the owner only', async () => {
    as('owner', <Loyalty />);
    await screen.findByRole('button', { name: 'Expire old points now' });
    cleanup();
    as('manager', <Loyalty />);
    await waitFor(() => expect(screen.getByLabelText('Loyalty settings')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Expire old points now' })).toBeNull();
    expect(screen.getByText(/Only the owner can run it by hand/)).toBeInTheDocument();
  });
});
