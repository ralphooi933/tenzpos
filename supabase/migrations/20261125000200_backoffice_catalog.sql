-- Catalog rules the back office relies on: a variant's category, and the clearance-variant link.

-- ---------------------------------------------------------------------------
-- A variant's category is always its item's category
-- ---------------------------------------------------------------------------
-- security definer: the lookups must not depend on the caller's RLS (a device is refused by the
-- row-level policy on variants, not by this trigger).
create function variants_set_category() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  select i.category_id into new.category_id from items i where i.id = new.item_id;
  if not found then
    raise exception 'rejected: unknown item';
  end if;
  return new;
end
$$;

create trigger variants_set_category before insert or update of item_id, category_id on variants
  for each row execute function variants_set_category();

-- Moving an item to another category moves its variants. The update fires each variant's
-- log_change, so the tablet pulls the new category.
create function items_cascade_category() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  update variants set category_id = new.category_id, updated_at = now() where item_id = new.id;
  return null;
end
$$;

create trigger items_cascade_category after update of category_id on items
  for each row when (old.category_id is distinct from new.category_id)
  execute function items_cascade_category();

-- ---------------------------------------------------------------------------
-- Clearance links
-- ---------------------------------------------------------------------------
alter table variants add constraint variants_clearance_link_check
  check ((is_clearance and clearance_of_variant_id is not null)
      or (not is_clearance and clearance_of_variant_id is null));

-- One clearance version per variant.
create unique index variants_one_clearance_per_base on variants (clearance_of_variant_id)
  where clearance_of_variant_id is not null;

-- A clearance shares its base's item (the stock RPC requires it) and a base is never a clearance.
create function variants_check_clearance() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  base variants%rowtype;
begin
  -- A missing link is left to the check constraint above.
  if new.is_clearance and new.clearance_of_variant_id is not null then
    select * into base from variants where id = new.clearance_of_variant_id;
    if not found or base.item_id <> new.item_id or base.is_clearance or base.id = new.id then
      raise exception 'rejected: bad clearance link';
    end if;
  end if;
  -- A variant that other variants are a clearance of cannot become a clearance itself.
  if tg_op = 'UPDATE' and new.is_clearance and exists (
    select 1 from variants v where v.clearance_of_variant_id = new.id
  ) then
    raise exception 'rejected: bad clearance link';
  end if;
  -- A base cannot move to another item while it has a clearance on the old one.
  if tg_op = 'UPDATE' and new.item_id <> old.item_id and exists (
    select 1 from variants v where v.clearance_of_variant_id = new.id and v.item_id <> new.item_id
  ) then
    raise exception 'rejected: bad clearance link';
  end if;
  return new;
end
$$;

create trigger variants_check_clearance before insert or update of item_id, is_clearance, clearance_of_variant_id on variants
  for each row execute function variants_check_clearance();

-- Trigger functions are never called by an API role. Nothing here is granted on, but be explicit
-- so a platform default cannot make them callable.
revoke execute on function variants_set_category() from public, anon, authenticated;
revoke execute on function items_cascade_category() from public, anon, authenticated;
revoke execute on function variants_check_clearance() from public, anon, authenticated;
