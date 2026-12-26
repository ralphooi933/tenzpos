import { ValidationError } from '../../counter/services/errors';
import { GatewayError } from '../data/gateway';
import type { BoDeps } from '../deps';

export interface DeviceRow {
  userId: string;
  email: string | null;
  deviceId: string;
  /** 'kitchen' for a kitchen display; a counter tablet otherwise. */
  role?: 'device' | 'kitchen';
  revokedAt: string | null;
  reportedAt: string | null;
  pendingActions: number | null;
  problems: number | null;
  appVersion: string | null;
  /** The outlet the tablet is assigned to now. */
  outletId?: string;
  outletName?: string;
  /** The server knows a shift is open on this tablet (it cannot be moved while so). */
  hasOpenShift?: boolean;
}

const DEVICE_ID = /^[A-Z0-9]{1,8}$/;

const REASONS: Record<string, string> = {
  'unknown login': 'No login with that email. Create it in Studio first (Authentication, Users).',
  'reserved device id': 'That device id is reserved. Pick another.',
  'device id in use': 'That device id is already in use by another tablet.',
  'not a device user': 'That login is not a tablet login.',
  'unknown device': 'Unknown device.',
  'not your shop': 'That is not the shop you are in. Reload the page and try again.',
  'too many pairing codes': 'Too many pairing codes in the last hour. Wait a while and try again.',
  'no permission (settings)': 'Your role may not add tablets.',
  'the subscription has lapsed': 'The subscription has lapsed. Renew it on the Billing page to add a tablet.',
  'sign in required': 'Sign in again.',
  'that login is a kitchen display': 'That login is a kitchen display. Create a new login for a counter tablet.',
  'that login is a counter tablet': 'That login is a counter tablet. Create a new login for a kitchen display.',
  'device login belongs to another shop': 'That tablet login already belongs to another shop. Create a new login for this shop.',
};

/** A server rejection becomes a ValidationError with a sentence the owner can act on. */
async function readable<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
}

export async function listDevices(deps: BoDeps): Promise<DeviceRow[]> {
  const rows = await deps.gw.rpc<DeviceRow[] | null>('bo_list_devices');
  return (rows ?? []).map((r) => ({
    userId: r.userId,
    email: r.email ?? null,
    deviceId: r.deviceId,
    ...(r.role === 'kitchen' ? { role: 'kitchen' as const } : {}),
    revokedAt: r.revokedAt ?? null,
    reportedAt: r.reportedAt ?? null,
    pendingActions: r.pendingActions ?? null,
    problems: r.problems ?? null,
    appVersion: r.appVersion ?? null,
    ...(typeof r.outletId === 'string' ? { outletId: r.outletId, outletName: r.outletName ?? '', hasOpenShift: r.hasOpenShift === true } : {}),
  }));
}

export interface PairingCode {
  code: string;
  expiresAt: string;
}

function deviceIdOf(raw: string): string {
  const id = raw.trim().toUpperCase();
  if (!DEVICE_ID.test(id)) throw new ValidationError('Device id: 1 to 8 letters or digits');
  if (id === 'BO') throw new ValidationError(REASONS['reserved device id']!);
  return id;
}

/** Has the server make this tablet's login, and answers the one-time code that hands it over. */
export async function addTablet(deps: BoDeps, shopId: string | null, deviceId: string, kind: 'device' | 'kitchen' = 'device'): Promise<PairingCode> {
  if (!shopId) throw new ValidationError('The shop is not loaded yet. Try again.');
  const body = { action: 'create', shop_id: shopId, device_id: deviceIdOf(deviceId), kind };
  try {
    return await deps.gw.invoke<PairingCode>('device-pair', body);
  } catch (e) {
    if (e instanceof GatewayError) throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
}

/** Gives the login with this email the device role and id (the login itself is made in Studio). */
export async function provisionDevice(
  deps: BoDeps,
  email: string,
  deviceId: string,
  kind: 'device' | 'kitchen' = 'device',
): Promise<void> {
  const e = email.trim();
  if (e === '') throw new ValidationError('Enter the tablet login email');
  const id = deviceIdOf(deviceId);
  const fn = kind === 'kitchen' ? 'bo_provision_kitchen' : 'bo_provision_device';
  await readable(() => deps.gw.rpc(fn, { p_email: e, p_device_id: id }));
}

export async function revokeDevice(deps: BoDeps, deviceId: string): Promise<void> {
  await readable(() => deps.gw.rpc('revoke_device', { p_device_id: deviceId }));
}

/** The newest published tablet app version, or null when nothing is published. */
export async function latestAppRelease(deps: BoDeps): Promise<string | null> {
  const r = await deps.gw.rpc<{ version?: string } | null>('latest_app_release', {});
  return typeof r?.version === 'string' ? r.version : null;
}
