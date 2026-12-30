import { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { priceCart, type ManualDiscount } from '../../../../domain';
import { discountPercent } from '../../../../domain/permissions';
import type { Staff } from '../../../db/schema';
import { loadKitchenConfig } from '../../../services/kitchen';
import { checkDiscount, discountApprovalOf, recordAuditEvent } from '../../../services/permissions';
import type { Approval } from '../../components/Approval';
import { CartLineSheet } from '../../components/CartLineSheet';
import { ManualDiscountDialog } from '../../components/ManualDiscountDialog';
import { MemberDialog } from '../../components/MemberDialog';
import { VoucherDialog } from '../../components/VoucherDialog';
import { useDeps } from '../../DepsContext';
import { hasManualDiscount, type UseCart } from '../../useCart';

type Editing = { kind: 'line'; lineId: string; name: string } | { kind: 'cart' } | null;

/** Kitchen remarks per cart line of a table round. */
export interface KitchenNotes {
  notes: Record<string, string>;
  setNote(lineId: string, text: string): void;
}

/** What can be changed about the cart: a line, a discount, a voucher and the member. */
export function useCartDialogs(cartApi: UseCart, staff: Staff, approval: Approval, kitchen: KitchenNotes | null) {
  const deps = useDeps();
  const { cart, ctx } = cartApi;
  const [editing, setEditing] = useState<Editing>(null);
  const [lineSheet, setLineSheet] = useState<string | null>(null);
  const [voucherOpen, setVoucherOpen] = useState(false);
  const [memberOpen, setMemberOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // A discount someone else gave or had approved (the till was locked and another person signed in) is checked again for
  // this person: kept if they may give it themselves, else taken off.
  const { discountOwner, setDiscountOwner, dropDiscounts } = cartApi;
  const someoneElses = !!ctx && hasManualDiscount(cart) && discountOwner?.by !== staff.id;
  useEffect(() => {
    if (!someoneElses) return;
    const priced = priceCart(cart, ctx!);
    void checkDiscount(deps, staff.id, discountPercent(priced.manualDiscountSen, priced.subtotalSen), null).then(({ ok }) => {
      if (ok) setDiscountOwner({ by: staff.id, approval: null });
      else {
        dropDiscounts();
        setNotice('The discount was taken off because someone else gave it. Add it again if it is still needed.');
      }
    });
    // Only a change of whose discount it is matters here; the amount is checked again when the sale is paid.
  }, [someoneElses, staff.id]);
  useEffect(() => {
    if (cart.lines.length === 0) setNotice(null);
  }, [cart.lines.length]);
  // Remarks are offered only when the shop has kitchen stations.
  const hasKitchen = useLiveQuery(() => loadKitchenConfig(deps).then((c) => (c?.stations.length ?? 0) > 0), [deps]);

  const sheetLine = lineSheet ? cart.lines.find((l) => l.lineId === lineSheet) : undefined;
  const editingLine = editing?.kind === 'line' ? cart.lines.find((l) => l.lineId === editing.lineId) : undefined;
  const nameOf = (variantId: string): string => ctx?.variants[variantId]?.name ?? 'Unknown item';

  function removeLine(line: (typeof cart.lines)[number]) {
    const name = nameOf(line.variantId);
    approval.require(
      'void_line',
      (by) => {
        cartApi.remove(line.lineId);
        setLineSheet(null);
        // Recorded in the audit log (best effort: a failure here never blocks the sale).
        void recordAuditEvent(deps, {
          kind: 'line_void',
          staffId: staff.id,
          approvedBy: by?.id ?? null,
          detail: { variantId: line.variantId, name, qty: line.qty },
        }).catch(() => undefined);
      },
      { title: 'Ask a manager to remove this line' },
    );
  }

  function saveDiscount(target: NonNullable<Editing>, d: ManualDiscount | null) {
    let pct = 0;
    const apply = (by: Staff | null) => {
      if (target.kind === 'cart') cartApi.setCartManual(d);
      else cartApi.setLineManual(target.lineId, d);
      // Removing one discount leaves the others as they were approved.
      if (d !== null) cartApi.setDiscountOwner({ by: staff.id, approval: by ? discountApprovalOf(deps, by.id, pct) : null });
      setNotice(null);
      setEditing(null);
    };
    if (d === null || !ctx) {
      apply(null);
      return;
    }
    // The server measures the sale's whole manual discount against its subtotal: price the cart as it will be.
    const next = priceCart(
      {
        ...cart,
        cartManualDiscount: target.kind === 'cart' ? d : cart.cartManualDiscount,
        lines: cart.lines.map((l) => (target.kind === 'line' && l.lineId === target.lineId ? { ...l, manualDiscount: d } : l)),
      },
      ctx,
    );
    pct = discountPercent(next.manualDiscountSen, next.subtotalSen);
    approval.require('manual_discount', apply, {
      discountPct: pct,
      title: 'Ask a manager to allow this discount',
    });
  }

  const dialogs = (
    <>
      {lineSheet && sheetLine && (
        <CartLineSheet
          name={nameOf(sheetLine.variantId)}
          qty={sheetLine.qty}
          editable={!!ctx?.variants[sheetLine.variantId]}
          {...(kitchen && hasKitchen
            ? { note: kitchen.notes[sheetLine.lineId], onNote: (v: string) => kitchen.setNote(sheetLine.lineId, v) }
            : {})}
          onQty={(q) => cartApi.setQty(sheetLine.lineId, q)}
          onDiscount={() => {
            setEditing({ kind: 'line', lineId: sheetLine.lineId, name: nameOf(sheetLine.variantId) });
            setLineSheet(null);
          }}
          onRemove={() => removeLine(sheetLine)}
          onClose={() => setLineSheet(null)}
        />
      )}
      {memberOpen && <MemberDialog cartApi={cartApi} staffId={staff.id} onClose={() => setMemberOpen(false)} />}
      {voucherOpen && (
        <VoucherDialog
          code={cart.voucherCode}
          onApply={(c) => {
            cartApi.setVoucher(c);
            setVoucherOpen(false);
          }}
          onRemove={() => {
            cartApi.setVoucher(null);
            setVoucherOpen(false);
          }}
          onClose={() => setVoucherOpen(false)}
        />
      )}
      {editing && (editing.kind === 'cart' || editingLine) && (
        <ManualDiscountDialog
          title={editing.kind === 'cart' ? 'Discount sale' : `Discount ${editing.name}`}
          initial={editing.kind === 'cart' ? cart.cartManualDiscount : (editingLine?.manualDiscount ?? null)}
          onCancel={() => setEditing(null)}
          onSave={(d) => saveDiscount(editing, d)}
        />
      )}
    </>
  );

  return {
    openLine: setLineSheet,
    discountSale: () => setEditing({ kind: 'cart' }),
    openVoucher: () => setVoucherOpen(true),
    openMember: () => setMemberOpen(true),
    notice,
    dialogs,
  };
}
