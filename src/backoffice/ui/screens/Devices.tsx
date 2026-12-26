import { useCallback, useEffect, useState } from 'react';
import { APP_VERSION, compareVersions } from '../../../shared/appVersion';
import { formatMytDateTime } from '../../format';
import { latestAppRelease, listDevices, provisionDevice, revokeDevice, type DeviceRow } from '../../services/devices';
import { useBoDeps } from '../BoDepsContext';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { moveDevice } from '../../services/outlets';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { reasonOf } from '../errors';
import type { OutletSet } from '../../services/outlets';
import { AddTablet, ProvisionForm } from './DeviceForms';

/** Moves a tablet to another outlet (only a shop with more than one outlet shows this). */
function MoveDevice({ device, outlets, onMoved }: { device: DeviceRow; outlets: OutletSet | null; onMoved(): Promise<void> }) {
  const deps = useBoDeps();
  const [to, setTo] = useState<string | null>(device.outletId ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!outlets?.multi) return null;
  const changed = to !== null && to !== device.outletId;
  return (
    <div className="mt-2">
      <p className="text-sm text-ink-2">{`Outlet: ${device.outletName ?? outlets.nameOf(device.outletId)}`}</p>
      {device.revokedAt === null ? (
        <div className="mt-1 flex items-center gap-2">
          <OutletPicker outlets={outlets} value={to} allLabel={null} label={`Outlet for ${device.deviceId}`} onChange={setTo} />
          <Button
            aria-label={`Move ${device.deviceId}`}
            disabled={busy || !changed || device.hasOpenShift === true}
            onClick={() => {
              if (to === null) return;
              setBusy(true);
              setError(null);
              moveDevice(deps, device.deviceId, to)
                .then(onMoved)
                .catch((e: unknown) => setError(reasonOf(e)))
                .finally(() => setBusy(false));
            }}
            className="text-sm"
          >
            Move
          </Button>
        </div>
      ) : null}
      {device.hasOpenShift ? <p className="text-xs text-warn">A shift is open on this tablet: close it before moving the tablet.</p> : null}
      {error ? (
        <p role="alert" className={`mt-1 text-sm ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** What the tablet last told the server, and whether its app is behind. */
function DeviceStatus({ device: d, latest }: { device: DeviceRow; latest: string | null }) {
  return (
    <>
      {d.role === 'kitchen' ? (
        <p className="mt-1">
          <Badge tone="live">Kitchen display</Badge>
        </p>
      ) : d.reportedAt === null ? (
        <p className="text-sm text-ink-2">Never reported</p>
      ) : (
        <>
          <p className="text-sm text-ink-2">{`Last synced ${formatMytDateTime(d.reportedAt)}`}</p>
          <p className="text-sm tabular-nums text-ink-2">{`${d.pendingActions ?? 0} waiting`}</p>
          {(d.problems ?? 0) > 0 ? (
            <p className="mt-1">
              <Badge tone="danger">{`${d.problems} ${d.problems === 1 ? 'problem' : 'problems'}`}</Badge>
            </p>
          ) : null}
        </>
      )}
      {d.appVersion ? (
        <>
          <p className="text-sm text-ink-2">{`Version ${d.appVersion}`}</p>
          {latest ? (
            compareVersions(d.appVersion, latest) < 0 ? (
              <p className="mt-1">
                <Badge tone="warn">Behind</Badge>
              </p>
            ) : null
          ) : compareVersions(d.appVersion, APP_VERSION) < 0 ? (
            <p className="mt-1">
              <Badge tone="warn">{`Update needed (current ${APP_VERSION})`}</Badge>
            </p>
          ) : null}
        </>
      ) : d.reportedAt !== null ? (
        <p className="text-sm text-ink-2">Version not reported</p>
      ) : null}
    </>
  );
}

export function Devices() {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const [devices, setDevices] = useState<DeviceRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<DeviceRow | null>(null);
  const [latest, setLatest] = useState<string | null>(null);
  // A kitchen display is offered only to a shop that has kitchen stations.
  const [kitchen, setKitchen] = useState(false);

  const reload = useCallback(async () => setDevices(await listDevices(deps)), [deps]);

  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
  }, [reload]);

  useEffect(() => {
    // Only a hint: when it cannot be read, tablets are compared with this back-office build instead.
    latestAppRelease(deps).then(setLatest, () => setLatest(null));
  }, [deps]);

  useEffect(() => {
    Promise.resolve()
      .then(() => deps.gw.select('kitchen_stations', { limit: 1 }))
      .then((r) => setKitchen(r.length > 0), () => setKitchen(false));
  }, [deps]);

  if (!devices) {
    return (
      <section>
        <h1 className="text-[26px] font-[750] tracking-tight">Devices</h1>
        {error ? (
          <p role="alert" className={`mt-2 ${errorBoxClass}`}>
            {error}
          </p>
        ) : (
          <p className="mt-2 text-ink-2">Loading...</p>
        )}
      </section>
    );
  }

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Devices</h1>
      <AddTablet kitchen={kitchen} onAdded={reload} />
      <h2 className="mt-4 text-sm font-semibold text-ink-2">Or use a login you made yourself</h2>
      <ProvisionForm
        kitchen={kitchen}
        onProvision={async (email, id, kind) => {
          await provisionDevice(deps, email, id, kind);
          await reload();
        }}
      />
      {latest ? <p className="mt-4 text-sm text-ink-2">{`Latest published: ${latest}`}</p> : null}
      <ul className={`${latest ? 'mt-2' : 'mt-4'} flex max-w-3xl flex-col gap-2`}>
        {devices.length === 0 ? <li className="text-ink-2">No tablets yet.</li> : null}
        {devices.map((d) => (
          <li key={d.userId} className="flex items-start justify-between gap-3 rounded-2xl border border-line bg-surface p-4">
            <div>
              <p className="font-mono font-bold">{d.deviceId}</p>
              <p className="text-sm text-ink-2">{d.email ?? 'Unknown login'}</p>
              <DeviceStatus device={d} latest={latest} />
              {d.revokedAt !== null ? (
                <p className="mt-1">
                  <Badge tone="danger">Revoked</Badge>
                </p>
              ) : null}
              <MoveDevice device={d} outlets={outlets} onMoved={reload} />
            </div>
            {d.revokedAt === null ? (
              <Button variant="danger" aria-label={`Revoke ${d.deviceId}`} onClick={() => setRevoking(d)} className="text-sm">
                Revoke
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {error ? (
        <p role="alert" className={`mt-2 ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
      {revoking ? (
        <ConfirmDialog
          title={`Revoke ${revoking.deviceId}?`}
          body="This tablet stops syncing straight away. Sales it has not sent stay on the tablet. You can provision it again later."
          onCancel={() => setRevoking(null)}
          onConfirm={async () => {
            const id = revoking.deviceId;
            setRevoking(null);
            try {
              await revokeDevice(deps, id);
              await reload();
            } catch (e) {
              setError(reasonOf(e));
            }
          }}
        />
      ) : null}
    </section>
  );
}
