import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QrOrdering } from '../../../src/backoffice/ui/screens/QrOrdering';
import { NAV, ROUTES } from '../../../src/backoffice/ui/routes';
import { orderUrl } from '../../../src/backoffice/services/qr';
import type { BoDeps } from '../../../src/backoffice/deps';
import { qrMatrix } from '../../../src/domain/qr';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('QR ordering in the back office', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
    await db.query(`update settings set order_types = '{takeaway,dine_in}'`);
    const area = await deps.gw.rpc<{ id: string }>('bo_save_floor_area', {
      p: { outlet_id: (await db.query<{ id: string }>('select id from outlets where is_default')).rows[0]!.id, name: 'Inside' },
    });
    await deps.gw.rpc('bo_save_table', { p: { area_id: area.id, name: '5', seats: 4, pos_x: 0, pos_y: 0 } });
  });

  it('has a settings route and a menu entry', () => {
    expect(ROUTES.find((r) => r.path === '/settings/qr')).toMatchObject({ label: 'QR ordering', writes: true, permission: 'settings' });
    expect(JSON.stringify(NAV)).toContain('/settings/qr');
  });

  it('keeps a table code short enough for a QR code', () => {
    expect(qrMatrix(orderUrl('https://a-rather-long-shop-domain-name.example.com.my', 'f'.repeat(32)))).not.toBeNull();
  });

  it('switches ordering on, prints a sheet, replaces and switches off a code', async () => {
    const user = userEvent.setup();
    renderBo(<QrOrdering />, deps);
    const on = await screen.findByRole('checkbox', { name: 'QR ordering is on' });
    expect(on).not.toBeChecked();
    await user.click(on);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Saved.');
    const token = async () => (await db.query<{ token: string }>('select token from qr_tables')).rows[0]!.token;
    const first = await token();

    await user.click(screen.getByRole('button', { name: 'Print all codes' }));
    const sheet = screen.getByRole('region', { name: 'QR sheet' });
    expect(sheet).toHaveTextContent('Table 5');
    expect(within(sheet).getByRole('img', { name: 'QR code for table 5' })).toBeInTheDocument();

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await user.click(screen.getByRole('button', { name: 'Replace code of table 5' }));
    await waitFor(async () => expect(await token()).not.toBe(first));
    await user.click(await screen.findByRole('button', { name: 'Switch off ordering at table 5' }));
    expect(await screen.findByText('Switched off')).toBeInTheDocument();
    const audit = (await db.query<{ action: string }>(`select action from audit_log where action like 'qr.%' order by 1`)).rows;
    expect(audit.map((a) => a.action)).toEqual(['qr.settings', 'qr.table_disable', 'qr.table_replace']);
  });
});
