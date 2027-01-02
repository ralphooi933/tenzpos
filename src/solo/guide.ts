// The setup steps: where each is done in the back office, what is done, and where the person was. Saved on the device, so it can
// be left and taken up again.
import type { PGlite } from '@electric-sql/pglite';
import { loadPrinterConfig } from '../counter/printing/config';
import type { Deps } from '../counter/services/deps';
import { loadState } from './backup/service';
import { loadPlannedCounts } from '../counter/services/events';
import { appMode, type Edition } from '../shared/mode';

export type StepId = 'shop' | 'items' | 'staff' | 'stock' | 'qr' | 'printer' | 'backup' | 'sale' | 'books' | 'start';

export interface Step {
  id: StepId;
  title: string;
  /** What to do, in a line. The button it names is the one the page points at (data-guide). */
  how: string;
  /** The back-office screen it is done on. Null: on the counter. */
  path: string | null;
  optional?: boolean;
}

export const STEPS: ReadonlyArray<Step> = [
  { id: 'shop', title: 'Name your shop', how: 'Check your shop name and address for the receipt, then tap Save business settings.', path: '/settings' },
  { id: 'items', title: 'Add your menu', how: 'Upload your own menu, add items one by one, or start with a sample.', path: '/catalog' },
  { id: 'staff', title: 'Add your staff', how: 'Type a name and a 6-number PIN, then tap Add staff. Working alone? Skip this.', path: '/staff', optional: true },
  { id: 'printer', title: 'Connect your printer', how: 'Turn the printer on, then choose how it is connected. No printer? Do this later.', path: '/settings/printer', optional: true },
  { id: 'backup', title: 'Set up backup', how: 'Choose where to keep a copy of your shop, then set a password.', path: '/settings/backup' },
  { id: 'books', title: 'Bookkeeping', how: 'Choose the first day to record, then tap Start bookkeeping. You can also do this another day.', path: '/books', optional: true },
  { id: 'sale', title: 'Make a test sale', how: 'Go to the counter and sell something to yourself. You can refund it afterwards.', path: null },
];

const shared = (id: StepId): Step => STEPS.find((s) => s.id === id)!;

/** An event or market stall: the same shop underneath, asked in the order a stall is set up. */
const EVENT_STEPS: ReadonlyArray<Step> = [
  { ...shared('shop'), title: 'Name your stall', how: 'Check your stall name for the receipt, then tap Save business settings.' },
  { ...shared('items'), title: 'Make your quick menu', how: 'Upload your own menu, add items one by one, or start with a sample. A few is enough.' },
  { id: 'stock', title: 'Say how many you brought', how: 'Type the numbers, then tap Save the numbers. The counter counts down as you sell.', path: '/event/counts', optional: true },
  { id: 'qr', title: 'Add your payment QR picture', how: 'Save the QR picture from your bank app, then tap Add picture.', path: '/event', optional: true },
  shared('printer'),
  shared('backup'),
  shared('sale'),
  { id: 'start', title: 'Start your event', how: 'On the counter, fill in the event name, dates and starting cash, then tap Start event.', path: null },
];

export const stepsFor = (edition: Edition): ReadonlyArray<Step> => (edition === 'event' ? EVENT_STEPS : STEPS);

export interface GuideProgress {
  /** The step last opened: the guide opens there again. */
  step: StepId;
  skipped: StepId[];
  /** The setup bar is showing in the back office. */
  open: boolean;
  /** The checklist on Home was put away. */
  reminderDismissed: boolean;
  /** What the sample menu added, so it can be taken away again. */
  sample: { itemIds: string[]; categoryIds: string[] } | null;
}

export interface GuideStep extends Step {
  done: boolean;
  skipped: boolean;
}

const KEY = 'soloGuide';
const EMPTY: GuideProgress = { step: 'items', skipped: [], open: false, reminderDismissed: false, sample: null };

export async function loadProgress(deps: Deps): Promise<GuideProgress> {
  const v = (await deps.db.meta.get(KEY))?.value as Partial<GuideProgress> | undefined;
  return { ...EMPTY, ...v };
}

export async function saveProgress(deps: Deps, patch: Partial<GuideProgress>): Promise<GuideProgress> {
  return deps.db.transaction('rw', deps.db.meta, async () => {
    const next = { ...(await loadProgress(deps)), ...patch };
    await deps.db.meta.put({ key: KEY, value: next });
    return next;
  });
}

/** Counts from the shop's own records: what was just saved in the back office is there before the counter has fetched it. */
export interface OfficeCounts {
  items: number;
  staff: number;
  qr: number;
  books: number;
}
export async function officeCounts(db: PGlite): Promise<OfficeCounts> {
  const r = await db.query<OfficeCounts>(
    `select (select count(*)::int from variants v join items i on i.id = v.item_id and i.shop_id = v.shop_id where v.active and i.active) as items,
            (select count(*)::int from staff where active) as staff,
            (select count(*)::int from payment_types where qr_image_url is not null) as qr,
            (select count(*)::int from books_settings) as books`,
  );
  return r.rows[0]!;
}

/**
 * What is done is read from the shop itself, so it is right however the person got there. `office`: officeCounts(). They are read
 * outside: waiting for the shop's records inside a live query of the counter's makes the counter refuse to save.
 */
export async function guideSteps(deps: Deps, office?: OfficeCounts): Promise<GuideStep[]> {
  const [progress, items, staff, printer, sales, backup, planned, counted, qr, events] = await Promise.all([
    loadProgress(deps),
    deps.db.variants.filter((v) => v.active).count(),
    deps.db.staff.filter((s) => s.active).count(),
    loadPrinterConfig(deps),
    deps.db.sales.count(),
    loadState(deps),
    loadPlannedCounts(deps),
    deps.db.eventItems.filter((i) => i.brought !== null).count(),
    deps.db.paymentTypes.filter((t) => !!t.qrImageUrl).count(),
    deps.db.events.count(),
  ]);
  const done: Record<StepId, boolean> = {
    shop: (office?.staff ?? staff) > 0,
    items: (office?.items ?? items) > 0,
    staff: (office?.staff ?? staff) > 1,
    printer: printer !== null,
    backup: backup.lastGoodAt !== null,
    sale: sales > 0,
    stock: counted > 0 || Object.keys(planned).length > 0,
    qr: (office?.qr ?? qr) > 0,
    books: (office?.books ?? 0) > 0,
    start: events > 0,
  };
  return stepsFor(appMode().edition).map((s) => ({ ...s, done: done[s.id], skipped: progress.skipped.includes(s.id) }));
}

/** The next step still to do: the ones after `id` first, then any before it. Null: nothing is left. */
export function nextStep(steps: GuideStep[], id: StepId): GuideStep | null {
  const i = steps.findIndex((s) => s.id === id);
  return [...steps.slice(i + 1), ...steps.slice(0, Math.max(i, 0))].find((s) => !s.done && !s.skipped) ?? null;
}
