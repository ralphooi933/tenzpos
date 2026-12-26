-- Cheap rate limits kept in the database: one row per key, a fixed window. Used by the public QR calls and device
-- pairing. No API role can see or call any of it.

create table app.rate_counters (
  key text primary key,
  window_start timestamptz not null,
  n integer not null
);
revoke all on app.rate_counters from public, anon, authenticated, service_role;

-- Counts one hit on p_key; false when the key already had p_limit hits in this window (a refused hit is not written).
create function app.rate_hit(p_key text, p_limit integer, p_seconds integer) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_window timestamptz := to_timestamp(floor(extract(epoch from now()) / p_seconds) * p_seconds);
  v_n integer;
begin
  insert into app.rate_counters as c (key, window_start, n) values (p_key, v_window, 1)
  on conflict (key) do update
    set window_start = excluded.window_start, n = case when c.window_start = excluded.window_start then c.n + 1 else 1 end
    where c.window_start <> excluded.window_start or c.n < p_limit
  returning n into v_n;
  -- Clean-up without a cron job: now and then, a new window also drops the counters nobody has hit for a day.
  if v_n = 1 and random() < 0.02 then
    delete from app.rate_counters where window_start < now() - interval '1 day';
  end if;
  return v_n is not null;
end
$$;
revoke all on function app.rate_hit(text, integer, integer) from public, anon, authenticated, service_role;

