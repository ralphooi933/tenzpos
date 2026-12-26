// The Devices page adds a tablet: the server makes its login and answers a one-time code to type on the tablet.
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayError, type Gateway } from '../../../src/backoffice/data/gateway';
import type { BoDeps } from '../../../src/backoffice/deps';
import { BoDepsProvider } from '../../../src/backoffice/ui/BoDepsContext';
import { Devices } from '../../../src/backoffice/ui/screens/Devices';
import { ShopProvider, useShop } from '../../../src/backoffice/ui/ShopContext';

afterEach(cleanup);

function show(invoke: (name: string, body: unknown) => Promise<unknown>) {
  const gw = { invoke, rpc: async () => [], select: async () => [] } as unknown as Gateway;
  const deps: BoDeps = { gw, now: () => new Date(), newId: () => 'x' };
  function WithShop() {
    const shop = useShop();
    return (
      <ShopProvider value={{ ...shop, shopId: 'shop-1' }}>
        <Devices />
      </ShopProvider>
    );
  }
  render(
    <BoDepsProvider deps={deps}>
      <WithShop />
    </BoDepsProvider>,
  );
}

async function ask(deviceId: string) {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText('New tablet device id'), deviceId);
  await user.click(screen.getByRole('button', { name: 'Make pairing code' }));
}

describe('add a tablet', () => {
  it('asks the server for this shop and shows the code and how to use it', async () => {
    const sent: unknown[] = [];
    show(async (name, body) => {
      sent.push([name, body]);
      return { code: 'ABCD-EFGH', expiresAt: '2026-12-24T02:10:00Z' };
    });
    await ask('t2');
    expect(await screen.findByTestId('pairing-code')).toHaveTextContent('ABCD-EFGH');
    expect(screen.getByText(/Pair with code/)).toHaveTextContent('10:10');
    expect(sent).toEqual([['device-pair', { action: 'create', shop_id: 'shop-1', device_id: 'T2', kind: 'device' }]]);
  });

  it('says in plain words why it could not', async () => {
    show(async () => {
      throw new GatewayError('other', 'device id in use');
    });
    await ask('T1');
    expect(await screen.findByRole('alert')).toHaveTextContent('That device id is already in use by another tablet.');
  });

  it('checks the device id before asking', async () => {
    const sent: unknown[] = [];
    show(async () => void sent.push(1));
    await ask('BO');
    expect(await screen.findByRole('alert')).toHaveTextContent('reserved');
    expect(sent).toEqual([]);
  });
});
