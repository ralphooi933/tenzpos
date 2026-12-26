-- Richer catalog and receipt settings.
--
-- items       description, internal_name (staff only), name_alt (a second language, e.g. Chinese), min_qty / max_qty per bill.
-- variants    open_price (+ min/max price), sold_by ('unit', 'kg' or '100g'; a weighed variant's price_sen is the price of that
--             weight and its stock is counted in grams).
-- settings    show_name_alt (second-language name on counter tiles and the receipt), receipt_logo_url (an image in the
--             product-photos bucket under the shop's folder), receipt_qr_text (footer QR).
-- sale_lines  weight_g, sold_by, rate_sen (a weighed line has qty 1 and unit_price_sen = the price of the whole weight, so every
--             existing amount rule, gross = qty x unit price, still holds), open_price, item_name_alt (a snapshot for reprints).
--
-- bo_save_item and bo_import_items are extended in place (patched from their live definitions), with two small helpers.

alter table items
  add column description text null,
  add column internal_name text null,
  add column name_alt text null,
  add column min_qty integer null,
  add column max_qty integer null,
  add constraint items_description_len check (description is null or char_length(description) <= 1000),
  add constraint items_internal_name_len check (internal_name is null or char_length(internal_name) <= 80),
  add constraint items_name_alt_len check (name_alt is null or char_length(name_alt) <= 80),
  add constraint items_min_qty_check check (min_qty is null or min_qty >= 1),
  add constraint items_max_qty_check check (max_qty is null or max_qty >= 1),
  add constraint items_qty_order_check check (min_qty is null or max_qty is null or min_qty <= max_qty);

alter table variants
  add column sold_by text not null default 'unit',
  add column open_price boolean not null default false,
  add column open_price_min_sen integer null,
  add column open_price_max_sen integer null,
  add constraint variants_sold_by_check check (sold_by in ('unit', 'kg', '100g')),
  add constraint variants_open_price_min_check check (open_price_min_sen is null or open_price_min_sen >= 0),
  add constraint variants_open_price_max_check check (open_price_max_sen is null or open_price_max_sen >= 0),
  add constraint variants_open_price_order_check
    check (open_price_min_sen is null or open_price_max_sen is null or open_price_min_sen <= open_price_max_sen),
  -- One way of pricing at a time: fixed, typed at the counter, or by weight.
  add constraint variants_one_pricing_check check (not (open_price and sold_by <> 'unit'));

alter table settings
  add column show_name_alt boolean not null default false,
  add column receipt_logo_url text null,
  add column receipt_qr_text text not null default '',
  add constraint settings_receipt_logo_len check (receipt_logo_url is null or char_length(receipt_logo_url) <= 600),
  add constraint settings_receipt_qr_len check (octet_length(receipt_qr_text) <= 213);

-- Nullable on purpose: an ordinary line pushes none of these keys (see sale_line_addons).
alter table sale_lines
  add column weight_g integer null,
  add column sold_by text null,
  add column rate_sen integer null,
  add column open_price boolean null,
  add column item_name_alt text null,
  add constraint sale_lines_weight_check check (weight_g is null or (weight_g between 1 and 100000)),
  add constraint sale_lines_sold_by_check check (sold_by is null or sold_by in ('unit', 'kg', '100g')),
  add constraint sale_lines_rate_check check (rate_sen is null or rate_sen >= 0),
  add constraint sale_lines_item_name_alt_len check (item_name_alt is null or char_length(item_name_alt) <= 80);

-- A weighed line: qty 1, a kg or 100 g rate, and unit_price_sen = round half up(rate x grams / unit) + the add-ons
-- (src/domain/weight.ts weightAmountSen). Cost and discounts follow the usual line rules.
create function app.check_sale_line_weight() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_unit integer;
  v_addons bigint;
begin
  if new.weight_g is null then
    if new.sold_by in ('kg', '100g') then
      raise exception 'rejected: bad totals';
    end if;
    return new;
  end if;
  if new.sold_by not in ('kg', '100g') or new.rate_sen is null or new.qty <> 1 or coalesce(new.open_price, false) then
    raise exception 'rejected: bad totals';
  end if;
  v_unit := case new.sold_by when 'kg' then 1000 else 100 end;
  select coalesce(sum((e ->> 'priceSen')::bigint), 0) into v_addons from jsonb_array_elements(coalesce(new.addons, '[]'::jsonb)) e;
  if new.unit_price_sen::bigint <> ((new.rate_sen::bigint * new.weight_g + v_unit / 2) / v_unit) + v_addons then
    raise exception 'rejected: bad totals';
  end if;
  return new;
end
$$;
revoke all on function app.check_sale_line_weight() from public, anon, authenticated;
create trigger sale_lines_check_weight before insert on sale_lines
  for each row execute function app.check_sale_line_weight();

-- ---------------------------------------------------------------------------
-- Helpers for bo_save_item and bo_import_items (called from inside those definer functions only).
-- ---------------------------------------------------------------------------

-- The first bad catalog field in an item payload raises 'rejected: ...'. Keys that are absent are not checked.
create function app.validate_item_catalog_fields(p_item jsonb) returns void
language plpgsql stable set search_path = pg_catalog, public, pg_temp
as $$
declare
  vr jsonb;
  k text;
  v_min bigint;
  v_max bigint;
  v_sold text;
  v_lo bigint;
  v_hi bigint;
  v_len integer;
  v_label text;
begin
  foreach k in array array['description', 'internal_name', 'name_alt'] loop
    if p_item ? k then
      if coalesce(jsonb_typeof(p_item -> k), 'null') not in ('string', 'null') then
        raise exception 'rejected: bad item';
      end if;
      v_len := case k when 'description' then 1000 else 80 end;
      if char_length(btrim(coalesce(p_item ->> k, ''))) > v_len then
        v_label := case k when 'description' then 'Description' when 'internal_name' then 'Internal name' else 'Second-language name' end;
        raise exception 'rejected: % is too long', v_label;
      end if;
    end if;
  end loop;
  foreach k in array array['min_qty', 'max_qty'] loop
    if p_item ? k and coalesce(jsonb_typeof(p_item -> k), 'null') <> 'null' then
      if not is_int(p_item -> k) or (p_item ->> k)::bigint < 1 or (p_item ->> k)::bigint > 1000000 then
        raise exception 'rejected: Minimum and maximum quantity must be whole numbers of at least 1';
      end if;
    end if;
  end loop;
  v_min := case when coalesce(jsonb_typeof(p_item -> 'min_qty'), 'null') = 'null' then null else (p_item ->> 'min_qty')::bigint end;
  v_max := case when coalesce(jsonb_typeof(p_item -> 'max_qty'), 'null') = 'null' then null else (p_item ->> 'max_qty')::bigint end;
  if v_min is not null and v_max is not null and v_min > v_max then
    raise exception 'rejected: Minimum quantity cannot exceed the maximum';
  end if;

  for vr in select value from jsonb_array_elements(coalesce(p_item -> 'variants', '[]'::jsonb)) loop
    v_sold := coalesce(vr ->> 'sold_by', 'unit');
    if v_sold not in ('unit', 'kg', '100g') then
      raise exception 'rejected: bad variant';
    end if;
    if vr ? 'open_price' and coalesce(jsonb_typeof(vr -> 'open_price'), 'null') not in ('boolean', 'null') then
      raise exception 'rejected: bad variant';
    end if;
    foreach k in array array['open_price_min_sen', 'open_price_max_sen'] loop
      if coalesce(jsonb_typeof(vr -> k), 'null') <> 'null' and (not is_int(vr -> k) or (vr ->> k)::bigint < 0) then
        raise exception 'rejected: Price limits must be whole numbers of sen, 0 or more';
      end if;
    end loop;
    v_lo := case when coalesce(jsonb_typeof(vr -> 'open_price_min_sen'), 'null') = 'null' then null else (vr ->> 'open_price_min_sen')::bigint end;
    v_hi := case when coalesce(jsonb_typeof(vr -> 'open_price_max_sen'), 'null') = 'null' then null else (vr ->> 'open_price_max_sen')::bigint end;
    if v_lo is not null and v_hi is not null and v_lo > v_hi then
      raise exception 'rejected: Minimum price cannot exceed the maximum';
    end if;
    if coalesce((vr ->> 'open_price')::boolean, false) and v_sold <> 'unit' then
      raise exception 'rejected: A variant is either open price or sold by weight, not both';
    end if;
    if (coalesce((vr ->> 'open_price')::boolean, false) or v_sold <> 'unit')
       and coalesce(jsonb_typeof(vr -> 'clearance_price_sen'), 'null') <> 'null' then
      raise exception 'rejected: Open-price and weighed variants have no clearance price';
    end if;
  end loop;
end
$$;

-- Writes the catalog fields of a saved item and its variants (only the keys present in the payload).
create function app.apply_item_catalog_fields(p_shop uuid, p_item_id text, p_item jsonb) returns void
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  vr jsonb;
  v_has_clear boolean;
begin
  update items set
    description = case when p_item ? 'description' then nullif(btrim(coalesce(p_item ->> 'description', '')), '') else description end,
    internal_name = case when p_item ? 'internal_name' then nullif(btrim(coalesce(p_item ->> 'internal_name', '')), '') else internal_name end,
    name_alt = case when p_item ? 'name_alt' then nullif(btrim(coalesce(p_item ->> 'name_alt', '')), '') else name_alt end,
    min_qty = case when p_item ? 'min_qty' then (p_item ->> 'min_qty')::integer else min_qty end,
    max_qty = case when p_item ? 'max_qty' then (p_item ->> 'max_qty')::integer else max_qty end,
    updated_at = now()
  where shop_id = p_shop and id = p_item_id;

  for vr in select value from jsonb_array_elements(coalesce(p_item -> 'variants', '[]'::jsonb)) loop
    -- A variant that now has a clearance version cannot also be weighed or open price: validated before, enforced here.
    update variants set
      sold_by = case when vr ? 'sold_by' then coalesce(vr ->> 'sold_by', 'unit') else sold_by end,
      open_price = case when vr ? 'open_price' then coalesce((vr ->> 'open_price')::boolean, false) else open_price end,
      open_price_min_sen = case when vr ? 'open_price_min_sen' then (vr ->> 'open_price_min_sen')::integer else open_price_min_sen end,
      open_price_max_sen = case when vr ? 'open_price_max_sen' then (vr ->> 'open_price_max_sen')::integer else open_price_max_sen end,
      updated_at = now()
    where shop_id = p_shop and id = vr ->> 'id' and item_id = p_item_id
      and (vr ? 'sold_by' or vr ? 'open_price' or vr ? 'open_price_min_sen' or vr ? 'open_price_max_sen');
    select exists (select 1 from variants c where c.shop_id = p_shop and c.clearance_of_variant_id = vr ->> 'id' and c.active) into v_has_clear;
    if v_has_clear and exists (
      select 1 from variants b where b.shop_id = p_shop and b.id = vr ->> 'id' and (b.open_price or b.sold_by <> 'unit')
    ) then
      raise exception 'rejected: Open-price and weighed variants have no clearance price';
    end if;
  end loop;
end
$$;

-- bo_import_items: the same fields from an import row (item fields apply to the row's item, variant fields to its variant).
create function app.apply_import_extras(r jsonb, p_item_id text, p_variant_id text, p_line text) returns void
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_item jsonb := '{}'::jsonb;
  v_var jsonb := '{}'::jsonb;
  k text;
begin
  foreach k in array array['description', 'internal_name', 'name_alt', 'min_qty', 'max_qty'] loop
    if r ? k then v_item := v_item || jsonb_build_object(k, r -> k); end if;
  end loop;
  foreach k in array array['sold_by', 'open_price', 'open_price_min_sen', 'open_price_max_sen'] loop
    if r ? k then v_var := v_var || jsonb_build_object(k, r -> k); end if;
  end loop;
  if v_item = '{}'::jsonb and v_var = '{}'::jsonb then
    return;
  end if;
  begin
    perform app.validate_item_catalog_fields(v_item || jsonb_build_object('variants',
      case when v_var = '{}'::jsonb then '[]'::jsonb else jsonb_build_array(v_var) end));
    perform app.apply_item_catalog_fields(v_shop, p_item_id, v_item || jsonb_build_object('variants',
      case when v_var = '{}'::jsonb then '[]'::jsonb else jsonb_build_array(v_var || jsonb_build_object('id', p_variant_id)) end));
  exception when others then
    -- Name the line, keep the reason.
    if sqlerrm like 'rejected: %' then
      raise exception 'rejected: line %: %', p_line, substr(sqlerrm, 11);
    end if;
    raise;
  end;
end
$$;
revoke all on function app.validate_item_catalog_fields(jsonb), app.apply_item_catalog_fields(uuid, text, jsonb),
  app.apply_import_extras(jsonb, text, text, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Patch a live function definition: replace exactly one occurrence of `old` or abort the migration.
-- ---------------------------------------------------------------------------
create or replace function pg_temp.patch_function(p_sig regprocedure, p_old text, p_new text) returns void
language plpgsql
as $$
declare
  v_def text := replace(pg_get_functiondef(p_sig), chr(13), '');
  v_hits integer := (length(v_def) - length(replace(v_def, p_old, ''))) / greatest(length(p_old), 1);
begin
  if v_hits <> 1 then
    raise exception 'patch_function(%): expected exactly one match for %, found %', p_sig, left(p_old, 60), v_hits;
  end if;
  execute replace(v_def, p_old, p_new);
end
$$;

select pg_temp.patch_function('bo_save_item(jsonb)'::regprocedure,
$old$    raise exception 'rejected: Ingredients: 500 characters at most';
  end if;
$old$,
$new$    raise exception 'rejected: Ingredients: 500 characters at most';
  end if;
  perform app.validate_item_catalog_fields(p_item);
$new$);

select pg_temp.patch_function('bo_save_item(jsonb)'::regprocedure,
$old$  select * into v_item from items where id = v_id;
  return jsonb_build_object($old$,
$new$  perform app.apply_item_catalog_fields(v_shop, v_id, p_item);
  select * into v_item from items where id = v_id;
  return jsonb_build_object($new$);

select pg_temp.patch_function('bo_import_items(jsonb)'::regprocedure,
$old$    elsif v_action = 'update' then
      -- A renamed or re-costed base moves its clearance along.
      update variants set name = v_base.name || ' (Clearance)', cost_sen = v_base.cost_sen, updated_at = now()
       where clearance_of_variant_id = v_base.id;
    end if;
$old$,
$new$    elsif v_action = 'update' then
      -- A renamed or re-costed base moves its clearance along.
      update variants set name = v_base.name || ' (Clearance)', cost_sen = v_base.cost_sen, updated_at = now()
       where clearance_of_variant_id = v_base.id;
    end if;
    perform app.apply_import_extras(r, v_base.item_id, v_base.id, v_line);
$new$);

-- A row built with jsonb_populate_record (sync_push_catalog_item) has NULL, not the default, for a key it lacks.
-- Fill the defaults in.
create function app.catalog_defaults() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_table_name = 'variants' then
    new.sold_by := coalesce(new.sold_by, 'unit');
    new.open_price := coalesce(new.open_price, false);
  else
    new.show_name_alt := coalesce(new.show_name_alt, false);
    new.receipt_qr_text := coalesce(new.receipt_qr_text, '');
  end if;
  return new;
end
$$;
revoke all on function app.catalog_defaults() from public, anon, authenticated;
create trigger aa_catalog_defaults before insert or update on variants for each row execute function app.catalog_defaults();
create trigger aa_catalog_defaults before insert or update on settings for each row execute function app.catalog_defaults();
