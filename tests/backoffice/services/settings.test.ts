import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import {
  loadClosedDays,
  loadSettings,
  receiptWarnings,
  saveClosedDays,
  sampleReceipt,
  saveBusiness,
  saveReport,
  type BusinessSettings,
} from '../../../src/backoffice/services/settings';
import type { PaymentType } from '../../../src/domain/paymentTypes';
import { ValidationError } from '../../../src/counter/services/errors';
import type { BoDeps } from '../../../src/backoffice/deps';
import { sharedServer } from '../../server/harness';
import { bootOwner, NOW } from '../helpers';

const biz = (over: Partial<BusinessSettings> = {}): BusinessSettings => ({
  businessName: 'Roti Kita',
  ssmNo: '202001012345',
  address: '12 Jalan Bunga, Kuala Lumpur',
  phone: '03-1234 5678',
  footerMessage: 'Thank you!',
  sst: { enabled: false, rateBp: 600, sstNo: '' },
  receiptWidth: 32,
  showNameAlt: false,
  receiptLogoUrl: null,
  receiptQrText: '',
  ...over,
});

describe('settings service', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    deps = (await bootOwner(db)).deps;
  });

  const settingsRow = async () => (await db.query<Record<string, unknown>>(`select * from settings`)).rows[0]!;
  const reportRow = async () => (await db.query<Record<string, unknown>>(`select * from report_settings`)).rows;

  describe('loadSettings', () => {
    it('creates the report row with 21:30 and no emails on first load, once', async () => {
      expect(await reportRow()).toHaveLength(0);
      const first = await loadSettings(deps);
      expect(first.report).toEqual({ emails: [], sendTime: '21:30' });
      const rows = await reportRow();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: 'report', emails: [], send_time: '21:30' });
      await loadSettings(deps);
      expect(await reportRow()).toHaveLength(1);
    });

    it('does not overwrite an existing report row', async () => {
      await saveReport(deps, { emails: ['a@example.com'], sendTime: '20:15' });
      expect((await loadSettings(deps)).report).toEqual({ emails: ['a@example.com'], sendTime: '20:15' });
    });

    it('maps the stored settings row', async () => {
      await db.query(
        `update settings set business_name = 'B', ssm_no = 'S', address = 'A', phone = 'P', footer_message = 'F',
           sst_enabled = true, sst_rate_bp = 800, sst_no = 'W10-1', payment_methods = array['card','cash'], receipt_width = 48`,
      );
      expect((await loadSettings(deps)).business).toEqual({
        businessName: 'B',
        ssmNo: 'S',
        address: 'A',
        phone: 'P',
        footerMessage: 'F',
        sst: { enabled: true, rateBp: 800, sstNo: 'W10-1' },
        receiptWidth: 48,
        showNameAlt: false,
        receiptLogoUrl: null,
        was: expect.any(String),
        receiptQrText: '',
      });
    });

    it('returns safe defaults when there is no settings row yet', async () => {
      await db.query('delete from settings');
      const { business } = await loadSettings(deps);
      expect(business.businessName).toBe('');
      expect(business).toMatchObject({ showNameAlt: false, receiptLogoUrl: null, receiptQrText: '' });
      expect(business.receiptWidth).toBe(32);
      expect(business.sst).toEqual({ enabled: false, rateBp: 600, sstNo: '' });
    });
  });

  describe('saveBusiness', () => {
    it('stores every field and logs a change for the tablet', async () => {
      await saveBusiness(deps, biz({ sst: { enabled: true, rateBp: 800, sstNo: ' W10-1 ' }, receiptWidth: 48 }));
      expect(await settingsRow()).toMatchObject({
        id: 'settings',
        business_name: 'Roti Kita',
        ssm_no: '202001012345',
        phone: '03-1234 5678',
        footer_message: 'Thank you!',
        sst_enabled: true,
        sst_rate_bp: 800,
        sst_no: 'W10-1',
        receipt_width: 48,
      });
      const log = await db.query(`select op from change_log where table_name = 'settings' order by seq desc limit 1`);
      expect(log.rows).toEqual([{ op: 'upsert' }]);
    });

    it('creates the row when it is missing', async () => {
      await db.query('delete from settings');
      await saveBusiness(deps, biz());
      expect((await settingsRow()).business_name).toBe('Roti Kita');
    });

    it('stores the name-alt switch, the receipt logo and the footer QR', async () => {
      const shopId = (await db.query<{ id: string }>(`select id from shops limit 1`)).rows[0]!.id;
      const logo = `${shopId}/logo.png`;
      await saveBusiness(deps, biz({ showNameAlt: true, receiptLogoUrl: ` ${logo} `, receiptQrText: ' https://example.com/review ' }));
      expect(await settingsRow()).toMatchObject({ show_name_alt: true, receipt_logo_url: logo, receipt_qr_text: 'https://example.com/review' });
      const { business } = await loadSettings(deps);
      expect(business).toMatchObject({ showNameAlt: true, receiptLogoUrl: logo, receiptQrText: 'https://example.com/review' });
    });

    it('the server refuses the logo of another shop even when the client check passes', async () => {
      await expect(saveBusiness(deps, biz({ receiptLogoUrl: '11111111-1111-4111-8111-111111111111/logo.png' }))).rejects.toThrow(/logo/i);
    });

    it.each([['https://evil.example/logo.png'], ['data:image/png;base64,AAAA'], ['00000000-0000-4000-8000-000000000001/logo.jpg'], ['../x/logo.png']])(
      'refuses a logo that is not a PNG object path (%s)',
      async (logo) => {
        await expect(saveBusiness(deps, biz({ receiptLogoUrl: logo }))).rejects.toThrow(/logo/i);
      },
    );

    it('refuses a footer QR text that is too long for a QR code', async () => {
      await expect(saveBusiness(deps, biz({ receiptQrText: 'x'.repeat(214) }))).rejects.toThrow(/QR/);
    });

    it.each([[''], ['   ']])('requires a business name (%j)', async (name) => {
      await expect(saveBusiness(deps, biz({ businessName: name }))).rejects.toThrow(/business name/i);
    });

    it.each([[-1], [10001], [1.5], [Number.NaN]])('rejects the SST rate %s', async (rateBp) => {
      await expect(saveBusiness(deps, biz({ sst: { enabled: true, rateBp, sstNo: 'X' } }))).rejects.toThrow(
        ValidationError,
      );
    });

    it.each([[0], [10000]])('accepts the SST rate %s', async (rateBp) => {
      await saveBusiness(deps, biz({ sst: { enabled: true, rateBp, sstNo: 'X' } }));
      expect((await settingsRow()).sst_rate_bp).toBe(rateBp);
    });

    it('saves with SST on and no SST number (a warning, not an error)', async () => {
      await saveBusiness(deps, biz({ sst: { enabled: true, rateBp: 600, sstNo: '' } }));
      expect((await settingsRow()).sst_enabled).toBe(true);
    });

    it('rejects a receipt width other than 32 or 48', async () => {
      await expect(saveBusiness(deps, biz({ receiptWidth: 40 as never }))).rejects.toThrow(ValidationError);
    });
  });

  describe('saveReport', () => {
    it('trims, lower-cases and de-duplicates the addresses', async () => {
      await saveReport(deps, { emails: [' Owner@Shop.com ', 'owner@shop.com'], sendTime: '21:30' });
      expect((await reportRow())[0]!.emails).toEqual(['owner@shop.com']);
    });

    it('accepts a comma-separated entry typed in one box', async () => {
      await saveReport(deps, { emails: [' Owner@Shop.com , Wife@Shop.com ,, '], sendTime: '08:00' });
      expect((await reportRow())[0]).toMatchObject({ emails: ['owner@shop.com', 'wife@shop.com'], send_time: '08:00' });
    });

    it('allows no addresses at all (reports off)', async () => {
      await saveReport(deps, { emails: [], sendTime: '21:30' });
      expect((await reportRow())[0]!.emails).toEqual([]);
    });

    it.each([['nope'], ['a@b'], ['a b@example.com']])('rejects the address %j', async (e) => {
      await expect(saveReport(deps, { emails: [e], sendTime: '21:30' })).rejects.toThrow(ValidationError);
    });

    it('rejects more than ten distinct addresses', async () => {
      const eleven = Array.from({ length: 11 }, (_, i) => `u${i}@example.com`);
      await expect(saveReport(deps, { emails: eleven, sendTime: '21:30' })).rejects.toThrow(/10/);
      // Duplicates do not count towards the limit.
      await saveReport(deps, { emails: [...eleven.slice(0, 10), 'U0@example.com'], sendTime: '21:30' });
    });

    it.each([['24:00'], ['9:5'], ['9:05'], ['12:60'], [''], ['ab:cd']])('rejects the send time %j', async (t) => {
      await expect(saveReport(deps, { emails: [], sendTime: t })).rejects.toThrow(/time/i);
    });

    it('updates the row in place', async () => {
      await saveReport(deps, { emails: ['a@example.com'], sendTime: '20:00' });
      await saveReport(deps, { emails: ['b@example.com'], sendTime: '22:00' });
      const rows = await reportRow();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ emails: ['b@example.com'], send_time: '22:00' });
    });

    it('writes nothing to the change log', async () => {
      await saveReport(deps, { emails: ['a@example.com'], sendTime: '20:00' });
      const r = await db.query(`select count(*)::int as c from change_log where table_name = 'report_settings'`);
      expect(r.rows).toEqual([{ c: 0 }]);
    });
  });

  describe('sampleReceipt', () => {
    it('has no line longer than 32 at width 32, and none longer than 48 at width 48', () => {
      const long = biz({
        businessName: 'Roti Kita Artisan Bakery and Cafe Sdn Bhd Cheras Branch',
        address: 'Lot 12, Jalan Bunga Raya Satu, Taman Bunga Raya, 56000 Kuala Lumpur',
        footerMessage: 'Thank you for supporting a small local bakery. See you again!',
      });
      for (const w of [32, 48] as const) {
        const lines = sampleReceipt({ ...long, receiptWidth: w }, NOW);
        expect(lines.length).toBeGreaterThan(10);
        for (const l of lines) expect(l.length).toBeLessThanOrEqual(w);
      }
    });

    it('is formatted by the counter formatter', () => {
      const lines = sampleReceipt(biz(), NOW);
      expect(lines[0]!.trim()).toBe('Roti Kita');
      expect(lines.some((l) => l.includes('Receipt: '))).toBe(true);
      expect(lines.some((l) => l.includes('25/11/2026 10:00'))).toBe(true);
      expect(lines.some((l) => l.includes('SSM: 202001012345'))).toBe(true);
    });

    it('includes the SST number and an SST line only when SST is enabled', () => {
      const off = sampleReceipt(biz({ sst: { enabled: false, rateBp: 600, sstNo: 'W10-1234' } }), NOW).join('\n');
      expect(off).not.toContain('W10-1234');
      expect(off).not.toMatch(/^SST\s+\d/m);
      const on = sampleReceipt(biz({ sst: { enabled: true, rateBp: 600, sstNo: 'W10-1234' } }), NOW).join('\n');
      expect(on).toContain('SST No: W10-1234');
      expect(on).toMatch(/^SST\s+\d+\.\d\d$/m);
    });

    it('leaves out the SST number line when SST is on but the number is empty', () => {
      const on = sampleReceipt(biz({ sst: { enabled: true, rateBp: 600, sstNo: '  ' } }), NOW).join('\n');
      expect(on).not.toContain('SST No');
    });

    it('shows the first active payment type, and cash tender only for a cash kind', () => {
      const t = (id: string, name: string, kind: PaymentType['kind'], sortOrder: number, active = true): PaymentType => ({
        id, name, kind, opensDrawer: false, needsReference: false, active, sortOrder,
      });
      const cash = sampleReceipt(biz(), NOW, [t('c', 'Cash RM', 'cash', 1), t('b', 'Bank', 'bank_transfer', 2)]).join('\n');
      expect(cash).toContain('Cash RM');
      expect(cash).toContain('Tendered');
      const bank = sampleReceipt(biz(), NOW, [t('c', 'Cash RM', 'cash', 1, false), t('b', 'Bank', 'bank_transfer', 2)]).join('\n');
      expect(bank).toContain('Bank');
      expect(bank).not.toContain('Tendered');
    });

    it('shows the second-language names only when the shop shows them', () => {
      expect(sampleReceipt(biz(), NOW).join('\n')).not.toContain('牛角包');
      expect(sampleReceipt(biz({ showNameAlt: true }), NOW).join('\n')).toContain('牛角包');
    });

    it('survives an empty business name while the owner is still typing', () => {
      expect(() => sampleReceipt(biz({ businessName: '' }), NOW)).not.toThrow();
    });
  });

  describe('receiptWarnings', () => {
    it('warns about SST on with no SST number, and only then', () => {
      expect(receiptWarnings(biz({ sst: { enabled: true, rateBp: 600, sstNo: '' } })).join(' ')).toMatch(/SST number/i);
      expect(receiptWarnings(biz({ sst: { enabled: true, rateBp: 600, sstNo: 'W1' } }))).toEqual([]);
      expect(receiptWarnings(biz({ sst: { enabled: false, rateBp: 600, sstNo: '' } }))).toEqual([]);
    });

    it('warns when the footer wraps to more than two lines at the chosen width', () => {
      expect(receiptWarnings(biz({ footerMessage: 'x'.repeat(64), receiptWidth: 32 }))).toEqual([]);
      expect(receiptWarnings(biz({ footerMessage: 'x'.repeat(65), receiptWidth: 32 })).join(' ')).toMatch(/footer/i);
      expect(receiptWarnings(biz({ footerMessage: 'x'.repeat(65), receiptWidth: 48 }))).toEqual([]);
    });
  });
});

describe('closed days', () => {
  let db: PGlite;
  let deps: BoDeps;
  const server = sharedServer();
  beforeEach(async () => {
    db = server();
    ({ deps } = await bootOwner(db));
  });

  it('saves weekdays and holidays, and reads them back sorted', async () => {
    await saveClosedDays(deps, { closedWeekdays: [6, 0], holidays: ['2027-01-01', '2026-12-25'] });
    expect(await loadClosedDays(deps)).toEqual({ closedWeekdays: [0, 6], holidays: ['2026-12-25', '2027-01-01'] });
    const stored = await db.query<{ closed_weekdays: number[]; holidays: string[] }>(
      `select closed_weekdays, holidays::text[] as holidays from settings`,
    );
    expect(stored.rows).toEqual([{ closed_weekdays: [0, 6], holidays: ['2026-12-25', '2027-01-01'] }]);
  });

  it('starts with nothing closed', async () => {
    expect(await loadClosedDays(deps)).toEqual({ closedWeekdays: [], holidays: [] });
  });

  it('rejects a weekday outside 0-6 and a date that is not a real day, and saves nothing', async () => {
    await expect(saveClosedDays(deps, { closedWeekdays: [7], holidays: [] })).rejects.toThrow(ValidationError);
    await expect(saveClosedDays(deps, { closedWeekdays: [], holidays: ['2026-02-30'] })).rejects.toThrow(ValidationError);
    expect((await db.query(`select closed_weekdays from settings`)).rows).toEqual([{ closed_weekdays: [] }]);
  });
});
