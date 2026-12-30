import { priceCart, lineDiscountSen, orderLabels, totalDiscountSen, type BillInput, type OrderSlipInput, type PaymentType, type ReceiptInput } from '../../domain';
import { loadPricingContext } from './catalog';
import { ValidationError } from './errors';
import type { Deps } from './deps';
import { allPicks, orderCart } from './tableOrders';
import type { LocalOrder, PosDb, Preorder, Sale, SaleLine, Settings } from '../db/schema';

/** Pure mapping from a stored sale to the receipt formatter input. */
export function receiptInputFromSale(
  sale: Sale,
  lines: SaleLine[],
  settings: Settings,
  staffName: string,
  isReprint: boolean,
  /** Pickup time, for a sale paid ahead of collection. */
  collectAt?: string,
  /** The sale's payment type: its name and kind print instead of the old fixed labels. */
  paymentType?: PaymentType,
): ReceiptInput {
  const s = sale.summary;
  return {
    businessName: settings.businessName,
    ...(settings.outlet?.multi ? { outletName: settings.outlet.name } : {}),
    ssmNo: settings.ssmNo,
    // The outlet's own address and phone (the server already fell back to the shop's where the outlet has none).
    address: settings.outlet?.address || settings.address,
    phone: settings.outlet?.phone || settings.phone,
    sstNo: settings.sst.enabled ? settings.sst.sstNo : null,
    footerMessage: settings.footerMessage,
    receiptNo: sale.receiptNo,
    createdAt: sale.createdAt,
    staffName,
    paymentMethod: sale.paymentMethod,
    ...(paymentType ? { paymentName: paymentType.name, paymentKind: paymentType.kind } : {}),
    ...(settings.receiptLogoUrl ? { logo: true } : {}),
    ...((settings.receiptQrText ?? '').trim() !== '' ? { qrText: settings.receiptQrText!.trim() } : {}),
    lines: [...lines]
      .sort((a, b) => a.lineIndex - b.lineIndex)
      .map((l) => ({
        name:
          l.variantName === l.itemName || l.variantName.startsWith(l.itemName)
            ? l.variantName
            : `${l.itemName} ${l.variantName}`,
        qty: l.qty,
        grossSen: l.grossSen,
        discountSen: lineDiscountSen(l),
        ...(settings.showNameAlt && l.itemNameAlt ? { nameAlt: l.itemNameAlt } : {}),
        ...(l.weightG !== undefined && l.soldBy && l.rateSen !== undefined ? { weightG: l.weightG, soldBy: l.soldBy, rateSen: l.rateSen } : {}),
        ...(l.addons && l.addons.length > 0 ? { addons: l.addons.map((a) => ({ name: a.name, priceSen: a.priceSen })) } : {}),
      })),
    subtotalSen: s.subtotalSen,
    discountSen: totalDiscountSen(s),
    sstSen: s.sstSen,
    ...(s.serviceChargeSen ? { serviceChargeSen: s.serviceChargeSen } : {}),
    ...orderLabels(sale.orderType, sale.queueNo),
    roundingAdjustmentSen: s.roundingAdjustmentSen,
    totalSen: s.totalSen,
    ...(sale.depositSen ? { depositSen: sale.depositSen } : {}),
    ...(sale.depositReturnedSen ? { depositReturnedSen: sale.depositReturnedSen } : {}),
    tenderedSen: sale.tenderedSen,
    changeSen: sale.changeSen,
    paymentRef: sale.paymentRef ?? null,
    ...(sale.memberId && sale.loyaltyReceipt
      ? {
          loyalty: {
            memberName: sale.loyaltyReceipt.memberName,
            tierName: sale.loyaltyReceipt.tierName,
            pointsEarned: sale.pointsEarned ?? 0,
            pointsRedeemed: sale.pointsRedeemed ?? 0,
            pointsBalance: sale.loyaltyReceipt.pointsBalance,
            creditUsedSen: sale.creditUsedSen ?? 0,
            creditBalanceSen: sale.loyaltyReceipt.creditBalanceSen,
            provisional: sale.loyaltyReceipt.provisional ?? false,
          },
        }
      : {}),
    isReprint,
    ...(collectAt ? { collectAt } : {}),
  };
}

/**
 * The pickup time to print on a receipt, or undefined. Only the sale that paid for a pre-order ahead
 * of pickup has one: a sale made by Collect & pay is the collection itself (it writes the
 * `preorder_collect` movements at the sale's own time), so it has none.
 */
export async function collectAtForSale(db: PosDb, sale: Sale): Promise<string | undefined> {
  if (sale.source !== 'preorder' || !sale.preorderId) return undefined;
  const order = await db.preorders.get(sale.preorderId);
  if (!order || order.saleId !== sale.id) return undefined;
  const atCounter = await db.stockMovements
    .where('createdAt')
    .equals(sale.createdAt)
    .filter((m) => m.type === 'preorder_collect' && m.refId === order.id)
    .count();
  return atCounter > 0 ? undefined : order.pickupAt;
}

/** Pure mapping from a stored pre-order to the order slip. */
export function orderSlipInput(p: Preorder, settings: Settings, staffName: string): OrderSlipInput {
  return {
    businessName: settings.businessName,
    customerName: p.customerName,
    phone: p.phone,
    pickupAt: p.pickupAt,
    notes: p.notes,
    createdAt: p.createdAt,
    staffName,
    lines: p.lines.map((l) => ({
      name:
        l.variantName === l.itemName || l.variantName.startsWith(l.itemName)
          ? l.variantName
          : `${l.itemName} ${l.variantName}`,
      qty: l.qty,
      ...(l.addons && l.addons.length > 0 ? { addons: l.addons.map((a) => a.name) } : {}),
    })),
    dueSen: p.saleId === null ? (p.dueSen ?? 0) : null,
  };
}

/** The bill of everything still unpaid on a table order, priced as it would be paid by a method that does not round. */
export async function billInput(deps: Deps, order: LocalOrder, tableName: string): Promise<BillInput> {
  const ctx = await loadPricingContext(deps);
  const picks = allPicks(order);
  const priced = priceCart({ ...orderCart(order, picks), paymentMethod: 'card' }, ctx);
  const byId = new Map(priced.lines.map((l) => [l.lineId, l]));
  const settings = await deps.db.settings.get('settings');
  // A bill with a line missing or wrong must never reach a guest.
  const lines = picks.map((p) => {
    const line = order.lines.find((l) => l.id === p.lineId)!;
    const sum = byId.get(p.lineId);
    if (!sum) throw new ValidationError(`The bill was not printed: ${line.name} has no price. Connect this tablet so it can update, then try again.`);
    return {
      name: line.name,
      qty: p.qty,
      grossSen: sum.grossSen,
      ...(line.addons.length > 0 ? { addons: line.addons.map((a) => a.name) } : {}),
    };
  });
  if (priced.errors.length > 0) throw new ValidationError('The bill was not printed: an item on it cannot be priced. Check the order, then try again.');
  const gross = lines.map((l) => l.grossSen);
  const service = priced.serviceChargeSen ?? 0;
  return {
    businessName: settings?.businessName ?? '',
    tableName,
    at: deps.now().toISOString(),
    lines,
    discountSen: gross.reduce((a, b) => a + b, 0) + service + priced.sstSen - priced.totalSen,
    serviceChargeSen: service,
    sstSen: priced.sstSen,
    totalSen: priced.totalSen,
  };
}
