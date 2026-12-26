-- The owner can rename an item from the counter (hold the tile; the owner's PIN unless the owner is
-- signed in).
--
-- sync_push_item_rename(p)
--   { action_id: uuid,
--     approved_by: staff id of the owner who approved the rename (must be an active owner),
--     item_id: text,
--     name: text                  the new name, trimmed, 1-60 characters,
--     variant_id: text | null     the item's one default variant, which carries the item's name }
--   -> { status: 'ok' | 'duplicate' }
--
-- items.name and updated_at change. When variant_id is given and that variant belongs to the item
-- and is still named like the item was, it is renamed too, so receipts and tiles agree; a named
-- variant (a flavour or size) is never touched. A name another active item of the same category
-- already uses (case-insensitive, trimmed) is refused. Nothing changes when the name is the same.
-- The change log (log_change triggers) delivers the new names to every tablet through sync_pull.
-- Idempotent per action_id: begin_action answers a replay 'duplicate'. The payload has no nested
-- objects, so begin_action has no device_id to check beyond the caller being a device.
create function sync_push_item_rename(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_dup jsonb;
  v_name text;
  v_item items;
begin
  perform require_device();
  v_dup := begin_action(p, 'item_rename');
  if v_dup is not null then
    return v_dup;
  end if;

  if jsonb_typeof(p->'item_id') is distinct from 'string' or btrim(p->>'item_id') = ''
     or jsonb_typeof(p->'name') is distinct from 'string'
     or (p ? 'variant_id' and jsonb_typeof(p->'variant_id') not in ('string', 'null')) then
    raise exception 'rejected: bad payload';
  end if;
  if jsonb_typeof(p->'approved_by') is distinct from 'string' or not is_active_owner_staff(p->>'approved_by') then
    raise exception 'rejected: owner approval needed';
  end if;
  v_name := btrim(p->>'name');
  if char_length(v_name) < 1 or char_length(v_name) > 60 then
    raise exception 'rejected: bad name';
  end if;

  select * into v_item from items where id = p->>'item_id' for update;
  if not found then
    raise exception 'rejected: unknown item';
  end if;
  if exists (
    select 1 from items o
     where o.category_id = v_item.category_id and o.id <> v_item.id and o.active
       and lower(btrim(o.name)) = lower(v_name)
  ) then
    raise exception 'rejected: duplicate name';
  end if;

  if v_item.name is distinct from v_name then
    update items set name = v_name, updated_at = now() where id = v_item.id;
  end if;
  if jsonb_typeof(p->'variant_id') = 'string' then
    update variants
       set name = v_name, updated_at = now()
     where id = p->>'variant_id' and item_id = v_item.id and name = v_item.name and name is distinct from v_name;
  end if;

  return finish_action(p, 'item_rename', jsonb_build_object('status', 'ok'));
end
$$;

revoke execute on function sync_push_item_rename(jsonb) from public, anon;
grant execute on function sync_push_item_rename(jsonb) to authenticated;
