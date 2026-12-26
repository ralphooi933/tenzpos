import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Unreachable, type Menu, type OrderApi, type OrderBody, type PlacedOrder } from '../../src/order/api';
import { OrderApp } from '../../src/order/OrderApp';

const TOKEN = 'a'.repeat(32);
const menu: Menu = {
  shopName: 'Demo Cafe',
  tableName: '5',
  charges: { sstBp: 600, serviceChargeBp: 1000, sstOnServiceCharge: true },
  limits: { maxLines: 20, maxQty: 20, maxRemark: 100, maxName: 30 },
  categories: [
    {
      name: 'Drinks',
      items: [
        { name: 'Coffee', description: 'Iced', photo: null, taxed: true, minQty: null, maxQty: null,
          variants: [{ id: 'v1', name: 'Cup', priceSen: 500, soldOut: false }], addons: [{ id: 'a1', name: 'Milk', priceSen: 100 }] },
        { name: 'Tea', description: null, photo: null, taxed: true, minQty: null, maxQty: null,
          variants: [{ id: 'v2', name: 'Cup', priceSen: 300, soldOut: true }], addons: [] },
      ],
    },
  ],
};
const placed = (status: PlacedOrder['status'], reason: string | null = null): PlacedOrder => ({
  status, reason, subtotalSen: 600, serviceChargeSen: 60, sstSen: 40, totalSen: 700,
  lines: [{ itemName: 'Coffee', variantName: 'Cup', qty: 1, unitPriceSen: 600, addons: ['Milk'], remark: 'Less ice' }],
});

function fake(over: Partial<OrderApi> = {}) {
  const sent: OrderBody[] = [];
  const api: OrderApi = {
    menu: async () => ({ ok: true, ...menu }),
    place: async (b) => {
      sent.push(b);
      return { ok: true, order: placed('pending') };
    },
    status: async () => ({ ok: true, order: placed('accepted') }),
    ...over,
  };
  return { api, sent };
}

async function choose(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: /Coffee/ }));
  const sheet = screen.getByRole('dialog', { name: 'Coffee' });
  await user.click(within(sheet).getByRole('checkbox', { name: /Milk/ }));
  await user.type(within(sheet).getByLabelText(/Note/), 'Less ice');
  await user.click(within(sheet).getByRole('button', { name: /Add to order, RM\s?6\.00/ }));
}

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe('the customer ordering page', () => {
  it('shows the menu, the total with service charge and SST, sends it and follows the status', async () => {
    const { api, sent } = fake();
    const user = userEvent.setup();
    render(<OrderApp api={api} token={TOKEN} pollMs={20} />);
    expect(await screen.findByRole('button', { name: /Tea.*Sold out/ })).toBeDisabled();
    await choose(user);
    // 6.00 + 0.60 service charge + 0.36 SST + 0.04 SST on the charge.
    await user.click(screen.getByRole('button', { name: /Send order, RM\s?7\.00/ }));
    expect(sent[0]).toMatchObject({ token: TOKEN, expected_total_sen: 700, lines: [{ variant_id: 'v1', qty: 1, addons: ['a1'], remark: 'Less ice' }] });
    expect(sent[0]!.request_id).toMatch(/^[0-9a-f]{32}$/);
    expect(await screen.findByRole('heading', { name: 'Accepted' })).toBeInTheDocument();
  });

  it('keeps the request id when the answer is lost, so sending again cannot order twice', async () => {
    let fail = true;
    const sent: OrderBody[] = [];
    const { api } = fake({
      place: async (b) => {
        sent.push(b);
        if (fail) throw new Unreachable('offline');
        return { ok: true, order: placed('rejected', 'No more coffee') };
      },
      status: async () => ({ ok: false, error: 'not_found' }),
    });
    const user = userEvent.setup();
    render(<OrderApp api={api} token={TOKEN} />);
    await choose(user);
    await user.click(screen.getByRole('button', { name: /Send order/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Check your internet connection and press Send order again/);
    fail = false;
    await user.click(screen.getByRole('button', { name: /Send order/ }));
    expect(await screen.findByRole('heading', { name: 'Not accepted' })).toBeInTheDocument();
    expect(screen.getByText(/No more coffee/)).toBeInTheDocument();
    expect(sent.map((b) => b.request_id)).toEqual([sent[0]!.request_id, sent[0]!.request_id]);
    // Ordering more is a new order.
    await user.click(screen.getByRole('button', { name: 'Order more' }));
    await choose(user);
    await user.click(screen.getByRole('button', { name: /Send order/ }));
    await waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]!.request_id).not.toBe(sent[0]!.request_id);
  });

  it('keeps the request id when the phone refuses to store anything', async () => {
    const blocked = () => {
      throw new Error('blocked');
    };
    const spies = [vi.spyOn(Storage.prototype, 'getItem'), vi.spyOn(Storage.prototype, 'setItem'), vi.spyOn(Storage.prototype, 'removeItem')];
    for (const s of spies) s.mockImplementation(blocked);
    try {
      let fail = true;
      const sent: OrderBody[] = [];
      const { api } = fake({
        place: async (b) => {
          sent.push(b);
          if (fail) throw new Unreachable('offline');
          return { ok: true, order: placed('accepted') };
        },
      });
      const user = userEvent.setup();
      render(<OrderApp api={api} token={TOKEN} />);
      await choose(user);
      await user.click(screen.getByRole('button', { name: /Send order/ }));
      await screen.findByRole('alert');
      fail = false;
      await user.click(screen.getByRole('button', { name: /Send order/ }));
      expect(await screen.findByRole('heading', { name: 'Accepted' })).toBeInTheDocument();
      expect(sent[1]!.request_id).toBe(sent[0]!.request_id);
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  it('keeps the page behind the item sheet out of reach, closes on Escape and returns focus', async () => {
    const user = userEvent.setup();
    render(<OrderApp api={fake().api} token={TOKEN} />);
    const opener = await screen.findByRole('button', { name: /Coffee/ });
    await user.click(opener);
    expect(screen.getByRole('dialog', { name: 'Coffee' })).toBeInTheDocument();
    expect(opener.closest('[inert]')).not.toBeNull();
    // Even when focus has left the sheet.
    (document.activeElement as HTMLElement).blur();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener.closest('[inert]')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it('says what happened and what to do when the server refuses', async () => {
    const load = vi.fn(async () => ({ ok: true as const, ...menu }));
    const { api } = fake({ menu: load, place: async () => ({ ok: false, error: 'prices_changed' }) });
    const user = userEvent.setup();
    render(<OrderApp api={api} token={TOKEN} />);
    await choose(user);
    await user.click(screen.getByRole('button', { name: /Send order/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Check the new total and send your order again.');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('only says ordering is not available for a dead code', async () => {
    const { api } = fake({ menu: async () => ({ ok: false, error: 'unavailable' }) });
    render(<OrderApp api={api} token={TOKEN} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Ordering is not available right now. Please order with our staff');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('offers to try again when the menu cannot be loaded', async () => {
    let fail = true;
    const { api } = fake({
      menu: async () => {
        if (fail) throw new Unreachable('x');
        return { ok: true, ...menu };
      },
    });
    const user = userEvent.setup();
    render(<OrderApp api={api} token={TOKEN} />);
    const again = await screen.findByRole('button', { name: 'Try again' });
    fail = false;
    await user.click(again);
    expect(await screen.findByRole('heading', { name: 'Demo Cafe' })).toBeInTheDocument();
  });
});

describe('the ordering page when the server says to slow down', () => {
  it('says so and offers to try again', async () => {
    let limited = true;
    const { api } = fake({ menu: async () => (limited ? { ok: false, error: 'rate_limited' } : { ok: true, ...menu }) });
    const user = userEvent.setup();
    render(<OrderApp api={api} token={TOKEN} />);
    expect(await screen.findByText(/Too many requests from this table. Wait a minute/)).toBeInTheDocument();
    limited = false;
    await user.click(screen.getByRole('button', { name: /again/i }));
    expect(await screen.findByRole('button', { name: /Coffee/ })).toBeInTheDocument();
  });
});
