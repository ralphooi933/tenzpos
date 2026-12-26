import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PGlite } from '@electric-sql/pglite';
import { testBoDeps, renderBo } from '../helpers';
import { eventCsv, eventRange, eventSummaryHtml, loadEventReport } from '../../../src/backoffice/services/eventReport';
import { listEvents, loadQrTypes, startEvent, uploadQr } from '../../../src/backoffice/services/events';
import { loadReport, REPORTS } from '../../../src/backoffice/services/reportLibrary';
import { EventReport } from '../../../src/backoffice/ui/event/EventReport';
import { EventScreen } from '../../../src/backoffice/ui/event/EventScreen';
import { DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { push, saleAction, seedPushServer, shift, resetReceipts } from '../../server/fixtures';

const shared = sharedServer();
let db: PGlite;
let owner: string;
let t1: string;
const TODAY = '2026-11-25';

beforeEach(async () => {
  resetReceipts();
  db = shared();
  ({ owner, t1 } = await seedPushServer(db));
  await db.query(`insert into settings (id) values ('settings') on conflict do nothing`);
});
afterEach(() => cleanup());

const deps = () => testBoDeps(db, { userId: owner });
const at = (day: string, hourUtc: string) => `2026-11-${day}T${hourUtc}:00:00.000Z`;

/** Two days of an event, with one sale the day before it that must not count. */
async function tradeTwoDays() {
  await push(db, t1, 'sync_push_shift', { action_id: crypto.randomUUID(), shift: shift('sh0', { opened_at: at('20', '01'), closed_at: at('20', '10'), closed_by: 'stf1', counted_cash_sen: 10900, expected_cash_sen: 10900, version: 2 }) });
  await push(db, t1, 'sync_push_sale', saleAction('before', { shift_id: 'sh0', created_at: at('20', '03') }));
  await startEvent(deps(), { name: '=Night & market', startsOn: '2026-11-21', endsOn: '2026-11-22', floatSen: 10000 });
  for (const [id, day, hour, counted] of [['sh1', '21', '03', 10900], ['sh2', '22', '11', 11700]] as const) {
    await push(db, t1, 'sync_push_shift', { action_id: crypto.randomUUID(), shift: shift(id, { opened_at: at(day, '01') }) });
    await push(db, t1, 'sync_push_sale', saleAction(`s${id}`, { shift_id: id, created_at: at(day, hour) }));
    if (id === 'sh2') await push(db, t1, 'sync_push_sale', saleAction('s3', { shift_id: id, created_at: at(day, '12'), payment_method: 'duitnow', tendered_sen: null, change_sen: null }));
    const expected = id === 'sh1' ? 10900 : 10900;
    await push(db, t1, 'sync_push_shift', { action_id: crypto.randomUUID(), shift: shift(id, { opened_at: at(day, '01'), closed_at: at(day, '14'), closed_by: 'stf1', counted_cash_sen: counted, expected_cash_sen: expected, version: 2 }) });
  }
}

describe('the event report', () => {
  it('equals the normal reports for the same days, per day and for the whole event', async () => {
    await tradeTwoDays();
    const d = deps();
    const event = (await listEvents(d))[0]!;
    // Running: it reaches today, past its planned last day.
    expect(eventRange(event, TODAY)).toEqual({ from: '2026-11-21', to: TODAY });
    for (const day of [null, '2026-11-21', '2026-11-22']) {
      const data = await loadEventReport(d, event, TODAY, day);
      const range = day ? { from: day, to: day } : { from: '2026-11-21', to: TODAY };
      const normal = async (id: string) => loadReport(d, REPORTS.find((r) => r.id === id)!, range);
      expect(data.bills).toBe((await normal('sales_summary')).totals.bills);
      expect(data.takenSen).toBe((await normal('sales_by_payment')).totals.netSen);
      expect(data.items.reduce((a, i) => a + i.qty, 0)).toBe((await normal('sales_by_item')).totals.qty);
      expect(data.items.reduce((a, i) => a + i.netSen, 0)).toBe((await normal('sales_by_item')).totals.netSen);
      expect(data.hours.reduce((a, h) => a + h.netSen, 0)).toBe((await normal('sales_by_hour')).totals.netSen);
    }
    const whole = await loadEventReport(d, event, TODAY);
    expect(whole.bills).toBe(3);
    expect(whole.takenSen).toBe(2700);
    expect(whole.cash).toEqual([
      { date: '2026-11-21', floatSen: 10000, expectedSen: 10900, countedSen: 10900, open: false },
      { date: '2026-11-22', floatSen: 10000, expectedSen: 10900, countedSen: 11700, open: false },
    ]);
    const csv = eventCsv(whole);
    expect(csv).toContain("'=Night & market");
    expect(csv).toContain(',27.00');
    expect(whole.hours.map((h) => h.hour)).toEqual([11, 19, 20]);
    const html = eventSummaryHtml(whole);
    expect(html).toContain('=Night &amp; market');
    expect(html).toContain('Loaf (Whole)');
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('<script');
  });

  it('shows on screen and downloads a spreadsheet, also for a lapsed shop', async () => {
    await tradeTwoDays();
    await db.query(`update shops set plan = 'starter', plan_status = 'canceled', trial_ends_at = null, current_period_end = now() - interval '30 days' where id = $1`, [DEFAULT_SHOP]);
    const download = vi.fn();
    const user = userEvent.setup();
    renderBo(<EventReport download={download} />, deps());
    expect(await screen.findByTestId('event-taken')).toHaveTextContent('RM 27.00');
    expect(within(screen.getByRole('table', { name: 'Cash each day' })).getByText('RM 8.00')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Spreadsheet' }));
    await user.click(screen.getByRole('button', { name: 'Share summary' }));
    expect(download.mock.calls.map((c) => c[0])).toEqual(['Night-market-2026-11-21.csv', 'Night-market-2026-11-21.html']);
  });
});

describe('the My event screen', () => {
  it('starts and ends an event, and keeps a payment QR picture', async () => {
    const d = { ...deps(), uploadPhoto: vi.fn(async () => 'data:image/png;base64,AAAA') };
    const user = userEvent.setup();
    renderBo(<EventScreen />, d);
    await user.type(await screen.findByLabelText('Event name'), 'School fair');
    await user.click(screen.getByRole('button', { name: 'Start event' }));
    await user.click(await screen.findByRole('button', { name: 'End the event' }));
    await user.click(screen.getByRole('button', { name: 'Yes, end it now' }));
    expect(await screen.findByText(/Start from my last event's menu \(School fair/)).toBeInTheDocument();
    expect((await listEvents(d))[0]).toMatchObject({ name: 'School fair', status: 'ended', floatSen: 10000 });

    await user.upload(screen.getByLabelText('QR picture for DuitNow'), new File(['x'], 'qr.png', { type: 'image/png' }));
    expect(await screen.findByRole('img', { name: 'DuitNow QR' })).toHaveAttribute('src', 'data:image/png;base64,AAAA');
    expect(screen.getByText(/does not check that the money arrived/)).toBeInTheDocument();
    const type = (await loadQrTypes(d)).find((t) => t.id === 'duitnow')!;
    await expect(uploadQr(d, type, new File(['x'], 'q.gif', { type: 'image/gif' }), 'gif', null)).rejects.toThrow('PNG, JPG or WEBP');
  });
});
