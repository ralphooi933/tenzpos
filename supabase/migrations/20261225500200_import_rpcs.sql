-- Moving a Solo shop to a server (part 3 of 3): the import itself.
--
-- The file comes from a stranger's tablet and goes into a database many shops share, so:
--   * only an owner of the target shop, only into a new shop with nothing in it, only once, with the current terms accepted;
--   * rows arrive as data (never SQL) through bo_import_chunk into a staging table no API role can read, and only for the
--     tables and columns in app.import_tables;
--   * bo_import_commit writes them in one transaction, with shop_id set by the server and every UUID replaced by
--     a hash of the new shop id and the old UUID (the tablet does the same to its own records), so an id from a file can never meet, overwrite or reveal another shop's row;
--   * it then adds the shop up and compares with what the tablet added up. Any difference and nothing is written.

create table app.import_jobs (
  id uuid primary key default gen_random_uuid(),
  -- One import per shop, ever.
  shop_id uuid not null unique references public.shops (id) on delete cascade,
  started_by uuid not null,
  -- The tablet shop's id, so the tablet can find its own unfinished copy again.
  source_shop uuid not null,
  status text not null default 'uploading' check (status in ('uploading', 'done')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  fingerprint text null,
  summary jsonb null
);
create table app.import_chunks (
  job_id uuid not null references app.import_jobs (id) on delete cascade,
  tbl text not null,
  seq integer not null,
  hash text not null,
  rows jsonb not null,
  n integer not null,
  bytes bigint not null,
  primary key (job_id, tbl, seq)
);
revoke all on app.import_jobs, app.import_chunks from public, anon, authenticated, service_role;

-- The history came from a tablet that could have changed it.
alter table public.audit_log add column imported boolean not null default false;
select app.patch_function_text('public.bo_audit_list(timestamp with time zone,timestamp with time zone,text,text,integer,integer)'::regprocedure,
  $find$'claimedActor', f.claimed_actor, 'claimedApprover', f.claimed_approver)$find$,
  $new$'claimedActor', f.claimed_actor, 'claimedApprover', f.claimed_approver, 'imported', f.imported)$new$);

-- ---------------------------------------------------------------------------
-- New ids
-- ---------------------------------------------------------------------------
-- One pass over the text, however many UUIDs are in it (a file must not be able to make this slow).
create function app.import_text(p_shop uuid, p_text text) returns text
language plpgsql immutable set search_path = pg_catalog
as $$
declare
  c_uuid constant text := '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
begin
  if p_text is null or p_text !~ c_uuid then
    return p_text;
  end if;
  return (
    select string_agg(t.part || coalesce(left(encode(sha256(convert_to(p_shop::text || lower(h.hit), 'UTF8')), 'hex'), 32)::uuid::text, ''), '' order by t.i)
      from unnest(regexp_split_to_array(p_text, c_uuid)) with ordinality t(part, i)
      left join (select m.found[1] as hit, m.i from regexp_matches(p_text, c_uuid, 'g') with ordinality m(found, i)) h on h.i = t.i);
end
$$;

create function app.import_row(p_shop uuid, p_row jsonb, p_mapped text[], p_users text[]) returns jsonb
language plpgsql immutable set search_path = pg_catalog
as $$
declare
  c text;
  r jsonb := p_row;
begin
  foreach c in array p_mapped loop
    if jsonb_typeof(r -> c) <> 'null' then
      r := jsonb_set(r, array[c], app.import_text(p_shop, (r -> c)::text)::jsonb);
    end if;
  end loop;
  foreach c in array p_users loop
    r := r - c;
  end loop;
  return r;
end
$$;

-- ---------------------------------------------------------------------------
-- What a shop adds up to. Run on the tablet before and on the server after; the two must be equal. Keys never use ids
-- (they change in the move), and p_imported picks the audit rows: all of a tablet's, only the copied ones on a server.
-- ---------------------------------------------------------------------------
create function app.import_summary(p_shop uuid, p_imported boolean) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  t record;
  v jsonb := '{}';
  n bigint;
begin
  for t in select tbl from app.import_tables order by ord loop
    if t.tbl = 'audit_log' then
      select count(*) into n from audit_log where shop_id = p_shop and imported = p_imported;
    else
      execute format('select count(*) from public.%I where shop_id = $1', t.tbl) into n using p_shop;
    end if;
    v := v || jsonb_build_object('rows.' || t.tbl, n);
  end loop;
  v := v
    || (select jsonb_build_object('sales.total_sen', coalesce(sum(total_sen), 0), 'sales.sst_sen', coalesce(sum(sst_sen), 0),
          'sales.service_charge_sen', coalesce(sum(service_charge_sen), 0), 'sales.voided', count(*) filter (where status = 'voided'),
          'sales.receipts', coalesce(md5(string_agg(receipt_no || '|' || business_date::text || '|' || total_sen::text, ',' order by receipt_no)), ''))
          from sales where shop_id = p_shop)
    || (select coalesce(jsonb_object_agg('pay.' || name, sen), '{}') from (
          select coalesce(p.name, '?') as name, sum(s.total_sen) as sen from sales s
            left join payment_types p on p.shop_id = s.shop_id and p.id = s.payment_method
           where s.shop_id = p_shop group by 1) x)
    || (select jsonb_build_object('refunds.total_sen', coalesce(sum(total_sen), 0)) from refunds where shop_id = p_shop)
    || (select coalesce(jsonb_object_agg('refundpay.' || name, sen), '{}') from (
          select coalesce(p.name, '?') as name, sum(r.total_sen) as sen from refunds r
            left join payment_types p on p.shop_id = r.shop_id and p.id = r.method
           where r.shop_id = p_shop group by 1) x)
    || (select coalesce(jsonb_object_agg('stock.' || sku, qty), '{}') from (
          select v2.sku, sum(m.qty) as qty from stock_movements m join variants v2 on v2.shop_id = m.shop_id and v2.id = m.variant_id
           where m.shop_id = p_shop group by v2.sku) x)
    || (select coalesce(jsonb_object_agg('ingredient.' || name, qty), '{}') from (
          select i.name, sum(m.qty) as qty from ingredient_movements m join ingredients i on i.shop_id = m.shop_id and i.id = m.ingredient_id
           where m.shop_id = p_shop group by i.name) x)
    || (select jsonb_build_object('members.points', coalesce(sum(points_balance), 0), 'members.credit_sen', coalesce(sum(credit_balance_sen), 0))
          from members where shop_id = p_shop)
    || (select jsonb_build_object('points_ledger.points', coalesce(sum(points), 0)) from points_ledger where shop_id = p_shop)
    || (select jsonb_build_object('credit_ledger.sen', coalesce(sum(amount_sen), 0)) from credit_ledger where shop_id = p_shop)
    || (select jsonb_build_object('vouchers.used', coalesce(sum(used_count), 0)) from vouchers where shop_id = p_shop)
    || (select jsonb_build_object('orders.open', count(*)) from open_orders where shop_id = p_shop and status = 'open')
    || (select jsonb_build_object('preorders.open', count(*)) from preorders where shop_id = p_shop and status not in ('collected', 'cancelled'))
    || (select jsonb_build_object('deposits.held_sen', coalesce(sum(sen), 0)) from deposits where shop_id = p_shop and status = 'held')
    || (select jsonb_build_object('cash.sen', coalesce(sum(sen), 0)) from cash_movements where shop_id = p_shop)
    || (select coalesce(jsonb_object_agg('receipt.' || device_id, max_seq), '{}') from device_receipt_seq where shop_id = p_shop);
  return v;
end
$$;

-- ---------------------------------------------------------------------------
-- Who, and into what
-- ---------------------------------------------------------------------------
create function app.import_owner(p_shop uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if auth.uid() is null or p_shop is null
     or exists (select 1 from app_users where user_id = auth.uid())
     or not exists (select 1 from shop_members where shop_id = p_shop and user_id = auth.uid() and role = 'owner') then
    raise exception 'rejected: not owner';
  end if;
  if (select c.billing_mode from app.deployment_config c) <> 'selfhost'
     and (select terms_version from shops where id = p_shop) is distinct from app.terms_version() then
    raise exception 'rejected: terms not accepted';
  end if;
  perform app.assert_shop_writable(p_shop);
end
$$;

/* The job, locked, when the caller owns its shop. Someone else's job and no job at all are told apart by nobody. */
create function app.import_job(p_job text) returns app.import_jobs
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  j app.import_jobs;
begin
  if p_job ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    select * into j from app.import_jobs where id = p_job::uuid for update;
  end if;
  if j.id is null then
    raise exception 'rejected: not owner';
  end if;
  perform app.import_owner(j.shop_id);
  return j;
end
$$;

-- Null when the shop can take an import: nothing has happened in it beyond what making a shop puts there.
create function app.import_blocker(p_shop uuid) returns text
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  t record;
  v_has boolean;
begin
  if exists (select 1 from sales where shop_id = p_shop) then
    return 'that shop already has sales';
  end if;
  if exists (select 1 from app_users where shop_id = p_shop) then
    return 'that shop already has a tablet';
  end if;
  if (select count(*) from shop_members where shop_id = p_shop) <> 1 then
    return 'that shop already has other people in it';
  end if;
  for t in select tbl from app.import_tables
            where tbl not in ('outlets', 'shop_roles', 'payment_types', 'settings', 'loyalty_settings', 'audit_log') loop
    execute format('select exists (select 1 from public.%I where shop_id = $1)', t.tbl) into v_has using p_shop;
    if v_has then
      return 'that shop is not empty';
    end if;
  end loop;
  if (select count(*) from outlets where shop_id = p_shop) > 1 then
    return 'that shop is not empty';
  end if;
  return null;
end
$$;

-- Unfinished uploads nobody has touched for a week. Only staged rows go; no shop is touched.
create function public.import_cleanup() returns integer
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  n integer;
begin
  delete from app.import_jobs where status = 'uploading' and updated_at < now() - interval '7 days';
  get diagnostics n = row_count;
  return n;
end
$$;

create function public.bo_import_status() returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if auth.uid() is null or not exists (select 1 from shop_members where user_id = auth.uid() and role = 'owner') then
    raise exception 'rejected: not owner';
  end if;
  return coalesce((select jsonb_agg(jsonb_build_object('jobId', j.id, 'shopId', j.shop_id, 'shopName', s.name,
                                                       'source', j.source_shop, 'status', j.status) order by j.created_at desc)
                     from app.import_jobs j
                     join shops s on s.id = j.shop_id
                     join shop_members m on m.shop_id = j.shop_id and m.user_id = auth.uid() and m.role = 'owner'), '[]'::jsonb);
end
$$;

-- {shop, source}: opens the upload for a new, empty shop, or finds the one already open for it.
create function public.bo_import_start(p jsonb) returns jsonb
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
    insert into app.import_jobs (shop_id, started_by, source_shop) values (v_shop, auth.uid(), v_source) returning * into j;
  end if;
  return jsonb_build_object('jobId', j.id, 'shopId', j.shop_id, 'chunks', coalesce(
    (select jsonb_agg(jsonb_build_object('table', c.tbl, 'seq', c.seq, 'hash', c.hash)) from app.import_chunks c where c.job_id = j.id), '[]'::jsonb));
end
$$;

-- {job, table, seq, hash, rows}: one piece of one table. Sending the same piece again replaces it.
create function public.bo_import_chunk(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c_max_chunk constant bigint := 4 * 1024 * 1024;
  c_max_job constant bigint := 400 * 1024 * 1024;
  c_max_rows constant bigint := 2000000;
  j app.import_jobs;
  t app.import_tables;
  v_rows jsonb := p -> 'rows';
  v_n integer;
  v_bytes bigint;
  v_seq integer;
begin
  j := app.import_job(p ->> 'job');
  if j.status <> 'uploading' then
    raise exception 'rejected: a shop takes one import';
  end if;
  if not app.rate_hit('import:chunk:' || auth.uid()::text, 1200, 60) then
    raise exception 'rejected: too fast, wait a minute';
  end if;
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
  -- Everything this person has waiting, so many shops cannot be used to fill the database.
  if (select coalesce(sum(c.bytes), 0) from app.import_chunks c join app.import_jobs o on o.id = c.job_id where o.started_by = auth.uid()) > c_max_job
     or (select coalesce(sum(c.n), 0) from app.import_chunks c where c.job_id = j.id) > c_max_rows then
    raise exception 'rejected: too much data for one move';
  end if;
  update app.import_jobs set updated_at = now() where id = j.id;
  return jsonb_build_object('ok', true);
end
$$;

-- {job, chunks: [{table, seq, hash}], expected: the tablet's totals, fingerprint}. All or nothing: {ok: true, summary} or
-- {ok: false, differences | problem}, with the uploaded pieces kept. Repeating it after success answers the same.
create function public.bo_import_commit(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
set statement_timeout = '10min'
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
begin
  j := app.import_job(p ->> 'job');
  v_shop := j.shop_id;
  if j.status = 'done' then
    return jsonb_build_object('ok', true, 'already', true, 'summary', j.summary, 'fingerprint', j.fingerprint);
  end if;
  if coalesce(jsonb_typeof(p -> 'chunks'), '') <> 'array' or coalesce(jsonb_typeof(v_expected), '') <> 'object'
     or coalesce(p ->> 'fingerprint', '') !~ '^[0-9a-f]{64}$' then
    raise exception 'rejected: bad payload';
  end if;
  if not app.rate_hit('import:commit:' || auth.uid()::text, 30, 3600) then
    raise exception 'rejected: too many tries, wait an hour';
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

    -- The change log, so tablets pull the shop as if it had been made here. Its lock is taken only now, briefly.
    perform pg_advisory_xact_lock(7420001);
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
      return jsonb_build_object('ok', false, 'differences', v_diff);
    when sqlstate 'PT402' then
      raise;
    when others then
      get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
      -- Our own words are passed on; a database message could name things, so only its code is.
      return jsonb_build_object('ok', false, 'problem',
        case when v_message like 'rejected: %' then substr(v_message, 11) else 'the data could not be read (' || v_state || ')' end,
        'table', v_table);
  end;

  delete from app.import_chunks where job_id = j.id;
  update app.import_jobs set status = 'done', updated_at = now(), summary = v_summary, fingerprint = p ->> 'fingerprint' where id = j.id;
  perform app.audit_write(v_shop, 'shop.imported', 'shop', v_shop::text, null,
    jsonb_build_object('from', j.source_shop, 'sales', v_summary -> 'rows.sales'));
  return jsonb_build_object('ok', true, 'summary', v_summary, 'fingerprint', p ->> 'fingerprint');
end
$$;

-- The owner throws away an unfinished upload. A finished one is a shop like any other (see "Delete my shop").
create function public.bo_import_abort(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  j app.import_jobs;
begin
  j := app.import_job(p ->> 'job');
  if j.status <> 'uploading' then
    raise exception 'rejected: the move is already finished';
  end if;
  delete from app.import_jobs where id = j.id;
  return jsonb_build_object('ok', true);
end
$$;

revoke all on function app.import_text(uuid, text), app.import_row(uuid, jsonb, text[], text[]), app.import_summary(uuid, boolean),
  app.import_owner(uuid), app.import_job(text), app.import_blocker(uuid) from public, anon, authenticated, service_role;
revoke all on function public.import_cleanup(), public.bo_import_status(), public.bo_import_start(jsonb), public.bo_import_chunk(jsonb),
  public.bo_import_commit(jsonb), public.bo_import_abort(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.import_cleanup() to service_role;
grant execute on function public.bo_import_status(), public.bo_import_start(jsonb), public.bo_import_chunk(jsonb),
  public.bo_import_commit(jsonb), public.bo_import_abort(jsonb) to authenticated;

-- Where the database can schedule work (Supabase with pg_cron), unfinished uploads are also cleared each night.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $q$select cron.schedule('import-cleanup', '30 19 * * *', 'select public.import_cleanup()')$q$;
  end if;
end
$$;

select app.apply_permission_gates();
