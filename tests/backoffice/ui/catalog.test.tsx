import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Catalog } from '../../../src/backoffice/ui/screens/Catalog';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import { loadCatalog, photoObjectPath, photoUploadPath, saveCategory, saveItem, saveItemForm, saveVariant, setClearance } from '../../../src/backoffice/services/catalog';
import { whoami } from '../../../src/backoffice/services/auth';
import { ShopProvider } from '../../../src/backoffice/ui/ShopContext';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('Catalog screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  const count = async (table: string) =>
    (await db.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;

  async function seedBase() {
    const cat = await saveCategory(deps, { name: 'Bread', sortOrder: 1, active: true });
    const item = await saveItem(deps, { name: 'Loaf', categoryId: cat.id, sortOrder: 1, active: true });
    const base = await saveVariant(deps, {
      itemId: item.id, name: 'Whole', priceSen: 500, costSen: 200, lowStockThreshold: 0, active: true,
    });
    return { cat, item, base };
  }

  async function seedMuffin(categoryId: string) {
    return saveItemForm(deps, {
      name: 'Muffin', categoryId, ingredients: 'Flour, egg', sstApplicable: true, photoUrl: null,
      variants: [
        { name: 'Original', priceSen: 600, costSen: 0, lowStockThreshold: 0, clearancePriceSen: null },
        { name: 'Chocolate', priceSen: 700, costSen: 0, lowStockThreshold: 0, clearancePriceSen: null },
      ],
      removedVariantIds: [],
      addons: [],
    });
  }

  const panel = () => screen.getByRole('dialog', { name: /item/i });

  it('is registered as a route', () => {
    expect(ROUTES.find((r) => r.path === '/catalog')?.label).toBe('Catalog');
  });

  it('adds a category from the Categories section', async () => {
    const user = userEvent.setup();
    renderBo(<Catalog />, deps);
    await user.click(await screen.findByRole('button', { name: 'Categories' }));
    await user.type(screen.getByLabelText('Category name'), 'Pastry');
    await user.click(screen.getByRole('button', { name: 'Add category' }));
    await waitFor(async () => expect(await count('categories')).toBe(1));
    expect((await db.query('select name, active from categories')).rows).toEqual([{ name: 'Pastry', active: true }]);
  });

  it('adds an item from the slide-over: price 4.50 is 450 sen, ingredients and SST saved', async () => {
    await saveCategory(deps, { name: 'Bread', sortOrder: 1, active: true });
    const user = userEvent.setup();
    renderBo(<Catalog />, deps);
    await user.click(await screen.findByRole('button', { name: '+ Add item' }));
    expect(within(panel()).queryByLabelText('Selling price')).toBeInTheDocument();
    await user.type(within(panel()).getByLabelText('Product name'), 'Croissant');
    await user.selectOptions(within(panel()).getByLabelText('Category'), 'Bread');
    await user.type(within(panel()).getByLabelText('Ingredients (optional)'), 'Flour, butter');
    expect(within(panel()).getByTestId('ingredients-count')).toHaveTextContent('13/500');
    expect(within(panel()).getByText('Shown to cashiers on the till')).toBeInTheDocument();
    expect(within(panel()).getByLabelText('SST applicable')).toBeChecked();
    await user.click(within(panel()).getByLabelText('SST applicable'));
    await user.type(within(panel()).getByLabelText('Selling price'), '4.50');
    await user.click(within(panel()).getByRole('button', { name: 'Save item' }));
    await waitFor(async () => expect(await count('variants')).toBe(1));
    expect((await db.query('select name, price_sen, cost_sen, sku from variants')).rows).toEqual([
      { name: 'Croissant', price_sen: 450, cost_sen: 0, sku: 'CROISSANT-CROISSANT' },
    ]);
    expect((await db.query('select name, ingredients, sst_applicable from items')).rows).toEqual([
      { name: 'Croissant', ingredients: 'Flour, butter', sst_applicable: false },
    ]);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const row = (await screen.findByText('Croissant')).closest('tr')!;
    expect(within(row).getByText('RM 4.50')).toBeInTheDocument();
    expect(within(row).getByText('No SST')).toBeInTheDocument();
    expect(within(row).getByText('Bread')).toBeInTheDocument();
  });

  it('saves variants with their own prices, hides the item price, and saves add-ons', async () => {
    await saveCategory(deps, { name: 'Drinks', sortOrder: 1, active: true });
    const user = userEvent.setup();
    renderBo(<Catalog />, deps);
    await user.click(await screen.findByRole('button', { name: '+ Add item' }));
    const p = within(panel());
    await user.type(p.getByLabelText('Product name'), 'Muffin');
    await user.click(p.getByRole('button', { name: '+ Add variant' }));
    expect(p.queryByLabelText('Selling price')).not.toBeInTheDocument();
    await user.type(p.getByLabelText('Variant 1 name'), 'Original');
    await user.type(p.getByLabelText('Variant 1 price'), '6');
    await user.type(p.getByLabelText('Variant 2 name'), 'Chocolate');
    await user.type(p.getByLabelText('Variant 2 price'), '7');
    await user.click(p.getByRole('button', { name: '+ Add add-on' }));
    await user.type(p.getByLabelText('Add-on 1 name'), 'Cream');
    await user.clear(p.getByLabelText('Add-on 1 price'));
    await user.type(p.getByLabelText('Add-on 1 price'), '1.50');
    await user.click(p.getByRole('button', { name: 'Save item' }));
    await waitFor(async () => expect(await count('variants')).toBe(2));
    expect((await db.query('select name, price_sen from variants order by price_sen')).rows).toEqual([
      { name: 'Original', price_sen: 600 }, { name: 'Chocolate', price_sen: 700 },
    ]);
    expect((await db.query('select name, price_sen, sort_order from item_addons')).rows).toEqual([
      { name: 'Cream', price_sen: 150, sort_order: 0 },
    ]);
  });

  it('shows inline errors and writes nothing when required fields are empty', async () => {
    await saveCategory(deps, { name: 'Bread', sortOrder: 1, active: true });
    const user = userEvent.setup();
    renderBo(<Catalog />, deps);
    await user.click(await screen.findByRole('button', { name: '+ Add item' }));
    await user.click(within(panel()).getByRole('button', { name: 'Save item' }));
    expect(within(panel()).getByText('Name is required')).toBeInTheDocument();
    expect(within(panel()).getByText('Selling price is required')).toBeInTheDocument();
    await user.type(within(panel()).getByLabelText('Selling price'), 'abc');
    expect(within(panel()).getByText('Enter an amount like 4.50')).toBeInTheDocument();
    expect(await count('items')).toBe(0);
    expect(await count('variants')).toBe(0);
  });

  it('closes the panel on Escape and on Cancel without saving', async () => {
    await saveCategory(deps, { name: 'Bread', sortOrder: 1, active: true });
    const user = userEvent.setup();
    renderBo(<Catalog />, deps);
    await user.click(await screen.findByRole('button', { name: '+ Add item' }));
    await user.type(within(panel()).getByLabelText('Product name'), 'Nope');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '+ Add item' }));
    await user.click(within(panel()).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(await count('items')).toBe(0);
  });

  it('uploads a chosen image and saves its URL', async () => {
    await saveCategory(deps, { name: 'Bread', sortOrder: 1, active: true });
    const uploaded: Array<{ type: string; ext: string }> = [];
    const withUpload: BoDeps = {
      ...deps,
      uploadPhoto: async (blob, ext) => {
        uploaded.push({ type: blob.type, ext });
        return 'https://cdn.test/product-photos/a.png';
      },
    };
    const user = userEvent.setup();
    renderBo(<Catalog />, withUpload);
    await user.click(await screen.findByRole('button', { name: '+ Add item' }));
    const p = within(panel());
    await user.type(p.getByLabelText('Product name'), 'Bun');
    await user.type(p.getByLabelText('Selling price'), '2');
    await user.upload(p.getByLabelText('Product image (optional)'), new File(['x'], 'bun.png', { type: 'image/png' }));
    expect(await p.findByAltText('Product preview')).toBeInTheDocument();
    await user.click(p.getByRole('button', { name: 'Save item' }));
    await waitFor(async () =>
      expect((await db.query('select photo_url from items')).rows).toEqual([{ photo_url: 'https://cdn.test/product-photos/a.png' }]),
    );
    expect(uploaded).toEqual([{ type: 'image/png', ext: 'png' }]);
  });

  it('uploads under the shop folder: the shop id is passed to uploadPhoto', async () => {
    await saveCategory(deps, { name: 'Bread', sortOrder: 1, active: true });
    const seen: Array<string | undefined> = [];
    const withUpload: BoDeps = {
      ...deps,
      uploadPhoto: async (_blob, _ext, shopId) => {
        seen.push(shopId);
        return 'https://cdn.test/product-photos/a.png';
      },
    };
    const w = await whoami(deps);
    const user = userEvent.setup();
    renderBo(
      <ShopProvider
        value={{ shopId: w.shopId, shopName: w.shopName, whoami: w, billingOn: true, readOnly: false, refresh: async () => undefined, switchShop: async () => undefined }}
      >
        <Catalog />
      </ShopProvider>,
      withUpload,
    );
    await user.click(await screen.findByRole('button', { name: '+ Add item' }));
    const p = within(panel());
    await user.type(p.getByLabelText('Product name'), 'Bun');
    await user.type(p.getByLabelText('Selling price'), '2');
    await user.upload(p.getByLabelText('Product image (optional)'), new File(['x'], 'bun.png', { type: 'image/png' }));
    expect(await p.findByAltText('Product preview')).toBeInTheDocument();
    await user.click(p.getByRole('button', { name: 'Save item' }));
    await waitFor(() => expect(seen).toEqual([w.shopId]));
    expect(w.shopId).toBeTruthy();
  });

  it('builds the storage path as <shopId>/<id>.<ext>, which photoObjectPath reads back', () => {
    const shop = '00000000-0000-4000-8000-000000000001';
    expect(photoUploadPath(shop, 'abc', 'png')).toBe(`${shop}/abc.png`);
    const url = `https://x.supabase.co/storage/v1/object/public/product-photos/${photoUploadPath(shop, 'abc', 'png')}`;
    expect(photoObjectPath(url)).toBe(`${shop}/abc.png`);
  });

  describe('photo clean-up in storage', () => {
    const OLD = 'https://x.supabase.co/storage/v1/object/public/product-photos/old.png';
    const NEW = 'https://x.supabase.co/storage/v1/object/public/product-photos/new.png';
    const pickImage = async (user: ReturnType<typeof userEvent.setup>) => {
      const p = within(panel());
      await user.upload(p.getByLabelText('Product image (optional)'), new File(['x'], 'a.png', { type: 'image/png' }));
      expect(await p.findByAltText('Product preview')).toBeInTheDocument();
      return p;
    };

    it('deletes the uploaded file when the catalog save fails', async () => {
      await saveCategory(deps, { name: 'Bread', sortOrder: 1, active: true });
      const deleted: string[] = [];
      const failing: BoDeps = {
        ...deps,
        gw: { ...deps.gw, rpc: async () => { throw new Error('Network down'); } },
        uploadPhoto: async () => NEW,
        deletePhoto: async (u) => void deleted.push(u),
      };
      const user = userEvent.setup();
      renderBo(<Catalog />, failing);
      await user.click(await screen.findByRole('button', { name: '+ Add item' }));
      const p0 = within(panel());
      await user.type(p0.getByLabelText('Product name'), 'Bun');
      await user.type(p0.getByLabelText('Selling price'), '2');
      const p = await pickImage(user);
      await user.click(p.getByRole('button', { name: 'Save item' }));
      expect(await p.findByText('Network down')).toBeInTheDocument();
      expect(deleted).toEqual([NEW]);
      expect(await count('items')).toBe(0);
    });

    it('deletes the old file when an image is replaced, and keeps it if the save fails', async () => {
      const { item } = await seedBase();
      await saveItem(deps, { ...item, sortOrder: 1, active: true, photoUrl: OLD });
      const deleted: string[] = [];
      const store = { uploadPhoto: async () => NEW, deletePhoto: async (u: string) => void deleted.push(u) };
      const user = userEvent.setup();
      renderBo(<Catalog />, { ...deps, ...store });
      await user.click(await screen.findByRole('button', { name: `Edit item ${item.name}` }));
      const p = await pickImage(user);
      await user.click(p.getByRole('button', { name: 'Save item' }));
      await waitFor(() => expect(deleted).toEqual([OLD]));
      expect((await db.query('select photo_url from items')).rows).toEqual([{ photo_url: NEW }]);
    });

    it('leaves the old file alone when the replacing save fails (only the new upload goes)', async () => {
      const { item } = await seedBase();
      await saveItem(deps, { ...item, sortOrder: 1, active: true, photoUrl: OLD });
      const deleted: string[] = [];
      const failing: BoDeps = {
        ...deps,
        gw: { ...deps.gw, rpc: async () => { throw new Error('Network down'); } },
        uploadPhoto: async () => NEW,
        deletePhoto: async (u) => void deleted.push(u),
      };
      const user = userEvent.setup();
      renderBo(<Catalog />, failing);
      await user.click(await screen.findByRole('button', { name: `Edit item ${item.name}` }));
      const p = await pickImage(user);
      await user.click(p.getByRole('button', { name: 'Save item' }));
      expect(await p.findByText('Network down')).toBeInTheDocument();
      expect(deleted).toEqual([NEW]);
    });

    it('maps only product-photos public URLs to object paths', () => {
      expect(photoObjectPath(OLD)).toBe('old.png');
      expect(photoObjectPath(`${OLD}?v=2`)).toBe('old.png');
      expect(photoObjectPath('data:image/png;base64,AAAA')).toBeNull();
      expect(photoObjectPath('https://x.supabase.co/storage/v1/object/public/other/old.png')).toBeNull();
      expect(photoObjectPath(null)).toBeNull();
    });
  });

  it('refuses an image that is the wrong type or too big', async () => {
    await saveCategory(deps, { name: 'Bread', sortOrder: 1, active: true });
    const user = userEvent.setup({ applyAccept: false });
    renderBo(<Catalog />, deps);
    await user.click(await screen.findByRole('button', { name: '+ Add item' }));
    const p = within(panel());
    await user.upload(p.getByLabelText('Product image (optional)'), new File(['x'], 'a.gif', { type: 'image/gif' }));
    expect(await p.findByText('Use a PNG, JPG or WEBP image')).toBeInTheDocument();
    const big = new File(['x'], 'big.png', { type: 'image/png' });
    Object.defineProperty(big, 'size', { value: 3 * 1024 * 1024 });
    await user.upload(p.getByLabelText('Product image (optional)'), big);
    expect(await p.findByText('Image must be 2 MB or smaller')).toBeInTheDocument();
    expect(p.queryByAltText('Product preview')).not.toBeInTheDocument();
  });

  it('edits an item: loads its values, and changes its price, SST and add-ons', async () => {
    const { cat, item } = await seedBase();
    await saveItem(deps, { ...item, ingredients: 'Flour', sstApplicable: false, sortOrder: 1, active: true });
    const user = userEvent.setup();
    renderBo(<Catalog />, deps);
    await user.click(await screen.findByRole('button', { name: `Edit item ${item.name}` }));
    const p = within(panel());
    expect(p.getByLabelText('Product name')).toHaveValue('Loaf');
    expect(p.getByLabelText('Category')).toHaveValue(cat.id);
    expect(p.getByLabelText('Ingredients (optional)')).toHaveValue('Flour');
    expect(p.getByLabelText('SST applicable')).not.toBeChecked();
    expect(p.getByLabelText('Selling price')).toHaveValue('5.00');
    await user.clear(p.getByLabelText('Selling price'));
    await user.type(p.getByLabelText('Selling price'), '5.50');
    await user.click(p.getByLabelText('SST applicable'));
    await user.click(p.getByRole('button', { name: '+ Add add-on' }));
    await user.type(p.getByLabelText('Add-on 1 name'), 'Butter');
    await user.click(p.getByRole('button', { name: 'Save item' }));
    await waitFor(async () => expect((await db.query('select price_sen from variants')).rows).toEqual([{ price_sen: 550 }]));
    expect((await db.query('select sst_applicable from items')).rows).toEqual([{ sst_applicable: true }]);
    expect((await db.query('select name, price_sen from item_addons')).rows).toEqual([{ name: 'Butter', price_sen: 0 }]);
    expect(await count('variants')).toBe(1);
  });

  it('sets a clearance price from the stock details, shown as a row under its base', async () => {
    const { item } = await seedBase();
    const user = userEvent.setup();
    renderBo(<Catalog />, deps);
    await user.click(await screen.findByRole('button', { name: `Edit item ${item.name}` }));
    const p = within(panel());
    await user.click(p.getByText(/Stock details/));
    await user.type(p.getByLabelText('Item clearance price (optional)'), '3');
    await user.click(p.getByRole('button', { name: 'Save item' }));
    await waitFor(async () =>
      expect((await db.query('select price_sen, cost_sen from variants where is_clearance')).rows).toEqual([{ price_sen: 300, cost_sen: 200 }]),
    );
  });

  it('shows variants under their item with a chevron, and the Show variants toggle opens all', async () => {
    const { cat } = await seedBase();
    await seedMuffin(cat.id);
    const user = userEvent.setup();
    renderBo(<Catalog />, deps);
    const chevron = await screen.findByRole('button', { name: 'Show variants of Muffin' });
    // A single-variant item has no chevron.
    expect(screen.queryByRole('button', { name: /variants of Loaf/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Chocolate')).not.toBeInTheDocument();
    await user.click(chevron);
    const row = screen.getByText('Chocolate').closest('tr')!;
    expect(row).toHaveAttribute('data-variant');
    expect(within(row).getByText('RM 7.00')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide variants of Muffin' })).toHaveAttribute('aria-expanded', 'true');
    await user.click(screen.getByRole('button', { name: 'Hide variants of Muffin' }));
    expect(screen.queryByText('Chocolate')).not.toBeInTheDocument();
    await user.click(screen.getByLabelText('Show variants'));
    expect(screen.getByText('Chocolate')).toBeInTheDocument();
    expect(screen.getByText('Original')).toBeInTheDocument();
  });

  it('filters by category, status and search (name or code), with a live count', async () => {
    const { cat } = await seedBase();
    const cake = await saveCategory(deps, { name: 'Cakes', sortOrder: 2, active: true });
    await seedMuffin(cake.id);
    await saveItem(deps, { name: 'Old Bun', categoryId: cat.id, sortOrder: 3, active: false });
    const user = userEvent.setup();
    renderBo(<Catalog />, deps);
    await screen.findByText('Loaf');
    const badge = screen.getByTestId('item-count');
    expect(badge).toHaveTextContent('2');
    expect(screen.queryByText('Old Bun')).not.toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Category'), 'Cakes');
    expect(screen.queryByText('Loaf')).not.toBeInTheDocument();
    expect(badge).toHaveTextContent('1');
    await user.selectOptions(screen.getByLabelText('Category'), 'All');
    await user.selectOptions(screen.getByLabelText('Status'), 'Hidden');
    expect(screen.getByText('Old Bun')).toBeInTheDocument();
    expect(badge).toHaveTextContent('1');
    await user.selectOptions(screen.getByLabelText('Status'), 'All');
    expect(badge).toHaveTextContent('3');
    await user.type(screen.getByLabelText('Search'), 'muff');
    expect(badge).toHaveTextContent('1');
    await user.clear(screen.getByLabelText('Search'));
    await user.type(screen.getByLabelText('Search'), 'loaf-whole');
    expect(screen.getByText('Loaf')).toBeInTheDocument();
    expect(badge).toHaveTextContent('1');
  });

  it('highlights a selected row and can hide the selected items', async () => {
    const { item } = await seedBase();
    const user = userEvent.setup();
    renderBo(<Catalog />, deps);
    const row = (await screen.findByText(item.name)).closest('tr')!;
    expect(row.className).toContain('hover:bg-surface');
    await user.click(screen.getByLabelText(`Select ${item.name}`));
    expect(row).toHaveAttribute('data-selected', 'true');
    expect(row.className).toContain('bg-raised');
    await user.click(screen.getByRole('button', { name: 'Hide selected' }));
    await waitFor(async () => expect((await db.query('select active from items')).rows).toEqual([{ active: false }]));
  });

  it('hides an item (its variants stay as they are), and Unhide restores the item', async () => {
    const { item, base } = await seedBase();
    await setClearance(deps, base.id, { priceSen: 300 });
    const user = userEvent.setup();
    renderBo(<Catalog />, deps);
    await user.click(await screen.findByRole('button', { name: `Hide item ${item.name}` }));
    await waitFor(async () =>
      expect((await db.query('select active from items')).rows).toEqual([{ active: false }]),
    );
    expect((await db.query('select count(*)::int as n from variants where active')).rows[0]).toEqual({ n: 2 });
    await waitFor(() => expect(screen.queryByText(item.name)).not.toBeInTheDocument());
    await user.selectOptions(screen.getByLabelText('Status'), 'Hidden');
    await user.click(await screen.findByRole('button', { name: `Unhide item ${item.name}` }));
    await waitFor(async () => expect((await db.query('select active from items')).rows).toEqual([{ active: true }]));
  });

  it('lists archived variants in the panel and Restore brings one back on save', async () => {
    const cake = await saveCategory(deps, { name: 'Cakes', sortOrder: 2, active: true });
    const muffin = await seedMuffin(cake.id);
    const choc = (await loadCatalog(deps)).variants.find((v) => v.name === 'Chocolate')!;
    await saveVariant(deps, { ...choc, active: false });
    const user = userEvent.setup();
    renderBo(<Catalog />, deps);
    await user.click(await screen.findByRole('button', { name: `Edit item ${muffin.name}` }));
    const p = within(panel());
    expect(p.queryByLabelText('Variant 2 name')).not.toBeInTheDocument();
    await user.click(p.getByText(/Archived variants/));
    await user.click(p.getByRole('button', { name: 'Restore variant Chocolate' }));
    expect(p.queryByText(/Archived variants/)).not.toBeInTheDocument();
    await user.click(p.getByRole('button', { name: 'Save item' }));
    await waitFor(async () =>
      expect((await db.query('select active from variants where name = $1', ['Chocolate'])).rows).toEqual([{ active: true }]),
    );
  });

  it('refuses to archive a category that has active items and says why', async () => {
    const { cat } = await seedBase();
    const user = userEvent.setup();
    renderBo(<Catalog />, deps);
    await user.click(await screen.findByRole('button', { name: 'Categories' }));
    await user.click(await screen.findByRole('button', { name: `Archive category ${cat.name}` }));
    expect(await screen.findByText('Archive or move its items first')).toBeInTheDocument();
    expect((await db.query('select active from categories')).rows).toEqual([{ active: true }]);
  });
});
