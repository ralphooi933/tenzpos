import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { formatRM, normalizeMyPhone, pointsValueSen, validTopUpMethod, type PaymentMethod, type Sen } from '../../../domain';
import type { Member, Staff } from '../../db/schema';
import { NoOpenShiftError, ValidationError } from '../../services/errors';
import { findMemberOnline, loadLoyalty, MAX_TOPUP_SEN, MEMBER_SWITCHED_OFF, quickAddMember, searchMembers, topUpCredit } from '../../services/members';
import { Badge, Button, Chip, errorBoxClass, inputClass } from '../../../ui';
import { useDeps } from '../DepsContext';
import { useSync } from '../SyncContext';
import type { UseCart } from '../useCart';
import { useApproval } from './Approval';
import { Dialog } from './Dialog';
import { Money } from './Money';
import { NumberPad } from './NumberPad';

const TOPUP_METHODS: Array<{ id: PaymentMethod; label: string }> = [
  { id: 'cash', label: 'Cash' },
  { id: 'duitnow', label: 'DuitNow QR' },
  { id: 'tng', label: 'E-wallet' },
  { id: 'card', label: 'Card' },
];

function message(e: unknown): string {
  if (e instanceof NoOpenShiftError) return 'Open a shift first to take cash';
  if (e instanceof ValidationError) return e.message;
  return 'Something went wrong — please try again';
}

function MemberLine({ m, onPick }: { m: Member; onPick: (m: Member) => void }) {
  return (
    <li>
      <button
        type="button"
        onClick={() => onPick(m)}
        className="flex min-h-14 w-full items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-4 text-left hover:bg-raised"
      >
        <span className="min-w-0">
          <span className="block truncate text-lg font-semibold text-ink">{m.name}</span>
          <span className="block text-sm text-ink-2">{m.phoneMask}</span>
        </span>
        <span className="shrink-0 text-sm tabular-nums text-ink-2">{m.pointsBalance < 0 ? `owes ${-m.pointsBalance} pts` : `${m.pointsBalance} pts`}</span>
      </button>
    </li>
  );
}

/** Find a member by phone or name, add a new one on the spot (works offline), and choose the points to redeem. */
export function MemberDialog({
  cartApi,
  staffId,
  onClose,
}: {
  cartApi: UseCart;
  staffId: string;
  onClose: () => void;
}) {
  const deps = useDeps();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Member[]>([]);
  /** A whole phone number was typed and the server could not be asked (offline): the tablet holds no full numbers. */
  const [needsConnection, setNeedsConnection] = useState(false);
  /** Why the server's lookup gave no member: switched off, or the tablet has asked too often. */
  const [lookupNote, setLookupNote] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [topping, setTopping] = useState(false);
  const loyalty = useLiveQuery(() => loadLoyalty(deps), [deps]);
  const view = cartApi.member;

  const { transport } = useSync();
  useEffect(() => {
    let live = true;
    void (async () => {
      let r = await searchMembers(deps, query);
      let offline = false;
      let note: string | null = null;
      // A whole number that is not on this tablet: ask the server (online only; offline it just finds nothing).
      if (r.length === 0 && /^[\d\s+\-()]+$/.test(query.trim()) && normalizeMyPhone(query)) {
        if (!transport) offline = true;
        else {
          // Wait for the typing to stop: each lookup counts against the tablet's hourly limit.
          await new Promise((done) => setTimeout(done, 400));
          if (!live) return;
          try {
            const found = await findMemberOnline(deps, (n, a) => transport.rpc(n, a), query);
            if (found) r = [found];
          } catch (e) {
            // Offline or refused: say so; the cashier can still add the member.
            if (e instanceof ValidationError) note = e.message;
            else offline = true;
          }
        }
      }
      if (live) {
        setResults(r);
        setNeedsConnection(offline);
        setLookupNote(note);
      }
    })();
    return () => {
      live = false;
    };
  }, [deps, query, transport]);

  if (topping && view) {
    return (
      <TopUp
        member={view.member}
        staffId={staffId}
        onDone={() => setTopping(false)}
        onCancel={() => setTopping(false)}
      />
    );
  }

  if (view) {
    const settings = loyalty?.settings;
    const redeem = cartApi.cart.redeemPoints ?? 0;
    return (
      <Dialog title="Member" size="lg" onClose={onClose}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p data-testid="member-name" className="truncate text-2xl font-bold text-ink">
              {view.member.name}
            </p>
            <p className="text-lg text-ink-2">{view.member.phoneMask}</p>
          </div>
          {view.tier && <Badge tone="live">{view.tier.name}</Badge>}
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-3">
          <div className="rounded-2xl bg-sunk p-4">
            <dt className="text-base text-ink-2">{view.pointsAvailable < 0 ? 'Points owed' : 'Points'}</dt>
            <dd data-testid="member-points" className="text-3xl font-bold tabular-nums text-ink">
              {Math.abs(view.pointsAvailable)}
            </dd>
          </div>
          <div className="rounded-2xl bg-sunk p-4">
            <dt className="text-base text-ink-2">Store credit</dt>
            <dd data-testid="member-credit" className="text-3xl font-bold tabular-nums text-ink">
              <Money sen={view.creditAvailableSen} />
            </dd>
          </div>
        </dl>
        {view.provisional && (
          <p data-testid="member-provisional" className="mt-2 text-sm text-ink-3">
            Balances include activity not confirmed by the server yet.
          </p>
        )}

        {settings?.enabled ? (
          <div className="mt-4 rounded-2xl border border-line p-4">
            <p className="text-lg font-semibold text-ink">Redeem points</p>
            {view.pointsAvailable <= 0 ? (
              <p className="text-base text-ink-2">
                {view.pointsAvailable < 0 ? `Owes ${-view.pointsAvailable} points: nothing to redeem until they are earned back.` : 'No points to redeem.'}
              </p>
            ) : cartApi.maxRedeemPoints > 0 ? (
              <>
                <p className="text-base text-ink-2">
                  {settings.redeemPointsPerRm} points = RM1.00 off · at least {settings.minRedeemPoints} points
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <input
                    type="number"
                    inputMode="numeric"
                    aria-label="Points to redeem"
                    min={0}
                    max={cartApi.maxRedeemPoints}
                    value={redeem === 0 ? '' : redeem}
                    placeholder="0"
                    onChange={(e) => {
                      const n = Number(e.target.value);
                      cartApi.setRedeemPoints(Number.isFinite(n) ? n : 0);
                    }}
                    className={`${inputClass} w-36 text-lg tabular-nums`}
                  />
                  <Button onClick={() => cartApi.setRedeemPoints(cartApi.maxRedeemPoints)} className="text-base font-semibold">
                    Use {cartApi.maxRedeemPoints}
                  </Button>
                  <Button disabled={redeem === 0} onClick={() => cartApi.setRedeemPoints(0)} className="text-base font-semibold">
                    None
                  </Button>
                </div>
                <p data-testid="redeem-value" className="mt-2 text-lg font-semibold text-live">
                  {redeem > 0 ? `Takes ${formatRM(pointsValueSen(redeem, settings))} off` : 'Nothing redeemed'}
                </p>
                {redeem > 0 && redeem < settings.minRedeemPoints && (
                  <p role="alert" className={`mt-1 text-base ${errorBoxClass}`}>
                    Redeem at least {settings.minRedeemPoints} points
                  </p>
                )}
              </>
            ) : (
              <p className="text-base text-ink-2">
                {view.pointsAvailable < settings.minRedeemPoints
                  ? `Needs at least ${settings.minRedeemPoints} points to redeem.`
                  : 'Add items to the sale first.'}
              </p>
            )}
          </div>
        ) : null}

        <div className="mt-4 flex flex-wrap gap-3">
          <Button onClick={() => setTopping(true)} className="min-h-12 text-base font-semibold">
            Top up credit
          </Button>
          <Button
            onClick={() => {
              cartApi.setMember(null);
              setQuery('');
            }}
            className="min-h-12 text-base font-semibold"
          >
            Remove member
          </Button>
          <Button variant="primary" onClick={onClose} className="ml-auto min-h-12 text-base font-semibold">
            Done
          </Button>
        </div>
      </Dialog>
    );
  }

  if (cartApi.member === undefined && cartApi.cart.memberId) {
    return (
      <Dialog title="Member" onClose={onClose}>
        <p className="text-lg text-ink-2">Loading…</p>
      </Dialog>
    );
  }

  return (
    <Dialog title={adding ? 'New member' : 'Add member'} size="lg" onClose={onClose}>
      {adding ? (
        <NewMember
          startPhone={/\d/.test(query) ? query : ''}
          onCancel={() => setAdding(false)}
          onAdded={(m) => {
            cartApi.setMember(m.id);
            setAdding(false);
          }}
        />
      ) : (
        <>
          <input
            type="search"
            autoFocus
            aria-label="Phone or name"
            placeholder="Phone number or name"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setError(null);
            }}
            className={`${inputClass} w-full text-lg`}
          />
          <ul className="mt-3 flex max-h-[40vh] flex-col gap-2 overflow-auto">
            {results.map((m) => (
              <MemberLine
                key={m.id}
                m={m}
                onPick={(x) => {
                  setError(null);
                  cartApi.setMember(x.id);
                }}
              />
            ))}
            {query.trim() !== '' && results.length === 0 && (
              <li className="text-lg text-ink-2">
                {lookupNote ?? (needsConnection ? 'Looking up a full phone number needs a connection. Search by name or the last 4 digits, or add the member.' : 'No member found.')}
              </li>
            )}
          </ul>
          {error && (
            <p role="alert" className={`mt-2 text-base ${errorBoxClass}`}>
              {error}
            </p>
          )}
          <Button variant="primary" onClick={() => setAdding(true)} className="mt-4 min-h-14 w-full text-lg font-semibold">
            New member
          </Button>
        </>
      )}
    </Dialog>
  );
}

function NewMember({
  startPhone,
  onAdded,
  onCancel,
}: {
  startPhone: string;
  onAdded: (m: Member) => void;
  onCancel: () => void;
}) {
  const deps = useDeps();
  const [name, setName] = useState('');
  const [phone, setPhone] = useState(startPhone);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const { transport } = useSync();

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      // Online, a switched-off member's number is refused here; offline the server tells the owner at sync.
      if (transport && normalizeMyPhone(phone)) {
        try {
          await findMemberOnline(deps, (n, a) => transport.rpc(n, a), phone);
        } catch (err) {
          if (err instanceof ValidationError && err.message === MEMBER_SWITCHED_OFF) throw err;
        }
      }
      const { member } = await quickAddMember(deps, { name, phone });
      onAdded(member);
    } catch (err) {
      setError(message(err));
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <form aria-label="New member" onSubmit={(e) => void submit(e)} className="flex flex-col gap-3">
      <input
        type="text"
        autoFocus
        aria-label="Name"
        placeholder="Name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        className={`${inputClass} text-lg`}
      />
      <input
        type="tel"
        inputMode="tel"
        aria-label="Phone"
        placeholder="Phone, e.g. 012-345 6789"
        value={phone}
        onChange={(e) => setPhone(e.target.value)}
        className={`${inputClass} text-lg`}
      />
      {error && (
        <p role="alert" className={`text-base ${errorBoxClass}`}>
          {error}
        </p>
      )}
      <div className="flex gap-3">
        <Button onClick={onCancel} disabled={busy} className="min-h-14 flex-1 text-lg font-semibold">
          Back
        </Button>
        <Button type="submit" variant="primary" disabled={busy} className="min-h-14 flex-1 text-lg font-semibold">
          Add member
        </Button>
      </div>
    </form>
  );
}

function TopUp({
  member,
  staffId,
  onDone,
  onCancel,
}: {
  member: Member;
  staffId: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const deps = useDeps();
  // One request id per dialog open: a retried tap cannot top up twice.
  const [requestId] = useState(() => deps.newId());
  const [amount, setAmount] = useState<Sen>(0);
  const [method, setMethod] = useState<PaymentMethod | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const staff = useLiveQuery(() => deps.db.staff.get(staffId), [deps, staffId]);
  const approval = useApproval(staff ?? { role: 'staff' as Staff['role'], roleId: null });

  async function confirm(approvedBy?: string) {
    if (method === null || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await topUpCredit(deps, { memberId: member.id, amountSen: amount, method, staffId, requestId, approvedBy });
      onDone();
    } catch (e) {
      setError(message(e));
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <>
    <Dialog title={`Top up ${member.name}`} onClose={busy ? undefined : onCancel}>
      <div className="flex flex-col gap-4">
        <NumberPad value={amount} onChange={setAmount} disabled={busy} />
        <div role="group" aria-label="Paid by" className="grid grid-cols-2 gap-2">
          {TOPUP_METHODS.filter((m) => validTopUpMethod(m.id)).map((m) => (
            <Chip key={m.id} selected={method === m.id} disabled={busy} onClick={() => setMethod(m.id)} className="min-h-12 text-lg font-semibold">
              {m.label}
            </Chip>
          ))}
        </div>
        {error && (
          <p role="alert" className={`text-base ${errorBoxClass}`}>
            {error}
          </p>
        )}
        <div className="flex gap-3">
          <Button onClick={onCancel} disabled={busy} className="min-h-14 flex-1 text-lg font-semibold">
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={busy || staff === undefined || method === null || amount < 1 || amount > MAX_TOPUP_SEN}
            onClick={() => {
              if (method !== 'cash') return void confirm();
              approval.require('cash_in_out', (by) => void confirm(by?.id), { title: 'Ask a manager for cash in/out' });
            }}
            className="min-h-14 flex-1 text-lg font-semibold"
          >
            Top up {formatRM(amount)}
          </Button>
        </div>
      </div>
    </Dialog>
    {approval.dialog}
    </>
  );
}
