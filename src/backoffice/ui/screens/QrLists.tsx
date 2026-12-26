import { formatRM } from '../../../domain';
import { type QrOverview } from '../../services/qr';

const STATUS = { pending: 'Waiting', accepted: 'Accepted', rejected: 'Rejected', expired: 'Not picked up' } as const;

export function SoldOutList({ items, busy, onChange }: {
  items: QrOverview['items'];
  busy: boolean;
  onChange: (variantId: string, soldOut: boolean) => void;
}) {
  return (
    <>
      <h2 className="mt-6 font-bold">Sold out on the QR menu</h2>
      <p className="text-sm text-ink-2">Tick what has run out at this outlet. Untick it when it is back.</p>
      <ul className="grid max-w-3xl grid-cols-2 gap-x-4 text-sm">
        {items.map((i) => (
          <li key={i.variantId}>
            <label className="flex min-h-12 items-center gap-3">
              <input type="checkbox" className="h-5 w-5" checked={i.soldOut} disabled={busy}
                onChange={(e) => onChange(i.variantId, e.target.checked)} />
              {i.variantName.startsWith(i.itemName) ? i.variantName : `${i.itemName}, ${i.variantName}`}
            </label>
          </li>
        ))}
      </ul>
    </>
  );
}

export function RecentOrders({ orders }: { orders: QrOverview['orders'] }) {
  return (
    <>
      <h2 className="mt-6 font-bold">Recent QR orders</h2>
      {orders.length === 0 ? <p className="text-sm text-ink-2">None yet.</p> : (
        <table className="mt-1 w-full max-w-3xl text-left text-sm">
          <thead><tr className="text-ink-3"><th>Time</th><th>Table</th><th>Items</th><th>Total</th><th>Status</th></tr></thead>
          <tbody>
            {orders.map((o) => (
              <tr key={o.id} className="border-t border-line-soft align-top">
                <td className="py-1">{new Date(o.createdAt).toLocaleString('en-MY', { timeZone: 'Asia/Kuala_Lumpur' })}</td>
                <td>{o.tableName}{o.customerName ? `, ${o.customerName}` : ''}</td>
                <td>{o.items}</td>
                <td className="tabular-nums">{formatRM(o.totalSen)}</td>
                <td>{STATUS[o.status]}{o.reason ? `: ${o.reason}` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
