// The setup guide: the steps, what is done, and where the person was. Saved on the tablet, so it can be left and taken up again.
import { loadPrinterConfig } from '../counter/printing/config';
import type { Deps } from '../counter/services/deps';
import { loadState } from './backup/service';
import { loadPlannedCounts } from '../counter/services/events';
import { appMode, type Edition } from '../shared/mode';

export type StepId = 'shop' | 'items' | 'staff' | 'stock' | 'qr' | 'printer' | 'backup' | 'sale' | 'books' | 'start';

export interface Step {
  id: StepId;
  title: string;
  why: string;
}

export const STEPS: ReadonlyArray<Step> = [
  { id: 'shop', title: 'Name your shop and set your owner PIN', why: 'Your name goes on every receipt, and your PIN keeps your shop’s figures private.' },
  { id: 'items', title: 'Add your first items', why: 'The counter can only sell what is on your menu.' },
  { id: 'staff', title: 'Add staff (optional)', why: 'With their own PIN, you can see who made each sale.' },
  { id: 'printer', title: 'Connect your receipt printer (optional)', why: 'Customers who want a receipt can have one straight away.' },
  { id: 'backup', title: 'Set up backup', why: 'A backup keeps your records if the tablet is lost or broken.' },
  { id: 'sale', title: 'Make a test sale', why: 'Try it once now, so the first real customer is easy.' },
  { id: 'books', title: 'Keep your books (optional)', why: 'Your sales, stock and cash are written into accounts for you, ready for your accountant.' },
];

const shared = (id: StepId): Step => STEPS.find((s) => s.id === id)!;

/** An event or market stall: the same shop underneath, asked in the order a stall is set up. */
const EVENT_STEPS: ReadonlyArray<Step> = [
  { id: 'shop', title: 'Name your stall and set your owner PIN', why: 'Your name goes on every receipt, and your PIN keeps your figures private.' },
  { id: 'items', title: 'Make your quick menu', why: 'A few big buttons is all you need. The counter can only sell what is on it.' },
  { id: 'stock', title: 'Say how many you brought', why: 'The buttons count down as you sell, and show when something is running out.' },
  { id: 'qr', title: 'Add your payment QR picture', why: 'Customers scan it on your screen to pay by DuitNow or e-wallet.' },
  shared('printer'),
  shared('backup'),
  shared('sale'),
  { id: 'start', title: 'Start your event', why: 'Each day is opened and closed with a cash count, and you get one report for the whole event.' },
];

export const stepsFor = (edition: Edition): ReadonlyArray<Step> => (edition === 'event' ? EVENT_STEPS : STEPS);

export interface GuideProgress {
  /** The step last opened: the guide opens there again. */
  step: StepId;
  skipped: StepId[];
  reminderDismissed: boolean;
  /** Bookkeeping was opened from the guide. */
  booksSeen?: boolean;
  /** What the sample menu added, so it can be taken away again. */
  sample: { itemIds: string[]; categoryIds: string[] } | null;
}

export interface GuideStep {
  id: StepId;
  title: string;
  why: string;
  done: boolean;
  skipped: boolean;
}

const KEY = 'soloGuide';
const EMPTY: GuideProgress = { step: 'items', skipped: [], reminderDismissed: false, sample: null };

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

/** What is done is read from the shop itself, so it is right however the person got there. */
export async function guideSteps(deps: Deps): Promise<GuideStep[]> {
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
    shop: staff > 0,
    items: items > 0,
    staff: staff > 1,
    printer: printer !== null,
    backup: backup.lastGoodAt !== null,
    sale: sales > 0,
    stock: counted > 0 || Object.keys(planned).length > 0,
    qr: qr > 0,
    books: progress.booksSeen === true,
    start: events > 0,
  };
  return stepsFor(appMode().edition).map((s) => ({ ...s, done: done[s.id], skipped: progress.skipped.includes(s.id) }));
}

/** The step after `id` that is not done yet (or simply the next one). */
export function nextStep(steps: GuideStep[], id: StepId): StepId {
  const i = steps.findIndex((s) => s.id === id);
  const after = [...steps.slice(i + 1), ...steps.slice(0, i)];
  return (after.find((s) => !s.done && !s.skipped) ?? steps[(i + 1) % steps.length]!).id;
}
