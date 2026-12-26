-- Add-ons on sale lines. Each line keeps a snapshot of the add-ons picked for it, as
-- [{ "addonId": text, "name": text, "priceSen": integer }]. The line's unit_price_sen already
-- includes their prices, so every total check is unchanged.
--
-- sync_push_sale and bo_create_preorder insert `select * from jsonb_populate_recordset(null::sale_lines, ...)`,
-- which gives NULL for a key the payload lacks (a tablet running an app from before add-ons). The column is
-- NOT NULL, so a BEFORE INSERT trigger turns a missing value into '[]' first; the functions themselves
-- are unchanged.
-- A valid add-ons value: an array of objects, each with a text addonId, a non-empty name of at most 40
-- characters and an integer priceSen >= 0. (CASE keeps a cast from running on a bad value.)
create function addons_valid(j jsonb) returns boolean
language sql immutable set search_path = public, pg_temp
as $$
  select coalesce(
    jsonb_typeof(j) = 'array'
    and not exists (
      select 1 from jsonb_array_elements(j) e
      where jsonb_typeof(e) is distinct from 'object'
         or jsonb_typeof(e -> 'addonId') is distinct from 'string'
         or jsonb_typeof(e -> 'name') is distinct from 'string'
         or btrim(e ->> 'name') = '' or char_length(e ->> 'name') > 40
         or not is_int(e -> 'priceSen')
         or (e ->> 'priceSen')::bigint < 0),
    false)
$$;

alter table sale_lines
  add column addons jsonb not null default '[]'::jsonb check (addons_valid(addons));

create function sale_lines_default_addons() returns trigger
language plpgsql set search_path = public, pg_temp
as $$
begin
  new.addons := coalesce(new.addons, '[]'::jsonb);
  return new;
end
$$;
create trigger sale_lines_addons_default before insert on sale_lines
  for each row execute function sale_lines_default_addons();

-- Frozen lines of an unpaid pre-order: SST is left off a line whose item never carries it
-- (variants.item_id -> items.sst_applicable = false) when the amount due is checked. That is decided
-- here from the catalog; a "sst_exempt" flag in the payload is only type-checked and never trusted.
-- Add-ons on a line must be valid (addons_valid). Otherwise as before.
create or replace function check_frozen_lines(fl jsonb, due bigint) returns void
language plpgsql stable set search_path = public, pg_temp
as $$
declare
  l jsonb;
  k text;
  qty bigint;
  unit bigint;
  promo bigint;
  net bigint;
  v_sum bigint := 0;
  v_sst bigint := 0;
  v_bp bigint;
  v_ids text[] := '{}';
  v_exempt boolean;
begin
  if jsonb_typeof(fl) is distinct from 'array' or jsonb_array_length(fl) < 1 then
    raise exception 'rejected: bad payload';
  end if;
  select case when sst_enabled then sst_rate_bp else 0 end into v_bp from settings where id = 'settings';
  v_bp := coalesce(v_bp, 0);
  for l in select value from jsonb_array_elements(fl) loop
    if jsonb_typeof(l) is distinct from 'object'
       or jsonb_typeof(l -> 'line_id') is distinct from 'string'
       or jsonb_typeof(l -> 'variant_id') is distinct from 'string'
       or coalesce(jsonb_typeof(l -> 'promotion_id'), 'null') not in ('string', 'null')
       or not addons_valid(coalesce(l -> 'addons', '[]'::jsonb))
       or coalesce(jsonb_typeof(l -> 'sst_exempt'), 'boolean') <> 'boolean' then
      raise exception 'rejected: bad payload';
    end if;
    foreach k in array array['qty', 'unit_price_sen', 'promotion_discount_sen'] loop
      if not is_int(l -> k) then
        raise exception 'rejected: bad payload';
      end if;
    end loop;
    qty := (l ->> 'qty')::bigint;
    unit := (l ->> 'unit_price_sen')::bigint;
    promo := (l ->> 'promotion_discount_sen')::bigint;
    if qty < 1 or unit < 0 or promo < 0 or promo > qty * unit or (l ->> 'line_id') = any (v_ids) then
      raise exception 'rejected: bad payload';
    end if;
    v_ids := v_ids || (l ->> 'line_id');
    select not i.sst_applicable into v_exempt
    from variants v join items i on i.id = v.item_id where v.id = l ->> 'variant_id';
    if not found then
      raise exception 'rejected: unknown variant';
    end if;
    net := qty * unit - promo;
    v_sum := v_sum + net;
    if v_exempt is not true then
      v_sst := v_sst + (net * v_bp + 5000) / 10000;
    end if;
  end loop;
  if due is distinct from v_sum and due is distinct from v_sum + v_sst then
    raise exception 'rejected: bad totals';
  end if;
end
$$;
revoke execute on function sale_lines_default_addons() from public, anon, authenticated;
