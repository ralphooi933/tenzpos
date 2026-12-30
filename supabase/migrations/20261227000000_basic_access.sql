-- Basic POS access fixes.
-- Functions changed by patch_function_text keep their live body.

-- ---------------------------------------------------------------------------
-- The stock permission check was skipped on a fresh connection: the unset setting made the whole condition null.
-- ---------------------------------------------------------------------------
select app.patch_function_text('app.bo_permission_trigger()'::regprocedure,
  $f$current_setting('app.po_receiving', true) = 'on'$f$,
  $f$coalesce(current_setting('app.po_receiving', true), '') = 'on'$f$);

-- ---------------------------------------------------------------------------
-- Stock history is written by the server's functions only. Items and variants are archived, never deleted.
-- ---------------------------------------------------------------------------
revoke insert, update, delete on public.stock_movements from anon, authenticated;
revoke delete on public.items, public.variants from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Only the shop's owner makes, restores, switches off or removes an owner at the counter.
-- ---------------------------------------------------------------------------
create or replace function app.staff_role_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if current_user not in ('anon', 'authenticated', 'authenticator', 'service_role') then
    if app.import_shop() is not null then
      if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
      if tg_op = 'DELETE' then return old; end if;
      return new;
    end if;
  end if;
  if auth.uid() is null or app.device_shop_id() is not null then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if (tg_op = 'INSERT' and new.role = 'owner')
     or (tg_op = 'DELETE' and old.role = 'owner')
     or (tg_op = 'UPDATE' and (old.role = 'owner' or new.role = 'owner')
         and (new.role, new.active, new.id) is distinct from (old.role, old.active, old.id)) then
    if not exists (select 1 from shop_members m
                    where m.shop_id = case when tg_op = 'DELETE' then old.shop_id else new.shop_id end
                      and m.user_id = auth.uid() and m.role = 'owner') then
      raise exception 'rejected: only the shop owner can add, change or remove an owner';
    end if;
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  if coalesce(current_setting('app.role_assign', true), '') = 'on' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.role_id is not null and not exists (select 1 from shop_roles r where r.shop_id = new.shop_id and r.id = new.role_id and r.preset = 'cashier') then
      raise exception 'rejected: assign roles with bo_set_staff_role';
    end if;
  elsif new.role_id is distinct from old.role_id then
    raise exception 'rejected: assign roles with bo_set_staff_role';
  end if;
  return new;
end
$$;
revoke all on function app.staff_role_guard() from public, anon, authenticated;
drop trigger ag_staff_role_guard on public.staff;
create trigger ag_staff_role_guard before insert or update or delete on public.staff
  for each row execute function app.staff_role_guard();

-- ---------------------------------------------------------------------------
-- Invitations: nobody gives more than they hold, checked when sent and again when accepted.
-- ---------------------------------------------------------------------------
create function app.can_invite(p_shop uuid, p_inviter uuid, p_role text) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
    select 1 from shop_members m
     where m.shop_id = p_shop and m.user_id = p_inviter
       and (m.role = 'owner'
            or (m.role = 'manager' and p_role <> 'owner'
                and (m.role_id is null
                     or (p_role = 'staff' and exists (select 1 from shop_roles r
                           where r.shop_id = m.shop_id and r.id = m.role_id and 'staff' = any (r.permissions)))))))
$$;
revoke all on function app.can_invite(uuid, uuid, text) from public, anon, authenticated;

-- The staff permission of the shop that is named, not of the shop the caller has open.
do $$
declare
  f text;
begin
  foreach f in array array['public.invite_member(uuid,text,text)', 'public.list_members(uuid)'] loop
    perform app.patch_function_text(f::regprocedure, $f$perform app.assert_bo_permission('staff');$f$,
      $f$if not app.has_shop_permission(p_shop, 'staff') then
    raise exception 'rejected: no permission (staff)';
  end if;$f$);
  end loop;
end
$$;

-- The same in the list of gates, so applying them again never brings the old check back.
select app.patch_function_text('app.apply_permission_gates()'::regprocedure,
  $f$E'  perform app.assert_bo_permission(''staff'');\n  return pg_catalog.jsonb_build_object(');$f$,
  $f$E'  if not app.has_shop_permission(p_shop, ''staff'') then\n    raise exception ''rejected: no permission (staff)'';\n  end if;\n  return pg_catalog.jsonb_build_object(');$f$);
select app.patch_function_text('app.apply_permission_gates()'::regprocedure,
  $f$E'  perform app.assert_bo_permission(''staff'');\n  if p_role is null or p_role not in');$f$,
  $f$E'  if not app.has_shop_permission(p_shop, ''staff'') then\n    raise exception ''rejected: no permission (staff)'';\n  end if;\n  if p_role is null or p_role not in');$f$);
do $$
declare
  f text;
begin
  foreach f in array array['list_members(uuid)', 'invite_member(uuid,text,text)'] loop
    perform app.patch_function_text('app.permission_gate_markers()'::regprocedure,
      format('(''public.%s'', ''app.assert_bo_permission(''''staff'''')'')', f),
      format('(''public.%s'', ''app.has_shop_permission(p_shop, ''''staff'''')'')', f));
  end loop;
end
$$;

select app.patch_function_text('public.invite_member(uuid,text,text)'::regprocedure,
  $f$  if v_email !~$f$,
  $f$  if not app.can_invite(p_shop, auth.uid(), p_role) then
    raise exception 'rejected: you can only invite someone as staff (tablet only)';
  end if;
  if v_email !~$f$);

select app.patch_function_text('public.accept_invite(uuid)'::regprocedure, $f$  v_role text;$f$, $f$  v_role text;
  v_by uuid;$f$);
select app.patch_function_text('public.accept_invite(uuid)'::regprocedure,
  $f$returning role into v_role;$f$, $f$returning role, invited_by into v_role, v_by;$f$);
select app.patch_function_text('public.accept_invite(uuid)'::regprocedure,
  $f$  insert into shop_members (shop_id, user_id, role)$f$,
  $f$  -- The person who sent it must still be allowed to.
  if not app.can_invite(p_shop, v_by, v_role) then
    raise exception 'rejected: that invitation is no longer valid; ask for a new one';
  end if;
  insert into shop_members (shop_id, user_id, role)$f$);
select app.patch_function_text('public.my_invites()'::regprocedure,
  $f$i.created_at > now() - interval '7 days'$f$,
  $f$i.created_at > now() - interval '7 days' and app.can_invite(i.shop_id, i.invited_by, i.role)$f$);

-- ---------------------------------------------------------------------------
-- Hosted: only a login this shop's pairing made (or one already its tablet) can be made a tablet. Anything else
-- answers like an email with no account. Self-hosted: the owner makes the login by hand, as the guide says.
-- ---------------------------------------------------------------------------
create function app.assert_tablet_login(p_user uuid, p_shop uuid) returns void
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if (select c.billing_mode from app.deployment_config c) = 'selfhost'
     or exists (select 1 from shops s where s.id = p_shop and s.plan = 'selfhost')
     or exists (select 1 from app_users a where a.user_id = p_user and a.shop_id = p_shop)
     or exists (select 1 from app.device_pairings d where d.user_id = p_user and d.shop_id = p_shop) then
    return;
  end if;
  raise exception 'rejected: unknown login';
end
$$;
revoke all on function app.assert_tablet_login(uuid, uuid) from public, anon, authenticated;

select app.patch_function_text('public.provision_device(uuid,text)'::regprocedure,
  $f$  insert into app_users$f$,
  $f$  perform app.assert_tablet_login(p_user_id, v_shop);
  insert into app_users$f$);
select app.patch_function_text('public.bo_provision_device(text,text)'::regprocedure,
  $f$  if p_device_id = 'BO' then$f$,
  $f$  perform app.assert_tablet_login(uid, app.active_shop_id());
  if p_device_id = 'BO' then$f$);
select app.patch_function_text('public.bo_provision_kitchen(text,text)'::regprocedure,
  $f$  if p_device_id is null or$f$,
  $f$  perform app.assert_tablet_login(uid, v_shop);
  if p_device_id is null or$f$);

-- ---------------------------------------------------------------------------
-- A lapsed shop can still cut someone off: revoke a tablet, switch off or remove a staff member.
-- ---------------------------------------------------------------------------
select app.patch_function_text('app.writable_trigger()'::regprocedure,
  $f$begin
  if tg_op = 'DELETE' then$f$,
  $f$begin
  if tg_table_name = 'app_users' and tg_op = 'UPDATE' then
    if new.revoked_at is not null and to_jsonb(new) - 'revoked_at' = to_jsonb(old) - 'revoked_at' then
      return new;
    end if;
  elsif tg_table_name = 'staff' and tg_op = 'DELETE' then
    return old;
  elsif tg_table_name = 'staff' and tg_op = 'UPDATE' then
    if not new.active and to_jsonb(new) - '{active,updated_at}'::text[] = to_jsonb(old) - '{active,updated_at}'::text[] then
      return new;
    end if;
  elsif tg_table_name = 'change_log' and tg_op = 'INSERT' then
    -- The tablets must hear of it. Only the server writes this table.
    if new.table_name = 'staff' then
      return new;
    end if;
  end if;
  if tg_op = 'DELETE' then$f$);

-- ---------------------------------------------------------------------------
-- Delete history: the owner only, with the owner PIN checked here too, and written in the audit log.
-- ---------------------------------------------------------------------------
select app.patch_function_text('public.bo_delete_history(jsonb)'::regprocedure,
  $f$  perform app.assert_bo_permission('settings');$f$,
  $f$  perform app.assert_bo_permission('settings');
  if not exists (select 1 from shop_members m where m.shop_id = v_shop and m.user_id = auth.uid() and m.role = 'owner') then
    raise exception 'rejected: only the owner can delete history';
  end if;$f$);
-- The proof is made from the PIN with the staff member's approval key, which only the server holds.
select app.patch_function_text('public.bo_delete_history(jsonb)'::regprocedure,
  $f$  -- One purge at a time;$f$,
  $f$  if not exists (select 1 from staff_approval_keys k where k.shop_id = v_shop and k.staff_id = v_staff) then
    raise exception 'rejected: set the owner PIN again';
  end if;
  if not exists (select 1 from staff_approval_keys k
                  where k.shop_id = v_shop and k.staff_id = v_staff
                    and encode(app.hmac_sha256(k.key, convert_to('tzpurge|' || v_req || '|' || v_date::text || '|' || v_staff, 'UTF8')), 'hex')
                        = lower(coalesce(p ->> 'proof', ''))) then
    raise exception 'rejected: wrong owner PIN';
  end if;

  -- One purge at a time;$f$);
-- The shift count was taken after the books step, so it showed the wrong number.
select app.patch_function_text('public.bo_delete_history(jsonb)'::regprocedure,
  $f$perform app.books_after_cleanup(v_shop);
  get diagnostics v_n = row_count;$f$,
  $f$get diagnostics v_n = row_count;
  perform app.books_after_cleanup(v_shop);$f$);
select app.patch_function_text('public.bo_delete_history(jsonb)'::regprocedure,
  $f$  insert into history_purges (id, before_date, counts) values (v_req, v_date, v_counts);$f$,
  $f$  insert into history_purges (id, before_date, counts) values (v_req, v_date, v_counts);
  perform app.audit_write(v_shop, 'history.purge', 'history', v_req, null,
    jsonb_build_object('before_date', v_date, 'counts', v_counts), v_staff);$f$);

-- ---------------------------------------------------------------------------
-- Reads: cash corrections, owner alerts, pre-orders (customer names and phones), invitations.
-- ---------------------------------------------------------------------------
create policy reports_permission on public.shift_edits as restrictive for select to authenticated
  using ((select app.has_bo_permission('reports')));
-- The pre-orders screen shows its own conflicts.
create policy read_permission on public.owner_flags as restrictive for select to authenticated
  using ((select app.has_bo_permission('reports'))
         or (kind = 'preorder_conflict' and (select app.has_bo_permission('edit_preorders'))));
create policy read_permission on public.preorders as restrictive for select to authenticated
  using ((select app.has_bo_permission('edit_preorders') or app.has_bo_permission('reports')));
create policy staff_permission on public.shop_invites as restrictive for select to authenticated
  using (shop_id = (select app.active_shop_id()) and (select app.has_bo_permission('staff')));

-- Payment account ids and who-did-what columns are for the server. No screen reads them from the table.
revoke select on public.shops from anon, authenticated;
grant select (id, name, slug, plan, plan_status, trial_ends_at, current_period_end, created_at, audit_retention_days,
              terms_version, terms_accepted_at, cancel_at_period_end, next_plan, next_books, founding_until, books_trial_until)
  on public.shops to authenticated;

-- ---------------------------------------------------------------------------
-- Product photos: item pictures need "catalog", logos and payment QR pictures "settings". Listing shows your own
-- shop's folder only; the public address of a picture does not use this policy.
-- ---------------------------------------------------------------------------
select app.patch_function_text('app.photo_qr_allowed(text,text)'::regprocedure,
  $f$  return true;$f$,
  $f$  if lower(split_part(p_name, '/', 2)) like 'logo-%' then
    return app.has_shop_permission(v_shop, 'settings');
  end if;
  return app.has_shop_permission(v_shop, 'catalog');$f$);

do $$
begin
  if to_regclass('storage.objects') is null then
    return;
  end if;
  drop policy if exists product_photos_public_read on storage.objects;
  drop policy if exists product_photos_own_read on storage.objects;
  create policy product_photos_own_read on storage.objects
    for select to authenticated
    using (bucket_id = 'product-photos' and split_part(name, '/', 1) in (select s::text from unnest(app.admin_shop_ids()) s));
end
$$;

-- A manager who has no role limit, or holds rights the caller lacks, is changed by the owner only (as bo_set_staff_role
-- does for tablet staff).
select app.patch_function_text('public.bo_set_member_role(uuid,uuid,text)'::regprocedure,
  $f$  if p_role_id is not null then
    perform app.assert_can_assign(p_shop, p_role_id);$f$,
  $f$  if v_caller <> 'owner' then
    if exists (select 1 from shop_members where shop_id = p_shop and user_id = p_user and role_id is null) then
      raise exception 'rejected: not owner';
    end if;
    perform app.assert_can_assign(p_shop, (select role_id from shop_members where shop_id = p_shop and user_id = p_user));
  end if;
  if p_role_id is not null then
    perform app.assert_can_assign(p_shop, p_role_id);$f$);
