import { useState } from 'react';
import { Button } from '../../../ui';
import type { BooksStatus } from '../../services/books';
import { buildCsvZip, buildExcel, buildPhotoZip, photoGroups, type Photo } from '../../services/booksExport';
import { periodOf } from '../../services/booksPeriods';
import { exportSummary } from '../../services/booksReports';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { downloadBlob, type Download } from '../download';
import { useAction } from './ArShared';
import { PhotoRoom } from './PhotoRoom';
import { BooksPage, useBooksStatus } from './common';

/** The books for an accountant or a tax agent. */
export function AccountantExport({ download = downloadBlob }: { download?: Download }) {
  const { status, error } = useBooksStatus();
  return (
    <BooksPage
      title="For your accountant"
      intro="Your books for a period as an Excel file or CSV files, and the photos of your supplier bills. Every export is written in the audit log."
      disclaimer
      status={status}
      error={error}
    >
      {status?.setUp ? <Export status={status} download={download} /> : null}
    </BooksPage>
  );
}

function Export({ status, download }: { status: BooksStatus; download: Download }) {
  const deps = useBoDeps();
  const action = useAction();
  const year = periodOf('year', status.today, status.fyStartMonth ?? 1);
  const [from, setFrom] = useState(year.from);
  const [to, setTo] = useState(status.today);
  const [progress, setProgress] = useState('');
  const [groups, setGroups] = useState<Photo[][] | null>(null);
  const ready = from !== '' && to !== '' && from <= to && !action.busy;
  const name = `books_${from}_to_${to}`;
  // `work` answers false when its file was not saved.
  const make = (work: () => Promise<unknown>) => action.run(async () => {
    setProgress('Working...');
    try {
      setProgress((await work()) === false ? '' : 'Done. Look in your downloads.');
    } catch (e) {
      setProgress('');
      throw e;
    }
  });

  return (
    <>
      <div className="flex flex-wrap gap-3">
        <Field label="From"><input type="date" className={inputClass} value={from} max={status.today} onChange={(e) => { setFrom(e.target.value); setGroups(null); }} /></Field>
        <Field label="To"><input type="date" className={inputClass} value={to} max={status.today} onChange={(e) => { setTo(e.target.value); setGroups(null); }} /></Field>
      </div>
      {action.alert}
      <p role="status" className="text-sm text-ink-2">{progress}</p>
      <Panel title="The books">
        <p className="mb-2 text-sm text-ink-2">The list of accounts, every entry, the trial balance, and what you owe and are owed on the last day.</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" size="lg" disabled={!ready} onClick={() => void make(async () => {
            const { blob, cut } = await buildExcel(deps, from, to, setProgress);
            const saved = await download(`${name}.xlsx`, blob);
            if (cut) throw new Error('There are too many entries for one Excel file. Also download the CSV files, which have every entry.');
            return saved;
          })}>Excel file</Button>
          <Button size="lg" disabled={!ready} onClick={() => void make(async () => download(`${name}_csv.zip`, await buildCsvZip(deps, from, to, setProgress)))}>CSV files (zip)</Button>
        </div>
      </Panel>
      <Panel title="Supplier bill photos">
        {groups === null ? (
          <Button size="lg" disabled={!ready} onClick={() => void make(async () => setGroups(photoGroups((await exportSummary(deps, from, to)).photos)))}>Find the photos</Button>
        ) : groups.length === 0 ? (
          <p className="text-ink-2">No bill photos are dated in this period.</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {groups.map((g, i) => (
              <Button key={i} size="lg" disabled={!ready} onClick={() => void make(async () => {
                const first = groups.slice(0, i).reduce((n, x) => n + x.length, 0) + 1;
                return download(`${name}_bill_photos${groups.length > 1 ? `_part${i + 1}` : ''}.zip`, await buildPhotoZip(deps, g, first, setProgress));
              })}>{groups.length > 1 ? `Photos part ${i + 1} of ${groups.length}` : `Download ${g.length} photos`}</Button>
            ))}
          </div>
        )}
      </Panel>
      {deps.solo ? <PhotoRoom download={download} /> : null}
    </>
  );
}
