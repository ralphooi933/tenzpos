-- What runs the daily report every 15 minutes, and the alert throttle.
--
-- Scheduling is Supabase pg_cron + pg_net (free, inside the project, exactly every 15 minutes; Vercel
-- Hobby only allows daily crons). schedule_daily_report() is what the cron job calls: it reads the
-- Edge Function URL and the shared secret from Supabase Vault and posts one scheduled run.
--
-- ONE-TIME SETUP, done by hand in the Supabase SQL editor (never in a migration: pg_cron and pg_net
-- are Supabase extensions that PGlite, which the tests use, does not have, so this file only defines
-- functions and works without them):
--
--   select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/daily-report', 'daily_report_url');
--   select vault.create_secret('<the same CRON_SECRET the function has>', 'daily_report_cron_secret');
--   select cron.schedule('daily-report', '*/15 * * * *', 'select schedule_daily_report()');
--
-- (Enable the pg_cron and pg_net extensions under Database > Extensions first.) To stop the report
-- altogether: select cron.unschedule('daily-report');

-- ---------------------------------------------------------------------------
-- The cron job's target. Raises (so cron.job_run_details shows the failure) when a secret is missing.
-- The secret itself is never put in an error message. The 90 s timeout covers a whole run: up to 3
-- sends at 15 s each (the Resend client timeout) plus one alert email, with headroom.
-- ---------------------------------------------------------------------------
create function schedule_daily_report() returns bigint
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_url text;
  v_secret text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'daily_report_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'daily_report_cron_secret';
  if coalesce(v_url, '') = '' or coalesce(v_secret, '') = '' then
    raise exception 'rejected: daily report schedule is not configured (vault secrets daily_report_url and daily_report_cron_secret)';
  end if;
  return net.http_post(
    url := v_url,
    body := '{"mode":"scheduled"}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', v_secret),
    timeout_milliseconds := 90000
  );
end
$$;

-- ---------------------------------------------------------------------------
-- Failure alert throttle: one row, the time of the last alert. report_alert_claim says whether an
-- alert may go out now (none in the previous hour) and, if so, records that it did. The single
-- upsert makes two overlapping runs agree on exactly one winner. The claim is made before the email is
-- sent; if the send fails, report_alert_release hands the hour back (restoring the previous alert time),
-- so the next failure can alert.
-- ---------------------------------------------------------------------------
create table report_alerts (
  id text primary key check (id = 'alert'),
  last_sent_at timestamptz not null,
  prev_sent_at timestamptz null -- what last_sent_at was before the latest claim, for the release
);
alter table report_alerts enable row level security;
-- No policy and no grant: only report_alert_claim (security definer) reads or writes it.
revoke all on report_alerts from public, anon, authenticated;

create function report_alert_claim(p_now timestamptz default now()) returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  insert into report_alerts (id, last_sent_at) values ('alert', p_now)
  on conflict (id) do update set prev_sent_at = report_alerts.last_sent_at, last_sent_at = excluded.last_sent_at
    where report_alerts.last_sent_at <= p_now - interval '1 hour';
  return found;
end
$$;

-- Undoes the claim made at exactly p_now (and only that one: a newer claim by another run is left alone).
create function report_alert_release(p_now timestamptz) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  update report_alerts set last_sent_at = coalesce(prev_sent_at, '-infinity'::timestamptz), prev_sent_at = null
  where id = 'alert' and last_sent_at = p_now;
end
$$;

revoke execute on function schedule_daily_report() from public, anon, authenticated;
revoke execute on function report_alert_claim(timestamptz) from public, anon, authenticated;
revoke execute on function report_alert_release(timestamptz) from public, anon, authenticated;
grant execute on function schedule_daily_report() to service_role;
grant execute on function report_alert_claim(timestamptz) to service_role;
grant execute on function report_alert_release(timestamptz) to service_role;
