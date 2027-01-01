// How a shop without items starts its menu: upload a list, type them one by one, or (on one device) a made-up menu to try with.
import { useEffect, useState } from 'react';
import { Button, errorBoxClass, Icon, type IconName } from '../../../ui';
import { reasonOf } from '../errors';
import { useBoDeps } from '../BoDepsContext';

export function MenuStart({ empty, onUpload, onAdd, reload }: { empty: boolean; onUpload: () => void; onAdd: () => void; reload: () => Promise<void> }) {
  const deps = useBoDeps();
  const sample = deps.solo?.sample;
  const [added, setAdded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    sample?.added().then((a) => live && setAdded(a), () => undefined);
    return () => {
      live = false;
    };
  }, [sample]);

  async function change(add: boolean) {
    if (!sample) return;
    setBusy(true);
    setError(null);
    try {
      await (add ? sample.add(deps) : sample.remove(deps));
      setAdded(add);
    } catch (e) {
      setError(reasonOf(e));
    } finally {
      await reload().catch(() => undefined);
      setBusy(false);
    }
  }

  const card = (icon: IconName, title: string, note: string, onClick: () => void, guide?: string) => (
    <button
      type="button"
      disabled={busy}
      onClick={onClick}
      data-guide={guide}
      className="card-pick flex min-h-36 flex-col items-center gap-2 rounded-2xl border-2 border-line bg-surface p-5 text-center hover:border-live disabled:opacity-50"
    >
      <Icon name={icon} className="h-9 w-9 text-live" />
      <span className="text-lg font-bold">{title}</span>
      <span className="text-base text-ink-2">{note}</span>
    </button>
  );

  return (
    <>
      {empty ? (
        <section aria-label="Start your menu" className="space-y-3">
          <h2 className="text-xl font-bold">How do you want to start your menu?</h2>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {card('upload', 'Upload my menu', 'Fill in our simple sheet in Excel or Google Sheets, then upload it.', onUpload, 'items')}
            {card('plus', 'Add items myself', 'Type a name and a price, one item at a time.', onAdd)}
            {sample && card('catalog', 'Use a sample menu', 'Five made-up items to try the till with. Remove them in one tap.', () => void change(true))}
          </div>
        </section>
      ) : null}
      {added && !empty ? (
        <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-line bg-raised px-4 py-2">
          <p className="min-w-56 flex-1">Your menu has made-up sample items in it.</p>
          <Button disabled={busy} onClick={() => void change(false)}>Remove the sample menu</Button>
        </div>
      ) : null}
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
    </>
  );
}
