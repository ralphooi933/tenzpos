-- Bookkeeping, part 6: the books through the life of a shop: moving a Solo shop to a server, history clean-up, and
-- the nightly posting job. Deleting a whole shop needs nothing here (purge_shop takes every table with a shop_id), and a
-- Solo backup is a copy of the whole database.

-- Moving to a server: everything travels except books_errors (the next run finds them again) and the hosted operator's own
-- app.books_entitlements. journal_entries.txn is left to its default: the server's own transaction.
insert into app.import_tables (ord, tbl, cols, mapped, users, images) values
  (73, 'books_settings', '{id,enabled,start_date,fy_start_month,accountant,cleared_before,last_posted_at,created_at,updated_at}', '{id}', '{accountant}', '{}'),
  (74, 'books_accounts', '{id,code,name,type,system_key,hidden,created_at}', '{id}', '{}', '{}'),
  (75, 'journal_entries', '{id,entry_no,entry_date,source_date,late,source_type,source_id,memo,reverses,posted_at,posted_by,posted_by_label,redo}', '{id,source_id,reverses}', '{posted_by}', '{}'),
  (76, 'journal_lines', '{id,entry_id,line_no,account_id,debit_sen,credit_sen}', '{id,entry_id,account_id}', '{}', '{}'),
  (77, 'books_period_events', '{id,month,seq,locked,reason,at,by_user,by_label}', '{id}', '{by_user}', '{}'),
  (78, 'books_skipped', '{id,source_type,source_id,outlet_id,at,day,sen}', '{id,source_id,outlet_id}', '{}', '{}');

-- ---------------------------------------------------------------------------
-- History clean-up deletes the POS records the books are filled from. Before it does, whatever is waiting is posted, and if
-- some of it cannot be, the clean-up stops. The entries themselves are never touched by it.
-- ---------------------------------------------------------------------------
create function app.books_before_cleanup(p_shop uuid, p_before date) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  st books_settings;
  r jsonb;
  v_cut timestamptz := p_before::timestamp at time zone 'Asia/Kuala_Lumpur';
begin
  select * into st from books_settings where shop_id = p_shop;
  if not found then
    return;
  end if;
  -- A shop whose plan no longer has bookkeeping cannot post, so it is not stopped: the books note what was deleted.
  if app.books_available(p_shop) then
    if st.enabled then
      loop
        r := app.books_post(p_shop, 2000);
        exit when (r ->> 'posted')::integer = 0 or (r ->> 'remaining')::bigint = 0;
      end loop;
    end if;
    if exists (select 1 from app.books_sources s cross join lateral app.books_pending(p_shop, s.source_type, false, 1) c
                where c.source_date < p_before)
       or exists (select 1 from books_errors where shop_id = p_shop and source_date < p_before) then
      raise exception 'rejected: the books have not recorded everything before that date yet. Open Bookkeeping, switch it on if it is off, press Update and fix what it shows';
    end if;
  end if;
  if st.shop_id is not null then
    -- The books' first difference, when the shift it was worked out from, or the one before it, is about to go: it is kept
    -- with the opening cash it was worked out with (day, sen), so that correcting the opening cash still moves it. Also
    -- while the books are switched off or the plan has lapsed. Every other shift is compared with what is kept below.
    insert into books_skipped (shop_id, source_type, source_id, outlet_id, at, day, sen)
    select p_shop, 'gap_done', x.id, x.outlet_id, x.opened_at, g.as_of, g.sen + app.books_cash_before(p_shop, g.as_of) from (
      select id, outlet_id, opened_at, lag(closed_at) over w as before, bool_or(opened_at < v_cut) over () as old
        from shifts where shop_id = p_shop window w as (partition by outlet_id order by opened_at, id)) x
      join app.books_shift_gaps(p_shop) g on g.shift_id = x.id and g.is_first
     where (x.before < v_cut or (x.before is null and x.old)) and app.books_day(x.opened_at) >= st.start_date
    on conflict do nothing;
    -- What a drawer held as the books started, of a shift running over that day.
    insert into books_skipped (shop_id, source_type, source_id, outlet_id, at, day, sen)
    select p_shop, 'drawer_held', h.id, h.outlet_id, h.opened_at, st.start_date,
           h.opening_float_sen + app.books_shift_moved(p_shop, h.id, st.start_date)
      from shifts h
     where h.shop_id = p_shop and h.closed_at < v_cut and app.books_day(h.opened_at) < st.start_date
       and app.books_day(h.closed_at) >= st.start_date
    on conflict do nothing;
    -- The float each outlet opened with first inside the books, for the opening cash to offer.
    insert into books_skipped (shop_id, source_type, source_id, outlet_id, at, day, sen)
    select distinct on (h.outlet_id) p_shop, 'drawer_first', h.id, h.outlet_id, h.opened_at, st.start_date, h.opening_float_sen
      from shifts h where h.shop_id = p_shop and h.closed_at < v_cut and app.books_day(h.opened_at) >= st.start_date
     order by h.outlet_id, h.opened_at, h.id
    on conflict do nothing;
    -- And what every shift that may go left in its drawer: the next shift there is compared with it. Only the ones needed
    -- stay (app.books_after_cleanup).
    insert into books_skipped (shop_id, source_type, source_id, outlet_id, at, day, sen)
    select p_shop, 'drawer_left', h.id, h.outlet_id, h.opened_at, app.books_day(h.closed_at), app.books_shift_end(p_shop, h.id)
      from shifts h where h.shop_id = p_shop and h.closed_at < v_cut
    on conflict do nothing;
  end if;
  update books_settings set cleared_before = greatest(coalesce(cleared_before, p_before), p_before), updated_at = now()
   where shop_id = p_shop;
end
$$;
-- After the shifts are deleted (some stay, for example one holding an open pre-order's payment): of what was kept of each
-- drawer, what matters is the last deleted shift before one that stayed, and the last of all.
create function app.books_after_cleanup(p_shop uuid) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  with every as (
    select distinct on (y.outlet_id, y.at, y.id) y.* from (
      select outlet_id, opened_at as at, id, false as gone from shifts where shop_id = p_shop
      union all
      select outlet_id, at, source_id, true from books_skipped where shop_id = p_shop and source_type = 'drawer_left'
    ) y order by y.outlet_id, y.at, y.id, y.gone
  ),
  runs as (select id, gone, lead(gone) over (partition by outlet_id order by at, id) as next_gone from every)
  delete from books_skipped k using runs r
   where k.shop_id = p_shop and k.source_type = 'drawer_left' and r.id = k.source_id and (not r.gone or r.next_gone)
$$;
revoke all on function app.books_before_cleanup(uuid, date), app.books_after_cleanup(uuid) from public, anon, authenticated;

select app.patch_function_text('public.bo_delete_history(jsonb)'::regprocedure,
  $find$  insert into purged_sales (sale_id, purge_id)$find$,
  $new$  perform app.books_before_cleanup(v_shop, v_date);

  insert into purged_sales (sale_id, purge_id)$new$);
select app.patch_function_text('public.bo_delete_history(jsonb)'::regprocedure,
  $find$  delete from shifts where id = any (v_shifts);$find$,
  $new$  delete from shifts where id = any (v_shifts);
  perform app.books_after_cleanup(v_shop);$new$);

-- ---------------------------------------------------------------------------
-- The nightly job (hosted and self-hosted; a Solo tablet posts when its books are opened). Shop by shop, a few hundred
-- records at a time, each piece its own transaction. A lapsed shop is left as it is: it can read but nothing is posted.
-- ---------------------------------------------------------------------------
create procedure app.books_post_job(p_seconds integer default 100, p_batch integer default 500)
language plpgsql
as $$
declare
  s record;
  v_stop timestamptz := pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_seconds);
  v_result jsonb;
  v_error text;
  v_done boolean;
begin
  for s in select b.shop_id as id from public.books_settings b
             left join app.job_runs r on r.job = 'books-post' and r.shop_id = b.shop_id
            where b.enabled order by r.at nulls first, b.shop_id loop
    exit when pg_catalog.clock_timestamp() >= v_stop;
    perform app.job_note('books-post', s.id, false, null);
    commit;
    v_error := null;
    v_done := false;
    while not v_done and v_error is null and pg_catalog.clock_timestamp() < v_stop loop
      begin
        if app.shop_can_sync(s.id) then
          v_result := app.books_post(s.id, p_batch);
          v_done := (v_result ->> 'posted')::integer = 0 or (v_result ->> 'remaining')::bigint = 0;
        else
          v_done := true;
        end if;
      exception when query_canceled or others then
        v_error := sqlerrm;
      end;
      commit;
    end loop;
    perform app.job_note('books-post', s.id, false, v_error);
    commit;
  end loop;
end
$$;
revoke all on procedure app.books_post_job(integer, integer) from public, anon, authenticated, service_role;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    -- Every ten minutes for an hour from 01:00 (Malaysia). A shop with nothing waiting costs one look.
    execute $q$select cron.schedule('books-post', '0-50/10 17 * * *', 'call app.books_post_job()')$q$;
  end if;
end
$$;

select app.apply_permission_gates();
