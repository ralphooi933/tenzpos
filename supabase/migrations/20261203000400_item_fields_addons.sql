-- Back office catalog: item ingredients, a per-item SST switch, and add-ons.
--
-- items.ingredients      free text for the cashier (info only), at most 500 characters.
-- items.sst_applicable   true = the item follows the shop SST setting; false = never charge SST on it.
-- item_addons            extras a customer can add to an item (Milk +RM1). Same conventions as variants:
--                        client-made text ids, owner-only RLS, change log feeds device pull.
-- The tablet's sync_push_catalog_item keeps working unchanged: it inserts items without these
-- columns, so ingredients stays null and sst_applicable true, and it creates no add-ons.

alter table items
  add column ingredients text null,
  add column sst_applicable boolean not null default true,
  add constraint items_ingredients_len check (ingredients is null or char_length(ingredients) <= 500);

create table item_addons (
  id text primary key,
  item_id text not null references items (id) on delete cascade,
  name text not null check (btrim(name) <> '' and char_length(name) <= 40),
  price_sen integer not null check (price_sen >= 0),
  sort_order integer not null default 0,
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

create index item_addons_item_id_idx on item_addons (item_id);

create trigger item_addons_log_change after insert or update or delete on item_addons
  for each row execute function log_change();

alter table item_addons enable row level security;
create policy owner_all on item_addons for all using (is_owner()) with check (is_owner());

-- Tables made after core get the platform's default grants; take them back, then give the owner
-- (authenticated, limited by RLS) what the back office needs. Tablets read it only through sync_pull.
revoke all on item_addons from public, anon, authenticated;
grant select, insert, update, delete on item_addons to authenticated;

-- sync_pull again, identical except that 'item_addons' is a synced table.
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
    if r.table_name not in ('categories', 'items', 'variants', 'promotions', 'campaigns', 'item_addons', 'vouchers',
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

-- ---------------------------------------------------------------------------
-- bo_save_item: the item form's whole save in one transaction
-- ---------------------------------------------------------------------------
-- p_item: { id, name, category_id, sort_order (null = keep, or last in the category for a new item),
--   ingredients (key left out = unchanged; blank = none), sst_applicable, photo_url (key left out = unchanged),
--   variants: [{ id, name, sku (blank = suggested), price_sen, cost_sen, low_stock_threshold,
--               clearance_price_sen (null = none) }],
--   removed_variant_ids: [text] (archived, never deleted),
--   addons: [{ id, name, price_sen }] (the item's add-ons become exactly this list, in this order) }.
-- Ids are made by the client (so a retry is idempotent). Anything wrong rolls the whole save back.
create function bo_save_item(p_item jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_id text := p_item ->> 'id';
  v_name text := btrim(coalesce(p_item ->> 'name', ''));
  v_cat text := coalesce(p_item ->> 'category_id', '');
  v_cur items;
  v_sort integer;
  v_active boolean := true;
  v_ing text;
  vr jsonb;
  a jsonb;
  v_vname text;
  v_vid text;
  v_sku text;
  v_ex variants;
  v_cl variants;
  v_price bigint;
  v_cprice bigint;
  v_names text[] := '{}';
  v_vids text[] := '{}';
  v_aids text[] := '{}';
  v_taken text[];
  v_base text;
  v_n int;
  v_i int := 0;
  v_rid text;
  v_item items;
begin
  perform require_owner();
  if jsonb_typeof(p_item) is distinct from 'object'
     or jsonb_typeof(p_item -> 'variants') is distinct from 'array'
     or coalesce(jsonb_typeof(p_item -> 'removed_variant_ids'), 'array') <> 'array'
     or coalesce(jsonb_typeof(p_item -> 'addons'), 'array') <> 'array' then
    raise exception 'rejected: bad item';
  end if;
  if coalesce(v_id, '') = '' then raise exception 'rejected: item id is required'; end if;
  if v_name = '' then raise exception 'rejected: Name is required'; end if;
  if v_cat = '' or not exists (select 1 from categories where id = v_cat) then
    raise exception 'rejected: Category is required';
  end if;
  if jsonb_array_length(p_item -> 'variants') = 0 then raise exception 'rejected: Add a price'; end if;

  -- Validate every variant and add-on before the first write (the transaction would undo it anyway).
  for vr in select value from jsonb_array_elements(p_item -> 'variants') loop
    if jsonb_typeof(vr) <> 'object' or coalesce(vr ->> 'id', '') = '' or btrim(coalesce(vr ->> 'name', '')) = '' then
      raise exception 'rejected: bad variant';
    end if;
    if lower(btrim(vr ->> 'name')) = any (v_names) then raise exception 'rejected: Two variants share a name'; end if;
    v_names := v_names || lower(btrim(vr ->> 'name'));
    if (vr ->> 'id') = any (v_vids) then raise exception 'rejected: duplicate variant id'; end if;
    v_vids := v_vids || (vr ->> 'id');
    if not is_int(vr -> 'price_sen') or (vr ->> 'price_sen')::bigint < 0
       or not is_int(vr -> 'cost_sen') or (vr ->> 'cost_sen')::bigint < 0
       or not is_int(vr -> 'low_stock_threshold') or (vr ->> 'low_stock_threshold')::bigint < 0
       or (coalesce(jsonb_typeof(vr -> 'clearance_price_sen'), 'null') <> 'null'
           and (not is_int(vr -> 'clearance_price_sen') or (vr ->> 'clearance_price_sen')::bigint < 0)) then
      raise exception 'rejected: bad variant price';
    end if;
    if coalesce(jsonb_typeof(vr -> 'clearance_price_sen'), 'null') <> 'null'
       and (vr ->> 'clearance_price_sen')::bigint > (vr ->> 'price_sen')::bigint then
      raise exception 'rejected: Clearance price cannot exceed the base price';
    end if;
  end loop;
  for a in select value from jsonb_array_elements(p_item -> 'addons') loop
    if jsonb_typeof(a) <> 'object' or coalesce(a ->> 'id', '') = '' or btrim(coalesce(a ->> 'name', '')) = ''
       or char_length(btrim(a ->> 'name')) > 40 or not is_int(a -> 'price_sen') or (a ->> 'price_sen')::bigint < 0 then
      raise exception 'rejected: bad add-on';
    end if;
    if (a ->> 'id') = any (v_aids) then raise exception 'rejected: duplicate add-on id'; end if;
    v_aids := v_aids || (a ->> 'id');
    if exists (select 1 from item_addons where id = a ->> 'id' and item_id <> v_id) then
      raise exception 'rejected: add-on belongs to another item';
    end if;
  end loop;
  if (p_item ? 'ingredients') and char_length(btrim(coalesce(p_item ->> 'ingredients', ''))) > 500 then
    raise exception 'rejected: Ingredients: 500 characters at most';
  end if;

  -- The item
  select * into v_cur from items where id = v_id;
  if found then
    v_active := v_cur.active;
    v_sort := coalesce((p_item ->> 'sort_order')::integer, v_cur.sort_order);
  else
    v_sort := coalesce((p_item ->> 'sort_order')::integer,
                       (select coalesce(max(sort_order), 0) + 1 from items where category_id = v_cat));
  end if;
  v_ing := case when p_item ? 'ingredients'
                then nullif(btrim(coalesce(p_item ->> 'ingredients', '')), '')
                else v_cur.ingredients end;
  insert into items (id, name, category_id, sort_order, active, ingredients, sst_applicable, photo_url, updated_at)
  values (v_id, v_name, v_cat, v_sort, v_active, v_ing,
          coalesce((p_item ->> 'sst_applicable')::boolean, v_cur.sst_applicable, true),
          case when p_item ? 'photo_url' then nullif(p_item ->> 'photo_url', '') else v_cur.photo_url end,
          now())
  on conflict (id) do update set
    name = excluded.name, category_id = excluded.category_id, sort_order = excluded.sort_order,
    active = excluded.active, ingredients = excluded.ingredients, sst_applicable = excluded.sst_applicable,
    photo_url = excluded.photo_url, updated_at = excluded.updated_at;
  -- A hidden item keeps its variants as they are; hiding only switches the item off.

  -- Variants the form dropped are archived (and their clearance with them).
  for v_rid in select jsonb_array_elements_text(p_item -> 'removed_variant_ids') loop
    update variants set active = false, updated_at = now()
    where item_id = v_id and active and not is_clearance and id = v_rid;
    update variants set active = false, updated_at = now()
    where item_id = v_id and active and is_clearance and clearance_of_variant_id = v_rid;
  end loop;

  select coalesce(array_agg(upper(sku)), '{}') into v_taken from variants where id <> all (v_vids);
  for vr in select value from jsonb_array_elements(p_item -> 'variants') loop
    v_vid := vr ->> 'id';
    v_vname := btrim(vr ->> 'name');
    v_price := (vr ->> 'price_sen')::bigint;
    select * into v_ex from variants where id = v_vid;
    if found and v_ex.is_clearance then
      raise exception 'rejected: Clearance versions are managed from their base variant';
    end if;
    if found and v_ex.item_id <> v_id then
      raise exception 'rejected: variant belongs to another item';
    end if;

    v_sku := btrim(coalesce(vr ->> 'sku', ''));
    if v_sku = '' then
      v_base := coalesce(nullif(trim(both '-' from regexp_replace(upper(v_name || '-' || v_vname), '[^A-Z0-9]+', '-', 'g')), ''), 'SKU');
      v_sku := v_base;
      v_n := 2;
      while upper(v_sku) = any (v_taken) loop
        v_sku := v_base || '-' || v_n;
        v_n := v_n + 1;
      end loop;
    elsif upper(v_sku) = any (v_taken) then
      raise exception 'rejected: SKU already used';
    end if;
    v_taken := v_taken || upper(v_sku);

    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold,
                          is_clearance, clearance_of_variant_id, active, updated_at)
    values (v_vid, v_sku, v_id, v_cat, v_vname, v_price, (vr ->> 'cost_sen')::int,
            (vr ->> 'low_stock_threshold')::int, false, null, true, now())
    on conflict (id) do update set
      sku = excluded.sku, name = excluded.name, price_sen = excluded.price_sen, cost_sen = excluded.cost_sen,
      low_stock_threshold = excluded.low_stock_threshold, active = true, updated_at = excluded.updated_at;

    -- Clearance version: follows its base (name, SKU, cost), and has the price the form gives.
    select * into v_cl from variants where clearance_of_variant_id = v_vid;
    v_cprice := case when coalesce(jsonb_typeof(vr -> 'clearance_price_sen'), 'null') = 'null' then null
                     else (vr ->> 'clearance_price_sen')::bigint end;
    if v_cprice is null then
      if found and v_cl.active then
        update variants set active = false, updated_at = now() where id = v_cl.id;
      end if;
    elsif found then
      update variants set name = v_vname || ' (Clearance)', sku = v_sku || '-CL', price_sen = v_cprice,
             cost_sen = (vr ->> 'cost_sen')::int, active = true, updated_at = now()
      where id = v_cl.id;
    else
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold,
                            is_clearance, clearance_of_variant_id, active, updated_at)
      values (gen_random_uuid()::text, v_sku || '-CL', v_id, v_cat, v_vname || ' (Clearance)', v_cprice,
              (vr ->> 'cost_sen')::int, 0, true, v_vid, true, now());
    end if;
  end loop;

  -- Add-ons: exactly the list given, in order.
  delete from item_addons where item_id = v_id and id <> all (v_aids);
  v_i := 0;
  for a in select value from jsonb_array_elements(p_item -> 'addons') loop
    insert into item_addons (id, item_id, name, price_sen, sort_order, active, updated_at)
    values (a ->> 'id', v_id, btrim(a ->> 'name'), (a ->> 'price_sen')::int, v_i, true, now())
    on conflict (id) do update set
      name = excluded.name, price_sen = excluded.price_sen, sort_order = excluded.sort_order,
      active = true, updated_at = excluded.updated_at;
    v_i := v_i + 1;
  end loop;

  select * into v_item from items where id = v_id;
  return jsonb_build_object(
    'item', to_jsonb(v_item),
    'variants', coalesce((select jsonb_agg(to_jsonb(x) order by x.name, x.id) from variants x where x.item_id = v_id), '[]'::jsonb),
    'addons', coalesce((select jsonb_agg(to_jsonb(x) order by x.sort_order, x.id) from item_addons x where x.item_id = v_id), '[]'::jsonb));
end
$$;

revoke execute on function bo_save_item(jsonb) from public, anon;
grant execute on function bo_save_item(jsonb) to authenticated;
