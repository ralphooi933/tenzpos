-- Tablet "Save today's report to Drive" runs, counted per Malaysia business day for the whole shop,
-- so a tablet cannot hammer the Drive upload. These runs never touch report_runs: they do not mark a
-- day delivered and do not use the email or update cap.
--
-- report_device_claim(p_date, p_limit, p_now) -> true when a slot was taken, false when the day's limit is reached.
-- report_device_release(p_date)               -> gives a slot back after a failed upload.
-- Both are called by the daily-report Edge Function with the service role only.
create table report_device_runs (
  business_date date primary key,
  runs integer not null default 0 check (runs >= 0),
  updated_at timestamptz not null default now()
);
alter table report_device_runs enable row level security;
revoke all on report_device_runs from public, anon, authenticated;

create function report_device_claim(p_date date, p_limit integer, p_now timestamptz) returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_runs integer;
begin
  insert into report_device_runs (business_date, runs, updated_at) values (p_date, 0, p_now)
    on conflict (business_date) do nothing;
  update report_device_runs set runs = runs + 1, updated_at = p_now
   where business_date = p_date and runs < p_limit
  returning runs into v_runs;
  return v_runs is not null;
end
$$;

create function report_device_release(p_date date) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  update report_device_runs set runs = greatest(runs - 1, 0) where business_date = p_date;
end
$$;

revoke execute on function report_device_claim(date, integer, timestamptz) from public, anon, authenticated;
revoke execute on function report_device_release(date) from public, anon, authenticated;
grant execute on function report_device_claim(date, integer, timestamptz) to service_role;
grant execute on function report_device_release(date) to service_role;
