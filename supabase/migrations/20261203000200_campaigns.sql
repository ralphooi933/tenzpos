-- Promotion campaigns: a named group of promotions with its own date range, optional days and
-- daily time window, and an on/off switch. A promotion in a campaign is active only while the
-- campaign is too (the tablet checks both). Same conventions as promotions: owner-only RLS, the
-- change log trigger feeds device pull, ids are client-made text.

create table campaigns (
  id text primary key,
  name text not null check (btrim(name) <> ''),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  days_of_week int[] null,
  start_time text null,
  end_time text null,
  active boolean not null default true,
  updated_at timestamptz not null default now(),
  constraint campaigns_days_of_week_check check (days_of_week <@ array[0, 1, 2, 3, 4, 5, 6]),
  constraint campaigns_days_of_week_nonempty check (days_of_week is null or cardinality(days_of_week) > 0),
  constraint campaigns_start_time_check check (start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  constraint campaigns_end_time_check check (end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  constraint campaigns_time_pair check ((start_time is null) = (end_time is null)),
  constraint campaigns_time_order check (start_time < end_time),
  constraint campaigns_window_check check (ends_at > starts_at)
);

-- Deleting a campaign frees its promotions (they go back to running on their own schedule).
alter table promotions
  add column campaign_id text null references campaigns (id) on delete set null;

create index promotions_campaign_id_idx on promotions (campaign_id);

create trigger campaigns_log_change after insert or update or delete on campaigns
  for each row execute function log_change();

alter table campaigns enable row level security;
create policy owner_all on campaigns for all using (is_owner()) with check (is_owner());

-- Tables made after core get the platform's default grants; take them back, then give the owner
-- (authenticated, limited by RLS) what the back office needs. Tablets read it only through sync_pull.
revoke all on campaigns from public, anon, authenticated;
grant select, insert, update, delete on campaigns to authenticated;

-- sync_pull again, identical except that 'campaigns' is a synced table.
create or replace function sync_pull(p_after bigint, p_limit int default 500) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_limit int := least(greatest(coalesce(p_limit, 500), 1), 1000);
  v_after bigint := coalesce(p_after, 0);
  v_cursor bigint;
  v_has_more boolean;
  r record;
  v_row jsonb;
  v_changes jsonb := '[]'::jsonb;
begin
  perform require_device();

  -- Find the page's last seq. The extra row (limit + 1) tells whether another page follows.
  select count(*) > v_limit, coalesce(max(seq) filter (where n <= v_limit), v_after)
  into v_has_more, v_cursor
  from (select seq, row_number() over (order by seq) as n
        from (select seq from change_log where seq > v_after order by seq limit v_limit + 1) c) numbered;

  for r in
    select l.seq, l.table_name, l.row_id
    from (select c.*, row_number() over (partition by c.table_name, c.row_id order by c.seq desc) as rn
          from change_log c where c.seq > v_after and c.seq <= v_cursor) l
    where l.rn = 1
    order by l.seq
  loop
    -- A table this version does not sync (a newer migration's) is skipped, not an error: an
    -- error here would stop every pull for good. The cursor still moves past it.
    if r.table_name not in ('categories', 'items', 'variants', 'promotions', 'campaigns', 'vouchers',
                            'staff', 'settings', 'preorders', 'stock_movements', 'history_purges') then
      continue;
    end if;
    execute format('select to_jsonb(t) from public.%I t where t.id = $1', r.table_name)
      into v_row using r.row_id;
    v_changes := v_changes || jsonb_build_object(
      'seq', r.seq,
      'table', r.table_name,
      'id', r.row_id,
      'op', case when v_row is null then 'delete' else 'upsert' end,
      'row', v_row);
  end loop;

  return jsonb_build_object('changes', v_changes, 'cursor', v_cursor, 'hasMore', v_has_more);
end
$$;
