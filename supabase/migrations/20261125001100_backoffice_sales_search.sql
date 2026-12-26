-- Server-side sales search and the purge preview count. Both are owner-only
-- and read-only. Before this, the back office read whole tables (every receipt, every line) in
-- pages of 1000 to filter in the browser; a shop's history outgrows that.

-- A page of sales, newest first. p_from and p_to are MYT days, both inclusive (null = open ended).
-- p_text matches (case-insensitively, % and _ literally) the receipt number, the voucher code, the
-- item name or the variant name of any line. p_method and p_status narrow further.
-- Returns { rows: [<sales row> + refunded_sen], hasMore }. The page is capped at 200 rows.
create function bo_search_sales(
  p_from date, p_to date, p_text text, p_refunded_only boolean, p_limit integer, p_offset integer,
  p_method text default null, p_status text default null
) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_start timestamptz;
  v_end timestamptz;
  v_limit integer := least(200, greatest(1, coalesce(p_limit, 50)));
  v_offset integer := greatest(0, coalesce(p_offset, 0));
  v_like text;
  v_rows jsonb;
  v_found integer;
begin
  perform require_owner();
  if p_from is not null and p_to is not null and p_to < p_from then
    raise exception 'rejected: bad range';
  end if;
  if p_from is not null then
    v_start := p_from::timestamp at time zone 'Asia/Kuala_Lumpur';
  end if;
  if p_to is not null then
    v_end := (p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';
  end if;
  if nullif(btrim(coalesce(p_text, '')), '') is not null then
    v_like := '%' || replace(replace(replace(btrim(p_text), '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;

  -- One row more than the page, to learn whether there is a next page.
  with found as (
    select s.*, row_number() over (order by s.created_at desc, s.id desc) as rn
    from (
      select x.* from sales x
      where (v_start is null or x.created_at >= v_start)
        and (v_end is null or x.created_at < v_end)
        and (p_method is null or x.payment_method = p_method)
        and (p_status is null or x.status = p_status)
        and (v_like is null
             or x.receipt_no ilike v_like
             or x.voucher_code ilike v_like
             or exists (select 1 from sale_lines l
                        where l.sale_id = x.id and (l.item_name ilike v_like or l.variant_name ilike v_like)))
        and (not coalesce(p_refunded_only, false) or exists (select 1 from refunds r where r.sale_id = x.id))
      order by x.created_at desc, x.id desc
      limit v_limit + 1 offset v_offset
    ) s
  )
  select coalesce(jsonb_agg(
           (to_jsonb(f) - 'rn')
           || jsonb_build_object('refunded_sen',
                (select coalesce(sum(r.total_sen), 0)::bigint from refunds r where r.sale_id = f.id))
           order by f.rn) filter (where f.rn <= v_limit), '[]'::jsonb),
         count(*)::integer
    into v_rows, v_found
  from found f;

  return jsonb_build_object('rows', v_rows, 'hasMore', v_found > v_limit);
end
$$;

-- How many sales a history deletion before p_cutoff (a MYT date) would remove, by the rule of
-- bo_delete_history: the payment sale of an open pre-order and any sale refunded on or after the
-- cutoff stay.
create function bo_count_sales_before(p_cutoff date) returns integer
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_cutoff timestamptz;
begin
  perform require_owner();
  if p_cutoff is null then
    raise exception 'rejected: bad date';
  end if;
  v_cutoff := p_cutoff::timestamp at time zone 'Asia/Kuala_Lumpur';
  return (
    select count(*)::integer from sales s
    where s.created_at < v_cutoff
      and not exists (select 1 from preorders po where po.sale_id = s.id and po.status in ('open', 'ready'))
      and not exists (select 1 from refunds r where r.sale_id = s.id and r.created_at >= v_cutoff)
  );
end
$$;

revoke execute on function bo_search_sales(date, date, text, boolean, integer, integer, text, text) from public, anon;
grant execute on function bo_search_sales(date, date, text, boolean, integer, integer, text, text) to authenticated;
revoke execute on function bo_count_sales_before(date) from public, anon;
grant execute on function bo_count_sales_before(date) to authenticated;
