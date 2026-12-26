// Members on a lapsed shop (read and export, no changes), erasing a member, and the delete-my-shop screen.
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayError, type Gateway } from '../../../src/backoffice/data/gateway';
import type { BoDeps } from '../../../src/backoffice/deps';
import { BoDepsProvider } from '../../../src/backoffice/ui/BoDepsContext';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import { DeleteShop } from '../../../src/backoffice/ui/screens/DeleteShop';
import { Members } from '../../../src/backoffice/ui/screens/Members';
import { ShopProvider, useShop, type ShopValue } from '../../../src/backoffice/ui/ShopContext';

afterEach(cleanup);

const member = { id: 'm1', phone: '+60123456789', name: 'Siti', email: null, birthday: null, notes: '', marketing_consent: false, active: true,
  tier_id: null, points_balance: 0, credit_balance_sen: 0, lifetime_spend_sen: 0, joined_on: '2026-01-01', created_at: '2026-01-01T00:00:00Z' };

const calls: string[] = [];
function show(ui: React.ReactElement, o: { shop?: Partial<ShopValue>; rpc?: (name: string, args?: Record<string, unknown>) => unknown; invoke?: () => Promise<unknown> } = {}) {
  calls.length = 0;
  const gw = {
    select: async (table: string) => (table === 'members' ? [member] : []),
    rpc: async (name: string, args?: Record<string, unknown>) => {
      calls.push(`${name}${args ? `:${JSON.stringify(args)}` : ''}`);
      return o.rpc ? o.rpc(name, args) : null;
    },
    invoke: async (name: string, body: unknown) => {
      calls.push(`invoke:${name}:${JSON.stringify(body)}`);
      return o.invoke ? o.invoke() : {};
    },
  } as unknown as Gateway;
  const deps: BoDeps = { gw, now: () => new Date('2026-12-24T04:00:00Z'), newId: () => 'x' };
  function WithShop() {
    const base = useShop();
    return <ShopProvider value={{ ...base, shopId: 'shop-1', role: 'owner', billingOn: true, ...o.shop }}>{ui}</ShopProvider>;
  }
  const downloads: string[] = [];
  render(
    <BoDepsProvider deps={deps}>
      <WithShop />
    </BoDepsProvider>,
  );
  return { downloads };
}

describe('members while the subscription has lapsed', () => {
  it('the screen is not frozen as a whole', () => {
    expect(ROUTES.find((r) => r.path === '/members')!.writes).toBeFalsy();
  });

  it('can search and export, but not change anything', async () => {
    const user = userEvent.setup();
    const saved: string[] = [];
    show(<Members download={(n) => void saved.push(n)} />, { shop: { readOnly: true } });
    await user.click(await screen.findByRole('button', { name: 'Export CSV' }));
    expect(saved).toEqual(['members.csv']);
    expect(screen.getByRole('button', { name: 'New member' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /Siti/ }));
    const detail = screen.getByRole('region', { name: 'Member detail' });
    expect(within(detail).getByRole('button', { name: 'Edit' })).toBeDisabled();
    expect(within(detail).queryByRole('button', { name: 'Adjust points' })).toBeNull();
    expect(within(detail).queryByRole('button', { name: 'Delete personal data' })).toBeNull();
  });
});

describe('deleting a member\'s personal data', () => {
  it('asks to type DELETE, then calls the server', async () => {
    const user = userEvent.setup();
    show(<Members />);
    await user.click(await screen.findByRole('button', { name: /Siti/ }));
    await user.click(screen.getByRole('button', { name: 'Delete personal data' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Confirm' })).toBeDisabled();
    await user.type(within(dialog).getByLabelText('Type DELETE to confirm'), 'DELETE');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    expect(calls).toContain('bo_erase_member:{"p_id":"m1"}');
  });

  it('is not offered to a manager', async () => {
    const user = userEvent.setup();
    show(<Members />, { shop: { role: 'manager' } });
    await user.click(await screen.findByRole('button', { name: /Siti/ }));
    expect(screen.queryByRole('button', { name: 'Delete personal data' })).toBeNull();
  });
});

const status = (over: Record<string, unknown> = {}) => ({ shopName: 'Kedai Roti', requestedAt: null, purgeAfter: null, ...over });

describe('delete my shop', () => {
  it('is a route that stays usable when lapsed', () => {
    expect(ROUTES.find((r) => r.path === '/delete-shop')).toMatchObject({ label: 'Delete my shop' });
    expect(ROUTES.find((r) => r.path === '/delete-shop')!.writes).toBeFalsy();
  });

  it('offers the downloads first, then needs the box ticked and the shop name typed', async () => {
    const user = userEvent.setup();
    let asked = false;
    show(<DeleteShop />, {
      rpc: (name) => {
        if (name === 'bo_request_shop_deletion') asked = true;
        return status(asked ? { requestedAt: '2026-12-24T04:00:00Z', purgeAfter: '2027-01-23T04:00:00Z' } : {});
      },
    });
    expect(await screen.findByRole('button', { name: 'Download all sales (Excel)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download members (CSV)' })).toBeInTheDocument();
    const go = screen.getByRole('button', { name: 'Delete my shop' });
    expect(go).toBeDisabled();
    await user.type(screen.getByLabelText('Type Kedai Roti to confirm'), 'Kedai Roti');
    expect(go).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /I have downloaded what I need/ }));
    await user.click(go);
    expect(await screen.findByRole('status')).toHaveTextContent('will be closed on or after 23/01/2027');
    expect(calls).toContain('bo_request_shop_deletion:{"p_confirm":"Kedai Roti"}');
    expect(calls).toContain('invoke:billing-portal:{"shop_id":"shop-1","cancel_at_period_end":true}');
  });

  it('says so when the subscription could not be stopped', async () => {
    const user = userEvent.setup();
    let asked = false;
    show(<DeleteShop />, {
      rpc: (name) => {
        if (name === 'bo_request_shop_deletion') asked = true;
        return status(asked ? { requestedAt: '2026-12-24T04:00:00Z', purgeAfter: '2027-01-23T04:00:00Z' } : {});
      },
      invoke: async () => { throw new GatewayError('network', 'x'); },
    });
    await user.type(await screen.findByLabelText('Type Kedai Roti to confirm'), 'Kedai Roti');
    await user.click(screen.getByRole('checkbox', { name: /I have downloaded/ }));
    await user.click(screen.getByRole('button', { name: 'Delete my shop' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Cancel it on the Billing page');
  });

  it('can be cancelled during the 30 days', async () => {
    const user = userEvent.setup();
    let pending = true;
    show(<DeleteShop />, {
      rpc: (name) => {
        if (name === 'bo_cancel_shop_deletion') pending = false;
        return status(pending ? { requestedAt: '2026-12-24T04:00:00Z', purgeAfter: '2027-01-23T04:00:00Z' } : {});
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Keep my shop' }));
    expect(await screen.findByRole('button', { name: 'Delete my shop' })).toBeInTheDocument();
    expect(calls).toContain('bo_cancel_shop_deletion');
  });

  it('tells a manager that only the owner can do this', async () => {
    show(<DeleteShop />, { rpc: () => { throw new GatewayError('rejected', 'not owner'); } });
    expect(await screen.findByText('Only the shop owner can delete the shop.')).toBeInTheDocument();
  });
});

describe('the subscription of a shop waiting to be deleted', () => {
  const waiting = (over: Record<string, unknown> = {}) => status({ requestedAt: '2026-12-24T04:00:00Z', purgeAfter: '2027-01-23T04:00:00Z', ...over });

  it('that is not confirmed stopped says so and can be stopped from here', async () => {
    const user = userEvent.setup();
    let stopped = false;
    show(<DeleteShop />, {
      rpc: () => waiting({ renewal: stopped ? 'stopped' : 'pending' }),
      invoke: async () => ((stopped = true), {}),
    });
    await user.click(await screen.findByRole('button', { name: 'Stop the subscription now' }));
    expect(await screen.findByText(/will not renew/)).toBeInTheDocument();
  });

  it('is told apart when the shop is kept', async () => {
    const user = userEvent.setup();
    let kept = false;
    show(<DeleteShop />, {
      rpc: (name) => {
        if (name === 'bo_cancel_shop_deletion') kept = true;
        return kept ? status({ renewal: 'none', subscription: 'ends' }) : waiting({ renewal: 'stopped' });
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Keep my shop' }));
    expect(await screen.findByRole('status')).toHaveTextContent('still ends with the period you have paid for');
  });
});
