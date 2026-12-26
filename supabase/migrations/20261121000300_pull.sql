-- Pull and bootstrap: devices read the change log through these two functions only.

-- Returns the changes after p_after as { changes, cursor, hasMore }. At most p_limit change_log
-- rows are read (capped at 1000); within that page only the highest seq per (table, id) is kept,
-- and its row is read as it is now, so op is 'delete' when the row no longer exists.
-- The cursor is the highest seq read, or p_after when nothing is new.
create function sync_pull(p_after bigint, p_limit int default 500) returns jsonb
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
    if r.table_name not in ('categories', 'items', 'variants', 'promotions', 'vouchers',
                            'staff', 'settings', 'preorders') then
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

create function sync_bootstrap() returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_dev text;
begin
  v_dev := require_device();
  return jsonb_build_object(
    'deviceId', v_dev,
    'receiptMaxSeq', coalesce((select max_seq from device_receipt_seq where device_id = v_dev), 0),
    'latestSeq', coalesce((select max(seq) from change_log), 0),
    'serverTime', now());
end
$$;

grant execute on function sync_pull(bigint, int) to authenticated;
grant execute on function sync_bootstrap() to authenticated;
