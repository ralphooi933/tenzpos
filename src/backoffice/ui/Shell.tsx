import { useEffect, useMemo, useState } from 'react';
import { BrandLogo, Button, Icon, Panel, type IconName } from '../../ui';
import { useBoDeps } from './BoDepsContext';
import { myPermissions, type MyPermissions } from '../services/roles';
import { useRoute } from './router';
import { useOutletsState } from './useOutlets';
import { useShop } from './ShopContext';
import { BillingBanner } from './components/BillingBanner';
import { areaOf } from './books/areas';
import { NAV, REDIRECTS, ROUTES, type BoRoute } from './routes';
import { eventFeaturesEnabled } from '../../shared/eventFlag';
import { has, type Feature } from '../../shared/mode';
import { loadOwed } from '../services/owed';
import { useEdition } from '../../shared/useEdition';
import { HelpButton } from '../../help/HelpButton';
import type { Reader } from '../../help/content';

const rowBase = 'relative flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-[15px] font-medium';
const rowIdle = 'text-ink-2 hover:bg-surface';
const rowActive = 'bg-surface text-ink font-semibold shadow-sm';

/** The 3px marker on the active row. */
const Marker = () => <span aria-hidden="true" className="absolute inset-y-2 left-0 w-[3px] bg-live" />;

export function Shell({ onSignOut }: { onSignOut: () => void }) {
  const edition = useEdition(); // draws again when the edition is switched in Settings
  const [path, go] = useRoute();
  const shop = useShop();
  const deps = useBoDeps();
  const outletState = useOutletsState();
  const outlets = outletState.data;
  // What this person may use (a manager can be limited to a role). Fail closed: until the permissions have loaded, or if they
  // cannot be read, a gated screen is not shown. An owner is never limited (the server gives an owner everything), so an owner keeps
  // every screen even then. The server enforces every permission as well.
  const [perms, setPerms] = useState<MyPermissions | null>(null);
  const [permsFailed, setPermsFailed] = useState(false);
  const [permsTick, setPermsTick] = useState(0);
  useEffect(() => {
    let live = true;
    setPerms(null);
    setPermsFailed(false);
    myPermissions(deps).then(
      (p) => live && setPerms(p),
      () => live && setPermsFailed(true),
    );
    return () => {
      live = false;
    };
  }, [deps, shop.shopId, permsTick]);
  const redirect = REDIRECTS[path];
  useEffect(() => {
    if (redirect) window.location.replace(`#${redirect}`);
  }, [redirect]);

  const owed = useOwed(shop.shopId);
  // On a phone the sidebar takes the whole screen, so it is shown only while asked for.
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => setMenuOpen(false), [path]);
  // A screen this edition and run mode do not have does not exist: its address shows the first screen.
  const shown = (r: BoRoute) => (!r.feature || has(r.feature) || owed.includes(r.feature)) && (!r.when || r.when()) && (!r.device || !!deps.solo);
  const active = ROUTES.find((r) => r.path === path && shown(r)) ?? (redirect ? undefined : ROUTES[0]);
  const Screen = active?.element;
  // A lapsed shop can look but not change anything; Billing stays live so it can pay.
  const frozen = shop.readOnly && active?.writes === true;
  const byPath = new Map(ROUTES.map((r) => [r.path, r]));
  const allowed = (path: string): boolean => {
    const route = byPath.get(path);
    // Transfers need a second outlet; while the outlets load (or cannot be read) the screen is treated as a single-outlet shop's.
    if (route?.multiOutlet && !outlets?.multi) return false;
    if (route && !shown(route)) return false;
    const need = route?.permission;
    if (!need || shop.role === 'owner') return true;
    // 'none' is a signed-in user with no membership in this shop: nothing to show.
    return perms !== null && perms.role !== 'none' && (perms.unrestricted || perms.permissions.includes(need));
  };
  const permsPending = shop.role !== 'owner' && perms === null;
  // Billing is the owner's: managers do not see it (and the screen itself offers them no buttons).
  const listed = (path: string): boolean => (path !== '/billing' || (shop.billingOn && shop.role !== 'manager')) && allowed(path);
  const nav = NAV.filter((e) => ('path' in e ? listed(e.path) : e.children.some(listed)));
  // A screen inside a Bookkeeping area is not in the sidebar itself: its area is marked, and the area's screens are tabs.
  const area = areaOf(active?.path);
  const groupOf = (children: string[]) => active !== undefined && (children.includes(active.path) || (area !== undefined && children.includes(area.path)));

  // One group is open at a time, so the list stays short: the one the person tapped (null: they closed it), or else the page's own.
  const [tapped, setTapped] = useState<string | null | undefined>(undefined);
  const [seen, setSeen] = useState<string | undefined>(active?.path);
  if (active?.path !== seen) {
    setSeen(active?.path);
    setTapped(undefined);
  }

  // Help shows what this version and role can use; a manager whose permissions are unknown sees only what needs none.
  const reader: Reader = {
    run: deps.solo ? 'solo' : deps.billingMode === 'selfhost' ? 'selfhost' : 'hosted',
    edition,
    role: shop.role === 'manager' ? 'manager' : 'owner',
    ...(shop.role === 'manager' && !perms?.unrestricted ? { permissions: perms?.permissions ?? [] } : {}),
  };
  const sendQuestion = useMemo(
    () => (reader.run === 'hosted' ? (question: string) => deps.gw.rpc('help_question', { p: { question } }) : null),
    [deps, reader.run],
  );

  const link = (r: BoRoute, nested: boolean, icon?: IconName) => (
    <a
      key={r.path}
      href={`#${r.path}`}
      onClick={(e) => {
        e.preventDefault();
        setMenuOpen(false);
        go(r.path);
      }}
      aria-current={r.path === active?.path ? 'page' : r.path === area?.path ? 'true' : undefined}
      className={`${rowBase} ${nested ? 'pl-10' : ''} ${r.path === active?.path || r.path === area?.path ? rowActive : rowIdle}`}
    >
      {r.path === active?.path || r.path === area?.path ? <Marker /> : null}
      {icon ? <Icon name={icon} className="h-5 w-5 shrink-0" /> : null}
      <span>{r.label}</span>
    </a>
  );

  // relative, on a phone: hidden labels inside wide tables must not widen the page. Never when printing: it would cut the paper.
  return (
    <div className="flex h-dvh overflow-hidden bg-canvas text-ink max-sm:relative print:static">
      <nav aria-label="Main" className={`${menuOpen ? 'flex' : 'hidden'} h-full w-full shrink-0 flex-col gap-1 overflow-y-auto border-r border-line-soft bg-sunk p-3 sm:flex sm:w-60`}>
        <BrandLogo className="mx-2 mb-3 mt-1" />
        <Panel className="mb-3 px-3 py-2.5">
          <p className="truncate text-sm font-semibold">{shop.shopName ?? 'TenzPOS'}</p>
          <p className="text-xs text-ink-3">{shop.role === 'manager' ? 'Manager' : 'Owner'}</p>
          {shop.whoami && shop.whoami.shops.length > 1 ? (
            <select
              aria-label="Switch shop"
              value={shop.shopId ?? ''}
              disabled={shop.switching}
              onChange={(e) => void shop.switchShop(e.target.value)}
              className="mt-2 w-full rounded-lg border border-line bg-surface px-2 py-1.5 text-sm"
            >
              {shop.whoami.shops.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          ) : null}
          {shop.switching ? (
            <p role="status" className="mt-1 text-xs text-ink-3">
              Switching...
            </p>
          ) : null}
          {shop.switchError ? (
            <p role="alert" className="mt-1 text-xs text-danger">
              {shop.switchError}
            </p>
          ) : null}
        </Panel>
        {nav.map((entry) => {
          if ('path' in entry) {
            const r = byPath.get(entry.path);
            return r ? link(r, false, entry.icon) : null;
          }
          const open = tapped === undefined ? groupOf(entry.children) : tapped === entry.label;
          const holdsPage = groupOf(entry.children);
          const panelId = `nav-${entry.label.toLowerCase().replace(/\W+/g, '-')}`;
          return (
            <div key={entry.label} className="flex flex-col gap-1">
              <button
                type="button"
                aria-expanded={open}
                aria-controls={panelId}
                onClick={() => setTapped(open ? null : entry.label)}
                className={`${rowBase} justify-between ${holdsPage && !open ? rowActive : rowIdle} ${holdsPage ? 'text-ink' : ''}`}
              >
                {holdsPage && !open ? <Marker /> : null}
                <span className="flex items-center gap-3">
                  <Icon name={entry.icon} className="h-5 w-5 shrink-0" />
                  <span>{entry.label}</span>
                </span>
                <Icon name={open ? 'chevron-down' : 'chevron-right'} className="h-4 w-4 text-ink-3" />
              </button>
              <div id={panelId} hidden={!open} className="flex flex-col gap-1">
                {entry.children.filter(listed).map((p) => {
                  const r = byPath.get(p);
                  return r ? link(r, true) : null;
                })}
              </div>
            </div>
          );
        })}
        {shop.newShop ? (
          <Button variant="ghost" onClick={shop.newShop} className="mt-auto w-full text-left">
            Make my own shop
          </Button>
        ) : null}
        <Button variant="ghost" onClick={onSignOut} className={`${shop.newShop ? '' : 'mt-auto '}w-full text-left`}>
          <Icon name="logout" className="mr-3 inline-block h-5 w-5 align-middle" />
          {deps.solo ? 'Back to counter' : 'Sign out'}
        </Button>
      </nav>
      <div className={`${menuOpen ? 'hidden sm:flex' : 'flex'} h-full min-w-0 flex-1 flex-col`}>
        <div className="flex items-center gap-3 border-b border-line-soft bg-sunk p-2 pr-28 sm:hidden print:hidden">
          <Button onClick={() => setMenuOpen(true)}>Menu</Button>
          <span className="truncate text-sm font-semibold">{shop.shopName ?? 'TenzPOS'}</span>
        </div>
        <BillingBanner />
        {active && deps.solo?.setup(active.path)}
        <main className="min-h-0 flex-1 overflow-y-auto bg-canvas p-3 sm:p-6">
          {/* Outside the fieldset: a read-only shop can still ask for help. On a phone it sits in the top bar. */}
          {active && <HelpButton screen={active.path} reader={reader} send={sendQuestion} onGo={(path) => void (window.location.hash = `#${path}`)} className="float-right ml-3 max-sm:fixed max-sm:right-2 max-sm:top-2 max-sm:z-10" />}
          {/* The key remounts every screen when the shop changes, so nothing shows the old shop's data. */}
          {area && active && active.path !== area.path ? (
            <nav aria-label={area.label} className="mb-5 flex flex-wrap gap-x-1 border-b border-line print:hidden">
              {[{ path: area.path, label: area.label }, ...area.screens].filter((s) => allowed(s.path)).map((s) => (
                <a
                  key={s.path}
                  href={`#${s.path}`}
                  aria-current={s.path === active.path ? 'page' : undefined}
                  className={`-mb-px flex min-h-11 items-center border-b-[3px] px-3 text-sm font-semibold transition-colors ${s.path === active.path ? 'border-live text-ink' : 'border-transparent text-ink-2 hover:border-line hover:text-ink'}`}
                >
                  {s.label}
                </a>
              ))}
            </nav>
          ) : null}
          <fieldset key={shop.shopId ?? 'none'} disabled={frozen} className="m-0 min-w-0 border-0 p-0">
            {Screen ? (
              active && active.permission && permsPending && !(active.multiOutlet && !outlets?.multi) ? (
                permsFailed ? <LoadFailed what="your permissions" onRetry={() => setPermsTick((t) => t + 1)} /> : <p className="text-ink-2">Loading...</p>
              ) : active && !allowed(active.path) ? (
                <NoPermission />
              ) : active?.outletScoped && outletState.error ? (
                <LoadFailed what="this shop's outlets" detail={outletState.error} onRetry={outletState.retry} />
              ) : active?.outletScoped && !outlets ? (
                <p className="text-ink-2">Loading...</p>
              ) : (
                <Screen />
              )
            ) : null}
          </fieldset>
        </main>
      </div>
    </div>
  );
}

/** What Event hides but must stay reachable while a deposit is held or customers still hold store credit. */
function useOwed(shopId: string | null): Feature[] {
  const edition = useEdition();
  const deps = useBoDeps();
  const [owed, setOwed] = useState<Feature[]>([]);
  useEffect(() => {
    let live = true;
    setOwed([]);
    if (!eventFeaturesEnabled()) return;
    void loadOwed(deps).then(
      (o) => live && setOwed([...(o.creditSen > 0 ? (['members'] as const) : []), ...(o.deposits > 0 ? (['reservations'] as const) : [])]),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [deps, shopId, edition]);
  return owed;
}

function NoPermission() {
  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Not available</h1>
      <p role="status" className="mt-2 max-w-xl text-ink-2">
        Your role does not include this part of the back office. Ask the owner if you need it.
      </p>
    </section>
  );
}

function LoadFailed({ what, detail, onRetry }: { what: string; detail?: string; onRetry: () => void }) {
  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Could not load {what}</h1>
      <p role="alert" className="mt-2 max-w-xl text-ink-2">
        This screen is paused until it loads, so nothing is shown or changed for the wrong outlet.{detail ? ` (${detail})` : ''}
      </p>
      <Button className="mt-3" onClick={onRetry}>
        Try again
      </Button>
    </section>
  );
}
