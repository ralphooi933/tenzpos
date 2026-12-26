-- Approval key hardening.
--
--  * PIN escalation. A staff PIN is also the source of that person's approval key, so whoever can set it can approve as them.
--    A back-office user who is not the shop's owner may only set a PIN for a staff member whose role holds a subset of their
--    own permissions and no bigger discount cap (the same check as role assignment, app.assert_can_assign), and never for the
--    owner's row. The trigger sits on the staff table, so every path (direct write, RPC, create_shop) goes through it. A counter
--    cannot change a PIN at all. Every PIN set or reset writes an audit row 'staff.pin_set' that holds no PIN data.
--  * Binding. The signed message now carries the shop and the device: 'tz2|kind|shop|device|action|amount|approver|ts'. The
--    server uses the authenticated device's own shop and device id, never what the payload says, so a proof made for one
--    counter is no good on another.
--  * The MAC comparison no longer stops at the first differing character: both sides are hashed and the hashes compared.

create function app.staff_pin_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_changed boolean;
  v_owner boolean;
begin
  if tg_op = 'INSERT' then
    v_changed := new.pin is not null and new.pin <> '{}'::jsonb;
  else
    v_changed := new.pin is distinct from old.pin;
  end if;
  if not v_changed then
    return new;
  end if;
  if app.device_shop_id() is not null then
    raise exception 'rejected: a counter cannot change PINs';
  end if;
  if auth.uid() is not null then
    select m.role = 'owner' into v_owner from shop_members m where m.shop_id = new.shop_id and m.user_id = auth.uid();
    if not coalesce(v_owner, false) then
      if new.role = 'owner' or (tg_op = 'UPDATE' and old.role = 'owner') then
        raise exception 'rejected: only the owner can set the owner''s PIN';
      end if;
      begin
        if new.role_id is null then
          raise exception 'no role';
        end if;
        perform app.assert_can_assign(new.shop_id, new.role_id);
      exception when others then
        raise exception 'rejected: cannot set a PIN for someone with more rights than you';
      end;
    end if;
  end if;
  -- What was done, never the PIN: no hash, salt or key goes into the log.
  perform app.audit_write(new.shop_id, 'staff.pin_set', 'staff', new.id, null,
                          jsonb_build_object('created', tg_op = 'INSERT', 'cleared', new.pin = '{}'::jsonb));
  return new;
end
$$;
-- 'ad': after the default role is filled in (ac_), before the approval key is split off the PIN (af_).
create trigger ad_staff_pin_guard before insert or update on staff for each row execute function app.staff_pin_guard();
revoke all on function app.staff_pin_guard() from public, anon, authenticated;

-- The binding and the comparison.
select app.patch_function_text('app.verify_approval(jsonb,text,text)'::regprocedure,
$find$  v_bind := 'tz1|' || p_kind || '|' || (p ->> 'action_id') ||$find$,
$repl$  if app.caller_device() is null then
    return false;
  end if;
  v_bind := 'tz2|' || p_kind || '|' || app.active_shop_id() || '|' || app.caller_device() || '|' || (p ->> 'action_id') ||$repl$);
select app.patch_function_text('app.verify_approval(jsonb,text,text)'::regprocedure,
$find$  return v_mac = lower(v_proof ->> 'mac');$find$,
$repl$  return sha256(convert_to(v_mac, 'UTF8')) = sha256(convert_to(lower(v_proof ->> 'mac'), 'UTF8'));$repl$);

select app.apply_permission_gates();
