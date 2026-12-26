import { describe, expect, it } from 'vitest';
import { formatRM } from '../../src/domain/money.ts';
import {
  STALE_AFTER_MINUTES, buildReport, fingerprint, subjectFor,
} from '../../supabase/functions/_shared/report/build.ts';
import type { ReportModel, ReportSnapshot } from '../../supabase/functions/_shared/report/types.ts';
import { NOW, emptyDay, fullDay, hostileDay, warningsDay } from './fixture.ts';

const section = (m: ReportModel, heading: string) => {
  const s = m.sections.find((x) => x.heading === heading);
  if (!s) throw new Error(`no section ${heading}; have ${m.sections.map((x) => x.heading).join(', ')}`);
  return s;
};
const value = (m: ReportModel, heading: string, label: string): string => {
  const r = section(m, heading).rows.find((x) => x.label === label);
  if (!r) throw new Error(`no row ${label} in ${heading}`);
  return r.value;
};
const withDevices = (devices: ReportSnapshot['devices']): ReportSnapshot => ({ ...fullDay, devices });

describe('buildReport: a full day', () => {
  const m = buildReport(fullDay, { now: NOW });

  it('titles the report with the MYT weekday and date', () => {
    expect(m.date).toBe('2026-11-27');
    expect(m.title).toBe('Daily report - Fri 27 Nov 2026');
    expect(m.businessName).toBe('Test Bakery');
  });

  it('formats money with formatRM (the only place that formats)', () => {
    expect(formatRM(123456)).toBe('RM 1,234.56');
    expect(value(m, 'Sales', 'Total sales')).toBe(formatRM(123456));
    expect(m.kpis).toContainEqual({ label: 'Total sales', value: formatRM(123456) });
  });

  it('has the sales figures', () => {
    expect(value(m, 'Sales', 'Transactions')).toBe('40');
    expect(value(m, 'Sales', 'Refunds')).toBe(`${formatRM(2000)} (2)`);
    expect(value(m, 'Sales', 'Net sales')).toBe(formatRM(121456));
    expect(value(m, 'Sales', 'Profit')).toBe(formatRM(fullDay.summary.profitSen));
    expect(section(m, 'Sales').note).toBeUndefined();
  });

  it('splits payments net of refunds, and the split adds up to net sales', () => {
    expect(value(m, 'Payments (net of refunds)', 'Cash')).toBe(formatRM(78000));
    expect(value(m, 'Payments (net of refunds)', 'DuitNow')).toBe(formatRM(20000));
    expect(value(m, 'Payments (net of refunds)', 'E-wallet')).toBe(formatRM(13456));
    expect(value(m, 'Payments (net of refunds)', 'Card')).toBe(formatRM(10000));
    const bm = fullDay.summary.byMethod;
    const net = Object.values(bm).reduce((a, x) => a + x.salesSen - x.refundsSen, 0);
    expect(net).toBe(fullDay.summary.netSen);
  });

  it('groups payments by each shop payment type name, and hides an idle custom type', () => {
    const snap: ReportSnapshot = {
      ...fullDay,
      paymentTypes: [
        { id: 'cash', name: 'Cash', kind: 'cash' },
        { id: 'duitnow', name: 'QR Pay', kind: 'ewallet' },
        { id: 'bank', name: 'Bank transfer', kind: 'bank_transfer' },
        { id: 'idle', name: 'Idle type', kind: 'other' },
      ],
      summary: {
        ...fullDay.summary,
        byMethod: {
          ...fullDay.summary.byMethod,
          bank: { salesSen: 5000, refundsSen: 1000 },
          idle: { salesSen: 0, refundsSen: 0 },
        },
      },
    };
    const r = buildReport(snap, { now: NOW });
    expect(value(r, 'Payments (net of refunds)', 'QR Pay')).toBe(formatRM(20000));
    expect(value(r, 'Payments (net of refunds)', 'Bank transfer')).toBe(formatRM(4000));
    expect(section(r, 'Payments (net of refunds)').rows.some((x) => x.label === 'Idle type')).toBe(false);
  });

  it('has discounts with each manual reason, SST and rounding', () => {
    expect(value(m, 'Discounts', 'Promotion discounts')).toBe(formatRM(1500));
    expect(value(m, 'Discounts', 'Voucher discounts')).toBe(formatRM(500));
    expect(value(m, 'Discounts', 'Manual discounts')).toBe(formatRM(300));
    expect(value(m, 'Discounts', 'Manual discount T1-000012')).toBe(`${formatRM(100)} (staff treat)`);
    expect(value(m, 'Discounts', 'Manual discount T1-000020')).toBe(`${formatRM(200)} (damaged box; regular customer)`);
    expect(value(m, 'Tax and rounding', 'SST')).toBe(formatRM(1000));
    expect(value(m, 'Tax and rounding', 'Rounding')).toBe(formatRM(-5));
  });

  it('shows the service charge on its own line, and no line without one', () => {
    const r = buildReport({ ...fullDay, summary: { ...fullDay.summary, serviceChargeSen: 750 } }, { now: NOW });
    expect(value(r, 'Tax and rounding', 'Service charge')).toBe(formatRM(750));
    expect(section(m, 'Tax and rounding').rows.map((x) => x.label)).not.toContain('Service charge');
  });

  it('shows the SST row whenever SST is on, even at zero', () => {
    const zero = buildReport({ ...fullDay, summary: { ...fullDay.summary, sstSen: 0 } }, { now: NOW });
    expect(value(zero, 'Tax and rounding', 'SST')).toBe(formatRM(0));
  });

  it('leaves the SST row out when SST is off and nothing was charged', () => {
    const off = buildReport({ ...fullDay, business: { ...fullDay.business, sstEnabled: false }, summary: { ...fullDay.summary, sstSen: 0 } }, { now: NOW });
    expect(section(off, 'Tax and rounding').rows.map((r) => r.label)).toEqual(['Rounding']);
  });

  it('still shows SST that was charged on a day when the switch has since been turned off', () => {
    const off = buildReport({ ...fullDay, business: { ...fullDay.business, sstEnabled: false } }, { now: NOW });
    expect(value(off, 'Tax and rounding', 'SST')).toBe(formatRM(1000));
  });

  it('shows cash in and cash out for every shift', () => {
    const two = structuredClone(fullDay);
    two.shifts[0]!.cashInSen = 2500;
    const x = buildReport(two, { now: NOW });
    expect(value(x, 'Cash shifts', 'Shift 1 (Aina): cash in')).toBe(formatRM(2500));
    expect(value(x, 'Cash shifts', 'Shift 1 (Aina): cash out')).toBe(formatRM(500));
    expect(value(x, 'Cash shifts', 'Shift 2 (Budi): cash in')).toBe(formatRM(0));
    expect(value(x, 'Cash shifts', 'Shift 2 (Budi): cash out')).toBe(formatRM(0));
  });

  it('has one formatted line per shift for the email table', () => {
    expect(m.shifts).toEqual([
      { name: 'Aina', opened: '08:00', closed: '15:00', float: formatRM(10000), cashIn: formatRM(0), cashOut: formatRM(500), expected: formatRM(9500), counted: formatRM(10000), difference: formatRM(500) },
      { name: 'Budi', opened: '15:00', closed: '21:00', float: formatRM(10000), cashIn: formatRM(0), cashOut: formatRM(0), expected: formatRM(20000), counted: formatRM(20000), difference: formatRM(0) },
    ]);
  });

  it('shows an open shift as Open with no counted cash', () => {
    const open = buildReport({ ...fullDay, shifts: warningsDay.shifts, openShift: true }, { now: NOW });
    expect(open.shifts[0]).toMatchObject({ name: 'Aina', closed: 'Open', counted: 'Still open', difference: 'n/a' });
  });

  it('needs the SST switch in the snapshot', () => {
    const noFlag = structuredClone(fullDay) as unknown as { business: Record<string, unknown> };
    delete noFlag.business.sstEnabled;
    expect(() => buildReport(noFlag as never, { now: NOW })).toThrow(/Bad report snapshot: business\.sstEnabled/);
  });

  it('lists top items, pre-orders and stock', () => {
    expect(section(m, 'Top items').rows[0]).toEqual({ label: 'Loaf - Whole', value: `30 sold, ${formatRM(13500)}` });
    expect(value(m, 'Pre-orders', 'Taken')).toBe(`3 (${formatRM(15000)})`);
    expect(value(m, 'Pre-orders', 'Collected')).toBe('2');
    expect(value(m, 'Pre-orders', 'Cancelled')).toBe('1');
    expect(value(m, 'Wastage', 'Loaf - Whole (dropped)')).toBe(`3 units, ${formatRM(600)}`);
    expect(value(m, 'Wastage', 'Total wastage')).toBe(formatRM(600));
    expect(value(m, 'Mark-downs', 'Bun - Red')).toBe('4 units');
    expect(value(m, 'Stock in', 'Loaf - Whole (supplier)')).toBe(`20 units, ${formatRM(3000)}`);
    expect(value(m, 'Low stock', 'Bun - Red')).toBe('2 left (alert at 5)');
    expect(value(m, 'Negative stock', 'Roll - Plain')).toBe('-3');
  });

  it('shows each shift and the day total with the difference', () => {
    expect(value(m, 'Cash shifts', 'Shift 1 (Aina): opening float')).toBe(formatRM(10000));
    expect(value(m, 'Cash shifts', 'Shift 1 (Aina): counted')).toBe(formatRM(10000));
    expect(value(m, 'Cash shifts', 'Shift 1 (Aina): expected')).toBe(formatRM(9500));
    expect(value(m, 'Cash shifts', 'Shift 1 (Aina): difference')).toBe(formatRM(500));
    expect(formatRM(500)).toBe('RM 5.00');
    expect(value(m, 'Cash shifts', 'Shift 2 (Budi): difference')).toBe(formatRM(0));
    expect(value(m, 'Cash shifts', 'All shifts: counted')).toBe(formatRM(30000));
    expect(value(m, 'Cash shifts', 'All shifts: expected')).toBe(formatRM(29500));
    expect(value(m, 'Cash shifts', 'All shifts: difference')).toBe(formatRM(500));
  });

  it('is sent with no warnings and no sync note', () => {
    expect(m.warnings).toEqual([]);
    expect(m.syncNote).toBeNull();
    expect(m.delivery).toBe('sent');
  });
});

describe('buildReport: warnings', () => {
  it('warns on an open shift and makes the delivery incomplete', () => {
    const m = buildReport({ ...fullDay, shifts: warningsDay.shifts, openShift: true }, { now: NOW });
    expect(m.warnings).toEqual([expect.stringMatching(/shift is still open.*Aina/i)]);
    expect(m.delivery).toBe('incomplete');
    expect(value(m, 'Cash shifts', 'Shift 1 (Aina): counted')).toBe('Still open');
    expect(value(m, 'Cash shifts', 'Shift 1 (Aina): difference')).toBe('n/a');
  });

  it('warns on a tablet with pending actions', () => {
    const m = buildReport(withDevices([{ deviceId: 'T1', reportedAt: '2026-11-27T13:20:00.000Z', pendingActions: 3, problems: 0 }]), { now: NOW });
    expect(m.warnings).toEqual([expect.stringMatching(/T1.*3.*not synced/i)]);
    expect(m.delivery).toBe('incomplete');
  });

  it('warns on a tablet with a sync problem', () => {
    const m = buildReport(withDevices([{ deviceId: 'T2', reportedAt: '2026-11-27T13:20:00.000Z', pendingActions: 0, problems: 1 }]), { now: NOW });
    expect(m.warnings).toEqual([expect.stringMatching(/T2.*1.*problem/i)]);
    expect(m.delivery).toBe('incomplete');
  });

  it('warns when the newest sync is older than the stale limit, and says when it was', () => {
    expect(STALE_AFTER_MINUTES).toBe(60);
    // 90 minutes before 21:30 MYT is 20:00 MYT.
    const m = buildReport(withDevices([{ deviceId: 'T1', reportedAt: '2026-11-27T12:00:00.000Z', pendingActions: 0, problems: 0 }]), { now: NOW });
    expect(m.warnings).toHaveLength(1);
    expect(m.syncNote).toBe('Data last synced at 20:00, 27 Nov 2026 (MYT)');
    expect(m.delivery).toBe('incomplete');
  });

  it('takes the newest report across tablets, and the limit is strict', () => {
    const fresh = buildReport(withDevices([
      { deviceId: 'T1', reportedAt: '2026-11-27T10:00:00.000Z', pendingActions: 0, problems: 0 },
      { deviceId: 'T2', reportedAt: '2026-11-27T12:30:00.000Z', pendingActions: 0, problems: 0 },
    ]), { now: NOW }); // newest is exactly 60 minutes old: not stale
    expect(fresh.warnings).toEqual([]);
    const custom = buildReport(withDevices([{ deviceId: 'T1', reportedAt: '2026-11-27T13:20:00.000Z', pendingActions: 0, problems: 0 }]), { now: NOW, staleAfterMinutes: 5 });
    expect(custom.syncNote).toBe('Data last synced at 21:20, 27 Nov 2026 (MYT)');
  });

  it('is quiet when the sync is 10 minutes old and nothing is pending', () => {
    const m = buildReport(withDevices([{ deviceId: 'T1', reportedAt: '2026-11-27T13:20:00.000Z', pendingActions: 0, problems: 0 }]), { now: NOW });
    expect(m.warnings).toEqual([]);
    expect(m.syncNote).toBeNull();
    expect(m.delivery).toBe('sent');
  });

  it('warns when no tablet has reported a sync yet', () => {
    const m = buildReport(withDevices([]), { now: NOW });
    expect(m.warnings).toEqual([expect.stringContaining('No tablet has reported a sync yet')]);
    expect(m.syncNote).toBeNull();
    expect(m.delivery).toBe('incomplete');
  });

  it('gives every warning as a full sentence for the warningsDay fixture', () => {
    const m = buildReport(warningsDay, { now: NOW });
    expect(m.warnings.length).toBeGreaterThanOrEqual(4); // open shift, pending, problem, stale
    for (const w of m.warnings) expect(w).toMatch(/\.$/);
    expect(m.delivery).toBe('incomplete');
  });
});

describe('buildReport: an empty day', () => {
  const m = buildReport(emptyDay, { now: NOW });

  it('builds, with no NaN or undefined anywhere', () => {
    const all = [m.title, ...m.kpis.flatMap((k) => [k.label, k.value]),
      ...m.sections.flatMap((s) => [s.heading, s.note ?? '', ...s.rows.flatMap((r) => [r.label, r.value])]), ...m.warnings];
    for (const v of all) expect(v).not.toMatch(/NaN|undefined|null/);
    for (const k of m.kpis) expect(k.value).not.toBe('');
    for (const s of m.sections) for (const r of s.rows) expect(r.value).not.toBe('');
  });

  it('shows RM 0.00 and says there were no sales', () => {
    expect(m.kpis).toContainEqual({ label: 'Total sales', value: formatRM(0) });
    expect(section(m, 'Sales').note).toBe('No sales today');
    expect(section(m, 'Top items').note).toBe('No sales today');
    expect(section(m, 'Cash shifts').note).toBe('No shifts today');
  });
});

describe('buildReport: staff-typed text', () => {
  it('passes it through unchanged (escaping is the renderers job)', () => {
    const m = buildReport(hostileDay, { now: NOW });
    expect(m.businessName).toBe('Bakes & <Co> "Best"');
    expect(section(m, 'Top items').rows[0]!.label).toBe('<img src=x onerror=alert(1)> Bun');
  });
});

describe('fingerprint', () => {
  it('is stable for the same snapshot', async () => {
    const a = await fingerprint(fullDay);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await fingerprint(structuredClone(fullDay))).toBe(a);
  });

  it('ignores the key order', async () => {
    const reordered = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(fullDay).reverse()))) as ReportSnapshot;
    expect(await fingerprint(reordered)).toBe(await fingerprint(fullDay));
  });

  it('ignores generatedAt and devices', async () => {
    const base = await fingerprint(fullDay);
    expect(await fingerprint({ ...fullDay, generatedAt: '2026-11-28T00:00:00.000Z' })).toBe(base);
    const moved = { ...fullDay, devices: [{ ...fullDay.devices[0]!, reportedAt: '2026-11-27T13:29:00.000Z', pendingActions: 9 }] };
    expect(await fingerprint(moved)).toBe(base);
    expect(await fingerprint({ ...fullDay, devices: [] })).toBe(base);
  });

  it('changes when a detail row or a figure changes', async () => {
    const base = await fingerprint(fullDay);
    const line = { ...fullDay.detail.saleLines[0]!, netSen: 901 };
    expect(await fingerprint({ ...fullDay, detail: { ...fullDay.detail, saleLines: [line, fullDay.detail.saleLines[1]!] } })).not.toBe(base);
    expect(await fingerprint({ ...fullDay, summary: { ...fullDay.summary, salesSen: 123457 } })).not.toBe(base);
    expect(await fingerprint({ ...fullDay, openShift: true })).not.toBe(base);
  });
});

describe('fingerprint: live stock', () => {
  it('ignores the live low and negative stock lists, which are not about the day', async () => {
    const base = await fingerprint(fullDay);
    const moved = { ...fullDay, stock: { ...fullDay.stock, low: [], negative: [{ item: 'Other - Thing', onHand: -9 }] } };
    expect(await fingerprint(moved)).toBe(base);
    // the day's own stock figures still count
    const wasted = { ...fullDay, stock: { ...fullDay.stock, wastage: [] } };
    expect(await fingerprint(wasted)).not.toBe(base);
  });
});

describe('buildReport: snapshot shape', () => {
  const without = (path: string[]): ReportSnapshot => {
    const copy = structuredClone(fullDay) as unknown as Record<string, unknown>;
    let o = copy;
    for (const k of path.slice(0, -1)) o = o[k] as Record<string, unknown>;
    delete o[path[path.length - 1]!];
    return copy as unknown as ReportSnapshot;
  };

  it.each([
    [['summary', 'sstSen'], 'summary.sstSen'],
    [['summary', 'roundingSen'], 'summary.roundingSen'],
    [['summary', 'byMethod', 'tng', 'refundsSen'], 'summary.byMethod.tng.refundsSen'],
    [['preorders', 'takenSen'], 'preorders.takenSen'],
    [['stock'], 'stock'],
    [['detail', 'payments'], 'detail.payments'],
  ])('throws a clear error when %j is missing, not NaN in the email', (path, label) => {
    expect(() => buildReport(without(path), { now: NOW })).toThrow(new RegExp(`Bad report snapshot: ${label.replace(/\./g, '\.')}`));
  });

  it('throws for a non-integer money field and for a shift with a missing figure', () => {
    const frac = { ...fullDay, summary: { ...fullDay.summary, salesSen: 10.5 } };
    expect(() => buildReport(frac, { now: NOW })).toThrow(/Bad report snapshot: summary\.salesSen/);
    const shift = structuredClone(fullDay);
    delete (shift.shifts[0] as unknown as Record<string, unknown>).cashOutSen;
    expect(() => buildReport(shift, { now: NOW })).toThrow(/Bad report snapshot: shifts\[0\]\.cashOutSen/);
  });

  it('accepts every fixture', () => {
    for (const s of [fullDay, emptyDay, warningsDay, hostileDay]) expect(() => buildReport(s, { now: NOW })).not.toThrow();
  });
});

describe('subjectFor', () => {
  const m = buildReport(fullDay, { now: NOW });
  it('names the first version "Daily report"', () => {
    expect(subjectFor(m, { version: 1, test: false })).toBe('Daily report 27/11/2026 - Test Bakery');
  });
  it('names later versions "Updated report"', () => {
    expect(subjectFor(m, { version: 2, test: false })).toBe('Updated report 27/11/2026 - Test Bakery');
  });
  it('prefixes a test with [TEST] ', () => {
    expect(subjectFor(m, { version: 1, test: true })).toBe('[TEST] Daily report 27/11/2026 - Test Bakery');
    expect(subjectFor(m, { version: 3, test: true })).toMatch(/^\[TEST\] Updated report /);
  });
  it('leaves the business off when it has no name', () => {
    expect(subjectFor({ ...m, businessName: '' }, { version: 1, test: false })).toBe('Daily report 27/11/2026');
  });
});

describe('buildReport: outlets', () => {
  const day = (salesSen: number, salesCount: number) => ({ ...fullDay.summary, salesSen, salesCount, netSen: salesSen });
  it('has no outlet section for a single-outlet snapshot', () => {
    expect(buildReport(fullDay, { now: NOW }).sections.map((x) => x.heading)).not.toContain('Sales by outlet');
  });
  it('splits the sales by outlet when the snapshot has more than one', () => {
    const snap: ReportSnapshot = {
      ...fullDay,
      outlets: [
        { id: 'a', name: 'Main', isDefault: true, summary: day(100000, 30) },
        { id: 'b', name: 'Mall', isDefault: false, summary: day(23456, 10) },
      ],
    };
    const m = buildReport(snap, { now: NOW });
    expect(m.sections.map((x) => x.heading).slice(0, 2)).toEqual(['Sales', 'Sales by outlet']);
    expect(value(m, 'Sales by outlet', 'Mall')).toBe(`${formatRM(23456)} (10), net ${formatRM(23456)}`);
  });
});

describe('buildReport: reservation deposits', () => {
  it('leaves a day without deposits as it was, and adds one section and a Deposit method when there are some', () => {
    const plain = buildReport(fullDay, { now: NOW });
    expect(plain.sections.some((x) => x.heading === 'Reservation deposits (not sales)')).toBe(false);
    const m = buildReport({
      ...fullDay,
      summary: {
        ...fullDay.summary,
        byMethod: { ...fullDay.summary.byMethod, cash: { salesSen: 73000, refundsSen: fullDay.summary.byMethod.cash!.refundsSen }, deposit: { salesSen: 5000, refundsSen: 0 } },
      },
      deposits: { takenSen: 8000, appliedSen: 5000, refundedSen: 0, forfeitedSen: 3000, heldSen: 2000 },
    }, { now: NOW });
    expect(m.kpis).toEqual(plain.kpis);
    expect(value(m, 'Payments (net of refunds)', 'Deposit')).toBe(formatRM(5000));
    expect(value(m, 'Reservation deposits (not sales)', 'Kept (other income)')).toBe(formatRM(3000));
    expect(value(m, 'Reservation deposits (not sales)', 'Still held')).toBe(formatRM(2000));
    expect(section(m, 'Sales')).toEqual(section(plain, 'Sales'));
  });
});
