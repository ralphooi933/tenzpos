import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, as, sharedServer } from './harness';

describe('backoffice settings schema', () => {
  let db: PGlite;
  const server = sharedServer({ supabaseDefaults: true });
  beforeEach(() => {
    db = server();
  });

  const insertReport = (emails: string[], sendTime?: string) =>
    sendTime === undefined
      ? db.query(`insert into report_settings (id, emails) values ('report', $1)`, [emails])
      : db.query(`insert into report_settings (id, emails, send_time) values ('report', $1, $2)`, [emails, sendTime]);

  it('defaults to no emails and 21:30', async () => {
    await db.query(`insert into report_settings (id) values ('report')`);
    const r = await db.query(`select emails, send_time from report_settings`);
    expect(r.rows).toEqual([{ emails: [], send_time: '21:30' }]);
  });

  it('only allows the single row id report', async () => {
    await expect(db.query(`insert into report_settings (id) values ('other')`)).rejects.toThrow(/report_settings/);
  });

  it.each([['24:00'], ['9:5'], ['9:05'], ['12:60'], ['12:5x'], [''], ['21:30 ']])('rejects send_time %j', async (t) => {
    await expect(insertReport([], t)).rejects.toThrow(/send_time/);
  });

  it.each([['00:00'], ['09:05'], ['23:59']])('accepts send_time %s', async (t) => {
    await insertReport(['a@example.com'], t);
    expect((await db.query(`select send_time from report_settings`)).rows).toEqual([{ send_time: t }]);
  });

  it.each([['not-an-email'], ['a@b'], ['@example.com'], ['a b@example.com'], ['a@@example.com'], ['a@example.com,b@example.com'], ['']])(
    'rejects the email %j',
    async (e) => {
      await expect(insertReport(['ok@example.com', e])).rejects.toThrow(/report_settings_emails/);
    },
  );

  it('rejects a null element and accepts a plain list', async () => {
    await expect(db.query(`insert into report_settings (id, emails) values ('report', array['a@example.com', null])`)).rejects.toThrow(
      /report_settings_emails/,
    );
    await insertReport(['a@example.com', 'b.c@mail.example.com']);
  });

  it('allows ten emails and rejects eleven', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => `u${i}@example.com`);
    await insertReport(ten);
    await db.query('delete from report_settings');
    await expect(insertReport([...ten, 'u10@example.com'])).rejects.toThrow(/report_settings_emails/);
  });

  it('is owner-only: the owner reads and writes, a device and anon cannot', async () => {
    const owner = await addUser(db, 'owner');
    const dev = await addUser(db, 'device', 'T1');
    await as(db, owner, (tx) => tx.query(`insert into report_settings (id, emails) values ('report', array['o@example.com'])`));
    const mine = await as(db, owner, (tx) => tx.query(`select emails from report_settings`));
    expect(mine.rows).toEqual([{ emails: ['o@example.com'] }]);
    await as(db, owner, (tx) => tx.query(`update report_settings set send_time = '20:00'`));
    // A device is `authenticated` too, so row level security hides the row and refuses writes.
    expect((await as(db, dev, (tx) => tx.query(`select * from report_settings`))).rows).toEqual([]);
    await expect(
      as(db, dev, (tx) => tx.query(`update report_settings set emails = array['x@example.com'] returning id`)).then((r) => {
        if (r.rows.length === 0) throw new Error('no rows updated');
      }),
    ).rejects.toThrow('no rows updated');
    await expect(as(db, dev, (tx) => tx.query(`delete from report_settings`))).resolves.toBeDefined();
    expect((await db.query(`select emails from report_settings`)).rows).toEqual([{ emails: ['o@example.com'] }]);
    await expect(as(db, null, (tx) => tx.query(`select * from report_settings`))).rejects.toThrow(/permission denied/);
  });

  it('does not log report_settings in change_log', async () => {
    await db.query(`insert into report_settings (id) values ('report')`);
    await db.query(`update report_settings set send_time = '20:00'`);
    const r = await db.query(`select count(*)::int as c from change_log where table_name = 'report_settings'`);
    expect(r.rows).toEqual([{ c: 0 }]);
  });

  it('logs a change_log upsert when the settings row changes, so the tablet pulls it', async () => {
    await db.query(`insert into settings (id, payment_methods) values ('settings', array['cash'])`);
    await db.query(`update settings set business_name = 'Roti Kita'`);
    const r = await db.query(
      `select op from change_log where table_name = 'settings' and row_id = 'settings' order by seq desc limit 1`,
    );
    expect(r.rows).toEqual([{ op: 'upsert' }]);
  });

  it('rejects an SST rate above 10000 basis points', async () => {
    await expect(db.query(`insert into settings (id, sst_rate_bp) values ('settings', 10001)`)).rejects.toThrow(
      /settings_sst_rate_max/,
    );
    await db.query(`insert into settings (id, sst_rate_bp) values ('settings', 10000)`);
  });
});
