-- Accounts on the hosted service: invitations need a yes, people can be removed, one free trial per account, and
-- member details sit behind a permission.

-- ---------------------------------------------------------------------------
-- Who made a shop, and one free trial per account
-- ---------------------------------------------------------------------------
alter table shops add column created_by uuid null;
update shops set created_by = terms_accepted_by where terms_accepted_by is not null;

-- Accounts that have had their trial. No foreign key: it outlives a deleted shop.
create table app.trials_used (
  user_id uuid primary key,
  used_at timestamptz not null default now()
);
revoke all on app.trials_used from public, anon, authenticated, service_role;
insert into app.trials_used (user_id) select distinct created_by from shops where created_by is not null on conflict do nothing;

create function app.shops_creator() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if auth.uid() is not null then
    new.created_by := auth.uid();
  end if;
  return new;
end
$$;
create trigger shops_creator before insert on shops for each row execute function app.shops_creator();

-- At the end of the transaction, so that making the shop can still fill in its settings. A later shop of the same account
-- has no trial date, which app.shop_can_sync reads as not writable until an invoice is paid. Its data stays readable.
create function app.shops_one_trial() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.created_by is null or new.plan <> 'trial' then
    return null;
  end if;
  insert into app.trials_used (user_id) values (new.created_by) on conflict do nothing;
  if not found then
    update shops set trial_ends_at = null where id = new.id;
  end if;
  return null;
end
$$;
create constraint trigger shops_one_trial after insert on shops
  deferrable initially deferred for each row execute function app.shops_one_trial();
revoke all on function app.shops_creator(), app.shops_one_trial() from public, anon, authenticated, service_role;

-- The limit of ten counts the shops the account made, not the ones somebody else added it to.
select app.patch_function_text('public.create_shop(text)'::regprocedure,
  $find$(select count(*) from shop_members where user_id = uid and role = 'owner') >= 10$find$,
  $new$(select count(*) from shops where created_by = uid) >= 10$new$);

-- The back office must tell a shop the account made from one it joined: only the former stops it making its own.
select app.patch_function_text('public.bo_whoami()'::regprocedure,
  $find$'role', m.role) order by$find$,
  $new$'role', m.role, 'joined', sh.created_by is not null and sh.created_by <> auth.uid()) order by$new$);

-- A Solo move that has to be made again (the tablet sold in between, or was cancelled) goes into another new shop. What
-- is left of the trial follows the copy: the end date is the same and the earlier copy becomes read-only, so there is no
-- extra trial time. Only an empty shop can take it, and only from a copy of the same tablet shop.
alter table shops add column moved_from uuid null;
create function public.bo_move_claim(p_shop uuid, p_source uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_from uuid;
  v_ends timestamptz;
begin
  if auth.uid() is null or p_source is null
     or exists (select 1 from app_users where user_id = auth.uid())
     or not exists (select 1 from shop_members where shop_id = p_shop and user_id = auth.uid() and role = 'owner') then
    raise exception 'rejected: not owner';
  end if;
  if app.import_blocker(p_shop) is not null then
    return;
  end if;
  update shops set moved_from = p_source where id = p_shop and created_by = auth.uid();
  select id, trial_ends_at into v_from, v_ends from shops
   where created_by = auth.uid() and moved_from = p_source and id <> p_shop
     and plan = 'trial' and current_period_end is null and trial_ends_at is not null
   limit 1 for update;
  if v_from is null then
    return;
  end if;
  update shops set trial_ends_at = v_ends where id = p_shop and plan = 'trial' and trial_ends_at is null;
  if found then
    update shops set trial_ends_at = null where id = v_from;
  end if;
end
$$;
revoke all on function public.bo_move_claim(uuid, uuid) from public, anon;
grant execute on function public.bo_move_claim(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Invitations: nothing happens until the invited person says yes. They last seven days.
-- ---------------------------------------------------------------------------
-- The confirmed email of a signed-in person who may join a shop (never a tablet login), else null.
create function app.invitee_email() returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select nullif(lower(btrim(u.email)), '') from auth.users u
   where u.id = auth.uid() and u.email_confirmed_at is not null
     and not exists (select 1 from app_users a where a.user_id = u.id)
$$;
revoke all on function app.invitee_email() from public, anon, authenticated, service_role;

-- Kept for a back office that still asks on every sign-in: it joins nothing.
create or replace function accept_invites() returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$ select '[]'::jsonb $$;

-- The waiting invitations of the caller, with the shop's name and who asked (a shop's name can be anything).
create function my_invites() returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object('shopId', i.shop_id, 'shopName', s.name, 'role', i.role,
                                               'invitedBy', (select u.email from auth.users u where u.id = i.invited_by))
                            order by i.created_at, i.shop_id), '[]'::jsonb)
    from shop_invites i join shops s on s.id = i.shop_id
   where i.email = app.invitee_email() and i.created_at > now() - interval '7 days'
$$;

create function accept_invite(p_shop uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_role text;
begin
  if exists (select 1 from app_users where user_id = auth.uid()) then
    raise exception 'rejected: not a member of that shop';
  end if;
  delete from shop_invites where shop_id = p_shop and email = app.invitee_email() and created_at > now() - interval '7 days'
  returning role into v_role;
  if v_role is null then
    raise exception 'rejected: no invitation';
  end if;
  insert into shop_members (shop_id, user_id, role) values (p_shop, auth.uid(), v_role)
  on conflict (shop_id, user_id) do nothing;
end
$$;

create function decline_invite(p_shop uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if exists (select 1 from app_users where user_id = auth.uid()) then
    raise exception 'rejected: not a member of that shop';
  end if;
  delete from shop_invites where shop_id = p_shop and email = app.invitee_email();
end
$$;

select app.patch_function_text('public.invite_member(uuid,text,text)'::regprocedure,
  $find$insert into shop_invites (shop_id, email, role, invited_by)$find$,
  $new$if not app.rate_hit('invite:' || auth.uid()::text, 20, 86400) then
    raise exception 'rejected: too many invitations';
  end if;
  insert into shop_invites (shop_id, email, role, invited_by)$new$);

create function withdraw_invite(p_shop uuid, p_email text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not exists (select 1 from shop_members where shop_id = p_shop and user_id = auth.uid() and role = 'owner') then
    raise exception 'rejected: not owner';
  end if;
  delete from shop_invites where shop_id = p_shop and email = lower(btrim(coalesce(p_email, '')));
end
$$;

-- An owner takes away any back-office person, never the last owner. Every check reads shop_members live, so a session
-- that is still open loses the shop with the row. What they could use later goes too: their invitations and unused
-- tablet codes.
create function remove_member(p_shop uuid, p_user uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_role text;
begin
  -- One removal at a time per shop, so two owners cannot remove each other.
  perform 1 from shops where id = p_shop for update;
  if not exists (select 1 from shop_members where shop_id = p_shop and user_id = auth.uid() and role = 'owner') then
    raise exception 'rejected: not owner';
  end if;
  select role into v_role from shop_members where shop_id = p_shop and user_id = p_user;
  if v_role is null then
    raise exception 'rejected: not a member of that shop';
  end if;
  if v_role = 'owner' and (select count(*) from shop_members where shop_id = p_shop and role = 'owner') < 2 then
    raise exception 'rejected: a shop needs an owner';
  end if;
  delete from shop_invites where shop_id = p_shop and invited_by = p_user;
  update app.device_pairings set expires_at = now() where shop_id = p_shop and created_by = p_user and used_at is null;
  delete from user_prefs where user_id = p_user and active_shop_id = p_shop;
  delete from shop_members where shop_id = p_shop and user_id = p_user;
end
$$;

revoke all on function my_invites(), accept_invite(uuid), decline_invite(uuid), withdraw_invite(uuid, text), remove_member(uuid, uuid)
  from public, anon, authenticated;
grant execute on function my_invites(), accept_invite(uuid), decline_invite(uuid), withdraw_invite(uuid, text), remove_member(uuid, uuid)
  to authenticated;

-- ---------------------------------------------------------------------------
-- Member details need the 'members' permission
-- ---------------------------------------------------------------------------
create or replace view permission_catalogue as
select v.key::text as key, v.scope::text as scope, v.label::text as label
from (values
  ('sell', 'counter', 'Sell'),
  ('manual_discount', 'counter', 'Apply manual discount'),
  ('void_line', 'counter', 'Void a line before payment'),
  ('refund', 'counter', 'Refund or void a sale'),
  ('open_drawer', 'counter', 'Open the cash drawer without a sale'),
  ('cash_in_out', 'counter', 'Cash in and out'),
  ('close_shift', 'counter', 'Close the shift'),
  ('reprint_receipt', 'counter', 'Reprint a receipt'),
  ('stock_in', 'counter', 'Stock in'),
  ('markdown_wastage', 'counter', 'Mark down and wastage'),
  ('view_reports_tablet', 'counter', 'View reports on the tablet'),
  ('edit_preorders', 'counter', 'Edit and cancel pre-orders'),
  ('reservations', 'counter', 'Reservations and deposits'),
  ('catalog', 'backoffice', 'Catalog'),
  ('promotions', 'backoffice', 'Promotions'),
  ('stock', 'backoffice', 'Stock'),
  ('reports', 'backoffice', 'Reports'),
  ('staff', 'backoffice', 'Staff and roles'),
  ('settings', 'backoffice', 'Settings'),
  ('purchasing', 'backoffice', 'Suppliers and purchase orders'),
  ('einvoice', 'backoffice', 'E-invoice export'),
  ('members', 'backoffice', 'Members')
) as v (key, scope, label);

update shop_roles set permissions = array_append(permissions, 'members') where preset = 'manager' and not ('members' = any (permissions));

-- Restrictive, on top of the shop isolation. Definer functions (the tablet's sync, erasing, the move) are not affected.
create policy members_permission on members as restrictive for all to authenticated
  using ((select app.has_bo_permission('members'))) with check ((select app.has_bo_permission('members')));
create policy members_permission on points_ledger as restrictive for select to authenticated
  using ((select app.has_bo_permission('members')));
create policy members_permission on credit_ledger as restrictive for select to authenticated
  using ((select app.has_bo_permission('members')));

-- The top-customers report is for 'reports'; who the customers are is not.
select app.patch_function_text('app.report_top_customers(uuid,date,date,uuid)'::regprocedure,
  $find$'member', coalesce(m.name, 'Deleted member'), 'phone', coalesce(m.phone_mask, ''),$find$,
  $new$'member', case when app.has_bo_permission('members') then coalesce(m.name, 'Deleted member') else 'Member' end,
               'phone', case when app.has_bo_permission('members') then coalesce(m.phone_mask, '') else '' end,$new$);

select app.apply_permission_gates();
