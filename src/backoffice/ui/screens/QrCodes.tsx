import { qrMatrix } from '../../../domain/qr';
import { orderUrl, type QrTable } from '../../services/qr';
import { Badge, Button } from '../../../ui';

/** The code as an SVG, with the quiet zone a scanner needs. */
export function QrSvg({ text, label }: { text: string; label: string }) {
  const m = qrMatrix(text);
  if (!m) return null;
  const size = m.length + 8;
  const d = m.map((row, y) => row.map((dark, x) => (dark ? `M${x + 4} ${y + 4}h1v1h-1z` : '')).join('')).join('');
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${size} ${size}`} width={180} height={180} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

export function TableCodes({ tables, printable, busy, onPrint, onReplace, onSwitch }: {
  tables: QrTable[];
  /** The tables with ordering switched on: the ones whose codes can be printed. */
  printable: QrTable[];
  busy: boolean;
  onPrint: (tables: QrTable[]) => void;
  onReplace: (tableId: string) => void;
  onSwitch: (table: QrTable) => void;
}) {
  return (
    <>
      <div className="mt-6 flex max-w-3xl items-center justify-between gap-2">
        <h2 className="font-bold">Table codes</h2>
        <Button className="text-sm" disabled={printable.length === 0} onClick={() => onPrint(printable)}>Print all codes</Button>
      </div>
      {tables.length === 0 ? <p className="mt-2 text-sm text-ink-2">No tables at this outlet. Add them under Settings, then Tables.</p> : null}
      <ul className="max-w-3xl text-sm">
        {tables.map((t) => (
          <li key={t.tableId} aria-label={`Table ${t.name}`} className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft py-2">
            <span>
              <span className="font-medium">{t.name}</span> <span className="text-ink-3">{t.area}</span>{' '}
              {!t.enabled ? <Badge tone="warn">Switched off</Badge> : null}
            </span>
            <span className="flex gap-2">
              <Button className="text-sm" aria-label={`Print code of table ${t.name}`} disabled={!t.enabled} onClick={() => onPrint([t])}>Print</Button>
              <Button className="text-sm" aria-label={`Replace code of table ${t.name}`} disabled={busy}
                onClick={() => {
                  if (window.confirm(`Replace the code of table ${t.name}? The printed code stops working.`)) {
                    onReplace(t.tableId);
                  }
                }}>
                Replace code
              </Button>
              <Button className="text-sm" aria-label={`${t.enabled ? 'Switch off' : 'Switch on'} ordering at table ${t.name}`} disabled={busy}
                onClick={() => onSwitch(t)}>
                {t.enabled ? 'Switch off' : 'Switch on'}
              </Button>
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

export function CodeSheet({ tables, onClose }: { tables: QrTable[]; onClose: () => void }) {
  return (
    <div className="mt-4 max-w-3xl rounded-2xl border border-line bg-surface p-4">
      <div className="flex gap-2">
        <Button variant="primary" className="text-sm" onClick={() => window.print()}>Print</Button>
        <Button className="text-sm" onClick={onClose}>Close</Button>
      </div>
      <div aria-label="QR sheet" role="region" className="print-area mt-3 grid grid-cols-3 gap-4 p-2" style={{ background: '#fff', color: '#000' }}>
        {tables.map((t) => (
          <figure key={t.tableId} className="flex break-inside-avoid flex-col items-center border border-gray-400 p-3">
            <figcaption className="text-xl font-bold">Table {t.name}</figcaption>
            <QrSvg text={orderUrl(window.location.origin, t.token)} label={`QR code for table ${t.name}`} />
            <span className="text-sm">Scan to order</span>
          </figure>
        ))}
      </div>
    </div>
  );
}
