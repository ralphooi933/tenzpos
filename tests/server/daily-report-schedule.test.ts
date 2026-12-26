import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { sharedServer } from './harness';

const MIGRATION = join(import.meta.dirname, '..', '..', 'supabase', 'migrations', '20261126000200_daily_report_schedule.sql');

describe('daily report schedule and alert throttle (SQL)', () => {
  let db: PGlite;
  const server = sharedServer({ supabaseDefaults: true });

  beforeEach(async () => {
    db = server();
    // PGlite has neither Supabase Vault nor pg_net: stand-ins with the same names and shapes.
    await db.exec(`
      create schema if not exists vault;
      create table if not exists vault.decrypted_secrets (name text primary key, decrypted_secret text);
      create schema if not exists net;
      create table if not exists net.calls (url text, body jsonb, headers jsonb, timeout_milliseconds integer);
      create or replace function net.http_post(
        url text, body jsonb default '{}', params jsonb default '{}',
        headers jsonb default '{}', timeout_milliseconds integer default 5000
      ) returns bigint language plpgsql as $f$
      begin
        insert into net.calls values (url, body, headers, timeout_milliseconds);
        return 42;
      end $f$;
      truncate vault.decrypted_secrets, net.calls;`);
  });

  const secrets = (url: string | null, secret: string | null) =>
    db.query(`insert into vault.decrypted_secrets (name, decrypted_secret) values ('daily_report_url', $1), ('daily_report_cron_secret', $2)`, [url, secret]);
  const calls = async () => (await db.query<{ url: string; body: unknown; headers: Record<string, string>; timeout_milliseconds: number }>(`select * from net.calls`)).rows;

  describe('schedule_daily_report()', () => {
    it('posts a scheduled run to the function URL with the cron secret, both read from the vault', async () => {
      await secrets('https://proj.example.test/functions/v1/daily-report', 'cron_TEST_SENTINEL_SECRET');
      const r = await db.query<{ id: number }>(`select schedule_daily_report() as id`);
      expect(Number(r.rows[0]!.id)).toBe(42);
      const c = await calls();
      expect(c).toHaveLength(1);
      expect(c[0]!.url).toBe('https://proj.example.test/functions/v1/daily-report');
      expect(c[0]!.body).toEqual({ mode: 'scheduled' });
      expect(c[0]!.headers).toEqual({ 'Content-Type': 'application/json', 'x-cron-secret': 'cron_TEST_SENTINEL_SECRET' });
    });

    it('waits long enough for a whole run: pg_net times out after the function budget, not its 5 second default', async () => {
      await secrets('https://proj.example.test/functions/v1/daily-report', 's');
      await db.query(`select schedule_daily_report()`);
      expect((await calls())[0]!.timeout_milliseconds).toBe(90_000);
    });

    it('refuses to run, and calls nothing, when either secret is missing', async () => {
      await expect(db.query(`select schedule_daily_report()`)).rejects.toThrow(/rejected: daily report schedule is not configured/);
      await secrets('https://proj.example.test/functions/v1/daily-report', null);
      await expect(db.query(`select schedule_daily_report()`)).rejects.toThrow(/not configured/);
      await db.query(`truncate vault.decrypted_secrets`);
      await secrets(null, 's');
      await expect(db.query(`select schedule_daily_report()`)).rejects.toThrow(/not configured/);
      expect(await calls()).toHaveLength(0);
    });

    it('never leaks the secret into an error message', async () => {
      await db.query(`insert into vault.decrypted_secrets values ('daily_report_cron_secret', 'cron_TEST_SENTINEL_SECRET')`);
      const err = await db.query(`select schedule_daily_report()`).catch((e: unknown) => String(e));
      expect(err).not.toContain('cron_TEST_SENTINEL_SECRET');
    });
  });

  describe('report_alert_claim(): at most one alert an hour', () => {
    const claim = async (now: string) =>
      (await db.query<{ r: boolean }>(`select report_alert_claim($1::timestamptz) as r`, [now])).rows[0]!.r;

    it('lets the first alert through, then none for an hour, then one again', async () => {
      expect(await claim('2026-11-27T13:00:00Z')).toBe(true);
      expect(await claim('2026-11-27T13:15:00Z')).toBe(false);
      expect(await claim('2026-11-27T13:59:59Z')).toBe(false);
      expect(await claim('2026-11-27T14:00:00Z')).toBe(true);
      expect(await claim('2026-11-27T14:30:00Z')).toBe(false);
    });

    it('lets exactly one of two overlapping claims win', async () => {
      const r = await Promise.all([claim('2026-11-27T13:00:00Z'), claim('2026-11-27T13:00:00Z')]);
      expect(r.filter(Boolean)).toHaveLength(1);
    });

    const release = async (now: string) =>
      db.query(`select report_alert_release($1::timestamptz)`, [now]);
    const status = async (now: string) => (await db.query<{ r: boolean }>(`select report_alert_claim($1::timestamptz) as r`, [now])).rows[0]!.r;

    it('hands the hour back when the claimed alert could not be sent', async () => {
      expect(await claim('2026-11-27T13:00:00Z')).toBe(true);
      await release('2026-11-27T13:00:00Z');
      expect(await status('2026-11-27T13:05:00Z')).toBe(true); // allowed again
    });

    it('restores the previous alert time, so an earlier delivered alert still throttles', async () => {
      expect(await claim('2026-11-27T12:00:00Z')).toBe(true); // delivered
      expect(await claim('2026-11-27T13:00:00Z')).toBe(true); // an hour on, claimed but failed
      await release('2026-11-27T13:00:00Z');
      expect(await status('2026-11-27T12:30:00Z')).toBe(false); // 12:00 still counts
      expect(await status('2026-11-27T13:00:00Z')).toBe(true);
    });

    it('releases only its own claim', async () => {
      expect(await claim('2026-11-27T13:00:00Z')).toBe(true);
      await release('2026-11-27T12:00:00Z'); // someone else's, or a stale one
      expect(await status('2026-11-27T13:10:00Z')).toBe(false);
    });

    it('keeps its state in a table that only the definer functions touch', async () => {
      await claim('2026-11-27T13:00:00Z');
      expect((await db.query(`select id, last_sent_at from report_alerts`)).rows).toHaveLength(1);
      for (const role of ['anon', 'authenticated']) {
        for (const priv of ['select', 'insert', 'update', 'delete']) {
          const r = await db.query<{ ok: boolean }>(`select has_table_privilege($1, 'public.report_alerts', $2) as ok`, [role, priv]);
          expect(r.rows[0]!.ok, `${role} ${priv}`).toBe(false);
        }
      }
    });
  });

  describe('grants and search_path', () => {
    const sigs = ['schedule_daily_report()', 'report_alert_claim(timestamptz)', 'report_alert_release(timestamptz)'];

    it('are closed to public, anon and authenticated, open to service_role', async () => {
      const can = async (role: string, sig: string) =>
        (await db.query<{ ok: boolean }>(`select has_function_privilege($1, $2, 'execute') as ok`, [role, sig])).rows[0]!.ok;
      for (const sig of sigs) {
        for (const role of ['public', 'anon', 'authenticated']) expect(await can(role, sig), `${role} ${sig}`).toBe(false);
        expect(await can('service_role', sig), sig).toBe(true);
      }
    });

    it('every security definer function of the daily report pins search_path = pg_catalog, public, pg_temp', async () => {
      const r = await db.query<{ proname: string; proconfig: string[] | null }>(
        `select proname, proconfig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.prosecdef and (proname like 'report\\_%' or proname = 'schedule_daily_report')`,
      );
      expect(r.rows.map((x) => x.proname).sort()).toEqual(
        ['report_alert_claim', 'report_alert_claim', 'report_alert_release', 'report_alert_release', 'report_claim', 'report_confirm', 'report_confirm_claim', 'report_device_claim', 'report_device_release', 'report_finish', 'report_recipients', 'report_snapshot', 'report_test_claim', 'schedule_daily_report'],
      );
      for (const x of r.rows) expect(x.proconfig, x.proname).toContain('search_path=pg_catalog, public, pg_temp');
    });
  });

  describe('the migration file', () => {
    const code = readFileSync(MIGRATION, 'utf8')
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n');

    it('does not schedule the job or create an extension: that is a one-time step, and PGlite has no pg_cron', () => {
      expect(code).not.toMatch(/cron\.schedule/i);
      expect(code).not.toMatch(/create\s+extension/i);
    });

    it('documents the one-time schedule step in its comments', () => {
      const text = readFileSync(MIGRATION, 'utf8');
      expect(text).toContain(`select cron.schedule('daily-report', '*/15 * * * *', 'select schedule_daily_report()')`);
    });
  });
});
