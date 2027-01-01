import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { Staff } from '../db/schema';
import { todaysPickups } from '../services/preorders';
import { getOpenShift } from '../services/shift';
import { BrandLogo, BrandMark, Icon, type IconName } from '../../ui';
import { SubScreen } from './components/SubScreen';
import { SuspendedBanner, useSyncAttention } from './components/SyncBadge';
import { BillSender } from './components/BillSender';
import { PhotoBill } from './screens/PhotoBill';
import { useShopName } from './useShopName';
import { KitchenRunner } from './kitchen/KitchenRunner';
import { KitchenDisplay } from './kitchen/KitchenDisplay';
import { useDeps } from './DepsContext';
import type { Deps } from '../services/deps';
import { isNative } from '../native/platform';
import { askToKeepOnce } from '../../shared/persist';
import { useSync } from './SyncContext';
import { useUpdateActions } from './UpdateContext';
import { History } from './screens/History';
import { OpenShift } from './screens/OpenShift';
import { CashDrawer } from './screens/CashDrawer';
import { CloseShift, ShiftClosedDialog, type ClosedSummary } from './screens/CloseShift';
import { Pickups } from './screens/Pickups';
import { Stock } from './screens/Stock';
import { BindForm } from './screens/SyncSettings';
import { Settings } from './screens/Settings';
import { Sell } from './screens/Sell';
import { Tables, type TableRound } from './screens/Tables';
import { Reservations } from './screens/Reservations';
import { loadOwed, NOTHING_OWED } from '../services/eventOwed';
import { RESERVATION_SETTINGS_META } from '../services/reservations';
import { addRound } from '../services/tableOrders';
import { QrOrders } from './components/QrOrders';
import { Unlock } from './screens/Unlock';
import { forgetMode, MODE_KEY } from '../../solo/modeStore';
import { useSoloMenu } from './SoloContext';
import { CounterHelp } from '../../help/CounterHelp';
// EVENT:
import { eventFeaturesEnabled } from '../../shared/eventFlag';
import { has } from '../../shared/mode';
import { useEdition } from '../../shared/useEdition';
import { EditionSync } from './EditionSync';
import { EventDayOpen } from './event/EventDayOpen';
import { EventRunner } from './event/EventRunner';
import { EventScreen } from './event/EventScreen';
import { EventStockProvider } from './event/EventStockContext';
import { dropRound, keepRound, readRound } from './roundDraft';

export type ScreenId = 'sell' | 'history' | 'stock' | 'pickups' | 'cash' | 'close' | 'settings' | 'tables' | 'reservations' | 'event' | 'bill';

/** Cash and Close shift are reached from Settings, so the rail keeps Settings lit for them. */
const TABS: { id: ScreenId; label: string; icon: IconName }[] = [
  { id: 'sell', label: 'Sell', icon: 'sell' },
  // Shown only while the shop has dine-in on.
  { id: 'tables', label: 'Tables', icon: 'catalog' },
  { id: 'reservations', label: 'Bookings', icon: 'clock' },
  { id: 'history', label: 'Transaction', icon: 'history' },
  { id: 'stock', label: 'Stock', icon: 'stock' },
  { id: 'pickups', label: 'Pickups', icon: 'pickups' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
  // EVENT: shown only while the Event features are on.
  { id: 'event', label: 'Event', icon: 'calendar' },
];

const IDLE_MS = 5 * 60_000;

function useIdleLock(deps: Deps, active: boolean, onIdle: () => void) {
  useEffect(() => {
    if (!active) return;
    // A timer may not run while the tablet sleeps, so the time since the last touch is also measured on return. Both
    // clocks are read: the running one ignores a changed date, the date keeps counting through sleep.
    const now = () => ({ date: deps.now().getTime(), running: deps.elapsed ? deps.elapsed() : deps.now().getTime() });
    let last = now();
    const idleTooLong = () => {
      const t = now();
      return Math.max(t.date - last.date, t.running - last.running) >= IDLE_MS;
    };
    let timer = setTimeout(onIdle, IDLE_MS);
    const check = () => {
      if (idleTooLong()) onIdle();
    };
    const touch = () => {
      if (idleTooLong()) return onIdle();
      last = now();
      clearTimeout(timer);
      timer = setTimeout(onIdle, IDLE_MS);
    };
    // Capture: a tap after a long sleep locks before anything it lands on acts.
    window.addEventListener('pointerdown', touch, true);
    window.addEventListener('keydown', touch, true);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerdown', touch, true);
      window.removeEventListener('keydown', touch, true);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [deps, active, onIdle]);
}

/**
 * Locks when the signed-in person is switched off, given another role, or given another PIN: the key kept from their sign-in
 * signs with the old PIN, so they sign in again with the new one.
 */
function useStaffLock(deps: Deps, staff: Staff | null, lock: () => void) {
  const now = useLiveQuery(
    async () => (staff ? { id: staff.id, record: await deps.db.staff.get(staff.id) } : null),
    [deps, staff?.id],
  );
  useEffect(() => {
    if (!staff || !now || now.id !== staff.id) return;
    const r = now.record;
    const newPin = !!r && (r.pin.hashB64 !== staff.pin.hashB64 || r.pin.proofSaltB64 !== staff.pin.proofSaltB64);
    if (!r || !r.active || r.role !== staff.role || r.roleId !== staff.roleId || newPin) lock();
  }, [staff, now, lock]);
}

interface ScreenProps {
  screen: ScreenId;
  staff: Staff;
  onClosed: (s: ClosedSummary) => void;
  /** Pickups' New order button: go to Sell with the Collect dialog open. */
  onNewOrder: () => void;
  openCollect: boolean;
  onCollectOpened: () => void;
  onLock: () => void;
  onGo: (screen: ScreenId) => void;
  round: TableRound | null;
  setRound: (round: TableRound | null) => void;
}

function CurrentScreen({ screen, staff, onClosed, onNewOrder, openCollect, onCollectOpened, onLock, onGo, round, setRound }: ScreenProps) {
  const deps = useDeps();
  const back = () => {
    setRound(null);
    onGo('tables');
  };
  switch (screen) {
    // EVENT:
    case 'event':
      return <EventScreen staff={staff} onCloseDay={() => onGo('close')} />;
    case 'tables':
      return (
        <Tables
          staff={staff}
          onRound={(r) => {
            setRound(r);
            onGo('sell');
          }}
        />
      );
    case 'reservations':
      return (
        <Reservations
          staff={staff}
          onSeated={(r) => {
            setRound(r);
            onGo('sell');
          }}
        />
      );
    case 'sell':
      return (
        <Sell
          // A round has a cart of its own, so the screen starts over when one begins or ends.
          key={round ? `${round.tableId}:${round.orderId}` : 'sell'}
          staff={staff}
          openCollect={openCollect}
          onCollectOpened={onCollectOpened}
          round={
            round
              ? {
                  tableName: round.tableName,
                  orderId: round.orderId,
                  newOrder: () => setRound({ ...round, orderId: null }),
                  send: async (cart, notes) => {
                    await addRound(deps, { tableId: round.tableId, orderId: round.orderId, cart, staffId: staff.id, notes });
                    back();
                  },
                  cancel: back,
                }
              : undefined
          }
        />
      );
    case 'history':
      return <History staff={staff} />;
    case 'stock':
      return <Stock staff={staff} />;
    case 'pickups':
      return <Pickups staff={staff} onNewOrder={onNewOrder} />;
    case 'bill':
      return <SubScreen onBack={() => onGo('settings')}><PhotoBill staff={staff} /></SubScreen>;
    case 'cash':
      return <SubScreen onBack={() => onGo('settings')}><CashDrawer staff={staff} /></SubScreen>;
    case 'close':
      return <SubScreen onBack={() => onGo('settings')}><CloseShift staff={staff} onClosed={onClosed} /></SubScreen>;
    case 'settings':
      return <Settings staff={staff} onLock={onLock} onGo={onGo} />;
  }
}

/** The only screen of a blank tablet: the bind form, nothing else of the counter. */
function FirstBind() {
  const shopName = useShopName();
  const deps = useDeps();
  // Only a tablet that was asked the first-run questions can go back to them.
  const chosen = useLiveQuery(async () => (await deps.db.meta.get(MODE_KEY)) !== undefined, [deps]);
  return (
    <main className="min-h-dvh bg-canvas text-ink lg:grid lg:grid-cols-[2fr_3fr]">
      <section className="flex flex-col items-center justify-center gap-3 border-b border-line-soft bg-sunk p-6 lg:sticky lg:top-0 lg:h-dvh lg:border-b-0 lg:border-r">
        <BrandLogo />
        <p className="hidden text-lg text-ink-2 lg:block">{shopName}</p>
      </section>
      <section className="mx-auto w-full max-w-xl p-6 lg:flex lg:max-w-none lg:items-center lg:justify-center">
        <div className="w-full max-w-xl">
          <BindForm title="Set up this tablet" />
          {chosen && (
            <button
              type="button"
              onClick={() => void forgetMode(deps).then(() => window.location.reload())}
              className="mt-3 min-h-12 px-2 text-lg font-semibold text-ink-2 underline"
            >
              Back to the first questions
            </button>
          )}
        </div>
      </section>
    </main>
  );
}

export function App() {
  const deps = useDeps();
  // A tablet signed in with a kitchen login is a kitchen display and nothing else.
  const kitchen = useLiveQuery(async () => (await deps.db.meta.get('kitchenMode'))?.value === true, [deps]);
  // The counter below confirms a new app version once it is up; a kitchen display has to do it itself.
  const { notifyReady } = useUpdateActions();
  useEffect(() => {
    if (kitchen) void notifyReady();
  }, [kitchen, notifyReady]);
  if (kitchen) return <KitchenDisplay />;
  return (
    <>
      <KitchenRunner />
      <EditionSync />
      <EventRunner />
      <EventStockProvider>
        <Counter />
      </EventStockProvider>
    </>
  );
}

function Counter() {
  const deps = useDeps();
  // undefined while loading.
  const staffCount = useLiveQuery(() => deps.db.staff.count(), [deps]);
  const [staff, setStaff] = useState<Staff | null>(null);
  const [screen, setScreen] = useState<ScreenId>('sell');
  useEdition(); // draws again when the shop switches between Event and the full version
  const [openCollect, setOpenCollect] = useState(false);
  // Kept like the counter's cart: a lock (and another person signing in) leaves it; leaving the screen drops it.
  const [round, setRoundState] = useState<TableRound | null>(readRound);
  const setRound = useCallback((r: TableRound | null) => {
    if (r) keepRound(r);
    else dropRound();
    setRoundState(r);
  }, []);
  const dineIn = useLiveQuery(async () => (await deps.db.settings.get('settings'))?.orderTypes?.includes('dine_in') === true, [deps]);
  // Shown to a shop that serves at tables, or that uses reservations (it has saved their settings or has a booking).
  const bookings = useLiveQuery(async () => (await deps.db.meta.get(RESERVATION_SETTINGS_META)) !== undefined, [deps]);
  const owed = useLiveQuery(() => loadOwed(deps), [deps]) ?? NOTHING_OWED;
  const onCollectOpened = useCallback(() => setOpenCollect(false), []);
  const onNewOrder = useCallback(() => {
    setOpenCollect(true);
    setScreen('sell');
  }, []);
  // Kept here because the open shift (and so the Close shift screen) is gone once the shift closes.
  const [closed, setClosed] = useState<ClosedSummary | null>(null);
  // undefined while loading, null when no shift is open.
  const shift = useLiveQuery(() => getOpenShift(deps), [deps]);

  // Over-the-air updates apply only while nobody is signed in; the plugin's boot check is told once the first screen is up.
  // Sign-in and lock tell the manager directly (no render in between); the effect below is a backstop.
  const { setSignedIn, notifyReady } = useUpdateActions();
  useEffect(() => setSignedIn(staff !== null), [staff, setSignedIn]);
  useEffect(() => {
    if (staffCount !== undefined) void notifyReady();
  }, [staffCount, notifyReady]);

  const lock = useCallback(() => {
    setSignedIn(false);
    setStaff(null);
    setScreen('sell');
    setClosed(null);
  }, [setSignedIn]);
  useIdleLock(deps, staff !== null, lock);
  useStaffLock(deps, staff, lock);

  const attention = useSyncAttention();
  const solo = useSoloMenu();
  const signedIn = solo?.signedIn;
  useEffect(() => signedIn?.(staff?.id ?? null), [signedIn, staff]);

  // Kick a sync after each completed action, i.e. whenever the outbox grows.
  const { scheduler } = useSync();
  const pending = useLiveQuery(() => deps.db.outbox.count(), [deps]);
  const lastPending = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (pending !== undefined && lastPending.current !== undefined && pending > lastPending.current) scheduler?.kick();
    lastPending.current = pending;
  }, [pending, scheduler]);

  // Land on Pickups first when there are pickups today, otherwise Sell.
  const landingScreen = useCallback(
    (): Promise<ScreenId> =>
      todaysPickups(deps)
        .then((p): ScreenId => (p.length > 0 ? 'pickups' : 'sell'))
        .catch((): ScreenId => 'sell'),
    [deps],
  );

  // A table round being typed comes back on the Sell screen.
  const arrive = useCallback(
    async (): Promise<ScreenId> => (readRound() ? 'sell' : landingScreen()),
    [landingScreen],
  );

  // Unlocking into an already-open shift applies the same landing rule; a missing shift goes to OpenShift,
  // which sets the landing screen itself just before it opens the shift.
  async function onUnlock(s: Staff) {
    // Tell the updater first, before any await, so no update can apply while the PIN is accepted.
    setSignedIn(true);
    // A browser may drop a website's data when space runs low: ask it to keep the unsent sales. Right after a tap, so a
    // browser that asks the person can.
    if (!isNative()) askToKeepOnce();
    setScreen(await arrive());
    setStaff(s);
  }

  // A blank tablet has no staff yet, so there is no PIN to ask for and nothing to protect: it can
  // only be bound. The bind pulls staff, and the PIN pad takes over on its own.
  // While the count loads the PIN pad shows: with no staff it cannot unlock anything, and a tablet
  // that has staff must not flash a blank screen.
  if (staffCount === 0) return <FirstBind />;
  // The QR order alert stays the same element on every screen, so it keeps what it has already rung for.
  const withAlerts = (screens: ReactNode) => (
    <>
      {screens}
      <QrOrders staff={staff} />
      <BillSender />
    </>
  );
  const help = (screen: string) => <CounterHelp screen={screen} staff={staff} className="fixed right-3 top-3 z-30" />;
  if (!staff) return withAlerts(<><Unlock onUnlock={(s) => void onUnlock(s)} />{help('counter:unlock')}</>);
  if (closed) {
    return withAlerts(
      <div className="min-h-screen bg-canvas">
        <ShiftClosedDialog
          summary={closed}
          onDone={() => {
            setClosed(null);
            lock();
          }}
        />
      </div>
    );
  }
  if (shift === undefined) return withAlerts(<div className="min-h-screen bg-canvas" />);
  // EVENT: a day of an event is a shift, opened from the event's own screens.
  if (!shift && eventFeaturesEnabled()) {
    return withAlerts(<><EventDayOpen staff={staff} onLock={lock} beforeOpen={async () => setScreen(await arrive())} />{help('counter:open-shift')}</>);
  }
  if (!shift) {
    return withAlerts(<><OpenShift staff={staff} onLock={lock} beforeOpen={async () => setScreen(await arrive())} />{help('counter:open-shift')}</>);
  }

  // What this edition has no tab for cannot be open either (a switch while it was showing).
  // Open bills and held deposits keep their tab in Event, which otherwise has none.
  const available = (id: ScreenId): boolean =>
    (id !== 'tables' || has('tables') || owed.tables) &&
    (id !== 'reservations' || has('reservations') || owed.reservations) &&
    (id !== 'event' || eventFeaturesEnabled());
  const shownScreen: ScreenId = available(screen) ? screen : 'sell';

  const tabButton = (t: (typeof TABS)[number]) => {
    const selected = t.id === 'settings' ? shownScreen === 'settings' || shownScreen === 'cash' || shownScreen === 'close' || shownScreen === 'bill' : shownScreen === t.id;
    return (
      <button
        key={t.id}
        type="button"
        role="tab"
        aria-selected={selected}
        onClick={() => {
          setRound(null);
          setScreen(t.id);
        }}
        className={`relative flex h-[62px] w-[68px] shrink-0 flex-col items-center justify-center gap-[5px] rounded-xl text-[11px] font-semibold leading-tight max-sm:w-[63px] ${
          selected ? 'bg-raised text-ink' : 'text-ink-3 hover:bg-surface hover:text-ink-2'
        }`}
      >
        {selected && <span aria-hidden="true" className="absolute -left-2 bottom-3.5 top-3.5 w-[3px] rounded-r-[3px] bg-live max-sm:inset-x-3.5 max-sm:bottom-auto max-sm:top-0 max-sm:h-[3px] max-sm:w-auto" />}
        <Icon name={t.icon} className="h-[22px] w-[22px]" />
        <span>{t.label}</span>
        {t.id === 'settings' && attention && (
          <span
            aria-hidden="true"
            data-testid="settings-warning-dot"
            className="absolute right-2 top-2 h-2.5 w-2.5 rounded-full border border-sunk bg-warn-strong"
          />
        )}
      </button>
    );
  };

  return withAlerts(
    <div className="flex h-dvh bg-canvas text-ink max-sm:relative max-sm:flex-col-reverse max-sm:overflow-hidden print:static">
      {/* On a phone the rail lies along the bottom and slides sideways. */}
      <aside className="flex w-[84px] shrink-0 flex-col items-center gap-1 border-r border-line-soft bg-sunk pb-3.5 pt-[18px] max-sm:w-full max-sm:flex-row max-sm:border-r-0 max-sm:border-t max-sm:px-1.5 max-sm:py-1">
        <BrandMark className="mb-3 h-[34px] w-10 shrink-0 max-sm:hidden" />
        <nav
          role="tablist"
          aria-label="Screens"
          aria-orientation="vertical"
          className="flex min-h-0 w-full min-w-0 flex-1 flex-col items-center gap-1 overflow-y-auto max-sm:flex-row max-sm:overflow-x-auto max-sm:overflow-y-hidden"
        >
          {TABS.filter((t) => t.id !== 'settings' && available(t.id) && (t.id !== 'tables' || dineIn || owed.tables) && (t.id !== 'reservations' || dineIn || bookings || owed.reservations)).map((t) => tabButton(t))}
          <div aria-hidden="true" className="min-h-0 flex-1" />
          {solo &&
            ([['Setup guide', 'check', solo.openGuide], ['Back office', 'dashboard', solo.openBackOffice]] as const).map(([label, icon, go]) => (
              <button
                key={label}
                type="button"
                onClick={go}
                className="flex h-[62px] w-[68px] shrink-0 flex-col items-center justify-center gap-[5px] rounded-xl text-center text-[11px] font-semibold leading-tight text-ink-3 hover:bg-surface hover:text-ink-2 max-sm:order-last max-sm:w-[63px]"
              >
                <Icon name={icon} className="h-[22px] w-[22px]" />
                <span>{label}</span>
              </button>
            ))}
          {TABS.filter((t) => t.id === 'settings').map((t) => tabButton(t))}
        </nav>
        {/* In the rail, so it never lies over the selling screen. */}
        <CounterHelp screen={`counter:${shownScreen}`} staff={staff} className="mt-1 gap-1.5! px-2! text-sm! max-sm:mt-0 max-sm:w-11 max-sm:justify-start max-sm:gap-4! max-sm:overflow-hidden max-sm:px-2.5!" />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <SuspendedBanner />
        {solo?.testSale}
        {solo?.banner}
        {solo?.status}
        <main className="min-h-0 flex-1 overflow-y-auto">
          <CurrentScreen
            screen={shownScreen}
            round={has('tables') || owed.tables ? round : null}
            setRound={setRound}
            staff={staff}
            onClosed={setClosed}
            onNewOrder={onNewOrder}
            openCollect={openCollect}
            onCollectOpened={onCollectOpened}
            onLock={lock}
            onGo={setScreen}
          />
        </main>
      </div>
    </div>
  );
}
