import { useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button } from '../../../ui';
import { importStatement } from '../../services/moneyBooks';
import {
  DATE_FORMATS, guessMapping, mappingReady, MAX_BYTES, preview, readGrid, type DateFormat, type Mapping, type Preview,
} from '../../services/statementCsv';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { money } from './common';
import { Messages, useAction } from './moneyCommon';

/** Choose the statement file, say what its columns are, look at the result and send it. */
export function BankUpload({ bankId, canWrite, onDone }: { bankId: string; canWrite: boolean; onDone(): void }) {
  const deps = useBoDeps();
  const [rows, setRows] = useState<string[][] | null>(null);
  const [map, setMap] = useState<Mapping | null>(null);
  const action = useAction();
  const found = rows && map ? preview(rows, map) : null;

  async function choose(file: File | undefined) {
    setRows(null);
    setMap(null);
    if (!file) return;
    await action.run(async () => {
      if (file.size > MAX_BYTES) throw new Error('That file is too big. Download one month at a time (at most 1 MB).');
      const grid = readGrid(new Uint8Array(await file.arrayBuffer()));
      setRows(grid);
      setMap(guessMapping(grid));
    });
  }

  return (
    <Panel title="Upload a statement">
      <p className="text-sm text-ink-2">
        In your online banking, download the month as CSV. Uploading the same lines again adds nothing.
      </p>
      <label className="mt-2 block">
        <span className="text-sm font-medium text-ink-2">Statement file (CSV)</span>
        <input type="file" accept=".csv,text/csv" className="mt-1 block" disabled={!canWrite} onChange={(e) => void choose(e.target.files?.[0])} />
      </label>
      <Messages error={action.error} note={action.note} />
      {rows && map ? (
        <div className="mt-3 flex flex-col gap-3">
          <Columns rows={rows} map={map} setMap={setMap} askWay={!!found?.askWay} askRest={!!found?.askRest} />
          {!mappingReady(map) ? <p>Choose the date and the amount columns.</p> : null}
          {found ? <PreviewResult found={found} /> : null}
          <Button
            variant="primary" className="self-start"
            disabled={!canWrite || action.busy || !found || found.lines.length === 0 || found.problems.length > 0}
            onClick={() =>
              void action.run(async () => {
                const r = await importStatement(deps, bankId, found!.lines.map(({ line: _line, ...l }) => l));
                setRows(null);
                setMap(null);
                onDone();
                return `${r.added} lines added.${r.already ? ` ${r.already} were already there.` : ''}${r.beforeStart ? ` ${r.beforeStart} are from before the books started and were left out.` : ''}`;
              })
            }
          >
            Upload {found?.lines.length ?? 0} lines
          </Button>
        </div>
      ) : null}
    </Panel>
  );
}

/** Which column of the file is what. */
function Columns({ rows, map, setMap, askWay, askRest }: {
  rows: string[][]; map: Mapping; setMap(m: Mapping): void; askWay: boolean; askRest: boolean;
}) {
  const head = rows[map.headerRow] ?? [];
  const column = (label: string, key: 'date' | 'description' | 'description2' | 'amount' | 'out' | 'in' | 'balance' | 'drcr') => (
    <Field label={label}>
      <select
        className={inputClass}
        value={map[key] ?? ''}
        onChange={(e) => setMap({ ...map, [key]: e.target.value === '' ? null : Number(e.target.value) })}
      >
        <option value="">None</option>
        {head.map((h, i) => (
          <option key={i} value={i}>{h.trim().slice(0, 40) || `Column ${i + 1}`}</option>
        ))}
      </select>
    </Field>
  );
  return (
    <>
      <p className="text-sm">Check that each column is right.</p>
      <div className="flex flex-wrap gap-3">
        <Field label="Line with the column names">
          <input
            type="number" min={1} max={Math.min(30, rows.length)} className={inputClass} value={map.headerRow + 1}
            onChange={(e) => setMap({ ...map, headerRow: Math.max(0, Math.min(29, Number(e.target.value) - 1 || 0)) })}
          />
        </Field>
        {column('Date', 'date')}
        <Field label="How dates are written">
          <select className={inputClass} value={map.dateFormat} onChange={(e) => setMap({ ...map, dateFormat: e.target.value as DateFormat })}>
            {DATE_FORMATS.map((f) => (
              <option key={f.id} value={f.id}>{f.label}</option>
            ))}
          </select>
        </Field>
        {column('Description', 'description')}
        {column('Second description', 'description2')}
        <Field label="Amounts are in">
          <select className={inputClass} value={map.mode} onChange={(e) => setMap({ ...map, mode: e.target.value as Mapping['mode'] })}>
            <option value="split">Two columns: out and in</option>
            <option value="signed">One column, with + or -</option>
          </select>
        </Field>
        {map.mode === 'split' ? (
          <>
            {column('Money out', 'out')}
            {column('Money in', 'in')}
          </>
        ) : (
          <>
            {column('Amount', 'amount')}
            {column('DR/CR or D/K column, if there is one', 'drcr')}
            {askWay ? (
              <Field label={askRest ? 'Amounts without + or - are all' : 'No column says which way: every amount is'}>
                <select className={inputClass} value={map.allWay ?? ''} onChange={(e) => setMap({ ...map, allWay: (e.target.value || null) as Mapping['allWay'] })}>
                  <option value="">Choose...</option>
                  <option value="in">Money in</option>
                  <option value="out">Money out</option>
                </select>
              </Field>
            ) : null}
          </>
        )}
        {column('Balance', 'balance')}
      </div>
    </>
  );
}

/** What could not be read, and the first lines that would be uploaded. */
function PreviewResult({ found }: { found: Preview }) {
  return (
    <>
      {found.problems.length > 0 ? (
        <div role="alert" className="text-sm">
          <p className="font-semibold">{found.problems.length} lines cannot be read, so nothing is uploaded yet.</p>
          <ul>
            {found.problems.slice(0, 5).map((p) => (
              <li key={p.line}>{p.line ? `Line ${p.line}: ` : ''}{p.why}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {found.lines.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full text-sm" aria-label="Preview">
            <thead>
              <tr className="text-left text-ink-3">
                <th>Date</th><th>Description</th><th className="text-right">Money in</th><th className="text-right">Money out</th>
              </tr>
            </thead>
            <tbody>
              {found.lines.slice(0, 8).map((l) => (
                <tr key={l.line} className="border-t border-line">
                  <td className="py-1">{formatDateDMY(l.date)}</td>
                  <td>{l.description}</td>
                  <td className="text-right">{l.amount_sen > 0 ? money(l.amount_sen) : ''}</td>
                  <td className="text-right">{l.amount_sen < 0 ? money(-l.amount_sen) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-1 text-sm text-ink-2">
            {found.lines.length} lines to upload{found.skipped ? `, ${found.skipped} rows without money left out` : ''}. The first few are shown.
          </p>
        </div>
      ) : null}
    </>
  );
}
