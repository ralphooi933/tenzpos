-- A tablet can reorder the categories shown on the Sell screen (any staff, no PIN).
--
-- sync_push_category_order(p)
--   { action_id: uuid,
--     order: [ { id, device_id }, ... ]   category ids, first to last }
--   -> { status: 'ok' | 'duplicate' }
--
-- Each category in the list that exists gets sort_order = its position in the list (0, 1, 2 ...)
-- and a new updated_at. Ids the server does not know are ignored (the category may have been
-- removed in the back office meanwhile). A category whose order already matches is left alone, so
-- a repeat does not wake every tablet. The categories change log (log_change trigger) delivers the
-- new order to every tablet through sync_pull.
-- Idempotent per action_id: begin_action answers a replay 'duplicate'. Each list entry carries
-- device_id because begin_action checks every object in a payload array against the caller.
create function sync_push_category_order(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_dup jsonb;
  v_ids text[];
  v_bad boolean;
begin
  perform require_device();
  v_dup := begin_action(p, 'category_order');
  if v_dup is not null then
    return v_dup;
  end if;

  if jsonb_typeof(p->'order') is distinct from 'array'
     or jsonb_array_length(p->'order') < 1 or jsonb_array_length(p->'order') > 200 then
    raise exception 'rejected: bad payload';
  end if;
  select bool_or(jsonb_typeof(e->'id') is distinct from 'string' or btrim(e->>'id') = ''),
         array_agg(e->>'id' order by ord)
    into v_bad, v_ids
    from jsonb_array_elements(p->'order') with ordinality as t(e, ord);
  if v_bad or cardinality(v_ids) <> (select count(distinct x) from unnest(v_ids) as x) then
    raise exception 'rejected: bad payload';
  end if;

  update categories c
     set sort_order = n.pos - 1, updated_at = now()
    from unnest(v_ids) with ordinality as n(id, pos)
   where c.id = n.id and c.sort_order is distinct from (n.pos - 1);

  return finish_action(p, 'category_order', jsonb_build_object('status', 'ok'));
end
$$;

revoke execute on function sync_push_category_order(jsonb) from public, anon;
grant execute on function sync_push_category_order(jsonb) to authenticated;
