// Attack round 3, hosted service: the delete screen after a reload, and the reset address without a reset link.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Gateway } from '../../src/backoffice/data/gateway';
import type { BoDeps } from '../../src/backoffice/deps';
import { recoveryFromUrl } from '../../src/backoffice/services/password';
import { BoDepsProvider } from '../../src/backoffice/ui/BoDepsContext';
import { DeleteShop } from '../../src/backoffice/ui/screens/DeleteShop';
import { ShopProvider, useShop, type ShopValue } from '../../src/backoffice/ui/ShopContext';

afterEach(cleanup);

describe('m3: back office of a hosted shop', () => {
  it('H3d: opening the delete screen again still says that the subscription is running', async () => {
    const status = { shopName: 'Kopi', requestedAt: '2026-12-01T00:00:00Z', purgeAfter: '2026-12-31T00:00:00Z' };
    const gw = { rpc: async () => status, select: async () => [], invoke: async () => ({}) } as unknown as Gateway;
    const deps: BoDeps = { gw, now: () => new Date('2026-12-24T04:00:00Z'), newId: () => 'x' };
    const whoami = { role: 'owner', plan: 'starter', planStatus: 'active', shopId: 's1', shops: [], currentPeriodEnd: '2026-12-28T00:00:00Z' } as unknown as ShopValue['whoami'];
    function WithShop() {
      return (
        <ShopProvider value={{ ...useShop(), shopId: 's1', role: 'owner', billingOn: true, whoami }}>
          <DeleteShop />
        </ShopProvider>
      );
    }
    render(
      <BoDepsProvider deps={deps}>
        <WithShop />
      </BoDepsProvider>,
    );
    await screen.findByRole('status');
    expect(document.body.textContent).toMatch(/subscription (is still|still|could not)|still (being )?charged|renews/i);
  });

  it('H9: "?reset=1" typed into the address of an open back office is not a reset link', () => {
    // No token, no error, no type=recovery: only the mark. The set-password screen then changes the signed-in owner's
    // password without asking for the old one.
    expect(recoveryFromUrl('?reset=1', '')).toBeUndefined();
  });
});
