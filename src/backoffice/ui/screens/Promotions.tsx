import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CampaignStatus, DiscountType } from '../../../domain/types';
import { DISCOUNT_TYPES } from '../../../domain/types';
import { campaignStatus } from '../../../domain/promotions/schedule';
import { formatMytDateTime } from '../../format';
import { fromCampaign, periodText, TYPE_LABEL, valueText } from '../../promotions/campaignForm';
import { listDevices, type DeviceRow } from '../../services/devices';
import {
  deleteCampaign,
  duplicateCampaign,
  listCampaigns,
  setCampaignActive,
  type CampaignWithConditions,
} from '../../services/promotions';
import { useBoDeps } from '../BoDepsContext';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { inputClass } from '../components/Field';
import { PromptDialog } from '../components/PromptDialog';
import { CampaignWizard } from '../promotions/CampaignWizard';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { reasonOf } from '../errors';
import { reloadingAction } from '../reloadingAction';

const STATUS: Record<CampaignStatus, { text: string; tone: 'neutral' | 'live' | 'success' | 'danger' }> = {
  draft: { text: 'Draft', tone: 'neutral' },
  scheduled: { text: 'Scheduled', tone: 'live' },
  active: { text: 'Active', tone: 'success' },
  expired: { text: 'Expired', tone: 'neutral' },
  disabled: { text: 'Disabled', tone: 'danger' },
};

const selectClass = `${inputClass} min-h-12`;

function TypeCell({ types }: { types: DiscountType[] }) {
  if (types.length === 0) return <span className="text-ink-3">None</span>;
  const shown = types.slice(0, 2).map((t) => TYPE_LABEL[t]);
  return (
    <span>
      {shown.join(', ')}
      {types.length > 2 ? <span className="ml-1 text-ink-3">+{types.length - 2}</span> : null}
    </span>
  );
}

/** Tablets and when each last synced, with how to fetch changes now. */
function SyncPopover({ onClose }: { onClose(): void }) {
  const deps = useBoDeps();
  const [devices, setDevices] = useState<DeviceRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    listDevices(deps).then(
      (d) => live && setDevices(d.filter((x) => x.revokedAt === null)),
      () => live && setFailed(true),
    );
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      live = false;
      document.removeEventListener('keydown', onKey);
    };
  }, [deps, onClose]);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="dialog"
      aria-label="Tablet sync status"
      className="absolute right-0 top-14 z-30 w-80 rounded-2xl border border-line bg-raised p-4 shadow-xl focus:outline-none"
    >
      <h2 className="text-base font-bold tracking-tight">Tablets</h2>
      {failed ? (
        <p role="alert" className={`mt-2 text-sm ${errorBoxClass}`}>
          Could not load the tablets.
        </p>
      ) : devices === null ? (
        <p className="mt-2 text-sm text-ink-3">Loading...</p>
      ) : devices.length === 0 ? (
        <p className="mt-2 text-sm text-ink-2">No tablets yet.</p>
      ) : (
        <ul className="mt-2 flex flex-col gap-1.5">
          {devices.map((d) => (
            <li key={d.userId} className="flex justify-between gap-3 text-sm">
              <span className="font-medium">{d.deviceId}</span>
              <span className="text-ink-2">{d.reportedAt ? formatMytDateTime(d.reportedAt) : 'Never synced'}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-3 text-sm text-ink-2">Tap Sync on the tablet to fetch changes now.</p>
      <Button onClick={onClose} className="mt-3 text-sm">
        Close
      </Button>
    </div>
  );
}

type View = { kind: 'list' } | { kind: 'wizard'; existing: CampaignWithConditions | null; focusAnalytics?: boolean };

/** Promotion: the campaign list and, over it, the create and edit wizard. */
export function Promotions() {
  const deps = useBoDeps();
  const [rows, setRows] = useState<CampaignWithConditions[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [view, setView] = useState<View>({ kind: 'list' });
  const [deleting, setDeleting] = useState<CampaignWithConditions | null>(null);
  const [copying, setCopying] = useState<CampaignWithConditions | null>(null);
  const [syncOpen, setSyncOpen] = useState(false);
  const [typeFilter, setTypeFilter] = useState<'all' | DiscountType>('all');
  const [search, setSearch] = useState('');

  const reload = useCallback(async () => setRows(await listCampaigns(deps)), [deps]);
  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
  }, [reload]);

  /** Runs one change, reloads, and shows a failure at the top instead of throwing. */
  const run = reloadingAction({ reload, setError, explain: reasonOf });

  const now = deps.now();
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (rows ?? []).filter(
      ({ campaign, conditions }) =>
        (q === '' || campaign.name.toLowerCase().includes(q)) &&
        (typeFilter === 'all' || conditions.some((c) => c.discountType === typeFilter)),
    );
  }, [rows, typeFilter, search]);

  if (view.kind === 'wizard') {
    return (
      <CampaignWizard
        existing={view.existing}
        focusAnalytics={view.focusAnalytics}
        onClose={(message) => {
          setView({ kind: 'list' });
          setNotice(message ?? null);
          void run(async () => undefined);
        }}
      />
    );
  }

  const openEdit = (r: CampaignWithConditions, focusAnalytics = false): void => {
    setNotice(null);
    setView({ kind: 'wizard', existing: r, focusAnalytics });
  };

  return (
    <section className="flex max-w-6xl flex-col gap-4">
      <div className="relative flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[26px] font-[750] tracking-tight">Promotion</h1>
        <div className="flex items-center gap-2">
          <Button
            aria-expanded={syncOpen}
            onClick={() => {
              setSyncOpen(!syncOpen);
              void run(async () => undefined);
            }}
          >
            Force Sync
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              setNotice(null);
              setView({ kind: 'wizard', existing: null });
            }}
          >
            + Create Campaign
          </Button>
        </div>
        {syncOpen ? <SyncPopover onClose={() => setSyncOpen(false)} /> : null}
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm font-medium text-ink-2">
          Type
          <select className={selectClass} value={typeFilter} onChange={(e) => setTypeFilter(e.target.value as 'all' | DiscountType)}>
            <option value="all">All types</option>
            {DISCOUNT_TYPES.map((t) => (
              <option key={t} value={t}>
                {TYPE_LABEL[t]}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-ink-2">
          Search
          <input type="search" className={`${selectClass} w-64`} placeholder="Promotion name" value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
      </div>

      {notice ? (
        <p role="status" className="rounded-xl bg-success/10 px-3 py-2 text-success ring-1 ring-success/40">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className={errorBoxClass}>
          {error}
        </p>
      ) : null}

      {rows === null ? (
        <p className="text-ink-2">Loading...</p>
      ) : rows.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-line p-10 text-center">
          <p className="text-lg font-semibold">No campaigns yet.</p>
          <p className="mt-1 text-ink-2">Create a campaign to offer discounts at the till.</p>
        </div>
      ) : shown.length === 0 ? (
        <p className="text-ink-2">No campaigns match.</p>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-line">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-line text-xs uppercase tracking-wide text-ink-3">
              <tr>
                <th className="px-4 py-3 font-medium">Promotion Title</th>
                <th className="px-3 py-3 font-medium">Status</th>
                <th className="px-3 py-3 font-medium">Type</th>
                <th className="px-3 py-3 font-medium">Summary</th>
                <th className="px-3 py-3 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-soft">
              {shown.map((r) => {
                const { campaign, conditions } = r;
                const status = STATUS[campaignStatus(campaign, now)];
                const types = [...new Set(conditions.map((c) => c.discountType))];
                const first = conditions[0];
                return (
                  <tr
                    key={campaign.id}
                    data-campaign={campaign.id}
                    className="cursor-pointer hover:bg-surface"
                    onClick={(e) => {
                      if (!(e.target as HTMLElement).closest('[data-actions], button')) openEdit(r);
                    }}
                  >
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-3">
                        <div className="min-w-0">
                          <button type="button" className="text-left font-medium hover:underline" aria-label={`Edit ${campaign.name}`} onClick={() => openEdit(r)}>
                            {campaign.name}
                          </button>
                          {campaign.description ? <p className="max-w-xs truncate text-ink-3">{campaign.description}</p> : null}
                        </div>
                      </div>
                    </td>
                    <td className="px-3 py-3">
                      <Badge tone={status.tone}>{status.text}</Badge>
                    </td>
                    <td className="px-3 py-3">
                      <TypeCell types={types} />
                    </td>
                    <td className="px-3 py-3 text-ink-2">
                      <div>{periodText(fromCampaign(campaign))}</div>
                      {first ? <div className="text-ink-3">{valueText(first)}</div> : null}
                    </td>
                    <td className="px-3 py-3" data-actions>
                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={campaign.active && !campaign.isDraft}
                          aria-label={`${campaign.name} on or off`}
                          disabled={campaign.isDraft}
                          title={campaign.isDraft ? 'Finish and save the campaign to switch it on' : undefined}
                          onClick={() => void run(() => setCampaignActive(deps, campaign.id, !campaign.active))}
                          className={`relative h-8 w-14 shrink-0 rounded-full transition-colors disabled:opacity-40 ${campaign.active && !campaign.isDraft ? 'bg-live' : 'bg-raised ring-1 ring-line'}`}
                        >
                          <span aria-hidden="true" className={`absolute top-1 size-6 rounded-full bg-ink transition-all ${campaign.active && !campaign.isDraft ? 'left-7' : 'left-1'}`} />
                          <span className="sr-only">{campaign.active && !campaign.isDraft ? 'On' : 'Off'}</span>
                        </button>
                        <Button aria-label={`Analytics for ${campaign.name}`} onClick={() => openEdit(r, true)} className="text-sm">
                          Analytics
                        </Button>
                        <Button aria-label={`Duplicate ${campaign.name}`} onClick={() => setCopying(r)} className="text-sm">
                          Duplicate
                        </Button>
                        <Button variant="danger" aria-label={`Delete ${campaign.name}`} onClick={() => setDeleting(r)} className="text-sm">
                          Delete
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {copying ? (
        <PromptDialog
          title="Duplicate campaign"
          label="Name of the copy"
          initial={`Copy of ${copying.campaign.name}`}
          confirmLabel="Duplicate"
          onCancel={() => setCopying(null)}
          onSubmit={async (name) => {
            const source = copying;
            setCopying(null);
            setError(null);
            try {
              const copy = await duplicateCampaign(deps, source.campaign.id, name);
              await reload();
              openEdit(copy);
            } catch (e) {
              setError(reasonOf(e));
            }
          }}
        />
      ) : null}
      {deleting ? (
        <ConfirmDialog
          title={`Delete ${deleting.campaign.name}?`}
          body={`Delete "${deleting.campaign.name}" and its ${deleting.conditions.length} discount condition${deleting.conditions.length === 1 ? '' : 's'}? Tablets drop it on their next sync. This cannot be undone.`}
          onConfirm={async () => {
            const id = deleting.campaign.id;
            const name = deleting.campaign.name;
            setDeleting(null);
            if (await run(() => deleteCampaign(deps, id))) setNotice(`Deleted ${name}.`);
          }}
          onCancel={() => setDeleting(null)}
        />
      ) : null}
    </section>
  );
}
