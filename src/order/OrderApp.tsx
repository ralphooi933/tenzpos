import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { formatRM } from '../domain/money';
import { qrTotals } from '../domain/qrQuote';
import { Unreachable, type Menu, type MenuItem, type OrderApi, type PlacedOrder } from './api';
import { messageFor, UNREACHABLE } from './messages';

export interface CartLine {
  variantId: string;
  addonIds: string[];
  remark: string;
  qty: number;
}

/** A small store that survives a reload; a phone in private mode may refuse it, which costs only that. */
const store = {
  get<T>(key: string): T | null {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? null : (JSON.parse(raw) as T);
    } catch {
      return null;
    }
  },
  set(key: string, value: unknown): void {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Not kept.
    }
  },
};

/** Random and unguessable enough to name one order; crypto.randomUUID needs a newer phone than this does. */
export function newRequestId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

interface Found {
  item: MenuItem;
  variant: MenuItem['variants'][number];
  addons: MenuItem['addons'];
  unitPriceSen: number;
}

/** The menu's entry for a cart line, or null when it can no longer be ordered. */
function find(menu: Menu, line: CartLine): Found | null {
  for (const c of menu.categories) {
    for (const item of c.items) {
      const variant = item.variants.find((v) => v.id === line.variantId);
      if (!variant) continue;
      const addons = item.addons.filter((a) => line.addonIds.includes(a.id));
      if (variant.soldOut || addons.length !== line.addonIds.length) return null;
      return { item, variant, addons, unitPriceSen: variant.priceSen + addons.reduce((s, a) => s + a.priceSen, 0) };
    }
  }
  return null;
}

const label = (itemName: string, variantName: string): string =>
  variantName.startsWith(itemName) ? variantName : `${itemName}, ${variantName}`;

type View = { kind: 'loading' } | { kind: 'problem'; text: string; retry: boolean } | { kind: 'menu' } | { kind: 'status'; requestId: string };

export interface OrderAppProps {
  api: OrderApi;
  token: string;
  /** Milliseconds between status checks; it grows to three times this after the first minute. */
  pollMs?: number;
}

export function OrderApp({ api, token, pollMs = 5_000 }: OrderAppProps) {
  const [menu, setMenu] = useState<Menu | null>(null);
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [cart, setCart] = useState<CartLine[]>(() => store.get<CartLine[]>(`qr-cart:${token}`) ?? []);
  const [name, setName] = useState('');
  const [sheet, setSheet] = useState<MenuItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [order, setOrder] = useState<PlacedOrder | null>(null);
  const busy = useRef(false);
  // The order being sent, also held here: a phone that refuses storage must still send the same id again.
  const sent = useRef<{ requestId: string; signature?: string } | null>(null);

  useEffect(() => store.set(`qr-cart:${token}`, cart.length > 0 ? cart : null), [cart, token]);

  const loadMenu = useCallback(async (): Promise<boolean> => {
    const r = await api.menu(token);
    if (!r.ok) {
      setView({ kind: 'problem', text: messageFor(r.error), retry: r.error === 'rate_limited' });
      return false;
    }
    setMenu(r);
    setCart((c) => c.filter((l) => find(r, l) !== null));
    return true;
  }, [api, token]);

  const start = useCallback(async () => {
    setView({ kind: 'loading' });
    try {
      if (!(await loadMenu())) return;
      // An order sent before a reload, or whose answer was lost: show it rather than let it be sent again.
      const last = store.get<{ requestId: string }>(`qr-sent:${token}`);
      if (last) {
        const s = await api.status(token, last.requestId);
        if (s.ok && s.order.status === 'pending') {
          setOrder(s.order);
          setCart([]);
          setView({ kind: 'status', requestId: last.requestId });
          return;
        }
      }
      setView({ kind: 'menu' });
    } catch {
      setView({ kind: 'problem', text: 'We could not load the menu. Check your internet connection and try again.', retry: true });
    }
  }, [api, token, loadMenu]);

  useEffect(() => {
    void start();
  }, [start]);

  // Gentle polling while the order waits; nothing while the phone's screen is off or the page is behind another.
  const requestId = view.kind === 'status' ? view.requestId : null;
  const waiting = order?.status === 'pending';
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    if (!requestId || !waiting) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const began = Date.now();
    const tick = async () => {
      if (!document.hidden) {
        try {
          const r = await api.status(token, requestId);
          if (stop) return;
          setOffline(false);
          if (r.ok) setOrder(r.order);
          else if (r.error === 'unavailable') {
            setView({ kind: 'problem', text: messageFor(r.error), retry: false });
            return;
          }
        } catch {
          if (stop) return;
          setOffline(true);
        }
      }
      timer = setTimeout(() => void tick(), Date.now() - began > 60_000 ? pollMs * 3 : pollMs);
    };
    timer = setTimeout(() => void tick(), pollMs);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [api, token, requestId, waiting, pollMs]);

  const lines = useMemo(
    () => (menu ? cart.map((l) => ({ line: l, found: find(menu, l) })).filter((x): x is { line: CartLine; found: Found } => x.found !== null) : []),
    [menu, cart],
  );
  const totals = menu
    ? qrTotals(lines.map((x) => ({ unitPriceSen: x.found.unitPriceSen, qty: x.line.qty, taxed: x.found.item.taxed })), menu.charges)
    : null;

  async function send() {
    if (!menu || !totals || busy.current || lines.length === 0) return;
    busy.current = true;
    setSending(true);
    setError(null);
    const content = {
      ...(name.trim() ? { customer_name: name.trim() } : {}),
      expected_total_sen: totals.totalSen,
      lines: lines.map(({ line }) => ({ variant_id: line.variantId, qty: line.qty, addons: line.addonIds, remark: line.remark.trim() })),
    };
    // The same contents keep the same request id, so pressing Send again can never make a second order.
    const signature = JSON.stringify([content.customer_name ?? '', content.lines]);
    const kept = sent.current ?? store.get<{ requestId: string; signature?: string }>(`qr-sent:${token}`);
    const id = kept?.signature === signature ? kept.requestId : newRequestId();
    sent.current = { requestId: id, signature };
    store.set(`qr-sent:${token}`, sent.current);
    try {
      const r = await api.place({ token, request_id: id, ...content });
      if (r.ok) {
        // The next order is a new one, even with the same items.
        sent.current = null;
        store.set(`qr-sent:${token}`, { requestId: id });
        setOrder(r.order);
        setCart([]);
        setView({ kind: 'status', requestId: id });
        window.scrollTo?.(0, 0);
      } else {
        if (r.error === 'unavailable') setView({ kind: 'problem', text: messageFor(r.error), retry: false });
        else {
          if (r.error === 'request_reused') {
            sent.current = null;
            store.set(`qr-sent:${token}`, null);
          }
          if (['sold_out', 'item_unavailable', 'prices_changed'].includes(r.error)) await loadMenu();
          setError(messageFor(r.error));
        }
      }
    } catch (e) {
      setError(e instanceof Unreachable ? UNREACHABLE : messageFor('failed'));
    } finally {
      busy.current = false;
      setSending(false);
    }
  }

  function add(line: CartLine) {
    setError(null);
    setCart((c) => {
      const i = c.findIndex(
        (x) => x.variantId === line.variantId && x.remark === line.remark && x.addonIds.join() === line.addonIds.join(),
      );
      const max = menu!.limits.maxQty;
      if (i < 0) return [...c, line];
      return c.map((x, k) => (k === i ? { ...x, qty: Math.min(max, x.qty + line.qty) } : x));
    });
    setSheet(null);
  }

  const change = (index: number, by: number) =>
    setCart((c) => c.map((x, k) => (k === index ? { ...x, qty: Math.min(menu!.limits.maxQty, x.qty + by) } : x)).filter((x) => x.qty > 0));

  if (view.kind === 'loading') return <main className="page"><p role="status">Loading the menu...</p></main>;
  if (view.kind === 'problem') {
    return (
      <main className="page">
        <h1>Ordering</h1>
        <p role="alert" className="notice">{view.text}</p>
        {view.retry ? <button type="button" className="primary" onClick={() => void start()}>Try again</button> : null}
      </main>
    );
  }
  if (!menu) return null;

  const header = (
    <header>
      <h1>{menu.shopName || 'Order'}</h1>
      <p className="table">Table {menu.tableName}</p>
    </header>
  );

  if (view.kind === 'status' && order) {
    const titles = { pending: 'Waiting for staff', accepted: 'Accepted', rejected: 'Not accepted', expired: 'Not picked up' } as const;
    const notes = {
      pending: 'Your order was sent. Staff will check it shortly. You can leave this page open.',
      accepted: 'Staff accepted your order. Pay at the counter when you are done.',
      rejected: `Staff could not take this order${order.reason ? `: ${order.reason}` : ''}. Change it and send it again, or ask at the counter.`,
      expired: 'Nobody picked up this order in time. Please speak to our staff.',
    } as const;
    return (
      <main className="page">
        {header}
        <section aria-live="polite" className={`status ${order.status}`}>
          <h2>{titles[order.status]}</h2>
          <p>{notes[order.status]}</p>
          {offline ? <p className="notice">No connection. We will check again when you are back online.</p> : null}
        </section>
        <ul className="lines">
          {order.lines.map((l, i) => (
            <li key={i}>
              <span>
                {l.qty} x {label(l.itemName, l.variantName)}
                {l.addons.length > 0 ? <small>{l.addons.map((a) => `+ ${a}`).join(', ')}</small> : null}
                {l.remark ? <small>Note: {l.remark}</small> : null}
              </span>
              <span>{formatRM(l.qty * l.unitPriceSen)}</span>
            </li>
          ))}
        </ul>
        <Totals {...order} />
        <button type="button" className="primary" onClick={() => { setOrder(null); setView({ kind: 'menu' }); }}>
          Order more
        </button>
      </main>
    );
  }

  return (
    <>
    <main className="page" inert={sheet !== null}>
      {header}
      {menu.categories.length === 0 ? <p className="notice">There is nothing on the menu right now. Please ask our staff.</p> : null}
      {menu.categories.map((c) => (
        <section key={c.name} aria-label={c.name}>
          <h2>{c.name}</h2>
          <ul className="items">
            {c.items.map((item, i) => {
              const out = item.variants.every((v) => v.soldOut);
              const from = Math.min(...item.variants.map((v) => v.priceSen));
              return (
                <li key={`${item.name}-${i}`}>
                  <button type="button" disabled={out} onClick={() => setSheet(item)}>
                    <span className="info">
                      <strong>{item.name}</strong>
                      {item.description ? <span className="description">{item.description}</span> : null}
                      <span className="price">{out ? 'Sold out' : `${item.variants.length > 1 ? 'from ' : ''}${formatRM(from)}`}</span>
                    </span>
                    {item.photo ? <img src={item.photo} alt="" loading="lazy" decoding="async" width={84} height={84} /> : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}

      {cart.length > 0 && totals ? (
        <section aria-label="Your order" id="cart" className="cart">
          <h2>Your order</h2>
          <ul className="lines">
            {cart.map((l, i) => {
              const f = find(menu, l);
              if (!f) return null;
              const what = label(f.item.name, f.variant.name);
              return (
                <li key={`${l.variantId}-${i}`}>
                  <span>
                    {what}
                    {f.addons.length > 0 ? <small>{f.addons.map((a) => `+ ${a.name}`).join(', ')}</small> : null}
                    {l.remark ? <small>Note: {l.remark}</small> : null}
                    <small>{formatRM(l.qty * f.unitPriceSen)}</small>
                  </span>
                  <span className="stepper">
                    <button type="button" aria-label={`Fewer ${what}`} onClick={() => change(i, -1)}>-</button>
                    <span>{l.qty}</span>
                    <button type="button" aria-label={`More ${what}`} disabled={l.qty >= menu.limits.maxQty} onClick={() => change(i, 1)}>+</button>
                  </span>
                </li>
              );
            })}
          </ul>
          <label>
            Your name (optional)
            <input value={name} maxLength={menu.limits.maxName} autoComplete="given-name" onChange={(e) => setName(e.target.value)} />
          </label>
          <Totals {...totals} />
          <p className="fine">You pay at the counter.</p>
        </section>
      ) : null}

      {error ? <p role="alert" className="notice">{error}</p> : null}
      {cart.length > 0 && totals ? (
        <div className="bar">
          <button type="button" className="primary" disabled={sending} onClick={() => void send()}>
            {sending ? 'Sending...' : `Send order, ${formatRM(totals.totalSen)}`}
          </button>
        </div>
      ) : null}

    </main>
      {sheet ? <ItemSheet item={sheet} menu={menu} onAdd={add} onClose={() => setSheet(null)} /> : null}
    </>
  );
}

function Totals({ subtotalSen, serviceChargeSen, sstSen, totalSen }: { subtotalSen: number; serviceChargeSen: number; sstSen: number; totalSen: number }) {
  const row = (name: string, sen: number): ReactNode => (
    <div>
      <dt>{name}</dt>
      <dd>{formatRM(sen)}</dd>
    </div>
  );
  return (
    <dl className="totals">
      {row('Items', subtotalSen)}
      {serviceChargeSen > 0 ? row('Service charge', serviceChargeSen) : null}
      {sstSen > 0 ? row('SST', sstSen) : null}
      <div className="grand">
        <dt>Total</dt>
        <dd>{formatRM(totalSen)}</dd>
      </div>
    </dl>
  );
}

function ItemSheet({ item, menu, onAdd, onClose }: { item: MenuItem; menu: Menu; onAdd(line: CartLine): void; onClose(): void }) {
  const [variantId, setVariantId] = useState(item.variants.find((v) => !v.soldOut)?.id ?? '');
  const [addonIds, setAddonIds] = useState<string[]>([]);
  const [remark, setRemark] = useState('');
  const least = Math.min(item.minQty ?? 1, menu.limits.maxQty);
  const most = Math.min(item.maxQty ?? menu.limits.maxQty, menu.limits.maxQty);
  const [qty, setQty] = useState(least);
  const close = useRef<HTMLButtonElement>(null);
  // Read while rendering: the page behind turns inert with the sheet, which drops its focus.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  useEffect(() => {
    close.current?.focus();
    return () => opener?.focus();
  }, [opener]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  const variant = item.variants.find((v) => v.id === variantId);
  const unit = (variant?.priceSen ?? 0) + item.addons.filter((a) => addonIds.includes(a.id)).reduce((s, a) => s + a.priceSen, 0);
  return (
    <div className="backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={item.name} className="sheet">
        <div className="sheet-head">
          <h2>{item.name}</h2>
          <button ref={close} type="button" onClick={onClose}>Close</button>
        </div>
        {item.photo ? <img className="hero" src={item.photo} alt="" /> : null}
        {item.description ? <p>{item.description}</p> : null}
        {item.variants.length > 1 ? (
          <fieldset>
            <legend>Choose one</legend>
            {item.variants.map((v) => (
              <label key={v.id} className="choice">
                <input type="radio" name="variant" disabled={v.soldOut} checked={v.id === variantId} onChange={() => setVariantId(v.id)} />
                <span>{v.name}{v.soldOut ? ' (sold out)' : ''}</span>
                <span>{formatRM(v.priceSen)}</span>
              </label>
            ))}
          </fieldset>
        ) : null}
        {item.addons.length > 0 ? (
          <fieldset>
            <legend>Add-ons</legend>
            {item.addons.map((a) => (
              <label key={a.id} className="choice">
                <input
                  type="checkbox"
                  checked={addonIds.includes(a.id)}
                  onChange={(e) =>
                    setAddonIds((ids) => (e.target.checked ? item.addons.filter((x) => x.id === a.id || ids.includes(x.id)).map((x) => x.id) : ids.filter((x) => x !== a.id)))
                  }
                />
                <span>{a.name}</span>
                <span>{a.priceSen > 0 ? `+${formatRM(a.priceSen)}` : 'Free'}</span>
              </label>
            ))}
          </fieldset>
        ) : null}
        <label>
          Note for the kitchen (optional)
          <input value={remark} maxLength={menu.limits.maxRemark} onChange={(e) => setRemark(e.target.value)} />
        </label>
        <div className="stepper centre">
          <button type="button" aria-label="Fewer" disabled={qty <= least} onClick={() => setQty(qty - 1)}>-</button>
          <span aria-label="Quantity">{qty}</span>
          <button type="button" aria-label="More" disabled={qty >= most} onClick={() => setQty(qty + 1)}>+</button>
        </div>
        <button type="button" className="primary" disabled={!variant || variant.soldOut} onClick={() => onAdd({ variantId, addonIds, remark: remark.trim(), qty })}>
          Add to order, {formatRM(unit * qty)}
        </button>
      </div>
    </div>
  );
}
