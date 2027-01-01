import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Promotions } from '../../../src/backoffice/ui/screens/Promotions';
import { ROUTES } from '../../../src/backoffice/ui/routes';
import { getCampaign, listCampaigns, saveCampaign, type ConditionInput } from '../../../src/backoffice/services/promotions';
import { loadCatalog, saveCategory, saveItemForm } from '../../../src/backoffice/services/catalog';
import type { BoDeps } from '../../../src/backoffice/deps';
import { GatewayError } from '../../../src/backoffice/data/gateway';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

/** The first save reaches the server, but its answer is lost. */
const loseFirst = (d: BoDeps, name: string): BoDeps => {
  let lost = false;
  const rpc = d.gw.rpc.bind(d.gw);
  return { ...d, gw: { ...d.gw, rpc: (async (n: string, a?: Record<string, unknown>) => {
    const r = await rpc(n, a);
    if (n === name && !lost) { lost = true; throw new GatewayError('network', 'Failed to fetch'); }
    return r;
  }) as typeof d.gw.rpc } };
};

afterEach(cleanup);

describe('Promotion screen', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  const base = {
    description: '', triggerType: 'making_order' as const, startsAt: '2020-01-01T00:00:00.000Z', endsAt: null,
    timeLimitationType: 'all_time' as const, daysOfWeek: null, startTime: null, endTime: null,
    targetAudienceType: 'all' as const, targetAudienceConfig: {}, locationScope: 'all' as const, locationIds: [],
    promotionImage: null, active: true, isDraft: false,
  };
  const bill = {
    name: 'Bill 10%', discountType: 'bill_discount' as const, rule: { type: 'percent_off' as const, bp: 1000 },
    scope: { kind: 'cart' as const }, optionalSettings: {},
  };
  const make = (name: string, over: Record<string, unknown> = {}, conditions: ConditionInput[] = [bill]) =>
    saveCampaign(deps, { ...base, name, ...over }, conditions);

  async function seedCatalog() {
    const cat = await saveCategory(deps, { name: 'Bread', sortOrder: 1, active: true });
    await saveItemForm(deps, {
      name: 'Loaf', categoryId: cat.id, ingredients: '', sstApplicable: true, photoUrl: null,
      variants: [{ name: 'Loaf', priceSen: 500, costSen: 0, lowStockThreshold: 0, clearancePriceSen: null }],
      removedVariantIds: [], addons: [],
    });
    await saveItemForm(deps, {
      name: 'Coffee', categoryId: cat.id, ingredients: '', sstApplicable: true, photoUrl: null,
      variants: [{ name: 'Coffee', priceSen: 300, costSen: 0, lowStockThreshold: 0, clearancePriceSen: null }],
      removedVariantIds: [], addons: [],
    });
  }

  const row = async (name: string) => (await screen.findByText(name)).closest('tr')!;

  it('is registered as the Promotion route', () => {
    expect(ROUTES.find((r) => r.path === '/promotions')?.label).toBe('Promotions');
  });

  it('a new campaign saved again after a lost answer is there once, with what was typed last', async () => {
    const user = userEvent.setup();
    renderBo(<Promotions />, loseFirst(deps, 'bo_save_campaign'));
    await user.click(await screen.findByRole('button', { name: '+ Create Campaign' }));
    await user.type(await screen.findByLabelText(/^Campaign name/), 'Raya');
    await user.click(screen.getByRole('button', { name: 'Save as draft' }));
    await screen.findByRole('alert');
    await user.type(screen.getByLabelText(/^Campaign name/), ' sale');
    await user.click(screen.getByRole('button', { name: 'Save as draft' }));
    expect(await screen.findByText('Raya sale')).toBeInTheDocument();
    expect((await listCampaigns(deps)).length).toBe(1);
  });

  it('shows an empty state', async () => {
    renderBo(<Promotions />, deps);
    expect(await screen.findByText('No campaigns yet.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Promotions' })).toBeInTheDocument();
  });

  it('lists campaigns with status, type and summary', async () => {
    await make('Everyday');
    await make('Off one', { active: false });
    await make('Soon', { startsAt: '2999-01-01T00:00:00.000Z' });
    await make('Old', { endsAt: '2021-01-01T00:00:00.000Z' });
    await make('Unfinished', { isDraft: true });
    renderBo(<Promotions />, deps);
    expect(within(await row('Everyday')).getByText('Active')).toBeInTheDocument();
    expect(within(await row('Off one')).getByText('Disabled')).toBeInTheDocument();
    expect(within(await row('Soon')).getByText('Scheduled')).toBeInTheDocument();
    expect(within(await row('Old')).getByText('Expired')).toBeInTheDocument();
    expect(within(await row('Unfinished')).getByText('Draft')).toBeInTheDocument();
    const everyday = within(await row('Everyday'));
    expect(everyday.getByText('Bill discount')).toBeInTheDocument();
    expect(everyday.getByText('01/01/2020 08:00 – Never ends')).toBeInTheDocument();
    expect(everyday.getByText('10% off')).toBeInTheDocument();
  });

  it('filters by type and searches by name', async () => {
    const user = userEvent.setup();
    await make('Everyday');
    await seedCatalog();
    const c = (await loadCatalog(deps)).categories[0]!;
    await make('Combo night', {}, [
      { name: 'Combo', discountType: 'combo', rule: { type: 'bundle_price', qty: 2, sen: 800 }, scope: { kind: 'items', variantIds: [], categoryIds: [c.id] }, optionalSettings: {} },
    ]);
    renderBo(<Promotions />, deps);
    await screen.findByText('Everyday');
    await user.selectOptions(screen.getByLabelText('Type'), 'combo');
    expect(screen.queryByText('Everyday')).toBeNull();
    expect(screen.getByText('Combo night')).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Type'), 'all');
    await user.type(screen.getByLabelText('Search'), 'every');
    expect(screen.getByText('Everyday')).toBeInTheDocument();
    expect(screen.queryByText('Combo night')).toBeNull();
    await user.clear(screen.getByLabelText('Search'));
    await user.type(screen.getByLabelText('Search'), 'zzz');
    expect(screen.getByText('No campaigns match.')).toBeInTheDocument();
  });

  it('switches a campaign off', async () => {
    const c = await make('Everyday');
    const user = userEvent.setup();
    renderBo(<Promotions />, deps);
    const sw = await screen.findByRole('switch', { name: 'Everyday on or off' });
    expect(sw).toHaveAttribute('aria-checked', 'true');
    await user.click(sw);
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Everyday on or off' })).toHaveAttribute('aria-checked', 'false'));
    expect((await getCampaign(deps, c.campaign.id))!.campaign.active).toBe(false);
  });

  it('shows each tablet’s last sync in the Force Sync popover', async () => {
    const user = userEvent.setup();
    renderBo(<Promotions />, deps);
    await screen.findByText('No campaigns yet.');
    await user.click(screen.getByRole('button', { name: 'Force Sync' }));
    const pop = await screen.findByRole('dialog', { name: 'Tablet sync status' });
    expect(within(pop).getByText('Tap Sync on the tablet to fetch changes now.')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Tablet sync status' })).toBeNull();
  });

  it('duplicates with a chosen name and opens the copy in the wizard', async () => {
    await make('Everyday');
    const user = userEvent.setup();
    renderBo(<Promotions />, deps);
    await user.click(await screen.findByRole('button', { name: 'Duplicate Everyday' }));
    const dlg = await screen.findByRole('dialog');
    const input = within(dlg).getByLabelText('Name of the copy');
    expect(input).toHaveValue('Copy of Everyday');
    await user.clear(input);
    await user.type(input, 'Everyday again');
    await user.click(within(dlg).getByRole('button', { name: 'Duplicate' }));
    expect(await screen.findByRole('heading', { name: 'Edit campaign' })).toBeInTheDocument();
    expect(screen.getByLabelText('Campaign name')).toHaveValue('Everyday again');
    const saved = (await listCampaigns(deps)).find((r) => r.campaign.name === 'Everyday again')!;
    expect(saved.campaign.isDraft).toBe(true);
    expect(saved.conditions).toHaveLength(1);
  });

  it('clears any stored campaign image on save', async () => {
    await make('Pictured', { promotionImage: 'https://x.test/a.png' });
    const user = userEvent.setup();
    renderBo(<Promotions />, deps);
    await user.click(await screen.findByRole('button', { name: 'Edit Pictured' }));
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    await screen.findByRole('status');
    const row = (await listCampaigns(deps)).find((r) => r.campaign.name === 'Pictured')!;
    expect(row.campaign.promotionImage).toBeNull();
  });

  it('keeps a duplicate Off after a full save until the owner flips the switch', async () => {
    await make('Everyday');
    const user = userEvent.setup();
    renderBo(<Promotions />, deps);
    await user.click(await screen.findByRole('button', { name: 'Duplicate Everyday' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Duplicate' }));
    await screen.findByRole('heading', { name: 'Edit campaign' });
    const sw = screen.getByRole('switch', { name: 'Campaign on or off' });
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('active-state')).toHaveTextContent('Off');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('status');
    let copy = (await listCampaigns(deps)).find((r) => r.campaign.name === 'Copy of Everyday')!;
    expect(copy.campaign).toMatchObject({ isDraft: false, active: false });

    // Open it again, flip the switch, save: now On.
    await user.click(await screen.findByRole('button', { name: 'Edit Copy of Everyday' }));
    await user.click(await screen.findByRole('switch', { name: 'Campaign on or off' }));
    expect(screen.getByTestId('active-state')).toHaveTextContent('On');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('status');
    copy = (await listCampaigns(deps)).find((r) => r.campaign.name === 'Copy of Everyday')!;
    expect(copy.campaign.active).toBe(true);
  });

  it('closes the duplicate prompt with Esc', async () => {
    await make('Everyday');
    const user = userEvent.setup();
    renderBo(<Promotions />, deps);
    await user.click(await screen.findByRole('button', { name: 'Duplicate Everyday' }));
    await screen.findByRole('dialog');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await listCampaigns(deps)).toHaveLength(1);
  });

  it('deletes only after confirming, naming the campaign', async () => {
    await make('Everyday');
    const user = userEvent.setup();
    renderBo(<Promotions />, deps);
    await user.click(await screen.findByRole('button', { name: 'Delete Everyday' }));
    expect(within(await screen.findByRole('dialog')).getByText(/Delete "Everyday"/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await listCampaigns(deps)).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Delete Everyday' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Confirm' }));
    await screen.findByText('No campaigns yet.');
    expect(await listCampaigns(deps)).toHaveLength(0);
  });

  describe('wizard', () => {
    const open = async () => {
      const user = userEvent.setup();
      renderBo(<Promotions />, deps);
      await screen.findByText('No campaigns yet.');
      await user.click(screen.getByRole('button', { name: '+ Create Campaign' }));
      await screen.findByRole('heading', { name: 'Create campaign' });
      return user;
    };
    const next = (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole('button', { name: 'Next' }));
    const addCondition = async (user: ReturnType<typeof userEvent.setup>, type: string) => {
      await user.click(screen.getByRole('button', { name: '+ Add discount condition' }));
      await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: new RegExp(type) }));
    };

    it('keeps state across steps and updates the summary live', async () => {
      const user = await open();
      const summary = within(screen.getByRole('complementary', { name: 'Summary' }));
      expect(summary.getByText('Not set yet')).toBeInTheDocument();
      expect(summary.getByText('25/11/2026 – Never ends')).toBeInTheDocument();
      expect(summary.getByText('All locations (includes new locations added in the future)')).toBeInTheDocument();
      await user.type(screen.getByLabelText('Campaign name'), 'Tea time');
      expect(summary.getByText('Tea time')).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('End date (optional)'), { target: { value: '2026-12-31' } });
      expect(summary.getByText('25/11/2026 – 31/12/2026')).toBeInTheDocument();
      expect(screen.getByTestId('description-count')).toHaveTextContent('0/500');
      await user.type(screen.getByLabelText('Description (optional)'), 'Hello');
      expect(screen.getByTestId('description-count')).toHaveTextContent('5/500');

      await next(user);
      expect(screen.getByRole('heading', { name: 'Discount' })).toHaveFocus();
      await addCondition(user, 'Bill discount');
      await user.type(screen.getByLabelText('Percentage off'), '15');
      expect(summary.getByText('Bill discount | 15% off | No minimum spend')).toBeInTheDocument();

      await next(user);
      await user.click(screen.getByRole('radio', { name: /Custom date\/time/ }));
      await user.click(screen.getByRole('checkbox', { name: 'Sat' }));
      expect(summary.getByText('Sat')).toBeInTheDocument();
      expect(screen.getByRole('radio', { name: /Member segment/ })).toBeDisabled();
      expect(screen.getByRole('radio', { name: /Selected locations/ })).toBeDisabled();

      await user.click(screen.getByRole('button', { name: 'Back' }));
      await user.click(screen.getByRole('button', { name: 'Back' }));
      expect(screen.getByLabelText('Campaign name')).toHaveValue('Tea time');
      expect(screen.getByLabelText('Description (optional)')).toHaveValue('Hello');
      await next(user);
      expect(screen.getByLabelText('Percentage off')).toHaveValue('15');
    });

    it('shows optional-setting inputs only when ticked', async () => {
      const user = await open();
      await next(user);
      await addCondition(user, 'Item discount');
      const card = within(screen.getByRole('region', { name: 'Discount condition 1' }));
      expect(card.queryByLabelText('Minimum spend (RM)')).toBeNull();
      await user.click(card.getByRole('checkbox', { name: /Minimum spend/ }));
      await user.type(card.getByLabelText('Minimum spend (RM)'), '20');
      await user.click(card.getByRole('checkbox', { name: /Capped at/ }));
      await user.type(card.getByLabelText('Cap (RM)'), '5');
      await user.click(card.getByRole('checkbox', { name: /Max set discount/ }));
      expect(card.getByLabelText('Max sets per bill')).toBeInTheDocument();
      const summary = within(screen.getByRole('complementary', { name: 'Summary' }));
      expect(summary.getByText(/Minimum spend RM 20\.00 \| Capped at RM 5\.00 \| Max 1 set$/)).toBeInTheDocument();
      await user.click(card.getByRole('checkbox', { name: /Minimum spend/ }));
      expect(card.queryByLabelText('Minimum spend (RM)')).toBeNull();
    });

    it('blocks Save until valid, shows errors inline and on the step badge, and offers a draft', async () => {
      const user = await open();
      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText('Campaign name is required')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /General information/ })).toHaveTextContent('1');
      expect(await listCampaigns(deps)).toHaveLength(0);

      await user.type(screen.getByLabelText('Campaign name'), 'Half done');
      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText('Add at least one discount condition')).toBeInTheDocument();
      expect(await listCampaigns(deps)).toHaveLength(0);

      await user.click(screen.getByRole('button', { name: 'Save as draft' }));
      await screen.findByRole('status');
      const [saved] = await listCampaigns(deps);
      expect(saved!.campaign).toMatchObject({ name: 'Half done', isDraft: true });
      expect(within(await row('Half done')).getByText('Draft')).toBeInTheDocument();
    });

    it('starts a new campaign On and lets the owner save it Off', async () => {
      await seedCatalog();
      const user = await open();
      expect(screen.getByRole('switch', { name: 'Campaign on or off' })).toHaveAttribute('aria-checked', 'true');
      await user.click(screen.getByRole('switch', { name: 'Campaign on or off' }));
      expect(screen.getByTestId('active-state')).toHaveTextContent('Off');
      await user.type(screen.getByLabelText('Campaign name'), 'Quiet one');
      await next(user);
      await addCondition(user, 'Bill discount');
      await user.type(screen.getByLabelText('Percentage off'), '5');
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await screen.findByRole('status');
      const [saved] = await listCampaigns(deps);
      expect(saved!.campaign).toMatchObject({ name: 'Quiet one', isDraft: false, active: false });
    });

    it('rejects an end date before the start date', async () => {
      const user = await open();
      await user.type(screen.getByLabelText('Campaign name'), 'Backwards');
      fireEvent.change(screen.getByLabelText('End date (optional)'), { target: { value: '2026-01-01' } });
      await next(user);
      await user.click(screen.getByRole('button', { name: 'Back' }));
      expect(await screen.findByText('End date must not be before the start date')).toBeInTheDocument();
    });

    it('creates a campaign with two conditions and saves the right payload', async () => {
      await seedCatalog();
      const user = await open();
      await user.type(screen.getByLabelText('Campaign name'), 'Lunch deal');
      fireEvent.change(screen.getByLabelText('End date (optional)'), { target: { value: '2026-12-31' } });
      await next(user);

      await addCondition(user, 'Combo');
      let card = within(screen.getByRole('region', { name: 'Discount condition 1' }));
      await user.click(card.getByRole('button', { name: /Choose items/ }));
      await user.click(await card.findByRole('checkbox', { name: 'Bread' }));
      await user.click(card.getByRole('button', { name: /Done/ }));
      await user.clear(card.getByLabelText('Quantity (N)'));
      await user.type(card.getByLabelText('Quantity (N)'), '2');
      await user.type(card.getByLabelText('Combo price (RM)'), '6');

      await addCondition(user, 'Bill discount');
      card = within(screen.getByRole('region', { name: 'Discount condition 2' }));
      await user.type(card.getByLabelText('Percentage off'), '5');
      await user.click(card.getByRole('checkbox', { name: /Minimum spend/ }));
      await user.type(card.getByLabelText('Minimum spend (RM)'), '30');

      // Reorder: bill discount first.
      await user.click(screen.getByRole('button', { name: 'Move condition 2 up' }));
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await screen.findByRole('status');

      const [saved] = await listCampaigns(deps);
      expect(saved!.campaign).toMatchObject({
        name: 'Lunch deal', isDraft: false, active: true, timeLimitationType: 'all_time',
        startsAt: '2026-11-24T16:00:00.000Z', endsAt: '2026-12-31T16:00:00.000Z',
        targetAudienceType: 'all', locationScope: 'all', triggerType: 'making_order',
      });
      expect(saved!.conditions.map((c) => c.discountType)).toEqual(['bill_discount', 'combo']);
      expect(saved!.conditions[0]).toMatchObject({
        rule: { type: 'percent_off', bp: 500 }, scope: { kind: 'cart' }, optionalSettings: { minSpendSen: 3000 },
      });
      expect(saved!.conditions[1]).toMatchObject({ rule: { type: 'bundle_price', qty: 2, sen: 600 } });
      expect(saved!.conditions[1]!.scope).toMatchObject({ kind: 'items', categoryIds: [(await loadCatalog(deps)).categories[0]!.id] });
      expect(within(await row('Lunch deal')).getByText('Active')).toBeInTheDocument();
    });

    it('asks before discarding changes', async () => {
      const user = await open();
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(await screen.findByText('No campaigns yet.')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: '+ Create Campaign' }));
      await user.type(await screen.findByLabelText('Campaign name'), 'x');
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      await screen.findByRole('dialog');
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.getByLabelText('Campaign name')).toHaveValue('x');
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Confirm' }));
      expect(await screen.findByText('No campaigns yet.')).toBeInTheDocument();
    });

    it('confirms before removing a condition', async () => {
      const user = await open();
      await next(user);
      await addCondition(user, 'Bill discount');
      await user.click(screen.getByRole('button', { name: 'Remove condition 1' }));
      await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
      expect(screen.getByRole('region', { name: 'Discount condition 1' })).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Remove condition 1' }));
      await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Confirm' }));
      expect(screen.queryByRole('region', { name: 'Discount condition 1' })).toBeNull();
    });

    it('offers the payment discount as coming later', async () => {
      const user = await open();
      await next(user);
      await user.click(screen.getByRole('button', { name: '+ Add discount condition' }));
      const dlg = within(await screen.findByRole('dialog'));
      expect(dlg.getByRole('button', { name: /Payment discount/ })).toBeDisabled();
      expect(dlg.getByText('Coming later')).toBeInTheDocument();
    });

    it('loads an existing campaign, keeps its optional settings, and shows analytics', async () => {
      const saved = await make('Everyday', { description: 'Always on' }, [
        { ...bill, optionalSettings: { minSpendSen: 2000, capSen: 500 } },
      ]);
      const user = userEvent.setup();
      renderBo(<Promotions />, deps);
      await user.click(await screen.findByRole('button', { name: 'Edit Everyday' }));
      expect(await screen.findByRole('heading', { name: 'Edit campaign' })).toBeInTheDocument();
      expect(screen.getByLabelText('Campaign name')).toHaveValue('Everyday');
      expect(screen.getByLabelText('Description (optional)')).toHaveValue('Always on');
      const summary = within(screen.getByRole('complementary', { name: 'Summary' }));
      expect(summary.getByText('Bill discount | 10% off | Minimum spend RM 20.00 | Capped at RM 5.00')).toBeInTheDocument();
      const analytics = within(await screen.findByRole('region', { name: 'Analytics' }));
      expect(await analytics.findByText('Sales count')).toBeInTheDocument();
      expect(analytics.getByText('Revenue')).toBeInTheDocument();
      expect(analytics.getByText('Discount given')).toBeInTheDocument();
      expect(analytics.getByText('Units discounted')).toBeInTheDocument();

      await next(user);
      const card = within(screen.getByRole('region', { name: 'Discount condition 1' }));
      await user.click(card.getByRole('button', { name: /Bill discount/ }));
      expect(card.getByRole('checkbox', { name: /Minimum spend/ })).toBeChecked();
      expect(card.getByLabelText('Minimum spend (RM)')).toHaveValue('20.00');
      expect(card.getByLabelText('Cap (RM)')).toHaveValue('5.00');

      await user.click(screen.getByRole('button', { name: 'Save' }));
      await screen.findByRole('status');
      const after = (await getCampaign(deps, saved.campaign.id))!;
      expect(after.conditions[0]!.optionalSettings).toEqual({ minSpendSen: 2000, capSen: 500 });
      expect(after.campaign.startsAt).toBe(saved.campaign.startsAt);
    });

    it('has no analytics for a new campaign', async () => {
      await open();
      expect(screen.queryByRole('region', { name: 'Analytics' })).toBeNull();
    });

    it('opens the analytics button focused on the analytics', async () => {
      await make('Everyday');
      const user = userEvent.setup();
      renderBo(<Promotions />, deps);
      await user.click(await screen.findByRole('button', { name: 'Analytics for Everyday' }));
      const region = await screen.findByRole('region', { name: 'Analytics' });
      await waitFor(() => expect(region).toHaveFocus());
    });
  });
});
