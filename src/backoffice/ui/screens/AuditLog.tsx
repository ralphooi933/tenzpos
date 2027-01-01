import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AUDIT_ACTION_GROUPS,
  AUDIT_PAGE,
  auditCsv,
  exportAudit,
  listAudit,
  malaysiaTime,
  setAuditRetention,
  type AuditFilter,
  type AuditPage,
} from '../../services/audit';
import { useBoDeps } from '../BoDepsContext';
import { useShop } from '../ShopContext';
import { downloadBlob, type Download } from '../download';
import { Field, inputClass } from '../components/Field';
import { Button, errorBoxClass } from '../../../ui';
import { reasonOf } from '../errors';

/** Malaysia midnight of a yyyy-mm-dd date, as an ISO instant. */
const dayStart = (d: string): string => new Date(`${d}T00:00:00+08:00`).toISOString();
const nextDay = (d: string): string => new Date(new Date(`${d}T00:00:00+08:00`).getTime() + 86_400_000).toISOString();

const short = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 140 ? `${s.slice(0, 140)}...` : s;
};

/** Who did what, and when: price changes, refunds, voids, cash, stock, settings, roles and more. Nobody can edit or delete it. */
export function AuditLog({ download = downloadBlob }: { download?: Download } = {}) {
  const deps = useBoDeps();
  const { whoami, shopId } = useShop();
  const isOwner = whoami?.shops.find((s) => s.id === shopId)?.role === 'owner';
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [actor, setActor] = useState('');
  const [action, setAction] = useState('');
  const [applied, setApplied] = useState<AuditFilter>({});
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<AuditPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [days, setDays] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [exportNote, setExportNote] = useState<string | null>(null);

  const load = useCallback(
    async (f: AuditFilter, off: number) => {
      setError(null);
      try {
        const p = await listAudit(deps, f, off);
        setPage(p);
        setDays((d) => (d === '' ? String(p.retentionDays) : d));
      } catch (e) {
        setError(reasonOf(e));
      }
    },
    [deps],
  );

  useEffect(() => {
    void load(applied, offset);
  }, [load, applied, offset]);

  function search(e: FormEvent) {
    e.preventDefault();
    setOffset(0);
    setApplied({ from: from ? dayStart(from) : null, to: to ? nextDay(to) : null, actor, action });
  }

  async function exportCsv() {
    setError(null);
    try {
      const { rows, truncated, total } = await exportAudit(deps, applied);
      download('audit-log.csv', new Blob([auditCsv(rows)], { type: 'text/csv;charset=utf-8' }));
      setExportNote(truncated ? `Only the newest ${rows.length} of ${total} entries were exported. Narrow the dates and export again.` : null);
    } catch (e) {
      setError(reasonOf(e));
    }
  }

  async function saveRetention() {
    setError(null);
    setNote(null);
    try {
      await setAuditRetention(deps, Number(days));
      setNote('Saved');
      await load(applied, offset);
    } catch (e) {
      setError(reasonOf(e));
    }
  }

  const total = page?.total ?? 0;
  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Activity log</h1>
      <p className="mt-1 max-w-2xl text-ink-2">
        A record of changes and sensitive actions. Entries cannot be edited or deleted; old ones are removed only after the keep period.
      </p>
      <form
        aria-label="Audit filters"
        onSubmit={search}
        className="mt-3 grid max-w-4xl grid-cols-5 items-end gap-3 rounded-2xl border border-line bg-surface p-4"
      >
        <Field label="From">
          <input className={inputClass} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="To">
          <input className={inputClass} type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
        <Field label="Who">
          <input className={inputClass} value={actor} onChange={(e) => setActor(e.target.value)} />
        </Field>
        <Field label="Action">
          <select className={inputClass} value={action} onChange={(e) => setAction(e.target.value)}>
            {AUDIT_ACTION_GROUPS.map((g) => (
              <option key={g.value} value={g.value}>
                {g.label}
              </option>
            ))}
          </select>
        </Field>
        <div className="flex gap-2">
          <Button variant="primary" type="submit" className="text-sm">
            Search
          </Button>
          <Button onClick={() => void exportCsv()} className="text-sm">
            Export CSV
          </Button>
        </div>
      </form>
      {error ? (
        <p role="alert" className={`mt-2 ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
      {page ? (
        <>
          <p className="mt-3 text-sm text-ink-2" role="status">
            {total === 0 ? 'No entries' : `${offset + 1}-${Math.min(offset + AUDIT_PAGE, total)} of ${total} entries`}
          </p>
          <ul aria-label="Audit entries" className="mt-2 flex max-w-4xl flex-col gap-2">
            {page.rows.map((r) => (
              <li key={r.id} className="rounded-2xl border border-line bg-surface p-3 text-sm">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="font-medium">{r.action}</span>
                  <span className="text-ink-2">{malaysiaTime(r.at)}</span>
                </div>
                <p className="text-ink-2">
                  {r.imported ? 'Imported from a tablet · ' : ''}
                  {r.actor}
                  {r.actorClaimed ? ' (named by the tablet)' : ''}
                  {r.approvedBy ? ` · approved by ${r.approvedBy}${r.approverVerified ? '' : ' (not verified)'}` : ''}
                  {r.claimedApprover && !r.approvedBy ? ` · approval by ${r.claimedApprover} could not be verified` : ''}
                  {r.entity ? ` · ${r.entity}${r.entityId ? ` ${r.entityId}` : ''}` : ''}
                </p>
                {r.before !== null || r.after !== null ? (
                  <p className="mt-1 break-words font-mono text-xs text-ink-2">
                    {r.before !== null ? `before ${short(r.before)}` : ''}
                    {r.before !== null && r.after !== null ? '  ' : ''}
                    {r.after !== null ? `after ${short(r.after)}` : ''}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
          <div className="mt-3 flex gap-2">
            <Button className="text-sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - AUDIT_PAGE))}>
              Newer
            </Button>
            <Button className="text-sm" disabled={offset + AUDIT_PAGE >= total} onClick={() => setOffset(offset + AUDIT_PAGE)}>
              Older
            </Button>
          </div>
          {isOwner ? (
            <div className="mt-6 flex max-w-md items-end gap-3">
              <Field label="Keep the log for (days)">
                <input className={inputClass} inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value.replace(/[^0-9]/g, ''))} />
              </Field>
              <Button className="text-sm" onClick={() => void saveRetention()}>
                Save
              </Button>
              {note ? <span role="status" className="pb-3 text-sm text-live">{note}</span> : null}
            </div>
          ) : null}
          {exportNote ? (
            <p role="status" className="mt-3 text-sm text-warn">
              {exportNote}
            </p>
          ) : null}
        </>
      ) : error ? null : (
        <p className="mt-2 text-ink-2">Loading...</p>
      )}
    </section>
  );
}
