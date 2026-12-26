import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedDemo } from '../../../src/counter/db/seed';
import { openShift } from '../../../src/counter/services/shift';
import { App } from '../../../src/counter/ui/App';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { useLongPress } from '../../../src/counter/ui/useLongPress';
import { testDeps } from '../helpers';

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  sessionStorage.clear();
});

async function setup() {
  const deps = testDeps();
  await seedDemo(deps);
  const aina = (await deps.db.staff.toArray()).find((x) => x.name === 'Aina')!;
  await openShift(deps, aina.id, 10000);
  const user = userEvent.setup();
  render(
    <DepsProvider deps={deps}>
      <App />
    </DepsProvider>,
  );
  for (const d of '222222') await user.click(screen.getByRole('button', { name: d }));
  await screen.findByRole('heading', { name: 'Sell' });
  return { deps, user };
}

describe('menu search', () => {
  it('filters tiles across categories, shows an empty state, and clears with the x', async () => {
    const { user } = await setup();
    await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ });
    await user.click(screen.getByRole('button', { name: 'Search menu' }));
    const box = screen.getByRole('textbox', { name: 'Search menu' });
    expect(box).toHaveFocus();
    await user.type(box, 'CROISSANT');
    expect(screen.getByRole('button', { name: /^Butter Croissant RM 4\.50$/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Gift Box M/ })).toBeNull();
    await user.clear(box);
    await user.type(box, 'zzzz');
    expect(screen.getByText('No items match')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.queryByRole('textbox', { name: 'Search menu' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Gift Box M RM 45\.00$/ })).toBeInTheDocument();
  });
});

describe('category reorder', () => {
  it('hold, drag, Done saves the order and queues one action; Esc restores', async () => {
    const { deps } = await setup();
    await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ });
    const bar = await screen.findByRole('group', { name: 'Categories' });
    const names = () => within(bar).getAllByRole('button').map((b) => b.textContent);
    const before = names();
    expect(before[0]).toBe('All');
    expect(before.length).toBeGreaterThan(3);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const last = within(bar).getByRole('button', { name: before.at(-1)! });
    const first = within(bar).getByRole('button', { name: before[1]! });
    // jsdom has no layout: give the chips boxes so the drag can find the chip under the pointer.
    const rect = (el: Element, left: number) =>
      vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ left, right: left + 80, top: 0, bottom: 48, width: 80, height: 48, x: left, y: 0, toJSON: () => ({}) });
    rect(first, 100);
    fireEvent.pointerDown(last, { clientX: 700, clientY: 20, button: 0 });
    act(() => void vi.advanceTimersByTime(400));
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    fireEvent.pointerMove(window, { clientX: 120, clientY: 20 });
    fireEvent.pointerUp(window);
    vi.useRealTimers();
    const moved = names();
    expect(moved[1]).toBe(before.at(-1));

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await vi.waitFor(async () => expect(await deps.db.outbox.where('kind').equals('category_order').count()).toBe(1));
    const row = (await deps.db.outbox.where('kind').equals('category_order').first())!;
    const sorted = (await deps.db.categories.toArray()).sort((a, b) => a.sortOrder - b.sortOrder).map((c) => c.name);
    expect(sorted.slice(0, moved.length - 1)).toEqual(moved.slice(1));
    expect(row.payload.kind === 'category_order' && row.payload.ids).toHaveLength(moved.length - 1);
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
  });

  it('Esc leaves reorder mode and restores the old order', async () => {
    const { deps } = await setup();
    await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ });
    const bar = await screen.findByRole('group', { name: 'Categories' });
    const before = within(bar).getAllByRole('button').map((b) => b.textContent);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fireEvent.pointerDown(within(bar).getByRole('button', { name: before[2]! }), { clientX: 10, clientY: 10, button: 0 });
    act(() => void vi.advanceTimersByTime(400));
    vi.useRealTimers();
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    expect(within(bar).getAllByRole('button').map((b) => b.textContent)).toEqual(before);
    expect(await deps.db.outbox.where('kind').equals('category_order').count()).toBe(0);
  });

  async function enterReorder(holdName?: string) {
    await screen.findByRole('button', { name: /^Butter Croissant RM 4\.50$/ });
    const bar = await screen.findByRole('group', { name: 'Categories' });
    const names = () => within(bar).getAllByRole('button').map((b) => b.textContent!);
    const before = names();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fireEvent.pointerDown(within(bar).getByRole('button', { name: holdName ?? before[1]! }), { clientX: 10, clientY: 10, button: 0 });
    act(() => void vi.advanceTimersByTime(400));
    vi.useRealTimers();
    return { bar, names, before };
  }

  it('a failed save keeps reorder mode open and shows the error', async () => {
    const { deps } = await setup();
    const { names } = await enterReorder();
    const order = names();
    vi.spyOn(deps.db.categories, 'bulkGet').mockRejectedValue(new Error('disk full'));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the order');
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    expect(names()).toEqual(order);
  });

  it('does not oscillate over unequal chips: it swaps once at the middle of the chip it passes', async () => {
    await setup();
    const { bar, names, before } = await enterReorder(); // holds the chip after All
    const widths = new Map<string, number>([[before[0]!, 60]]);
    before.slice(1).forEach((n, i) => widths.set(n, i === 1 ? 200 : 80)); // the 2nd category is wide
    const layout = () => {
      let left = 0;
      return Object.fromEntries(
        within(bar).getAllByRole('button').map((b) => {
          const w = widths.get(b.textContent!)!;
          const r = { left, right: left + w };
          left += w + 6;
          return [b.textContent!, r];
        }),
      );
    };
    for (const b of within(bar).getAllByRole('button')) {
      vi.spyOn(b, 'getBoundingClientRect').mockImplementation(() => {
        const r = layout()[b.textContent!]!;
        return { ...r, top: 0, bottom: 48, width: r.right - r.left, height: 48, x: r.left, y: 0, toJSON: () => ({}) };
      });
    }
    const held = before[1]!;
    const target = before[2]!;
    const t = layout()[target]!;
    const mid = (t.left + t.right) / 2;
    fireEvent.pointerMove(window, { clientX: mid - 5, clientY: 20 }); // before the middle: no swap
    expect(names().slice(1, 3)).toEqual([held, target]);
    fireEvent.pointerMove(window, { clientX: mid + 5, clientY: 20 }); // past it: swap
    expect(names().slice(1, 3)).toEqual([target, held]);
    for (let k = 0; k < 4; k++) {
      // The pointer stays where it is (now over the swapped-in wide chip's right half): nothing flips back.
      fireEvent.pointerMove(window, { clientX: mid + 5, clientY: 20 });
      expect(names().slice(1, 3)).toEqual([target, held]);
    }
  });

  it('a tap outside the bar only cancels the reorder: nothing is added to the cart', async () => {
    const { deps } = await setup();
    const { names, before } = await enterReorder();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    expect(names()).toEqual(before);
    expect(within(screen.getByTestId('cart')).queryAllByTestId('cart-line')).toHaveLength(0);
    expect(deps.db.outbox).toBeDefined();
    // The next tap works normally.
    await user.click(screen.getByRole('button', { name: /^Butter Croissant RM 4\.50$/ }));
    expect(within(screen.getByTestId('cart')).getAllByTestId('cart-line')).toHaveLength(1);
  });
});

describe('useLongPress', () => {
  const down = (h: ReturnType<typeof useLongPress>, x = 0, y = 0) => h.onPointerDown({ button: 0, clientX: x, clientY: y } as never);
  const move = (h: ReturnType<typeof useLongPress>, x: number, y: number) => h.onPointerMove({ clientX: x, clientY: y } as never);

  beforeEach(() => vi.useFakeTimers());

  it('fires after the hold and swallows the click that follows', () => {
    const onLong = vi.fn();
    const { result } = renderHook(() => useLongPress(onLong, { ms: 500 }));
    down(result.current);
    vi.advanceTimersByTime(499);
    expect(onLong).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onLong).toHaveBeenCalledTimes(1);
    const click = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
    result.current.onClickCapture(click as never);
    expect(click.stopPropagation).toHaveBeenCalled();
    const again = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
    result.current.onClickCapture(again as never);
    expect(again.stopPropagation).not.toHaveBeenCalled();
  });

  it('moving more than 10 px cancels the hold, and a tap still clicks', () => {
    const onLong = vi.fn();
    const { result } = renderHook(() => useLongPress(onLong));
    down(result.current);
    move(result.current, 6, 6); // 8.5 px: still a hold
    move(result.current, 12, 0); // over 10 px
    vi.advanceTimersByTime(1000);
    expect(onLong).not.toHaveBeenCalled();
    const click = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
    result.current.onClickCapture(click as never);
    expect(click.stopPropagation).not.toHaveBeenCalled();
  });

  it('lifting early or a cancelled pointer ends the hold', () => {
    const onLong = vi.fn();
    const { result } = renderHook(() => useLongPress(onLong));
    down(result.current);
    result.current.onPointerUp();
    down(result.current);
    result.current.onPointerCancel();
    vi.advanceTimersByTime(1000);
    expect(onLong).not.toHaveBeenCalled();
  });
});
