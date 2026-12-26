-- Bookkeeping, part 3: the journal engine. Every entry the books ever get goes through app.books_add_entry, which
-- numbers it, checks that it balances, books it in an open month and never lets the same source post twice.
--
-- HOW LATER PARTS POST (supplier bills, customer accounts, bank and cash):
--   1. Do not write journal_entries yourself.
--   2. Add a row to app.books_sources and two functions, app.books_pending_<type>(shop, from) and
--      app.books_post_<type>(shop, source_id) (see part 4). The poster then runs them, retries failures and reports them.
--   3. To post at the moment of an action as well, call app.books_try_post(shop, type, source_id): it posts when the books are
--      on, records a failure instead of raising, and leaves it for the next run otherwise.
--   4. A record that is undone (a bill cancelled) is a new record with its own source, or app.books_reverse_source.

-- ---------------------------------------------------------------------------
-- Small helpers
-- ---------------------------------------------------------------------------
create function app.books_lock(p_shop uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform pg_advisory_xact_lock(7420004, hashtext(p_shop::text));
end
$$;

-- True when the books are recording for this shop: set up, switched on, and part of the plan.
create function app.books_on(p_shop uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (select 1 from books_settings where shop_id = p_shop and enabled) and app.books_available(p_shop)
$$;

create function app.books_month_locked(p_shop uuid, p_day date) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce((select e.locked from books_period_events e
                    where e.shop_id = p_shop and e.month = date_trunc('month', p_day)::date order by e.seq desc limit 1), false)
$$;

-- The day itself, or the first day of the next month that is still open.
create function app.books_open_date(p_shop uuid, p_day date) returns date
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  d date := p_day;
begin
  while app.books_month_locked(p_shop, d) loop
    d := (date_trunc('month', d) + interval '1 month')::date;
  end loop;
  return d;
end
$$;

create function app.books_day(p_at timestamptz) returns date
language sql immutable set search_path = pg_catalog
as $$
  select (p_at at time zone 'Asia/Kuala_Lumpur')::date
$$;

create function app.books_account(p_shop uuid, p_key text) returns uuid
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v uuid;
begin
  select id into v from books_accounts where shop_id = p_shop and system_key = p_key;
  if v is null then
    raise exception 'rejected: the books have no "%" account', p_key;
  end if;
  return v;
end
$$;

-- Which account money taken or given back by a payment type goes to.
create function app.books_method_key(p_shop uuid, p_method text) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select case coalesce(
      (select t.kind from payment_types t where t.shop_id = p_shop and t.id = p_method),
      case p_method when 'cash' then 'cash' when 'card' then 'card' when 'duitnow' then 'ewallet' when 'tng' then 'ewallet'
                    when 'credit' then 'store_credit' else 'other' end)
    when 'cash' then 'cash' when 'card' then 'card_clearing' when 'ewallet' then 'ewallet_clearing'
    when 'bank_transfer' then 'bank' when 'store_credit' then 'store_credit' else 'other_clearing' end
$$;

-- A line: {"key": system key} or {"account": id}, and "sen" (positive is a debit, negative a credit).
create function app.books_line(p_key text, p_sen bigint) returns jsonb
language sql immutable set search_path = pg_catalog
as $$
  select jsonb_build_object('key', p_key, 'sen', p_sen)
$$;

-- ---------------------------------------------------------------------------
-- The one way in. Returns the entry's id; the id already there when this source was posted before; null when every line
-- is zero (nothing to book). p_source_date is the day it happened; a locked month books it in the next open one, marked late.
-- ---------------------------------------------------------------------------
create function app.books_add_entry(
  p_shop uuid, p_source_date date, p_source_type text, p_source_id text, p_memo text, p_lines jsonb, p_reverses uuid default null
) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_id uuid;
  v_day date;
  v_lines jsonb;
  v_sum numeric;
  v_no integer;
begin
  perform app.books_lock(p_shop);
  select j.id into v_id from journal_entries j where j.shop_id = p_shop and j.source_type = p_source_type and j.source_id = p_source_id
     and not exists (select 1 from journal_entries r where r.shop_id = p_shop and r.reverses = j.id and starts_with(r.source_id, 'redo:'));
  if found then
    return v_id;
  end if;
  -- One line per account, zeros dropped.
  with raw as (
    select coalesce((e.x ->> 'account')::uuid, app.books_account(p_shop, e.x ->> 'key')) as account, (e.x ->> 'sen')::bigint as sen, e.i
      from jsonb_array_elements(p_lines) with ordinality e(x, i)
     where coalesce((e.x ->> 'sen')::bigint, 0) <> 0
  ), grouped as (
    select account, sum(sen)::bigint as sen, min(i) as i from raw group by account having sum(sen) <> 0
  )
  select jsonb_agg(jsonb_build_object('account', account, 'sen', sen) order by (sen < 0), i), coalesce(sum(sen), 0)
    into v_lines, v_sum from grouped;
  if v_lines is null then
    return null;
  end if;
  if v_sum <> 0 or jsonb_array_length(v_lines) < 2 then
    raise exception 'rejected: the entry does not balance';
  end if;
  v_day := app.books_open_date(p_shop, p_source_date);
  select coalesce(max(entry_no), 0) + 1 into v_no from journal_entries where shop_id = p_shop;
  insert into journal_entries (shop_id, entry_no, entry_date, source_date, late, source_type, source_id, memo, reverses, posted_by,
                               posted_by_label, redo)
  values (p_shop, v_no, v_day, p_source_date, v_day <> p_source_date, p_source_type, p_source_id, left(coalesce(p_memo, ''), 300),
          p_reverses, auth.uid(), app.user_label(),
          (select count(*) from journal_entries where shop_id = p_shop and source_type = p_source_type and source_id = p_source_id))
  returning id into v_id;
  insert into journal_lines (shop_id, entry_id, line_no, account_id, debit_sen, credit_sen)
  select p_shop, v_id, l.i::integer, (l.x ->> 'account')::uuid, greatest((l.x ->> 'sen')::bigint, 0), greatest(-(l.x ->> 'sen')::bigint, 0)
    from jsonb_array_elements(v_lines) with ordinality l(x, i);
  return v_id;
end
$$;

-- A new entry that takes an entry back. Dated as the original happened (or the next open month). Only once.
create function app.books_reverse(p_shop uuid, p_entry uuid, p_memo text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  e journal_entries;
  v_lines jsonb;
begin
  perform app.books_lock(p_shop);
  select * into e from journal_entries where shop_id = p_shop and id = p_entry;
  if not found then
    raise exception 'rejected: no such entry';
  end if;
  if e.reverses is not null then
    raise exception 'rejected: a reversal cannot be reversed';
  end if;
  if exists (select 1 from journal_entries where shop_id = p_shop and reverses = p_entry) then
    raise exception 'rejected: that entry was already reversed';
  end if;
  select jsonb_agg(jsonb_build_object('account', l.account_id, 'sen', l.credit_sen - l.debit_sen) order by l.line_no)
    into v_lines from journal_lines l where l.shop_id = p_shop and l.entry_id = p_entry;
  return app.books_add_entry(p_shop, e.source_date, 'reversal', e.id::text, p_memo, v_lines, e.id);
end
$$;

-- The same by source, for a later part that cancels a document it posted.
create function app.books_reverse_source(p_shop uuid, p_source_type text, p_source_id text, p_memo text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v uuid;
begin
  select j.id into v from journal_entries j where j.shop_id = p_shop and j.source_type = p_source_type and j.source_id = p_source_id
     and not exists (select 1 from journal_entries r where r.shop_id = p_shop and r.reverses = j.id and starts_with(r.source_id, 'redo:'));
  if v is null then
    return null;
  end if;
  return app.books_reverse(p_shop, v, p_memo);
end
$$;

revoke all on function app.books_lock(uuid), app.books_on(uuid), app.books_month_locked(uuid, date), app.books_open_date(uuid, date),
  app.books_day(timestamptz), app.books_account(uuid, text), app.books_method_key(uuid, text), app.books_line(text, bigint),
  app.books_add_entry(uuid, date, text, text, text, jsonb, uuid), app.books_reverse(uuid, uuid, text),
  app.books_reverse_source(uuid, text, text, text)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Sources and the poster
-- ---------------------------------------------------------------------------
create table app.books_sources (
  source_type text primary key check (source_type ~ '^[a-z_]{1,30}$'),
  ord integer not null
);
alter table app.books_sources enable row level security;
revoke all on app.books_sources from public, anon, authenticated, service_role;

-- What of one source is not in the books yet. p_errors: only the ones that failed before (true) or only the others.
create function app.books_pending(p_shop uuid, p_type text, p_errors boolean, p_limit integer)
returns table (source_id text, source_date date)
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_from date := (select start_date from books_settings where shop_id = p_shop);
begin
  if v_from is null then
    return;
  end if;
  return query execute format(
    'select c.source_id, c.source_date from app.books_pending_%s($1, $2) c
      where c.source_date >= $2
        and not exists (select 1 from journal_entries j where j.shop_id = $1 and j.source_type = %L and j.source_id = c.source_id
              and not exists (select 1 from journal_entries r where r.shop_id = $1 and r.reverses = j.id and starts_with(r.source_id, ''redo:'')))
        and not exists (select 1 from books_skipped k where k.shop_id = $1 and k.source_type = %L and k.source_id = c.source_id)
        and %s exists (select 1 from books_errors r where r.shop_id = $1 and r.source_type = %L and r.source_id = c.source_id)
      order by c.source_date, c.source_id limit $3',
    p_type, p_type, p_type, case when p_errors then '' else 'not' end, p_type)
  using p_shop, v_from, p_limit;
end
$$;

-- How much is waiting, up to p_limit per source.
create function app.books_pending_count(p_shop uuid, p_limit integer default 100000) returns bigint
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(sum((select count(*) from app.books_pending(p_shop, s.source_type, false, p_limit))), 0)::bigint from app.books_sources s
$$;

-- Posts one record. A failure is written down and swallowed: nothing outside the books ever waits for them.
create function app.books_post_one(p_shop uuid, p_type text, p_id text, p_date date) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  begin
    execute format('select app.books_post_%s($1, $2)', p_type) using p_shop, p_id;
    delete from books_errors where shop_id = p_shop and source_type = p_type and source_id = p_id;
    return true;
  exception when others then
    insert into books_errors as r (shop_id, source_type, source_id, source_date, message)
    values (p_shop, p_type, p_id, p_date, left(sqlerrm, 500))
    on conflict (shop_id, source_type, source_id) do update
      set message = excluded.message, attempts = r.attempts + 1, last_at = now();
    return false;
  end;
end
$$;

-- Posts what is waiting: new records first, then the ones that failed before. At most p_limit of each.
create function app.books_post(p_shop uuid, p_limit integer default 500) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s record;
  r record;
  v_errors boolean;
  v_left integer;
  v_posted integer := 0;
  v_failed integer := 0;
  v_remaining bigint := 0;
begin
  if not app.books_on(p_shop) then
    return jsonb_build_object('posted', 0, 'failed', 0, 'remaining', 0);
  end if;
  perform app.books_lock(p_shop);
  perform app.books_seed_accounts(p_shop);
  foreach v_errors in array array[false, true] loop
    v_left := p_limit;
    for s in select source_type from app.books_sources order by ord, source_type loop
      exit when v_left <= 0;
      for r in select * from app.books_pending(p_shop, s.source_type, v_errors, v_left) loop
        if app.books_post_one(p_shop, s.source_type, r.source_id, r.source_date) then
          v_posted := v_posted + 1;
        else
          v_failed := v_failed + 1;
        end if;
        v_left := v_left - 1;
      end loop;
    end loop;
  end loop;
  -- Only "is there more": a full count of years of records is not worth its time here.
  v_remaining := app.books_pending_count(p_shop, 1000);
  update books_settings set last_posted_at = clock_timestamp() where shop_id = p_shop;
  return jsonb_build_object('posted', v_posted, 'failed', v_failed, 'remaining', v_remaining);
end
$$;

-- For a later part's own action: post this record now if the books are on; never raises for a posting problem.
create function app.books_try_post(p_shop uuid, p_type text, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
begin
  if not app.books_on(p_shop) then
    return;
  end if;
  perform app.books_lock(p_shop);
  for r in select * from app.books_pending(p_shop, p_type, false, 100000) c where c.source_id = p_id loop
    perform app.books_post_one(p_shop, p_type, r.source_id, r.source_date);
  end loop;
end
$$;

-- What a post function calls: the entry, or a note that this record is worth nothing and need not be looked at again.
-- A record that must now be booked differently: its entry is reversed and it is posted again. Bank statement lines matched
-- to it follow to the new entry where the same account moves the same amount.
create function app.books_redo(p_shop uuid, p_type text, p_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  e journal_entries;
  v_lines jsonb;
  v_matches jsonb;
begin
  perform app.books_lock(p_shop);
  select * into e from journal_entries j where j.shop_id = p_shop and j.source_type = p_type and j.source_id = p_id
     and not exists (select 1 from journal_entries r where r.shop_id = p_shop and r.reverses = j.id);
  if not found then
    return;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('line', m.bank_line_id, 'by', m.by_user, 'account', l.account_id,
                                               'sen', l.debit_sen - l.credit_sen)), '[]') into v_matches
    from bank_matches m join journal_lines l on l.shop_id = p_shop and l.id = m.journal_line_id
   where m.shop_id = p_shop and m.removed_at is null and l.entry_id = e.id;
  select jsonb_agg(jsonb_build_object('account', l.account_id, 'sen', l.credit_sen - l.debit_sen) order by l.line_no)
    into v_lines from journal_lines l where l.shop_id = p_shop and l.entry_id = e.id;
  perform app.books_add_entry(p_shop, e.source_date, 'reversal', 'redo:' || e.id, left('Posted again: ' || e.memo, 300), v_lines, e.id);
  perform app.books_try_post(p_shop, p_type, p_id);
  insert into bank_matches (shop_id, bank_line_id, journal_line_id, by_user)
  select p_shop, m.line, n.id, m.by
    from jsonb_to_recordset(v_matches) as m(line uuid, "by" uuid, account uuid, sen bigint)
    join lateral (
      select l.id from journal_entries j join journal_lines l on l.shop_id = p_shop and l.entry_id = j.id
       where j.shop_id = p_shop and j.source_type = p_type and j.source_id = p_id and l.account_id = m.account
         and l.debit_sen - l.credit_sen = m.sen
         and not exists (select 1 from journal_entries r where r.shop_id = p_shop and r.reverses = j.id)
       limit 1) n on true;
end
$$;

revoke all on function app.books_redo(uuid, text, text) from public, anon, authenticated;

create function app.books_put(p_shop uuid, p_date date, p_type text, p_id text, p_memo text, p_lines jsonb) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if app.books_add_entry(p_shop, p_date, p_type, p_id, p_memo, p_lines) is null then
    insert into books_skipped (shop_id, source_type, source_id) values (p_shop, p_type, p_id) on conflict do nothing;
  end if;
end
$$;

revoke all on function app.books_pending(uuid, text, boolean, integer), app.books_pending_count(uuid, integer),
  app.books_post_one(uuid, text, text, date), app.books_post(uuid, integer), app.books_try_post(uuid, text, text),
  app.books_put(uuid, date, text, text, text, jsonb)
  from public, anon, authenticated;
