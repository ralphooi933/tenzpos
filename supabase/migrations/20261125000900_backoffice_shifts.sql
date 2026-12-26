-- An audit trail for the cash figures an owner can change on a shift, and the owner's edit
-- function. The trigger records the same cases sync_push_shift treats as owner-only: any change
-- to the opening float, and a change to the counted cash of a shift that
-- was already closed. An ordinary close (counted cash going from null to a value) is not an edit.

create table shift_edits (
  id bigint generated always as identity primary key,
  shift_id text not null references shifts (id) on delete cascade,
  at timestamptz not null default now(),
  by_user uuid null,
  source text not null check (source in ('back_office', 'device')),
  edited_by text null,
  reason text null,
  old_float_sen integer not null,
  new_float_sen integer not null,
  old_counted_sen integer null,
  new_counted_sen integer null,
  old_expected_sen integer null,
  new_expected_sen integer null
);
create index shift_edits_shift_id on shift_edits (shift_id, id);

alter table shift_edits enable row level security;
create policy owner_read on shift_edits for select using (is_owner());

-- Written only by the trigger below: no one gets a write grant.
revoke all on shift_edits from public, anon, authenticated;
grant select on shift_edits to authenticated;

create function shifts_audit() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if new.opening_float_sen is distinct from old.opening_float_sen
     or (old.closed_at is not null and new.counted_cash_sen is distinct from old.counted_cash_sen) then
    insert into shift_edits (shift_id, by_user, source, edited_by, reason,
                             old_float_sen, new_float_sen, old_counted_sen, new_counted_sen,
                             old_expected_sen, new_expected_sen)
    values (new.id, auth.uid(), case when is_owner() then 'back_office' else 'device' end, new.edited_by,
            nullif(current_setting('bo.edit_reason', true), ''),
            old.opening_float_sen, new.opening_float_sen, old.counted_cash_sen, new.counted_cash_sen,
            old.expected_cash_sen, new.expected_cash_sen);
  end if;
  return new;
end
$$;
create trigger shifts_audit after update on shifts
  for each row execute function shifts_audit();
revoke execute on function shifts_audit() from public, anon, authenticated;

-- p = { shift_id, base_version, edited_by, reason, opening_float_sen?, counted_cash_sen? }.
-- Owner only, and only a closed shift ('rejected: shift open' otherwise). A base_version that is not the row's current version is a conflict (nothing is
-- written), exactly as for a tablet push; the update moves the version on, so a tablet update
-- built on the old version is answered with 'conflict' in turn.
create function bo_edit_shift(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_id text;
  v_by text;
  v_reason text;
  v_old shifts;
  v_new shifts;
  v_float integer;
  v_counted integer;
  v_expected integer;
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  if jsonb_typeof(p -> 'shift_id') is distinct from 'string' or btrim(p ->> 'shift_id') = ''
     or jsonb_typeof(p -> 'edited_by') is distinct from 'string'
     or not is_int(p -> 'base_version') then
    raise exception 'rejected: bad payload';
  end if;
  v_id := p ->> 'shift_id';
  v_by := p ->> 'edited_by';
  if not is_active_owner_staff(v_by) then
    raise exception 'rejected: approver not owner';
  end if;
  v_reason := case when jsonb_typeof(p -> 'reason') = 'string' then btrim(p ->> 'reason') else '' end;
  if v_reason = '' then
    raise exception 'rejected: reason required';
  end if;
  if (p ? 'opening_float_sen' and jsonb_typeof(p -> 'opening_float_sen') <> 'null'
      and (not is_int(p -> 'opening_float_sen') or (p ->> 'opening_float_sen')::numeric < 0
           or (p ->> 'opening_float_sen')::numeric > 2147483647))
     or (p ? 'counted_cash_sen' and jsonb_typeof(p -> 'counted_cash_sen') <> 'null'
         and (not is_int(p -> 'counted_cash_sen') or (p ->> 'counted_cash_sen')::numeric < 0
              or (p ->> 'counted_cash_sen')::numeric > 2147483647)) then
    raise exception 'rejected: bad amount';
  end if;
  if coalesce(jsonb_typeof(p -> 'opening_float_sen'), 'null') = 'null'
     and coalesce(jsonb_typeof(p -> 'counted_cash_sen'), 'null') = 'null' then
    raise exception 'rejected: nothing to change';
  end if;

  select * into v_old from shifts where id = v_id for update;
  if not found then
    raise exception 'rejected: unknown shift';
  end if;
  -- An open shift belongs to its tablet: its close push would be a conflict after any edit here.
  if v_old.closed_at is null then
    raise exception 'rejected: shift open';
  end if;
  if (p ->> 'base_version')::numeric <> v_old.version then
    return jsonb_build_object('status', 'conflict', 'server', to_jsonb(v_old));
  end if;

  v_float := coalesce((p ->> 'opening_float_sen')::integer, v_old.opening_float_sen);
  v_counted := (p ->> 'counted_cash_sen')::integer;
  if v_float = v_old.opening_float_sen and (v_counted is null or v_counted is not distinct from v_old.counted_cash_sen) then
    raise exception 'rejected: nothing to change';
  end if;

  -- A float change moves what the drawer should hold by the same amount.
  v_expected := v_old.expected_cash_sen;
  if v_expected is not null then
    v_expected := v_expected + (v_float - v_old.opening_float_sen);
  end if;

  perform set_config('bo.edit_reason', v_reason, true);
  update shifts set
    opening_float_sen = v_float,
    counted_cash_sen = coalesce(v_counted, counted_cash_sen),
    expected_cash_sen = v_expected,
    edited_by = v_by
  where id = v_id
  returning * into v_new;
  perform set_config('bo.edit_reason', '', true);

  return jsonb_build_object('status', 'ok', 'shift', to_jsonb(v_new));
end
$$;

revoke execute on function bo_edit_shift(jsonb) from public, anon;
grant execute on function bo_edit_shift(jsonb) to authenticated;
