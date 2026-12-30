import { formatDateDMY } from '../../../domain/time';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { VoucherKind } from '../../../domain/types';
import { formatRM, type Sen } from '../../../domain/money';
import { formatBp, mytDayAfter, mytLastDay, parsePercentBp } from '../../format';
import { loadCatalog, type CatalogData } from '../../services/catalog';
import {
  generateVoucherCode,
  listVouchers,
  saveVoucher,
  type StoredVoucher,
} from '../../services/vouchers';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { useFormId } from '../useFormId';
import { DateField } from '../../../shared/DateField';
import { Field, dateBoxClass, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { reasonOf } from '../errors';

type KindType = VoucherKind['type'];

interface FormState {
  id?: string;
  code: string;
  kindType: KindType;
  percent: string;
  sen: Sen | null;
  variantId: string;
  minSpend: Sen | null;
  lastDay: string;
  maxUses: string;
  active: boolean;
}

const blankForm = (): FormState => ({
  id: undefined,
  code: '',
  kindType: 'amount',
  percent: '',
  sen: null,
  variantId: '',
  minSpend: 0,
  lastDay: '',
  maxUses: '100',
  active: true,
});

function formFrom(v: StoredVoucher): FormState {
  const f = blankForm();
  f.id = v.id;
  f.code = v.code;
  f.kindType = v.kind.type;
  if (v.kind.type === 'amount') f.sen = v.kind.sen;
  if (v.kind.type === 'percent') f.percent = formatBp(v.kind.bp);
  if (v.kind.type === 'free_item') f.variantId = v.kind.variantId;
  f.minSpend = v.minSpendSen;
  f.lastDay = v.expiresAt === null ? '' : mytLastDay(v.expiresAt);
  f.maxUses = String(v.maxUses);
  f.active = v.active;
  return f;
}

type Built =
  | { ok: true; value: Parameters<typeof saveVoucher>[1] }
  | { ok: false; error: string };

function build(f: FormState): Built {
  const bad = (error: string): Built => ({ ok: false, error });
  let kind: VoucherKind;
  if (f.kindType === 'amount') {
    if (f.sen === null) return bad('Enter a valid amount');
    kind = { type: 'amount', sen: f.sen };
  } else if (f.kindType === 'percent') {
    const bp = parsePercentBp(f.percent);
    if (bp === null) return bad('Enter a percentage like 12.5 (0.01 to 100, up to two decimals)');
    kind = { type: 'percent', bp };
  } else {
    if (f.variantId === '') return bad('Choose the free item');
    kind = { type: 'free_item', variantId: f.variantId };
  }
  if (f.minSpend === null) return bad('Enter a valid minimum spend');
  if (!/^\d+$/.test(f.maxUses.trim())) return bad('Max uses must be a whole number');
  let expiresAt: string | null = null;
  if (f.lastDay.trim() !== '') {
    expiresAt = mytDayAfter(f.lastDay.trim());
    if (expiresAt === null) return bad('Last valid day is not a real date (use YYYY-MM-DD)');
  }
  return {
    ok: true,
    value: {
      id: f.id,
      code: f.code,
      kind,
      minSpendSen: f.minSpend,
      expiresAt,
      maxUses: Number(f.maxUses),
      active: f.active,
    },
  };
}

function VoucherForm({
  initial,
  catalog,
  onSave,
  onCancel,
}: {
  initial: FormState;
  catalog: CatalogData;
  onSave(v: Parameters<typeof saveVoucher>[1]): Promise<void>;
  onCancel(): void;
}) {
  const [f, setF] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formId] = useFormId();
  const set = (patch: Partial<FormState>) => setF((p) => ({ ...p, ...patch }));
  const itemName = new Map(catalog.items.map((i) => [i.id, i.name]));
  const itemActive = new Map(catalog.items.map((i) => [i.id, i.active]));
  const variants = catalog.variants.filter(
    (v) => (v.active && !v.isClearance && itemActive.get(v.itemId) !== false) || v.id === f.variantId,
  );

  async function submit(e: FormEvent) {
    e.preventDefault();
    const built = build(f);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // A new voucher sent again after a lost answer is the same voucher.
      await onSave({ ...built.value, id: built.value.id ?? formId });
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      aria-label="Voucher form"
      onSubmit={(e) => void submit(e)}
      className="mt-3 grid max-w-2xl grid-cols-2 gap-3 rounded-2xl border border-line bg-surface p-4"
    >
      <div className="flex items-end gap-2">
        <div className="flex-1">
          <Field label="Code">
            <input className={inputClass} value={f.code} onChange={(e) => set({ code: e.target.value })} />
          </Field>
        </div>
        <Button onClick={() => set({ code: generateVoucherCode() })} className="text-sm">
          Generate code
        </Button>
      </div>
      <Field label="Kind">
        <select
          className={inputClass}
          value={f.kindType}
          onChange={(e) => set({ kindType: e.target.value as KindType, sen: null })}
        >
          <option value="amount">Amount off</option>
          <option value="percent">Percent off</option>
          <option value="free_item">Free item</option>
        </select>
      </Field>

      {f.kindType === 'amount' ? (
        <MoneyInput key="amount" label="Amount off" value={f.sen} onChange={(sen) => set({ sen })} />
      ) : null}
      {f.kindType === 'percent' ? (
        <Field label="Percent off (%)">
          <input
            className={inputClass}
            inputMode="decimal"
            value={f.percent}
            onChange={(e) => set({ percent: e.target.value })}
          />
        </Field>
      ) : null}
      {f.kindType === 'free_item' ? (
        <Field label="Free item">
          <select className={inputClass} value={f.variantId} onChange={(e) => set({ variantId: e.target.value })}>
            <option value="">Choose...</option>
            {variants.map((v) => (
              <option key={v.id} value={v.id}>
                {`${itemName.get(v.itemId) ?? ''} ${v.name}`.trim()}
              </option>
            ))}
          </select>
        </Field>
      ) : null}

      <MoneyInput label="Minimum spend" value={f.minSpend} onChange={(minSpend) => set({ minSpend })} />
      <Field label="Last valid day (optional)">
        <DateField clearable className={dateBoxClass} value={f.lastDay} onChange={(iso) => set({ lastDay: iso })} />
      </Field>
      <Field label="Max uses">
        <input className={inputClass} inputMode="numeric" value={f.maxUses} onChange={(e) => set({ maxUses: e.target.value })} />
      </Field>
      <label className="flex items-center gap-2 self-end text-sm font-medium text-ink-2">
        <input type="checkbox" className="size-5" checked={f.active} onChange={(e) => set({ active: e.target.checked })} />
        Active
      </label>

      <div className="col-span-2 flex items-center gap-2">
        <Button variant="primary" type="submit" disabled={busy} className="text-sm">
          Save voucher
        </Button>
        <Button onClick={onCancel} className="text-sm">
          Cancel
        </Button>
      </div>
      {error ? (
        <p role="alert" className={`col-span-2 text-sm ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </form>
  );
}

function describeKind(k: VoucherKind, catalog: CatalogData): string {
  if (k.type === 'amount') return `${formatRM(k.sen)} off`;
  if (k.type === 'percent') return `${formatBp(k.bp)}% off`;
  const v = catalog.variants.find((x) => x.id === k.variantId);
  return `Free ${v ? v.name : 'item'}`;
}

export function Vouchers() {
  const deps = useBoDeps();
  const [vouchers, setVouchers] = useState<StoredVoucher[] | null>(null);
  const [catalog, setCatalog] = useState<CatalogData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);

  const reload = useCallback(async () => {
    const [v, c] = await Promise.all([listVouchers(deps), loadCatalog(deps)]);
    setVouchers(v);
    setCatalog(c);
  }, [deps]);

  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
  }, [reload]);

  if (!vouchers || !catalog) {
    return (
      <section>
        <h1 className="text-[26px] font-[750] tracking-tight">Vouchers</h1>
        {error ? (
          <p role="alert" className={`mt-2 ${errorBoxClass}`}>
            {error}
          </p>
        ) : (
          <p className="mt-2 text-ink-2">Loading...</p>
        )}
      </section>
    );
  }

  return (
    <section>
      <div className="flex items-center gap-3">
        <h1 className="text-[26px] font-[750] tracking-tight">Vouchers</h1>
        <Button variant={form ? "secondary" : "primary"} onClick={() => setForm(blankForm())} className="text-sm">
          New voucher
        </Button>
      </div>

      {form ? (
        <VoucherForm
          key={form.id ?? 'new'}
          initial={form}
          catalog={catalog}
          onCancel={() => setForm(null)}
          onSave={async (v) => {
            await saveVoucher(deps, v);
            await reload();
            setForm(null);
          }}
        />
      ) : null}

      <ul className="mt-4 flex max-w-3xl flex-col gap-2">
        {vouchers.length === 0 ? <li className="text-ink-2">No vouchers yet.</li> : null}
        {vouchers.map((v) => (
          <li key={v.id} className="flex items-start justify-between gap-3 rounded-2xl border border-line bg-surface p-4">
            <div>
              <p className="font-mono font-bold">{v.code}</p>
              <p className="text-sm text-ink-2">
                {describeKind(v.kind, catalog)}
                {v.minSpendSen > 0 ? `, minimum spend ${formatRM(v.minSpendSen)}` : ''}
                {v.expiresAt !== null ? `, valid through ${formatDateDMY(mytLastDay(v.expiresAt))}` : ''}
              </p>
              <p className="text-sm tabular-nums text-ink-2">{`Used ${v.usedCount} of ${v.maxUses}`}</p>
              {!v.active ? <Badge tone="danger">Off</Badge> : null}
            </div>
            <Button aria-label={`Edit ${v.code}`} onClick={() => setForm(formFrom(v))} className="text-sm">
              Edit
            </Button>
          </li>
        ))}
      </ul>
      {error ? (
        <p role="alert" className={`mt-2 ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </section>
  );
}
