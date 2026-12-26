import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Settings } from '../../../src/backoffice/ui/screens/Settings';
import type { BoDeps } from '../../../src/backoffice/deps';
import { GatewayError, type Gateway } from '../../../src/backoffice/data/gateway';
import { sharedServer } from '../../server/harness';
import { bootOwner, renderBo } from '../helpers';

afterEach(cleanup);

describe('Settings: report delivery', () => {
  let db: PGlite;
  let deps: BoDeps;
  let invoke: ReturnType<typeof vi.fn>;
  const server = sharedServer();

  beforeEach(async () => {
    db = server();
    const booted = await bootOwner(db);
    invoke = vi.fn(async (_name: string, body: { mode: string }) =>
      body.mode === 'resend' ? { outcome: { date: '2026-11-25', status: 'sent', version: 2 } } : { sentTo: 2 },
    );
    const gw: Gateway = { ...booted.deps.gw, invoke: invoke as Gateway['invoke'] };
    deps = { ...booted.deps, gw };
    await db.query(
      `insert into report_settings (id, emails, send_time) values ('report', array['owner@example.com','wife@example.com'], '21:30')`,
    );
    await db.query(`
      insert into report_runs (business_date, version, kind, status, attempts, error, finished_at) values
        ('2026-11-25', 1, 'scheduled', 'sent', 1, null, '2026-11-25T13:30:05Z'),
        ('2026-11-24', 1, 'scheduled', 'failed', 5, 'Resend 503', null)`);
  });

  const sendButton = () => screen.getByRole('button', { name: 'Send test report now' });
  const emailsField = () => screen.getByLabelText('Report emails');

  it('has a Report delivery section with the run history', async () => {
    renderBo(<Settings />, deps);
    expect(await screen.findByRole('heading', { name: 'Report delivery' })).toBeInTheDocument();
    const table = await screen.findByRole('table', { name: 'Report runs' });
    expect(within(table).getByText('25/11/2026')).toBeInTheDocument();
    expect(within(table).getByText('sent')).toBeInTheDocument();
    expect(within(table).getByText('Resend 503')).toBeInTheDocument();
    expect(within(table).getAllByRole('button', { name: 'Resend' })).toHaveLength(2);
  });

  it('disables the test button while the report form has unsaved changes, and enables it once saved', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    await screen.findByLabelText('Report emails');
    expect(sendButton()).toBeEnabled();
    await user.type(emailsField(), ', third@example.com');
    expect(sendButton()).toBeDisabled();
    expect(screen.getByText('Save the addresses first')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save report settings' }));
    await screen.findByText('Report settings saved');
    expect(sendButton()).toBeEnabled();
    expect(screen.queryByText('Save the addresses first')).not.toBeInTheDocument();
  });

  it('sends a test report and shows how many addresses it went to', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    await user.click(await screen.findByRole('button', { name: 'Send test report now' }));
    expect(await screen.findByText('Test report sent to 2 addresses')).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('daily-report', { mode: 'test', requestId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/) });
    expect(sendButton()).toBeEnabled();
  });

  it('shows the gateway error message and re-enables the button', async () => {
    invoke.mockRejectedValueOnce(new GatewayError('other', 'Resend is unavailable'));
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    await user.click(await screen.findByRole('button', { name: 'Send test report now' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Resend is unavailable');
    expect(sendButton()).toBeEnabled();
  });

  it('asks for a second click before a resend, and sends exactly one resend on the second', async () => {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    const table = await screen.findByRole('table', { name: 'Report runs' });
    const row = within(table).getByText('25/11/2026').closest('tr')!;
    await user.click(within(row).getByRole('button', { name: 'Resend' }));
    expect(within(row).getByRole('button', { name: 'Confirm resend' })).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalled();
    await user.click(within(row).getByRole('button', { name: 'Confirm resend' }));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('daily-report', { mode: 'resend', date: '2026-11-25' });
  });

  async function resendFirstRow() {
    const user = userEvent.setup();
    renderBo(<Settings />, deps);
    const table = await screen.findByRole('table', { name: 'Report runs' });
    const row = within(table).getByText('25/11/2026').closest('tr')!;
    await user.click(within(row).getByRole('button', { name: 'Resend' }));
    await user.click(within(row).getByRole('button', { name: 'Confirm resend' }));
  }

  it('says "sent again" only when the outcome is sent', async () => {
    await resendFirstRow();
    expect(await screen.findByText('Report for 25/11/2026 sent again')).toBeInTheDocument();
  });

  it.each([
    [{ status: 'skipped', reason: 'in progress' }, 'Already being sent'],
    [{ status: 'skipped', reason: 'version cap' }, 'Limit of updates reached for this day'],
    [{ status: 'failed', reason: 'Resend 503' }, 'Failed: Resend 503'],
  ])('shows %j as an error and never "sent again"', async (outcome, text) => {
    invoke.mockResolvedValueOnce({ outcome: { date: '2026-11-25', ...outcome } });
    await resendFirstRow();
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(screen.queryByText(/sent again/)).toBeNull();
  });

  it('does not set state after the screen is gone while the runs reload', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let release: (v: unknown) => void = () => undefined;
    const slow = new Promise((r) => (release = r));
    const select = vi.fn(async () => {
      await slow;
      return [];
    });
    deps = { ...deps, gw: { ...deps.gw, select: select as unknown as Gateway['select'] } };
    const { unmount } = renderBo(<Settings />, deps);
    await vi.waitFor(() => expect(select).toHaveBeenCalled());
    unmount();
    release(undefined);
    await slow;
    await new Promise((r) => setTimeout(r, 0));
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

describe('Settings: a send confirmed only by retry', () => {
  const server = sharedServer();
  it('shows the run as confirmed on retry, never as plain Sent', async () => {
    const db = server();
    const booted = await bootOwner(db);
    await db.query(`insert into report_settings (id, emails, send_time) values ('report', array['owner@example.com'], '21:30')`);
    await db.query(`
      insert into report_runs (business_date, version, kind, status, attempts, error, finished_at, provider_response) values
        ('2026-11-25', 1, 'scheduled', 'sent', 2, null, '2026-11-25T13:30:00Z', '{"id":null,"note":"confirmed by idempotency"}'),
        ('2026-11-24', 1, 'scheduled', 'sent', 1, null, '2026-11-24T13:30:00Z', '{"id":"em_1"}')`);
    renderBo(<Settings />, booted.deps);
    const table = await screen.findByRole('table', { name: 'Report runs' });
    const confirmed = within(table).getByText('25/11/2026').closest('tr')!;
    expect(within(confirmed).getByText('Sent (confirmed on retry — check the inbox)')).toBeInTheDocument();
    expect(within(confirmed).queryByText('sent')).toBeNull();
    const plain = within(table).getByText('24/11/2026').closest('tr')!;
    expect(within(plain).getByText('sent')).toBeInTheDocument();
  });
});
});
