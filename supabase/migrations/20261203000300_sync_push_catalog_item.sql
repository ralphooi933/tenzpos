-- A tablet can add a new item (owner PIN on the counter): one item and its one default variant.
--
-- sync_push_catalog_item(p)
--   { action_id: uuid,
--     approved_by: staff id of the owner who approved the new item (must be an active owner),
--     item:    { id, device_id, name, category_id, sort_order, active, photo_url },
--     variant: { id, device_id, sku, item_id, category_id, name, price_sen, cost_sen,
--                low_stock_threshold, is_clearance, clearance_of_variant_id, active } }
--   -> { status: 'ok' | 'duplicate' | 'exists' }
--
-- Insert-only: an item id the server already has is left untouched ('exists'), and a replay of the
-- same action_id is answered 'duplicate' by begin_action. The catalog change log (log_change
-- triggers on items and variants) delivers the rows back to every tablet through sync_pull,
-- unchanged, so the pull of the same ids is a plain put by id on the sender.
-- Server-controlled: cost 0, no low-stock threshold, never a clearance, active, no photo.
-- A SKU the server already uses gets "-<first 6 of the variant id>" appended, then "-2", "-3" ...
-- (at most 20 tries, then the push is rejected), so a clash never loses the item; the pull then
-- brings the final SKU to the tablet.
-- The category must exist and be active. approved_by must be an active owner in staff, the same
-- rule as is_active_owner_staff. (This first version is single-shop; the multi-shop migration
-- redefines the function and scopes every lookup to the tablet's shop.)
create function sync_push_catalog_item(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_dup jsonb;
  i jsonb := p->'item';
  v jsonb := p->'variant';
  v_name text;
  v_sku text;
  v_sort integer;
  v_base text;
  v_suffix text;
  n integer;
begin
  perform require_device();
  v_dup := begin_action(p, 'catalog_item');
  if v_dup is not null then
    return v_dup;
  end if;

  if jsonb_typeof(i) <> 'object' or jsonb_typeof(v) <> 'object'
     or jsonb_typeof(i->'id') <> 'string' or btrim(i->>'id') = ''
     or jsonb_typeof(v->'id') <> 'string' or btrim(v->>'id') = ''
     or jsonb_typeof(i->'name') <> 'string' or jsonb_typeof(i->'category_id') <> 'string'
     or (v->>'item_id') is distinct from (i->>'id') then
    raise exception 'rejected: bad payload';
  end if;
  if jsonb_typeof(p->'approved_by') <> 'string' or not is_active_owner_staff(p->>'approved_by') then
    raise exception 'rejected: owner approval needed';
  end if;
  v_name := btrim(i->>'name');
  if char_length(v_name) < 1 or char_length(v_name) > 60 then
    raise exception 'rejected: bad name';
  end if;
  if not exists (select 1 from categories c where c.id = i->>'category_id') then
    raise exception 'rejected: unknown category';
  end if;
  if not exists (select 1 from categories c where c.id = i->>'category_id' and c.active) then
    raise exception 'rejected: inactive category';
  end if;
  if not is_int(v->'price_sen') or (v->>'price_sen')::bigint < 1 or (v->>'price_sen')::bigint > 99999999 then
    raise exception 'rejected: bad price';
  end if;
  if i ? 'sort_order' and jsonb_typeof(i->'sort_order') <> 'null' then
    if not is_int(i->'sort_order') or (i->>'sort_order')::bigint < 0 or (i->>'sort_order')::bigint > 1000000 then
      raise exception 'rejected: bad payload';
    end if;
    v_sort := (i->>'sort_order')::integer;
  else
    v_sort := 0;
  end if;

  -- Insert-only: nothing of an existing item or variant is ever changed.
  if exists (select 1 from items where id = i->>'id') or exists (select 1 from variants where id = v->>'id') then
    return finish_action(p, 'catalog_item', jsonb_build_object('status', 'exists'));
  end if;

  v_base := btrim(coalesce(v->>'sku', ''));
  if v_base = '' then
    v_base := 'SKU';
  end if;
  v_suffix := substr(regexp_replace(v->>'id', '[^A-Za-z0-9]', '', 'g'), 1, 6);
  v_sku := null;
  for n in 1..20 loop
    v_sku := case
      when n = 1 then v_base
      when n = 2 then v_base || '-' || v_suffix
      else v_base || '-' || v_suffix || '-' || (n - 1)
    end;
    exit when not exists (select 1 from variants where lower(sku) = lower(v_sku));
    v_sku := null;
  end loop;
  if v_sku is null then
    raise exception 'rejected: no free sku';
  end if;

  insert into items (id, name, category_id, photo_url, sort_order, active)
    values (i->>'id', v_name, i->>'category_id', null, v_sort, true);
  insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold,
                        is_clearance, clearance_of_variant_id, active)
    values (v->>'id', v_sku, i->>'id', i->>'category_id', v_name, (v->>'price_sen')::integer, 0, 0,
            false, null, true);

  return finish_action(p, 'catalog_item', jsonb_build_object('status', 'ok'));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

revoke execute on function sync_push_catalog_item(jsonb) from public, anon;
grant execute on function sync_push_catalog_item(jsonb) to authenticated;
