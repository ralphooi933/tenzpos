import { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { formatRM, type CartInput } from '../../../domain';
import type { Staff } from '../../db/schema';
import { listSellable } from '../../services/catalog';
import { Button, errorBoxClass } from '../../../ui';
import { useApproval } from '../components/Approval';
import type { CollectDetails } from '../components/CollectDialog';
import { useDeps } from '../DepsContext';
import { useCart } from '../useCart';
import { usePhone } from '../usePhone';
import { keepRoundNotes, readRoundNotes } from '../roundDraft';
import { refreshFloor } from '../../services/tableOrders';
import { useSync } from '../SyncContext';
import { setSelling } from '../../../shared/selling';
import { CartPanel } from './sell/CartPanel';
import { ALL, CategoryBar } from './sell/CategoryBar';
import { readCollect, writeCollect } from './sell/collectDraft';
import { MenuGrid } from './sell/MenuGrid';
import { useCartDialogs } from './sell/useCartDialogs';
import { useCatalogEdits } from './sell/useCatalogEdits';
import { useCheckout } from './sell/useCheckout';
import { useItemAdding } from './sell/useItemAdding';

export function Sell({
  staff,
  openCollect = false,
  onCollectOpened,
  round,
}: {
  staff: Staff;
  openCollect?: boolean;
  onCollectOpened?: () => void;
  /** Keying a round for a table: the cart goes on its order instead of being paid. */
  round?: {
    tableName: string;
    orderId: string | null;
    send(cart: CartInput, notes: Record<string, string>): Promise<void>;
    cancel(): void;
    /** The order was paid or closed meanwhile: keep the items for a new one. */
    newOrder(): void;
  };
}) {
  const deps = useDeps();
  const [collect, setCollect] = useState<CollectDetails | null>(readCollect);
  useEffect(() => writeCollect(collect), [collect]);
  const cartApi = useCart(collect !== null, !!round);
  const { cart, priced } = cartApi;
  const groups = useLiveQuery(() => listSellable(deps), [deps]);
  const settings = useLiveQuery(() => deps.db.settings.get('settings'), [deps]);
  const [category, setCategory] = useState<string>(ALL);
  // Menu search: null = collapsed.
  const [search, setSearch] = useState<string | null>(null);
  const searching = search !== null && search.trim() !== '';

  // A table round: its kitchen remarks per cart line, and sending it.
  const [notes, setNotes] = useState<Record<string, string>>(() => (round ? readRoundNotes() : {}));
  const inRound = !!round;
  useEffect(() => {
    if (inRound) keepRoundNotes(notes);
  }, [inRound, notes]);
  // The order the items are for may have been paid or closed since (on another tablet, or while this one was locked).
  const orderId = round?.orderId ?? null;
  const { transport } = useSync();
  useEffect(() => {
    if (orderId !== null) void refreshFloor(deps, transport).catch(() => undefined);
  }, [deps, transport, orderId]);
  const gone = useLiveQuery(
    async () => orderId !== null && (await deps.db.openOrders.get(orderId))?.status !== 'open',
    [deps, orderId],
  );
  const [sending, setSending] = useState(false);
  const [roundError, setRoundError] = useState<string | null>(null);
  function sendRound() {
    setSending(true);
    setRoundError(null);
    round!.send(cart, notes).catch((e: unknown) => {
      setRoundError(e instanceof Error ? e.message : String(e));
      setSending(false);
    });
  }

  function resetSale() {
    cartApi.clear();
    setCollect(null);
  }

  const approval = useApproval(staff);
  const catalog = useCatalogEdits(staff, approval);
  const items = useItemAdding(cartApi);
  const cartDialogs = useCartDialogs(cartApi, staff, approval, round ? { notes, setNote: (lineId, v) => setNotes((n) => ({ ...n, [lineId]: v })) } : null);
  const checkout = useCheckout({
    cartApi,
    staff,
    settings,
    collect,
    setCollect,
    openCollect,
    onCollectOpened,
    resetSale,
  });

  // Background work (the backup) waits while a sale is going on.
  const busySelling = cart.lines.length > 0 || checkout.paying || sending;
  useEffect(() => {
    setSelling(busySelling);
    return () => setSelling(false);
  }, [busySelling]);

  // On a phone the cart is a page of its own over the menu, opened from the bar at the bottom.
  const phone = usePhone();
  const [cartOpen, setCartOpen] = useState(false);
  const count = cart.lines.reduce((n, l) => n + (l.weightG !== undefined ? 1 : l.qty), 0);
  const empty = count === 0;
  useEffect(() => {
    if (empty) setCartOpen(false);
  }, [empty]);

  const payable = priced !== undefined && priced.lines.length > 0 && priced.errors.length === 0 && !!settings;

  return (
    <div className="flex h-full">
      <section className="flex min-w-0 flex-1 flex-col">
        <h1 className="sr-only">Sell</h1>
        {round ? (
          <div role="status" className="flex items-center justify-between gap-3 px-6 pb-2 pt-1 max-sm:px-3">
            <span className="font-semibold">Adding to table {round.tableName}</span>
            <Button onClick={round.cancel}>Back to tables</Button>
          </div>
        ) : null}
        {round && gone ? (
          <div role="alert" className={`mx-6 mb-2 flex items-center justify-between gap-3 ${errorBoxClass}`}>
            <span>
              Table {round.tableName}'s order was paid or closed, so these items are not on it and have not been sent to the
              kitchen.
            </span>
            <Button onClick={round.newOrder}>Put them on a new order</Button>
          </div>
        ) : null}
        {cartDialogs.notice ? (
          <p role="status" className={`mx-6 mb-2 ${errorBoxClass}`}>
            {cartDialogs.notice}
          </p>
        ) : null}
        {roundError ? (
          <p role="alert" className={`mx-6 mb-2 ${errorBoxClass}`}>
            {roundError}
          </p>
        ) : null}
        <CategoryBar
          categories={(groups ?? []).map((g) => g.category)}
          highlighted={searching ? null : category}
          onCategory={setCategory}
          search={search}
          onSearch={setSearch}
        />
        <MenuGrid
          groups={groups}
          category={category}
          query={searching ? search : null}
          lines={cart.lines}
          showNameAlt={settings?.showNameAlt === true}
          onTap={items.tap}
          onInfo={items.showInfo}
          onRename={catalog.askRename}
          onAddItem={catalog.askAdd}
        />
        {phone && (
          <div className="border-t border-line-soft bg-sunk p-2">
            <Button variant={empty ? 'secondary' : 'primary'} size="xl" onClick={() => setCartOpen(true)} className="flex w-full items-center justify-between font-extrabold tabular-nums">
              <span>{empty ? 'Cart' : `${count} ${count === 1 ? 'item' : 'items'}`}</span>
              <span>{empty ? 'Empty' : `View cart · ${formatRM(priced?.totalSen ?? 0)}`}</span>
            </Button>
          </div>
        )}
      </section>

      <CartPanel
        open={cartOpen}
        onBack={phone ? () => setCartOpen(false) : null}
        cartApi={cartApi}
        collect={collect}
        collecting={checkout.collecting}
        round={round ? { tableName: round.tableName, notes, sending, send: sendRound } : null}
        payable={payable}
        onClear={resetSale}
        onNow={() => setCollect(null)}
        onLater={checkout.chooseLater}
        onLine={cartDialogs.openLine}
        onDiscountSale={cartDialogs.discountSale}
        onVoucher={cartDialogs.openVoucher}
        onMember={cartDialogs.openMember}
        onPay={checkout.startPayment}
      />

      {catalog.dialogs}
      {approval.dialog}
      {items.dialogs}
      {cartDialogs.dialogs}
      {checkout.dialogs}
    </div>
  );
}
