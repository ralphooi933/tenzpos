import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, within } from '@testing-library/react';
import { Devices } from '../../src/backoffice/ui/screens/Devices';
import type { BoDeps } from '../../src/backoffice/deps';
import { latestAppRelease, listDevices, type DeviceRow } from '../../src/backoffice/services/devices';
import { renderBo } from './helpers';

vi.mock('../../src/shared/appVersion', async (orig) => ({
  ...(await orig<typeof import('../../src/shared/appVersion')>()),
  APP_VERSION: '0.6.0',
}));
vi.mock('../../src/backoffice/services/devices', async (orig) => ({
  ...(await orig<typeof import('../../src/backoffice/services/devices')>()),
  listDevices: vi.fn(),
  latestAppRelease: vi.fn(),
}));

afterEach(cleanup);
beforeEach(() => vi.mocked(latestAppRelease).mockResolvedValue(null));

const row = (deviceId: string, appVersion: string | null): DeviceRow => ({
  userId: `u-${deviceId}`,
  deviceId,
  email: `${deviceId}@x.test`,
  revokedAt: null,
  reportedAt: '2026-11-25T01:30:00Z',
  pendingActions: 0,
  problems: 0,
  appVersion,
});

async function show(rows: DeviceRow[]) {
  vi.mocked(listDevices).mockResolvedValue(rows);
  renderBo(<Devices />, {} as BoDeps);
  await screen.findByText(rows[0]!.deviceId);
}
const li = (id: string) => screen.getByText(id).closest('li')!;

describe('Devices version flag', () => {
  it('shows "Update needed (current X)" for an older tablet, nothing when equal or newer', async () => {
    await show([row('OLD', '0.5.9'), row('SAME', '0.6.0'), row('NEW', '0.7.0')]);
    expect(within(li('OLD')).getByText('Update needed (current 0.6.0)')).toBeInTheDocument();
    expect(within(li('SAME')).queryByText(/Update needed/)).not.toBeInTheDocument();
    expect(within(li('NEW')).queryByText(/Update needed/)).not.toBeInTheDocument();
  });

  it('a tablet with no reported version shows "Version not reported"', async () => {
    await show([row('T1', null)]);
    expect(within(li('T1')).getByText('Version not reported')).toBeInTheDocument();
    expect(within(li('T1')).queryByText(/Update needed/)).not.toBeInTheDocument();
  });

  it('with a published release shows the latest and marks only older tablets Behind', async () => {
    vi.mocked(latestAppRelease).mockResolvedValue('1.0.3');
    await show([row('OLD', '1.0.2'), row('CUR', '1.0.3')]);
    expect(await screen.findByText('Latest published: 1.0.3')).toBeInTheDocument();
    expect(within(li('OLD')).getByText('Behind')).toBeInTheDocument();
    expect(within(li('CUR')).queryByText('Behind')).not.toBeInTheDocument();
    expect(within(li('OLD')).queryByText(/Update needed/)).not.toBeInTheDocument();
  });
});
