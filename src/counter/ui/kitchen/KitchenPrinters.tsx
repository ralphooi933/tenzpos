import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Button, Panel } from '../../../ui';
import { loadKitchenConfig, loadKitchenPrinters, saveKitchenPrinter } from '../../services/kitchen';
import { useDeps } from '../DepsContext';

/** A network printer per kitchen station; without one, the station's tickets come out of the receipt printer. */
export function KitchenPrinters() {
  const deps = useDeps();
  const config = useLiveQuery(() => loadKitchenConfig(deps), [deps]);
  const saved = useLiveQuery(() => loadKitchenPrinters(deps), [deps]);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [note, setNote] = useState<string | null>(null);
  if (!config || config.stations.length === 0 || !saved) return null;

  async function save(id: string, name: string, address: string) {
    const [host = '', port = '9100'] = address.trim().split(':');
    try {
      await saveKitchenPrinter(deps, id, host === '' ? null : { host, port: Number(port) });
      setNote(host === '' ? `${name}: uses the receipt printer` : `${name}: saved`);
    } catch (e) {
      setNote(e instanceof Error ? e.message : 'Could not save');
    }
  }

  return (
    <Panel className="space-y-3 p-5 text-ink">
      <h2 className="text-2xl font-bold">Kitchen printers</h2>
      <p className="text-base text-ink-2">Network address per station. Leave empty to use the receipt printer.</p>
      {config.stations.map((s) => {
        const own = saved[s.id];
        const value = typed[s.id] ?? (own ? (own.port === 9100 ? own.host : `${own.host}:${own.port}`) : '');
        return (
          <div key={s.id} className="flex flex-wrap items-end gap-3">
            <label className="min-w-48 flex-1 text-lg font-semibold">
              {s.name}
              <input
                value={value}
                onChange={(e) => setTyped((t) => ({ ...t, [s.id]: e.target.value }))}
                placeholder="192.168.1.50"
                inputMode="decimal"
                className="mt-1 block min-h-12 w-full rounded-xl border border-line bg-surface px-3 text-lg"
              />
            </label>
            <Button className="min-h-12 text-base font-semibold" onClick={() => void save(s.id, s.name, value)}>
              Save {s.name} printer
            </Button>
          </div>
        );
      })}
      {note && <p role="status" className="text-lg text-ink-2">{note}</p>}
    </Panel>
  );
}
