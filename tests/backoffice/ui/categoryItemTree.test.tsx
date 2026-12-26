import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CategoryItemTree, buildTree, toPick, checkedLeaves } from '../../../src/backoffice/ui/promotions/CategoryItemTree';
import type { CatalogData } from '../../../src/backoffice/services/catalog';
import type { SetPick } from '../../../src/backoffice/promotions/campaignForm';

afterEach(cleanup);

const cat = (id: string, name: string, sortOrder: number) => ({ id, name, sortOrder, active: true });
const item = (id: string, name: string, categoryId: string, sortOrder: number) => ({ id, name, categoryId, photoUrl: null, sortOrder, active: true });
const variant = (id: string, itemId: string, categoryId: string, name: string) =>
  ({ id, sku: id, itemId, categoryId, name, priceSen: 100, costSen: 0, lowStockThreshold: 0, isClearance: false, clearanceOfVariantId: null, active: true });

const catalog = {
  categories: [cat('bread', 'Bread', 1), cat('drinks', 'Drinks', 2), cat('empty', 'Seasonal', 3)],
  items: [item('loaf', 'Loaf', 'bread', 1), item('bun', 'Bun', 'bread', 2), item('coffee', 'Coffee', 'drinks', 1)],
  variants: [
    variant('v-loaf', 'loaf', 'bread', 'Loaf'),
    variant('v-bun', 'bun', 'bread', 'Bun'),
    variant('v-hot', 'coffee', 'drinks', 'Hot'),
    variant('v-iced', 'coffee', 'drinks', 'Iced'),
  ],
  addons: [],
} as unknown as CatalogData;

function Harness({ start = { variantIds: [], categoryIds: [] }, onValue }: { start?: SetPick; onValue(v: SetPick): void }) {
  const [v, setV] = useState(start);
  return <CategoryItemTree label="Items" value={v} catalog={catalog} onChange={(n) => { setV(n); onValue(n); }} />;
}

const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;

describe('CategoryItemTree', () => {
  it('checking a category checks all its items, unchecking clears them', async () => {
    const user = userEvent.setup();
    let last: SetPick = { variantIds: [], categoryIds: [] };
    render(<Harness onValue={(v) => (last = v)} />);
    await user.click(screen.getByRole('button', { name: 'Expand Bread' }));
    await user.click(box('Bread'));
    expect(box('Loaf').checked && box('Bun').checked).toBe(true);
    expect(last).toEqual({ categoryIds: ['bread'], variantIds: [] });
    await user.click(box('Bread'));
    expect(box('Loaf').checked || box('Bun').checked).toBe(false);
    expect(last).toEqual({ categoryIds: [], variantIds: [] });
  });

  it('shows the indeterminate state for a partly checked category and saves only the items', async () => {
    const user = userEvent.setup();
    let last: SetPick = { variantIds: [], categoryIds: [] };
    render(<Harness onValue={(v) => (last = v)} />);
    await user.click(screen.getByRole('button', { name: 'Expand Bread' }));
    await user.click(box('Loaf'));
    expect(box('Bread').indeterminate).toBe(true);
    expect(box('Bread').checked).toBe(false);
    expect(last).toEqual({ categoryIds: [], variantIds: ['v-loaf'] });
    await user.click(box('Bun'));
    expect(box('Bread').indeterminate).toBe(false);
    expect(box('Bread').checked).toBe(true);
    expect(last).toEqual({ categoryIds: ['bread'], variantIds: [] });
  });

  it('loads category ids as fully checked and variant ids as single rows', async () => {
    const user = userEvent.setup();
    render(<Harness start={{ categoryIds: ['bread'], variantIds: ['v-iced'] }} onValue={() => {}} />);
    expect(box('Bread').checked).toBe(true);
    expect(box('Drinks').indeterminate).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Expand Bread' }));
    await user.click(screen.getByRole('button', { name: 'Expand Drinks' }));
    expect(box('Loaf').checked).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Expand Coffee' }));
    expect(box('Coffee – Iced').checked).toBe(true);
    expect(box('Coffee – Hot').checked).toBe(false);
    expect(box('Coffee').indeterminate).toBe(true);
    expect(screen.getByText(/New items added to a fully ticked category/)).toBeInTheDocument();
  });

  it('filters by search and opens matches', async () => {
    const user = userEvent.setup();
    render(<Harness onValue={() => {}} />);
    await user.type(screen.getByLabelText('Search Items'), 'iced');
    expect(box('Coffee – Iced')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Coffee – Hot' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Bread' })).toBeNull();
    await user.clear(screen.getByLabelText('Search Items'));
    await user.type(screen.getByLabelText('Search Items'), 'zzz');
    expect(screen.getByText('No match.')).toBeInTheDocument();
  });

  it('Select all and Clear', async () => {
    const user = userEvent.setup();
    let last: SetPick = { variantIds: [], categoryIds: [] };
    render(<Harness onValue={(v) => (last = v)} />);
    await user.click(screen.getByRole('button', { name: 'Select all' }));
    expect(box('Drinks').checked).toBe(true);
    expect(last.categoryIds).toEqual(['bread', 'drinks', 'empty']);
    await user.click(screen.getByRole('button', { name: 'Clear' }));
    expect(box('Drinks').checked).toBe(false);
    expect(last).toEqual({ categoryIds: [], variantIds: [] });
  });
});

describe('tree mapping', () => {
  const tree = buildTree(catalog);
  it('round-trips and keeps ids the tree cannot show', () => {
    const prev = { categoryIds: ['gone'], variantIds: ['hidden'] };
    const leaves = checkedLeaves({ categoryIds: ['drinks'], variantIds: ['v-loaf'] }, tree);
    expect([...leaves].sort()).toEqual(['v-hot', 'v-iced', 'v-loaf']);
    expect(toPick(leaves, tree, prev)).toEqual({ categoryIds: ['drinks', 'gone'], variantIds: ['v-loaf', 'hidden'] });
  });
  it('does not render an empty category as checked from its own leaves', () => {
    render(<Harness onValue={() => {}} />);
    within(document.body);
    expect(box('Seasonal').checked).toBe(false);
  });
});
