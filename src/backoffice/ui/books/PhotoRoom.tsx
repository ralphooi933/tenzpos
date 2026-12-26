import { useCallback, useEffect, useState } from 'react';
import { Button } from '../../../ui';
import { removablePhotos, removePhotos } from '../../services/ap';
import { buildPhotoZip, photoGroups, type Photo } from '../../services/booksExport';
import { useBoDeps } from '../BoDepsContext';
import { Panel } from '../components/Panel';
import type { Download } from '../download';
import { useAction } from './ArShared';

const mb = (rows: Photo[]): string => `${(rows.reduce((n, p) => n + p.size, 0) / 1_048_576).toFixed(1)} MB`;

/**
 * Solo only: the photos take room in the device's memory. Old ones (a locked month, or over 12 months) can be saved as a
 * copy and then removed, a part at a time. The bill stays, with a note of who removed its picture and when.
 */
export function PhotoRoom({ download }: { download: Download }) {
  const deps = useBoDeps();
  const action = useAction();
  const [rows, setRows] = useState<Photo[] | null>(null);
  const [saved, setSaved] = useState<Photo[] | null>(null);
  const [sure, setSure] = useState(false);
  const [done, setDone] = useState('');

  // A manager is refused: only the owner sees this.
  const load = useCallback(() => removablePhotos(deps).then(setRows, () => setRows(null)), [deps]);
  useEffect(() => {
    void load();
  }, [load]);

  if (!rows) return null;
  const part = saved ?? photoGroups(rows)[0] ?? [];
  const save = () => action.run(async () => {
    setDone('');
    const zip = await buildPhotoZip(deps, part, 1);
    const stamp = `${part[0]!.date}_to_${part[part.length - 1]!.date}`;
    if ((await download(`old_bill_photos_${stamp}_${Date.now()}.zip`, zip)) !== false) setSaved(part);
  });
  const remove = () => action.run(async () => {
    const { removed } = await removePhotos(deps, saved!.map((p) => p.id));
    setSaved(null);
    setSure(false);
    // The photos are already removed: a file that could not be made smaller is not the person's problem.
    await deps.solo?.compact?.().catch(() => undefined);
    await load();
    setDone(`Removed ${removed} photos from this device.`);
  });

  return (
    <Panel title="Make room: remove old photos">
      <p className="mb-2 text-sm text-ink-2">
        Business records must be kept for 7 years. Save a copy of the old photos somewhere safe before you remove them here, and keep
        that copy. Only photos of locked months, or more than 12 months old, can be removed. The bills and expenses stay.
      </p>
      {action.alert}
      {done ? <p role="status" className="mb-2 text-sm">{done}</p> : null}
      {part.length === 0 ? <p className="text-ink-2">No photo is old enough to remove yet. Lock a finished month under Months.</p> : (
        <div className="flex flex-col items-start gap-3">
          <Button size="lg" disabled={action.busy} onClick={() => void save()}>
            1. Save a copy of {part.length} old photos ({mb(part)})
          </Button>
          {saved ? (
            <>
              <label className="flex items-center gap-2 text-sm font-medium">
                <input type="checkbox" className="size-5" checked={sure} onChange={(e) => setSure(e.target.checked)} />
                I have checked that the copy is saved somewhere safe, not only on this device
              </label>
              <Button size="lg" variant="danger" disabled={!sure || action.busy} onClick={() => void remove()}>
                2. Remove these {saved.length} photos from this device
              </Button>
            </>
          ) : null}
        </div>
      )}
    </Panel>
  );
}
