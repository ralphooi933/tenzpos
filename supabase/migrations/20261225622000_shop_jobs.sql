-- One shop's data must not hold up the others.
--
-- THE CHANGE-LOG LOCK. A tablet asks for "my shop's changes after seq N", so what it needs is that, within one shop, a
-- lower seq never becomes visible after a higher one. It used to get that from one lock for the whole server; now there is
-- one per shop. Why no tablet can miss a change:
--   * every insert into change_log goes through public.log_change() or public.bo_import_commit(), and both call
--     app.change_lock(<the row's shop>) before the insert draws its seq; the lock is held to the end of the transaction;
--   * so two transactions writing shop S's log never overlap between drawing a seq and committing: S's rows become visible
--     in seq order (the sequence has no per-session cache);
--   * every reader (sync_pull, sync_bootstrap) filters change_log by one shop, so the order between shops is never used.
-- tests/server/change-lock.test.ts fails if a new writer or reader breaks one of these.
create function app.change_lock(p_shop uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform pg_advisory_xact_lock(7420001, hashtext(p_shop::text));
end
$$;
revoke all on function app.change_lock(uuid) from public, anon, authenticated, service_role;

select app.patch_function_text('public.log_change()'::regprocedure,
  $find$perform pg_advisory_xact_lock(7420001);$find$,
  $new$if tg_op = 'DELETE' then
    perform app.change_lock(old.shop_id);
  else
    perform app.change_lock(new.shop_id);
  end if;$new$);

-- ---------------------------------------------------------------------------
-- Rate counters: cleared by a nightly job, never inside a caller's own transaction
-- ---------------------------------------------------------------------------
create or replace function app.rate_hit(p_key text, p_limit integer, p_seconds integer) returns boolean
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
  return v_n is not null;
end
$$;
revoke all on function app.rate_hit(text, integer, integer) from public, anon, authenticated, service_role;

-- Counters nobody has hit for a day. A counter somebody is using right now is left for the next night.
create function app.rate_cleanup() returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  delete from app.rate_counters where key in
    (select key from app.rate_counters where window_start < now() - interval '1 day' for update skip locked);
end
$$;
revoke all on function app.rate_cleanup() from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Jobs that go through every shop
-- ---------------------------------------------------------------------------
-- The last run of each job for each shop; a failure stays here until the shop's next good run.
create table app.job_runs (
  job text not null,
  shop_id uuid not null references public.shops (id) on delete cascade,
  at timestamptz not null default now(),
  -- The day (Malaysia) this shop was finished, however it went: the job does not do it twice a night.
  done_on text null,
  ok boolean not null default false,
  error text null,
  primary key (job, shop_id)
);
revoke all on app.job_runs from public, anon, authenticated, service_role;

create function app.job_note(p_job text, p_shop uuid, p_done boolean, p_error text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  insert into app.job_runs as r (job, shop_id, at, done_on, ok, error)
  values (p_job, p_shop, clock_timestamp(), case when p_done then to_char(now() at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD') end,
          p_done and p_error is null, left(p_error, 500))
  on conflict (job, shop_id) do update set at = excluded.at, done_on = coalesce(excluded.done_on, r.done_on), ok = excluded.ok, error = excluded.error;
end
$$;
revoke all on function app.job_note(text, uuid, boolean, text) from public, anon, authenticated, service_role;

-- First-in-first-out points expiry, for all of a shop's members or for some of them. The
-- shop's lock comes first, so nothing is spent between working out what expired and taking it away.
create function app.expire_points_members(p_shop uuid, p_members text[]) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
  v_members integer := 0;
  v_points bigint := 0;
  v_day text := to_char(now() at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD');
  v_rows integer;
begin
  -- Nothing to expire, nothing locked.
  if not exists (select 1 from points_ledger l join members m on m.shop_id = l.shop_id and m.id = l.member_id
                  where l.shop_id = p_shop and l.points > 0 and l.expires_at <= now() and m.points_balance > 0
                    and (p_members is null or l.member_id = any (p_members))) then
    return jsonb_build_object('members', 0, 'points', 0);
  end if;
  perform app.change_lock(p_shop);
  for r in
    with lots as (
      select l.member_id, l.points, l.expires_at,
             coalesce(sum(l.points) over (partition by l.member_id order by l.created_at, l.id
                                          rows between unbounded preceding and 1 preceding), 0) as before
      from points_ledger l where l.shop_id = p_shop and l.points > 0 and (p_members is null or l.member_id = any (p_members))),
    taken as (
      select member_id, -sum(points) as used from points_ledger
       where shop_id = p_shop and points < 0 and (p_members is null or member_id = any (p_members)) group by member_id),
    expired as (
      select lo.member_id, sum(least(lo.points, greatest(0, lo.before + lo.points - coalesce(t.used, 0)))) as amt
      from lots lo left join taken t on t.member_id = lo.member_id
      where lo.expires_at is not null and lo.expires_at <= now()
      group by lo.member_id)
    select e.member_id, least(e.amt, m.points_balance)::integer as amt
    from expired e join members m on m.shop_id = p_shop and m.id = e.member_id
    where least(e.amt, m.points_balance) > 0
  loop
    insert into points_ledger (id, shop_id, member_id, request_id, kind, points, note, payload_hash)
    values (gen_random_uuid()::text, p_shop, r.member_id, 'expire:' || r.member_id || ':' || v_day, 'expire', -r.amt,
            'Points expired', app.request_hash(r.member_id, (-r.amt)::text))
    on conflict (shop_id, request_id) do nothing;
    get diagnostics v_rows = row_count;
    if v_rows > 0 then
      v_members := v_members + 1;
      v_points := v_points + r.amt;
    end if;
  end loop;
  return jsonb_build_object('members', v_members, 'points', v_points);
end
$$;
revoke all on function app.expire_points_members(uuid, text[]) from public, anon, authenticated, service_role;

create or replace function app.expire_points(p_shop uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return app.expire_points_members(p_shop, null);
end
$$;

-- Every shop, in one transaction (to run by hand). A shop that fails is recorded and the others go on. The schedule below
-- uses the procedure, which also commits as it goes.
create or replace function app.run_points_expiry() returns integer
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s record;
  n integer := 0;
begin
  perform app.rate_cleanup();
  for s in select id from shops loop
    begin
      perform app.expire_points(s.id);
      perform app.job_note('points-expiry', s.id, true, null);
    exception when others then
      perform app.job_note('points-expiry', s.id, true, sqlerrm);
    end;
    n := n + 1;
  end loop;
  return n;
end
$$;

-- What the schedule runs: shop by shop, a few hundred members at a time, each piece its own transaction, so no shop waits
-- for another and what is done stays done. It stops after p_seconds; the next run of the night carries on, least recently
-- tried first. (A procedure that commits cannot carry a SET clause, so it names everything with its schema.)
create procedure app.points_expiry_job(p_seconds integer default 100, p_batch integer default 500)
language plpgsql
as $$
declare
  s record;
  v_day text := pg_catalog.to_char(pg_catalog.now() at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD');
  v_stop timestamptz := pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_seconds);
  v_ids text[];
  v_from integer;
  v_error text;
begin
  perform app.rate_cleanup();
  commit;
  for s in select sh.id from public.shops sh left join app.job_runs r on r.job = 'points-expiry' and r.shop_id = sh.id
            where r.done_on is distinct from v_day order by r.at nulls first, sh.id loop
    exit when pg_catalog.clock_timestamp() >= v_stop;
    perform app.job_note('points-expiry', s.id, false, null);
    commit;
    v_error := null;
    v_from := 1;
    begin
      select pg_catalog.array_agg(distinct l.member_id) into v_ids
        from public.points_ledger l join public.members m on m.shop_id = l.shop_id and m.id = l.member_id
       where l.shop_id = s.id and l.points > 0 and l.expires_at <= pg_catalog.now() and m.points_balance > 0;
    exception when query_canceled or others then
      v_error := sqlerrm;
    end;
    while v_error is null and v_from <= coalesce(pg_catalog.cardinality(v_ids), 0) and pg_catalog.clock_timestamp() < v_stop loop
      begin
        perform app.expire_points_members(s.id, v_ids[v_from : v_from + p_batch - 1]);
      exception when query_canceled or others then
        v_error := sqlerrm;
      end;
      commit;
      v_from := v_from + p_batch;
    end loop;
    perform app.job_note('points-expiry', s.id, v_error is not null or v_from > coalesce(pg_catalog.cardinality(v_ids), 0), v_error);
    commit;
  end loop;
end
$$;
revoke all on procedure app.points_expiry_job(integer, integer) from public, anon, authenticated, service_role;

create procedure app.audit_purge_job(p_seconds integer default 100)
language plpgsql
as $$
declare
  s record;
  v_day text := pg_catalog.to_char(pg_catalog.now() at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD');
  v_stop timestamptz := pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_seconds);
  v_n bigint;
  v_error text;
begin
  for s in select sh.id from public.shops sh left join app.job_runs r on r.job = 'audit-purge' and r.shop_id = sh.id
            where r.done_on is distinct from v_day order by r.at nulls first, sh.id loop
    exit when pg_catalog.clock_timestamp() >= v_stop;
    perform app.job_note('audit-purge', s.id, false, null);
    commit;
    v_error := null;
    begin
      v_n := public.audit_purge(s.id);
      insert into public.audit_purge_runs (shop_id, deleted, ok) values (s.id, v_n, true);
    exception when query_canceled or others then
      v_error := sqlerrm;
      insert into public.audit_purge_runs (shop_id, deleted, ok, error) values (s.id, 0, false, pg_catalog.left(v_error, 500));
    end;
    perform app.job_note('audit-purge', s.id, true, v_error);
    commit;
  end loop;
end
$$;
revoke all on procedure app.audit_purge_job(integer) from public, anon, authenticated, service_role;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    -- Every ten minutes for an hour from 00:10 (Malaysia), and from 03:15; a shop done today is skipped.
    execute $q$select cron.schedule('points-expiry', '10-50/10 16 * * *', 'call app.points_expiry_job()')$q$;
    execute $q$select cron.schedule('audit-purge', '15-55/10 19 * * *', 'call app.audit_purge_job()')$q$;
  end if;
end
$$;
