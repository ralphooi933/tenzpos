-- Limits on moving a Solo shop to a server, and what a moved shop must look like.

-- The numbers an operator may change. TenzPOS's own server keeps the defaults; a self-hosted server has no account totals.
alter table app.deployment_config
  add column import_slots integer not null default 2,                       -- commits at work at once, on the whole server
  add column import_max_bytes bigint not null default 314572800,            -- one move: 300 MB
  add column import_trial_bytes bigint not null default 629145600,          -- an account with no paid shop, per year: 600 MB
  add column import_trial_count integer not null default 3,                 --   and this many finished moves
  add column import_paid_bytes bigint not null default 3221225472,          -- an account with a paid shop, per year: 3 GB
  add column import_paid_count integer not null default 12;

alter table app.import_jobs
  -- Which tablet is the moved one: a random key the tablet keeps and no backup carries, and the device id it took.
  add column switched_at timestamptz null,
  add column switched_key text null,
  add column switched_device text null,
  -- What was taken but did not add up, so the owner hears it again when the answer is asked for twice.
  add column warnings jsonb not null default '[]';

-- What an account imported into shops that have since been removed. The hosted rule "one free trial per account" is what
-- stops one person having many accounts' worth; this only adds up what one account brought in.
create table app.import_past (
  user_id uuid not null,
  bytes bigint not null,
  at timestamptz not null
);
revoke all on app.import_past from public, anon, authenticated, service_role;

create function app.import_job_removed() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if old.status = 'done' then
    insert into app.import_past (user_id, bytes, at)
    values (old.started_by, coalesce((select sum(c.bytes) from app.import_chunks c where c.job_id = old.id), 0), old.updated_at);
  end if;
  return old;
end
$$;
revoke all on function app.import_job_removed() from public, anon, authenticated, service_role;
create trigger import_job_removed before delete on app.import_jobs for each row execute function app.import_job_removed();

-- Commits refused lately. A first refusal costs nothing; after that each one makes the next try wait longer.
create table app.import_refusals (
  user_id uuid primary key,
  n integer not null,
  at timestamptz not null
);
revoke all on app.import_refusals from public, anon, authenticated, service_role;

create function app.import_refused(p_user uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  insert into app.import_refusals as r (user_id, n, at) values (p_user, 1, now())
  on conflict (user_id) do update set n = case when r.at < now() - interval '1 hour' then 1 else r.n + 1 end, at = now();
end
$$;

/* Why this account may not bring in more, or null. p_more: whether one more finished move is being asked for. */
create function app.import_over(p_user uuid, p_more boolean) returns text
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c app.deployment_config;
  v_paid boolean;
  v_bytes bigint;
  v_count bigint;
begin
  select * into c from app.deployment_config;
  if c.billing_mode = 'selfhost' then
    return null;
  end if;
  v_paid := exists (select 1 from shop_members m join shops s on s.id = m.shop_id
                     where m.user_id = p_user and m.role = 'owner' and s.plan in ('monthly', 'yearly') and s.plan_status = 'active');
  -- Everything waiting and everything a finished move brought in during the last year.
  select coalesce(sum(k.bytes), 0) into v_bytes from app.import_chunks k join app.import_jobs o on o.id = k.job_id
   where o.started_by = p_user and o.updated_at > now() - interval '365 days';
  v_bytes := v_bytes + coalesce((select sum(p.bytes) from app.import_past p where p.user_id = p_user and p.at > now() - interval '365 days'), 0);
  select count(*) into v_count from app.import_jobs o where o.started_by = p_user and o.status = 'done' and o.updated_at > now() - interval '365 days';
  v_count := v_count + (select count(*) from app.import_past p where p.user_id = p_user and p.at > now() - interval '365 days');
  if v_bytes > (case when v_paid then c.import_paid_bytes else c.import_trial_bytes end)
     or (p_more and v_count >= (case when v_paid then c.import_paid_count else c.import_trial_count end)) then
    return case when v_paid then 'this account has moved as much as it can this year; write to us'
                else 'this account has moved as much as a free trial can; subscribe, or write to us' end;
  end if;
  return null;
end
$$;

/* The job, locked, when the caller owns its shop. Someone else's job and no job at all are told apart by nobody. A job
   another request is working on is not waited for. */
create or replace function app.import_job(p_job text) returns app.import_jobs
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  j app.import_jobs;
begin
  if p_job ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    -- Ownership first, so a stranger cannot take the lock and get in the owner's way.
    select * into j from app.import_jobs where id = p_job::uuid;
    if j.id is not null then
      perform app.import_owner(j.shop_id);
      begin
        select * into j from app.import_jobs where id = j.id for update nowait;
      exception when lock_not_available then
        raise exception 'rejected: the server is busy with this move, try again in a minute';
      end;
    end if;
  end if;
  if j.id is null then
    raise exception 'rejected: not owner';
  end if;
  return j;
end
$$;

create or replace function public.bo_import_start(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_shop uuid;
  v_source uuid;
  v_why text;
  j app.import_jobs;
begin
  if coalesce(p ->> 'shop', '') !~ c_uuid then
    raise exception 'rejected: not owner';
  end if;
  v_shop := (p ->> 'shop')::uuid;
  perform app.import_owner(v_shop);
  if coalesce(p ->> 'source', '') !~ c_uuid then
    raise exception 'rejected: bad payload';
  end if;
  v_source := (p ->> 'source')::uuid;
  if not app.rate_hit('import:start:' || auth.uid()::text, 30, 3600) then
    raise exception 'rejected: too many tries, wait an hour';
  end if;
  perform public.import_cleanup();
  perform 1 from shops where id = v_shop for update;
  select * into j from app.import_jobs where shop_id = v_shop;
  if j.id is not null and (j.status = 'done' or j.source_shop <> v_source) then
    raise exception 'rejected: a shop takes one import';
  end if;
  v_why := app.import_blocker(v_shop);
  if v_why is not null then
    raise exception 'rejected: %', v_why;
  end if;
  if j.id is null then
    if (select created_at from shops where id = v_shop) < now() - interval '7 days' then
      raise exception 'rejected: make a new shop for the move';
    end if;
    v_why := app.import_over(auth.uid(), true);
    if v_why is not null then
      raise exception 'rejected: %', v_why;
    end if;
    insert into app.import_jobs (shop_id, started_by, source_shop) values (v_shop, auth.uid(), v_source) returning * into j;
  end if;
  return jsonb_build_object('jobId', j.id, 'shopId', j.shop_id, 'chunks', coalesce(
    (select jsonb_agg(jsonb_build_object('table', c.tbl, 'seq', c.seq, 'hash', c.hash)) from app.import_chunks c where c.job_id = j.id), '[]'::jsonb));
end
$$;

create or replace function public.bo_import_chunk(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c_max_chunk constant bigint := 4 * 1024 * 1024;
  c_max_rows constant bigint := 1000000;
  j app.import_jobs;
  t app.import_tables;
  v_rows jsonb := p -> 'rows';
  v_n integer;
  v_bytes bigint;
  v_seq integer;
  v_why text;
  v_state text;
  v_message text;
begin
  j := app.import_job(p ->> 'job');
  if j.status <> 'uploading' then
    raise exception 'rejected: a shop takes one import';
  end if;
  if not app.rate_hit('import:chunk:' || auth.uid()::text, 1200, 60) then
    raise exception 'rejected: too fast, wait a minute';
  end if;
  -- From here a refusal is an answer, not an error: an error would also undo the count of this try.
  begin
    select * into t from app.import_tables where tbl = p ->> 'table';
    if t.tbl is null then
      raise exception 'rejected: that table is not part of a move (is the server older than the app?)';
    end if;
    if coalesce(p ->> 'seq', '') !~ '^[0-9]{1,4}$' or coalesce(p ->> 'hash', '') !~ '^[0-9a-f]{64}$'
       or coalesce(jsonb_typeof(v_rows), '') <> 'array' then
      raise exception 'rejected: bad payload';
    end if;
    v_seq := (p ->> 'seq')::integer;
    v_n := jsonb_array_length(v_rows);
    v_bytes := octet_length(v_rows::text);
    if v_n < 1 or v_n > 1000 or v_bytes > c_max_chunk then
      raise exception 'rejected: piece too large';
    end if;
    -- Each row an object with only this table's columns, and no single row or value out of proportion.
    if exists (select 1 from jsonb_array_elements(v_rows) e where jsonb_typeof(e) <> 'object') then
      raise exception 'rejected: bad row';
    end if;
    if exists (select 1 from jsonb_array_elements(v_rows) e, jsonb_object_keys(e) k where k <> all (t.cols)) then
      raise exception 'rejected: unknown column (is the server older than the app?)';
    end if;
    if exists (select 1 from jsonb_array_elements(v_rows) e
                where octet_length((e - t.images)::text) > 200000 or octet_length(e::text) > 3200000) then
      raise exception 'rejected: a row is too large';
    end if;
    insert into app.import_chunks (job_id, tbl, seq, hash, rows, n, bytes)
    values (j.id, t.tbl, v_seq, p ->> 'hash', v_rows, v_n, v_bytes)
    on conflict (job_id, tbl, seq) do update set hash = excluded.hash, rows = excluded.rows, n = excluded.n, bytes = excluded.bytes;
    -- One move, and everything this account has brought in, so shops and years cannot be used to fill the database.
    if (select sum(c.bytes) from app.import_chunks c where c.job_id = j.id) > (select d.import_max_bytes from app.deployment_config d)
       or (select sum(c.n) from app.import_chunks c where c.job_id = j.id) > c_max_rows then
      raise exception 'rejected: too much data for one move';
    end if;
    v_why := app.import_over(auth.uid(), false);
    if v_why is not null then
      raise exception 'rejected: %', v_why;
    end if;
  exception
    when sqlstate 'PT402' then
      raise;
    when others then
      get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
      return jsonb_build_object('ok', false, 'problem',
        case when v_message like 'rejected: %' then substr(v_message, 11) else 'the data could not be read (' || v_state || ')' end);
  end;
  update app.import_jobs set updated_at = now() where id = j.id;
  return jsonb_build_object('ok', true);
end
$$;

create or replace function public.bo_import_commit(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
set statement_timeout = '10min'
set lock_timeout = '3s'
as $$
declare
  j app.import_jobs;
  t app.import_tables;
  l record;
  v_shop uuid;
  v_why text;
  v_summary jsonb;
  v_expected jsonb := p -> 'expected';
  v_diff jsonb;
  v_table text := '';
  v_cols text;
  v_present text[];
  v_order text;
  v_state text;
  v_message text;
  v_why_over text;
  v_slots integer;
  v_wait integer;
  v_got boolean := false;
  v_bytes bigint;
  v_warnings jsonb := '[]'::jsonb;
  v_n bigint;
  v_credit bigint;
  v_points bigint;
begin
  j := app.import_job(p ->> 'job');
  v_shop := j.shop_id;
  if j.status = 'done' then
    return jsonb_build_object('ok', true, 'already', true, 'summary', j.summary, 'fingerprint', j.fingerprint, 'warnings', j.warnings);
  end if;
  if coalesce(jsonb_typeof(p -> 'chunks'), '') <> 'array' or coalesce(jsonb_typeof(v_expected), '') <> 'object'
     or coalesce(p ->> 'fingerprint', '') !~ '^[0-9a-f]{64}$' then
    raise exception 'rejected: bad payload';
  end if;
  if not app.rate_hit('import:commit:' || auth.uid()::text, 30, 3600) then
    raise exception 'rejected: too many tries, wait an hour';
  end if;
  select ceil(extract(epoch from r.at + make_interval(secs => least(30 * power(2, least(r.n, 10) - 1), 900)) - now()) / 60.0) into v_wait
    from app.import_refusals r where r.user_id = auth.uid() and r.n >= 2 and r.at > now() - interval '1 hour';
  if v_wait > 0 then
    return jsonb_build_object('ok', false, 'problem', format('the last tries were refused; wait %s min, then try again', v_wait));
  end if;
  -- One commit at a time for an account, and only a few for the whole server; nobody queues for a turn holding a connection.
  if pg_try_advisory_xact_lock(7420020, hashtext(auth.uid()::text)) then
    select d.import_slots into v_slots from app.deployment_config d;
    for i in 1 .. v_slots loop
      v_got := pg_try_advisory_xact_lock(7420021, i);
      exit when v_got;
    end loop;
  end if;
  if not v_got then
    return jsonb_build_object('ok', false, 'problem', 'the server is busy, try again in a minute');
  end if;
  v_why_over := app.import_over(auth.uid(), true);
  if v_why_over is not null then
    raise exception 'rejected: %', v_why_over;
  end if;
  perform 1 from shops where id = v_shop for update;
  v_why := app.import_blocker(v_shop);
  if v_why is not null then
    raise exception 'rejected: %', v_why;
  end if;

  -- Exactly the pieces the tablet has now: older ones go, and every listed one must be here with the same content.
  delete from app.import_chunks c where c.job_id = j.id and not exists (
    select 1 from jsonb_array_elements(p -> 'chunks') e where e ->> 'table' = c.tbl and e ->> 'seq' = c.seq::text);
  if exists (select 1 from jsonb_array_elements(p -> 'chunks') e where not exists (
       select 1 from app.import_chunks c where c.job_id = j.id and c.tbl = e ->> 'table' and c.seq::text = e ->> 'seq' and c.hash = e ->> 'hash')) then
    return jsonb_build_object('ok', false, 'problem', 'some pieces did not arrive');
  end if;

  begin
    insert into app.import_writing (txid, shop_id) values (txid_current(), v_shop);
    -- What making the shop put there gives way to the tablet's own. The audit log is only added to.
    for t in select * from app.import_tables where tbl <> 'audit_log' order by ord desc loop
      v_table := t.tbl;
      -- What a working shop cannot do without stays when the file brings none of it (and the answer says so).
      if t.tbl in ('outlets', 'shop_roles', 'payment_types', 'settings')
         and not exists (select 1 from app.import_chunks c where c.job_id = j.id and c.tbl = t.tbl) then
        v_warnings := v_warnings || to_jsonb(format('the copy had no %s, so the new shop keeps its own', replace(t.tbl, '_', ' ')));
        continue;
      end if;
      execute format('delete from public.%I where shop_id = $1', t.tbl) using v_shop;
    end loop;
    delete from change_log where shop_id = v_shop;

    -- A primary key that is not per shop must hold a UUID (which gets a new one), never other text chosen by the file: such
    -- a value could be another shop's id. Checked before anything is written.
    for l in
      select c.relname as tbl, a.attname as col
        from pg_index i
        join pg_class c on c.oid = i.indrelid
        join app.import_tables it on it.tbl = c.relname
        join pg_attribute a on a.attrelid = c.oid and a.attnum = any (i.indkey)
       where i.indisprimary and c.relnamespace = 'public'::regnamespace and a.atttypid = 'text'::regtype
         and not exists (select 1 from pg_attribute s where s.attrelid = c.oid and s.attname = 'shop_id' and s.attnum = any (i.indkey))
    loop
      v_table := l.tbl;
      if exists (select 1 from app.import_chunks c, jsonb_array_elements(c.rows) e
                  where c.job_id = j.id and c.tbl = l.tbl
                    and coalesce(e ->> l.col, '') !~ '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}') then
        raise exception 'rejected: an id in the file is not a proper id';
      end if;
    end loop;

    -- The database also reads a uuid written without dashes, which the new-id pass would not see: the file would keep an id
    -- of its own choosing. Every uuid column must be written the usual way.
    for l in
      select it.tbl, a.attname as col
        from app.import_tables it
        join pg_attribute a on a.attrelid = ('public.' || it.tbl)::regclass and a.attname = any (it.mapped)
       where a.atttypid in ('uuid'::regtype, 'uuid[]'::regtype)
    loop
      v_table := l.tbl;
      if exists (select 1 from app.import_chunks c, jsonb_array_elements(c.rows) e,
                   jsonb_array_elements_text(case jsonb_typeof(e -> l.col) when 'array' then e -> l.col else jsonb_build_array(e -> l.col) end) v
                  where c.job_id = j.id and c.tbl = l.tbl and e ? l.col
                    and v !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') then
        raise exception 'rejected: an id in the file is not a proper id';
      end if;
    end loop;

    for t in select * from app.import_tables order by ord loop
      v_table := t.tbl;
      -- Only the columns the file has: the rest get the database's own defaults (an older app knows fewer columns).
      select array_agg(c order by o) into v_present from unnest(t.cols) with ordinality u(c, o)
       where c <> all (t.users)
         and exists (select 1 from app.import_chunks k, jsonb_array_elements(k.rows) e where k.job_id = j.id and k.tbl = t.tbl and e ? c);
      continue when v_present is null;
      select string_agg(format('%I', c), ', ') into v_cols from unnest(v_present) c;
      -- A base variant goes in before the clearance copies that point at it.
      v_order := case when t.tbl = 'variants' then 'order by (r.x ->> ''clearance_of_variant_id'') is not null, r.c, r.i' else 'order by r.c, r.i' end;
      execute format(
        'insert into public.%1$I (shop_id, %2$s%4$s)
         select $1, %3$s%5$s
           from (select c.seq as c, e.i, e.x from app.import_chunks c cross join lateral jsonb_array_elements(c.rows) with ordinality e(x, i)
                  where c.job_id = $2 and c.tbl = %1$L) r
           cross join lateral jsonb_populate_record(null::public.%1$I, app.import_row($1, r.x, $3, $4)) n
          %6$s',
        t.tbl, v_cols,
        (select string_agg(format('n.%I', c), ', ') from unnest(v_present) c),
        case when t.tbl = 'audit_log' then ', imported' else '' end,
        case when t.tbl = 'audit_log' then ', true' else '' end,
        v_order)
      using v_shop, j.id, t.mapped, t.users;
    end loop;
    v_table := '';

    v_table := 'staff';
    if not exists (select 1 from staff where shop_id = v_shop and role = 'owner' and active) then
      raise exception 'rejected: the shop has no owner PIN';
    end if;
    if exists (select 1 from staff s where s.shop_id = v_shop and s.pin <> '{}'::jsonb and not (
                 coalesce(jsonb_typeof(s.pin -> 'iterations'), '') = 'number'
                 and (s.pin ->> 'iterations')::numeric between 1000 and 1000000
                 and coalesce(s.pin ->> 'saltB64', '') ~ '^[A-Za-z0-9+/=]{1,88}$'
                 and coalesce(s.pin ->> 'hashB64', '') ~ '^[A-Za-z0-9+/=]{1,88}$')) then
      raise exception 'rejected: bad staff PIN record';
    end if;
    if exists (select 1 from staff_approval_keys where shop_id = v_shop and octet_length(key) <> 32) then
      raise exception 'rejected: bad staff PIN record';
    end if;
    v_table := 'shop_roles';
    if exists (select 1 from shop_roles r, unnest(r.permissions) x where r.shop_id = v_shop and x not in (select key from permission_catalogue)) then
      raise exception 'rejected: unknown permission';
    end if;
    -- Pictures: embedded, or in this shop's own folder.
    v_table := 'items';
    for l in
      select photo_url as u, '[A-Za-z0-9._-]{1,120}' as f from items where shop_id = v_shop
      union all select promotion_image, '[A-Za-z0-9._-]{1,120}' from campaigns where shop_id = v_shop
      union all select qr_image_url, '[A-Za-z0-9._-]{1,120}' from payment_types where shop_id = v_shop
    loop
      if l.u is not null and l.u <> ''
         and l.u !~ '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$'
         and l.u !~ ('^https?://[^?#\s"''<>]+/storage/v1/object/public/product-photos/' || v_shop::text || '/' || l.f || '$') then
        raise exception 'rejected: a picture points somewhere else';
      end if;
    end loop;
    v_table := 'settings';
    if (select count(*) from settings where shop_id = v_shop) <> 1 then
      raise exception 'rejected: the copy does not have one set of shop settings';
    end if;
    v_table := 'outlets';
    if not exists (select 1 from outlets where shop_id = v_shop and is_default and active) then
      raise exception 'rejected: the copy has no main outlet';
    end if;
    v_table := 'payment_types';
    if not exists (select 1 from payment_types where shop_id = v_shop and active) then
      raise exception 'rejected: the copy has no way to pay';
    end if;
    -- Balances are only ever moved by their history (which cannot be edited), so a difference means damaged or altered
    -- data. An old shop could hold an honest one, so it is taken and reported. Only a balance no real member could hold
    -- with no history at all behind it (over RM 10,000 of credit, or a million points) is refused.
    v_table := 'members';
    select count(*) filter (where (c.total is null and abs(m.credit_balance_sen::bigint) > 1000000)
                               or (q.total is null and abs(m.points_balance::bigint) > 1000000)),
           count(*) filter (where m.credit_balance_sen <> coalesce(c.total, 0)),
           count(*) filter (where m.points_balance <> coalesce(q.total, 0))
      into v_n, v_credit, v_points
      from members m
      left join (select member_id, sum(amount_sen) as total from credit_ledger where shop_id = v_shop group by member_id) c on c.member_id = m.id
      left join (select member_id, sum(points) as total from points_ledger where shop_id = v_shop group by member_id) q on q.member_id = m.id
     where m.shop_id = v_shop;
    if v_n > 0 then
      raise exception 'rejected: some members have very large store credit or points with no history behind them';
    end if;
    if v_credit > 0 then
      v_warnings := v_warnings || to_jsonb(format('the store credit of %s member(s) does not match their history; check it in Members', v_credit));
    end if;
    if v_points > 0 then
      v_warnings := v_warnings || to_jsonb(format('the points of %s member(s) do not match their history; check them in Members', v_points));
    end if;
    v_table := '';
    set constraints all immediate;

    v_summary := app.import_summary(v_shop, true);
    select coalesce(jsonb_agg(jsonb_build_object('key', k, 'tablet', v_expected -> k, 'server', v_summary -> k) order by k), '[]'::jsonb)
      into v_diff
      from (select jsonb_object_keys(v_expected) union select jsonb_object_keys(v_summary)) u(k)
     where (v_expected -> k) is distinct from (v_summary -> k);
    if v_diff <> '[]'::jsonb then
      raise exception using errcode = 'TZ001', message = 'the totals differ';
    end if;

    -- The change log, so tablets pull the shop as if it had been made here. This shop's lock only: no other shop waits.
    perform app.change_lock(v_shop);
    for t in select it.* from app.import_tables it
              where exists (select 1 from pg_trigger g where g.tgrelid = ('public.' || it.tbl)::regclass
                              and g.tgfoid = 'public.log_change()'::regprocedure) order by it.ord loop
      execute format('insert into change_log (shop_id, table_name, row_id, op) select shop_id, %L, id, ''upsert'' from public.%I where shop_id = $1%s',
                     t.tbl, t.tbl,
                     case when t.tbl = 'stock_movements'
                          then ' and type in (''adjustment'', ''transfer_out'', ''transfer_in'', ''transfer_return'', ''transfer_loss'')' else '' end)
        using v_shop;
    end loop;
    delete from app.import_writing where txid = txid_current();
  exception
    when sqlstate 'TZ001' then
      perform app.import_refused(auth.uid());
      return jsonb_build_object('ok', false, 'differences', v_diff);
    when sqlstate 'PT402' then
      raise;
    when query_canceled then
      -- Caught (the timer does not start again), so the try is counted like any other refusal.
      perform app.import_refused(auth.uid());
      return jsonb_build_object('ok', false, 'problem', 'the move took too long for the server');
    when others then
      perform app.import_refused(auth.uid());
      get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
      -- Our own words are passed on; a database message could name things, so only its code is.
      return jsonb_build_object('ok', false, 'problem',
        case when v_message like 'rejected: %' then substr(v_message, 11) else 'the data could not be read (' || v_state || ')' end,
        'table', v_table);
  end;

  -- The rows go; their size stays on the books (one empty piece), so it keeps counting against the account.
  select coalesce(sum(c.bytes), 0) into v_bytes from app.import_chunks c where c.job_id = j.id;
  delete from app.import_chunks where job_id = j.id;
  insert into app.import_chunks (job_id, tbl, seq, hash, rows, n, bytes) values (j.id, '', 0, '', '[]'::jsonb, 0, v_bytes);
  delete from app.import_refusals where user_id = auth.uid();
  update app.import_jobs set status = 'done', updated_at = now(), warnings = v_warnings, summary = v_summary, fingerprint = p ->> 'fingerprint' where id = j.id;
  perform app.audit_write(v_shop, 'shop.imported', 'shop', v_shop::text, null,
    jsonb_build_object('from', j.source_shop, 'sales', v_summary -> 'rows.sales', 'warnings', v_warnings));
  return jsonb_build_object('ok', true, 'summary', v_summary, 'fingerprint', p ->> 'fingerprint', 'warnings', v_warnings);
end
$$;

-- ---------------------------------------------------------------------------
-- A shop that has already moved
-- ---------------------------------------------------------------------------
-- A backup made for the move can be put back on another tablet and moved again. Once the server's shop is in use, that
-- must not take the working tablet's place.

-- Has the finished copy been used as a shop? Anything a tablet sends, or a sale, shift, refund or cash entry it did not bring.
create function app.import_traded(j app.import_jobs) returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  t text;
  v_more boolean;
begin
  if exists (select 1 from sync_actions where shop_id = j.shop_id)
     or exists (select 1 from device_status where shop_id = j.shop_id)
     or exists (select 1 from device_outlet_assignments where shop_id = j.shop_id and acked_at is not null) then
    return true;
  end if;
  foreach t in array array['sales', 'refunds', 'shifts', 'cash_movements'] loop
    execute format('select count(*) > $2 from public.%I where shop_id = $1', t) into v_more
      using j.shop_id, coalesce((j.summary ->> ('rows.' || t))::bigint, 0);
    if v_more then
      return true;
    end if;
  end loop;
  return false;
end
$$;

/* The finished move of a shop the caller owns, locked; an error for anyone else. Null when there is none. */
create function app.import_finished(p jsonb) returns app.import_jobs
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  j app.import_jobs;
begin
  if coalesce(p ->> 'shop', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or auth.uid() is null or exists (select 1 from app_users where user_id = auth.uid())
     or not exists (select 1 from shop_members where shop_id = (p ->> 'shop')::uuid and user_id = auth.uid() and role = 'owner') then
    raise exception 'rejected: not owner';
  end if;
  if coalesce(p ->> 'key', '') !~ '^[A-Za-z0-9-]{16,64}$' then
    raise exception 'rejected: bad payload';
  end if;
  select * into j from app.import_jobs where shop_id = (p ->> 'shop')::uuid and status = 'done' for update;
  return j;
end
$$;

/* Has another tablet (or an earlier choice to be a second one) got this moved shop? */
create function app.import_elsewhere(j app.import_jobs, p_key text) returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if j.switched_key is null then
    return app.import_traded(j);
  end if;
  return j.switched_key <> p_key or j.switched_device <> 'T1';
end
$$;

-- {shop, key}: {moved: false}, or {moved: true, at, summary (what was copied)}.
create function public.bo_import_moved(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  j app.import_jobs := app.import_finished(p);
begin
  if j.id is null or not app.import_elsewhere(j, p ->> 'key') then
    return jsonb_build_object('moved', false);
  end if;
  return jsonb_build_object('moved', true, 'at', coalesce(j.switched_at, j.updated_at), 'summary', j.summary);
end
$$;

-- {shop, key, replace}: this tablet is about to start working in the moved shop. The answer is the device id it takes:
-- T1, the one it had, unless another tablet has the shop. Then `replace` must say the owner chose it, and it gets a new id of
-- its own: the other tablet's login and receipt numbers are left alone, so nothing it has still to send is lost or refused.
create function public.bo_import_switched(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  j app.import_jobs := app.import_finished(p);
  v_device text := 'T1';
  v_next integer;
begin
  if j.id is null then
    raise exception 'rejected: the move is not finished';
  end if;
  if j.switched_key = p ->> 'key' then
    v_device := j.switched_device;
  elsif app.import_elsewhere(j, p ->> 'key') then
    if (p -> 'replace') is distinct from 'true'::jsonb then
      raise exception 'rejected: this shop has already moved and another tablet is using it';
    end if;
    select greatest(coalesce(max(substr(d, 2)::integer), 1), 1) + 1 into v_next from (
      select device_id as d from app_users where shop_id = j.shop_id
      union all select device_id from device_receipt_seq where shop_id = j.shop_id
      union all select device_id from device_outlet_assignments where shop_id = j.shop_id
      union all select j.switched_device) x
     where d ~ '^T[0-9]{1,6}$';
    v_device := 'T' || v_next;
  end if;
  update app.import_jobs set switched_at = coalesce(switched_at, now()), switched_key = p ->> 'key', switched_device = v_device where id = j.id;
  return jsonb_build_object('deviceId', v_device);
end
$$;

revoke all on function app.import_refused(uuid), app.import_over(uuid, boolean), app.import_traded(app.import_jobs),
  app.import_finished(jsonb), app.import_elsewhere(app.import_jobs, text), app.import_job(text) from public, anon, authenticated, service_role;
revoke all on function public.bo_import_moved(jsonb), public.bo_import_switched(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.bo_import_moved(jsonb), public.bo_import_switched(jsonb) to authenticated;

select app.apply_permission_gates();
