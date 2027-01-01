// The two settings that shape the app, and the one table of what each combination shows.
//
//   edition:  'full' (a shop or restaurant) | 'event' (a short event or market stall)
//   run mode: 'server' (a hosted or self-hosted server) | 'device' (everything on this tablet: "Solo")
//
// Screens ask has(feature) instead of testing the settings, so a new combination is a new row here and no change to screens.
// Words that differ only because nothing leaves the tablet ("All saved" instead of "Synced") ask onDevice().

export type Edition = 'full' | 'event';
export type RunMode = 'server' | 'device';
export interface AppMode {
  edition: Edition;
  run: RunMode;
}

export type Feature =
  /** Customers order from their own phones. */
  | 'qrOrdering'
  /** A second tablet showing the kitchen's orders (kitchen printing does not need it). */
  | 'kitchenDisplay'
  | 'outlets'
  /** Inviting people by email. */
  | 'team'
  | 'billing'
  /** Adding and revoking tablets. */
  | 'devices'
  | 'reportEmail'
  /** Server address, sign out, full resync and over-the-air updates. */
  | 'serverLink'
  | 'setupGuide'
  | 'storageMeter'
  // The rest is what a shop has and an event does not. Hiding is presentation only: the server checks permissions as ever.
  /** Members, points and store credit. */
  | 'members'
  | 'vouchers'
  /** Combos and special prices. Percent or amount off, and buy X get Y, stay in both editions. */
  | 'advancedPromotions'
  | 'tables'
  /** Purchase orders and suppliers. */
  | 'purchasing'
  /** Recipes and ingredients. */
  | 'recipes'
  | 'stockTakes'
  /** Bookings and their deposits. */
  | 'reservations'
  | 'einvoice'
  /** The screen only: audit rows are written in both editions. */
  | 'auditLog'
  /** Editing what each role may do. */
  | 'customRoles';

const ONLINE: Feature[] = ['qrOrdering', 'kitchenDisplay', 'outlets', 'team', 'billing', 'devices', 'reportEmail', 'serverLink'];
const ON_DEVICE: Feature[] = ['setupGuide', 'storageMeter'];
const SHOP: Feature[] = ['members', 'vouchers', 'advancedPromotions', 'tables', 'purchasing', 'recipes', 'stockTakes', 'reservations', 'einvoice', 'auditLog', 'customRoles'];
// A stall has no tables to order from, no kitchen screen and one outlet.
const EVENT_ONLINE: Feature[] = ['team', 'billing', 'devices', 'reportEmail', 'serverLink'];

const FEATURES: Record<`${Edition}:${RunMode}`, ReadonlySet<Feature>> = {
  'full:server': new Set([...ONLINE, ...SHOP]),
  'full:device': new Set([...ON_DEVICE, ...SHOP]),
  'event:server': new Set(EVENT_ONLINE),
  'event:device': new Set(ON_DEVICE),
};

let mode: AppMode = { edition: 'full', run: 'server' };
const listeners = new Set<() => void>();

/** Set at start-up. */
export function setMode(next: AppMode): void {
  mode = next;
  listeners.forEach((l) => l());
}

/** The edition can change while the app runs: switched in Settings, or (on a server) pulled from the shop's settings. */
export function setEdition(edition: Edition): void {
  if (edition !== mode.edition) setMode({ ...mode, edition });
}

/** For useSyncExternalStore: screens that hide things by edition draw again when it changes. */
export function subscribeMode(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const isEdition = (v: unknown): v is Edition => v === 'full' || v === 'event';

export const appMode = (): AppMode => mode;
export const onDevice = (): boolean => mode.run === 'device';
export const has = (f: Feature): boolean => FEATURES[`${mode.edition}:${mode.run}`].has(f);

export function isAppMode(v: unknown): v is AppMode {
  const m = v as Partial<AppMode> | null;
  return (m?.edition === 'full' || m?.edition === 'event') && (m.run === 'server' || m.run === 'device');
}

/**
 * Whether the first-run screen offers running on this device: the installed Android app, a desktop browser (the computer
 * version), or an iPad or iPhone. Android browsers are not offered it: they have the app. (VITE_SOLO_WEB=1 offers it everywhere, for testing.)
 */
export const deviceModeOffered = (native: boolean, browser = false): boolean =>
  native || browser || import.meta.env.VITE_SOLO_WEB === '1';

/** Where a receipt logo stored on the device is read from (set in device mode). */
let logoResolver: ((path: string) => Promise<string | null>) | null = null;

export function setLogoResolver(fn: typeof logoResolver): void {
  logoResolver = fn;
}

export const resolveDeviceLogo = async (path: string): Promise<string | null> => (logoResolver ? logoResolver(path) : null);
