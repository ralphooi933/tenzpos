-- Accounts payable, part 3: photos of supplier bills (several pages, or a PDF).
--
-- The pictures are kept in the database, one small row each, so that one thing works the same in Solo (on the device, inside the
-- backup), self-hosted and hosted: private per shop, checked here (type, size, who), fixed after approval, kept with the books
-- and carried along when a Solo shop moves to a server. The bytes sit in their own table (ap_photo_data), so a later move to
-- file storage changes only app.ap_add_photo and the 'get' call.
--
-- A later OCR step (reading supplier, number, date and total off the picture) would fill the draft before it is saved; nothing
-- here depends on it.

create table ap_photos (
  shop_id uuid not null references shops (id),
  id uuid not null default gen_random_uuid(),
  -- Null: the receipt of an expense (expenses.photo_id points here). Such a photo is never changed or removed.
  ap_bill_id uuid null,
  request_id text not null check (btrim(request_id) <> '' and char_length(request_id) <= 80),
  page integer not null check (page between 1 and 20),
  mime text not null check (mime in ('image/jpeg', 'image/webp', 'application/pdf')),
  size_bytes integer not null check (size_bytes between 1 and 1000000),
  -- What the device said about the picture. 'unclear' needs a manager's reason before the bill can be approved.
  quality text not null check (quality in ('good', 'unclear', 'pdf')),
  problem text not null default '' check (char_length(problem) <= 200),
  accepted_user uuid null,
  accepted_label text not null default '',
  accepted_reason text not null default '' check (char_length(accepted_reason) <= 200),
  accepted_at timestamptz null,
  added_user uuid null,
  added_staff text null,
  added_label text not null default '',
  created_at timestamptz not null default now(),
  primary key (shop_id, id),
  unique (shop_id, request_id),
  foreign key (shop_id, ap_bill_id) references ap_bills (shop_id, id)
);
create index ap_photos_bill_idx on ap_photos (shop_id, ap_bill_id, page);
create index ap_photos_created_idx on ap_photos (shop_id, created_at);

create table ap_photo_data (
  shop_id uuid not null references shops (id),
  ap_photo_id uuid not null,
  -- Base64 of the file.
  data text not null check (char_length(data) <= 1400000),
  primary key (shop_id, ap_photo_id),
  foreign key (shop_id, ap_photo_id) references ap_photos (shop_id, id)
);

-- How many photos a year a hosted shop may keep. The operator sets another number per shop (billing comes later); Solo and
-- self-hosted have no limit.
create table app.ap_photo_limits (
  shop_id uuid primary key references public.shops (id) on delete cascade,
  per_year integer not null check (per_year between 0 and 1000000)
);
alter table app.ap_photo_limits enable row level security;
revoke all on app.ap_photo_limits from public, anon, authenticated, service_role;

do $$
declare
  t text;
begin
  foreach t in array array['ap_photos', 'ap_photo_data'] loop
    execute format('create trigger aa_stamp_shop before insert or update on %I for each row execute function app.stamp_shop()', t);
    execute format('create trigger ab_assert_writable before insert or update or delete on public.%I
                      for each row execute function app.writable_trigger()', t);
    execute format('alter table %I enable row level security', t);
    execute format('create policy shop_isolation on %I for select to authenticated
                    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))', t);
    execute format('revoke all on %I from public, anon, authenticated, service_role', t);
  end loop;
end
$$;

-- While the bill is a draft, pages come and go. Once approved, nothing changes; a bill approved with no photo at all may still
-- get its pages added, and they stay.
create function app.ap_photo_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  b ap_bills;
  v_shop uuid;
  v_photo uuid;
  v_bill uuid;
begin
  if app.import_shop() is not null then
    if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  v_shop := case when tg_op = 'DELETE' then old.shop_id else new.shop_id end;
  if tg_table_name = 'ap_photos' then
    v_bill := case when tg_op = 'DELETE' then old.ap_bill_id else new.ap_bill_id end;
    if tg_op = 'UPDATE' and new.ap_bill_id is distinct from old.ap_bill_id then
      raise exception 'rejected: photos of an approved bill cannot be changed' using errcode = 'restrict_violation';
    end if;
  else
    v_photo := case when tg_op = 'DELETE' then old.ap_photo_id else new.ap_photo_id end;
    select ap_bill_id into v_bill from ap_photos where shop_id = v_shop and id = v_photo;
    if not found then
      raise exception 'rejected: no such photo' using errcode = 'restrict_violation';
    end if;
  end if;
  if v_bill is null then
    if tg_op = 'INSERT' then
      return new;
    end if;
    raise exception 'rejected: the photo of a receipt cannot be changed or removed' using errcode = 'restrict_violation';
  end if;
  select * into b from ap_bills where shop_id = v_shop and id = v_bill;
  if b.status = 'draft' and (tg_op <> 'UPDATE' or (tg_table_name = 'ap_photos'
       and (to_jsonb(new) - array['accepted_user', 'accepted_label', 'accepted_reason', 'accepted_at'])
         = (to_jsonb(old) - array['accepted_user', 'accepted_label', 'accepted_reason', 'accepted_at']))) then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if b.status = 'approved' and b.photos_at_approval = 0 and tg_op = 'INSERT' then
    return new;
  end if;
  raise exception 'rejected: photos of an approved bill cannot be changed' using errcode = 'restrict_violation';
end
$$;
revoke all on function app.ap_photo_guard() from public, anon, authenticated;
create trigger ac_guard before insert or update or delete on ap_photos for each row execute function app.ap_photo_guard();
create trigger ac_guard before insert or update or delete on ap_photo_data for each row execute function app.ap_photo_guard();

-- null: no limit.
create function app.ap_photo_limit(p_shop uuid) returns integer
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select case
    when coalesce((select c.billing_mode from app.deployment_config c) = 'selfhost', false)
      or exists (select 1 from shops s where s.id = p_shop and s.plan = 'selfhost') then null
    else coalesce((select per_year from app.ap_photo_limits where shop_id = p_shop), 1000) end
$$;

create function app.ap_photo_usage(p_shop uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object('limit', app.ap_photo_limit(p_shop),
    'used', (select count(*) from ap_photos where shop_id = p_shop
               and created_at >= (date_trunc('year', now() at time zone 'Asia/Kuala_Lumpur') at time zone 'Asia/Kuala_Lumpur')))
$$;

-- The one way a picture gets in, for a bill page or an expense's receipt (p_bill null): type and size checked by the bytes,
-- counted in the yearly number. p: { request_id, mime, data (base64), quality, problem }.
create function app.ap_store_photo(p_shop uuid, p_bill uuid, p jsonb, p_user uuid, p_staff text, p_label text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_req text := app.po_text(p, 'request_id', 80, true);
  v_mime text := p ->> 'mime';
  v_data text := p ->> 'data';
  v_quality text := p ->> 'quality';
  v_bytes bytea;
  v_usage jsonb;
  v_id uuid;
  v_page integer;
begin
  if v_mime is null or v_mime not in ('image/jpeg', 'image/webp', 'application/pdf') or jsonb_typeof(p -> 'data') is distinct from 'string'
     or length(v_data) > 1400000 or length(v_data) % 4 <> 0 or v_data !~ '^[A-Za-z0-9+/]+={0,2}$' then
    raise exception 'rejected: that file cannot be kept: use a photo or a PDF';
  end if;
  v_bytes := decode(v_data, 'base64');
  if not (case v_mime
      when 'image/jpeg' then substring(v_bytes from 1 for 3) = '\xffd8ff'::bytea
      when 'image/webp' then substring(v_bytes from 1 for 4) = '\x52494646'::bytea and substring(v_bytes from 9 for 4) = '\x57454250'::bytea
      else substring(v_bytes from 1 for 5) = '\x255044462d'::bytea end) then
    raise exception 'rejected: that file is not what it says it is';
  end if;
  if octet_length(v_bytes) > (case when v_mime = 'application/pdf' then 1000000 else 500000 end) then
    raise exception 'rejected: the file is too large';
  end if;
  if v_mime = 'application/pdf' then
    v_quality := 'pdf';
  elsif v_quality is null or v_quality not in ('good', 'unclear') then
    raise exception 'rejected: bad payload';
  end if;
  -- Counted under a lock, so two uploads cannot both take the last one.
  perform pg_advisory_xact_lock(7420006, hashtext(p_shop::text));
  v_usage := app.ap_photo_usage(p_shop);
  if v_usage ->> 'limit' is not null and (v_usage ->> 'used')::integer >= (v_usage ->> 'limit')::integer then
    return jsonb_build_object('status', 'limit');
  end if;
  select coalesce(max(page), 0) + 1 into v_page from ap_photos where shop_id = p_shop and ap_bill_id = p_bill;
  if v_page > 10 then
    raise exception 'rejected: at most 10 pages per bill';
  end if;
  insert into ap_photos (shop_id, ap_bill_id, request_id, page, mime, size_bytes, quality, problem, added_user, added_staff, added_label)
  values (p_shop, p_bill, v_req, v_page, v_mime, octet_length(v_bytes), v_quality,
          case when v_quality = 'unclear' then app.po_text(p, 'problem', 200) else '' end, p_user, p_staff, p_label)
  returning id into v_id;
  insert into ap_photo_data (shop_id, ap_photo_id, data) values (p_shop, v_id, v_data);
  return jsonb_build_object('id', v_id, 'status', 'ok', 'page', v_page, 'quality', v_quality);
end
$$;

-- A page of a bill.
create function app.ap_add_photo(p_shop uuid, b ap_bills, p jsonb, p_user uuid, p_staff text, p_label text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_req text := app.po_text(p, 'request_id', 80, true);
  v_old ap_photos;
  v jsonb;
begin
  select * into v_old from ap_photos where shop_id = p_shop and request_id = v_req;
  if found then
    if v_old.ap_bill_id is distinct from b.id then
      raise exception 'rejected: request id reused';
    end if;
    return jsonb_build_object('id', v_old.id, 'status', 'ok');
  end if;
  if b.status = 'cancelled' or (b.status = 'approved' and b.photos_at_approval > 0) then
    raise exception 'rejected: photos of an approved bill cannot be changed';
  end if;
  v := app.ap_store_photo(p_shop, b.id, p, p_user, p_staff, p_label);
  if v ->> 'status' = 'ok' then
    perform app.audit_write(p_shop, 'ap.photo_add', 'ap_bill', b.id::text, null,
      jsonb_build_object('page', v -> 'page', 'quality', v -> 'quality'), p_staff);
    return jsonb_build_object('id', v -> 'id', 'status', 'ok');
  end if;
  return v;
end
$$;

create or replace function app.ap_photo_check(p_shop uuid, p_bill uuid) returns integer
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if exists (select 1 from ap_photos where shop_id = p_shop and ap_bill_id = p_bill and quality = 'unclear' and accepted_reason = '') then
    raise exception 'rejected: a photo is unclear; retake it, or accept it with a reason';
  end if;
  return (select count(*)::integer from ap_photos where shop_id = p_shop and ap_bill_id = p_bill);
end
$$;

create or replace function app.ap_drop_photos(p_shop uuid, p_bill uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  delete from ap_photo_data d using ap_photos p
   where p.shop_id = p_shop and p.ap_bill_id = p_bill and d.shop_id = p_shop and d.ap_photo_id = p.id;
  delete from ap_photos where shop_id = p_shop and ap_bill_id = p_bill;
end
$$;

-- ---------------------------------------------------------------------------
-- Back office
-- ---------------------------------------------------------------------------
create function public.bo_ap_photo(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_op text;
  v_full boolean;
  b ap_bills;
  x ap_photos;
  v_reason text;
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_full := app.ap_can('bookkeeping');
  if not v_full then
    perform app.assert_bo_permission('purchasing');
  end if;
  v_op := p ->> 'op';
  if v_op = 'usage' then
    return app.ap_photo_usage(v_shop);
  end if;
  if v_op in ('list', 'add') then
    select * into b from ap_bills where shop_id = v_shop and id = app.po_uuid(p, 'bill_id') for update;
  elsif v_op in ('get', 'remove', 'accept') then
    select * into x from ap_photos where shop_id = v_shop and id = app.po_uuid(p, 'id');
    select * into b from ap_bills where shop_id = v_shop and id = x.ap_bill_id;
  else
    raise exception 'rejected: bad payload';
  end if;
  if b.id is null or (not v_full and b.status <> 'draft') then
    -- A repeated remove finds nothing: that is what was asked.
    if v_op = 'remove' and x.id is null then
      return jsonb_build_object('ok', true);
    end if;
    raise exception 'rejected: no such photo or bill';
  end if;
  if v_op = 'list' then
    return jsonb_build_object('usage', app.ap_photo_usage(v_shop), 'locked', b.status = 'cancelled' or (b.status = 'approved' and b.photos_at_approval > 0),
      'rows', coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'page', o.page, 'mime', o.mime, 'sizeBytes', o.size_bytes,
                 'quality', o.quality, 'problem', o.problem, 'acceptedReason', o.accepted_reason, 'acceptedBy', o.accepted_label,
                 'pending', coalesce((to_jsonb(o) ->> 'pending')::boolean, false),
                 'addedBy', o.added_label) order by o.page) from ap_photos o where o.shop_id = v_shop and o.ap_bill_id = b.id), '[]'));
  end if;
  if v_op = 'get' then
    return jsonb_build_object('mime', x.mime, 'data', (select data from ap_photo_data where shop_id = v_shop and ap_photo_id = x.id));
  end if;
  perform app.assert_shop_writable(v_shop);
  if v_op = 'add' then
    if not app.books_available(v_shop) then
      raise exception 'rejected: bookkeeping is not part of this shop''s plan';
    end if;
    return app.ap_add_photo(v_shop, b, p, auth.uid(), null, app.user_label());
  end if;
  if b.status <> 'draft' then
    raise exception 'rejected: photos of an approved bill cannot be changed';
  end if;
  if v_op = 'remove' then
    delete from ap_photo_data where shop_id = v_shop and ap_photo_id = x.id;
    delete from ap_photos where shop_id = v_shop and id = x.id;
    perform app.audit_write(v_shop, 'ap.photo_remove', 'ap_bill', b.id::text, jsonb_build_object('page', x.page), null);
    return jsonb_build_object('ok', true);
  end if;
  perform app.assert_bo_permission('bookkeeping');
  v_reason := app.po_text(p, 'reason', 200, true);
  update ap_photos set accepted_user = auth.uid(), accepted_label = app.user_label(), accepted_reason = v_reason, accepted_at = now()
   where shop_id = v_shop and id = x.id;
  perform app.audit_write(v_shop, 'ap.photo_accept', 'ap_bill', b.id::text, null,
    jsonb_build_object('page', x.page, 'problem', x.problem, 'reason', v_reason));
  return jsonb_build_object('ok', true);
end
$$;

-- ---------------------------------------------------------------------------
-- The counter tablet: a draft and its photos. It sends no supplier list to the tablet; the name is typed, and whoever approves
-- picks the supplier. Both calls can be repeated (the tablet keeps them until they are answered).
-- ---------------------------------------------------------------------------
create function app.ap_counter_staff(p jsonb) returns text
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_staff text := app.po_text(p, 'staff_id', 80, true);
begin
  if not app.staff_can(v_staff, 'purchasing') then
    raise exception 'rejected: no permission (purchasing)';
  end if;
  return v_staff;
end
$$;

create function public.bill_counter_info(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
begin
  perform require_device();
  return app.ap_photo_usage(v_shop) || jsonb_build_object('available', app.books_available(v_shop));
end
$$;

create function public.bill_counter_draft(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_staff text;
  v_req text;
  v_today date := app.books_day(now());
  v_id uuid;
  v_name text;
begin
  perform require_device();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_staff := app.ap_counter_staff(p);
  v_req := app.po_text(p, 'request_id', 80, true);
  select id into v_id from ap_bills where shop_id = v_shop and request_id = v_req;
  if found then
    return jsonb_build_object('status', 'ok', 'id', v_id);
  end if;
  perform app.assert_shop_writable(v_shop);
  if not app.books_available(v_shop) then
    raise exception 'rejected: bookkeeping is not part of this shop''s plan';
  end if;
  if (select count(*) from ap_bills where shop_id = v_shop and status = 'draft') >= 2000 then
    raise exception 'rejected: too many drafts are waiting; approve or throw away some first';
  end if;
  select name into v_name from staff where shop_id = v_shop and id = v_staff;
  -- A tablet with a wrong clock must not lose the bill: a date ahead of today becomes today.
  insert into ap_bills (shop_id, supplier_name, number, bill_date, total_sen, note, request_id, entered_staff, entered_label)
  values (v_shop, app.po_text(p, 'supplier_name', 120), app.po_text(p, 'number', 60), least(app.books_date(p, 'date'), v_today),
          app.books_amount(p, 'total_sen'), app.po_text(p, 'note', 500), v_req, v_staff, coalesce(v_name, '') || ' (counter)')
  returning id into v_id;
  perform app.audit_write(v_shop, 'ap.draft', 'ap_bill', v_id::text, null, jsonb_build_object('from', 'counter'), v_staff);
  return jsonb_build_object('status', 'ok', 'id', v_id);
end
$$;

create function public.bill_counter_photo(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_staff text;
  b ap_bills;
  v_name text;
begin
  perform require_device();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_staff := app.ap_counter_staff(p);
  select * into b from ap_bills where shop_id = v_shop and request_id = app.po_text(p, 'bill_request_id', 80, true) for update;
  if not found then
    raise exception 'rejected: that bill is not there any more';
  end if;
  perform app.assert_shop_writable(v_shop);
  select name into v_name from staff where shop_id = v_shop and id = v_staff;
  return app.ap_add_photo(v_shop, b, p, null, v_staff, coalesce(v_name, '') || ' (counter)');
end
$$;

revoke all on function app.ap_photo_limit(uuid), app.ap_photo_usage(uuid), app.ap_add_photo(uuid, ap_bills, jsonb, uuid, text, text),
  app.ap_store_photo(uuid, uuid, jsonb, uuid, text, text),
  app.ap_counter_staff(jsonb) from public, anon, authenticated;
revoke all on function public.bo_ap_photo(jsonb), public.bill_counter_info(jsonb), public.bill_counter_draft(jsonb),
  public.bill_counter_photo(jsonb) from public, anon, authenticated;
grant execute on function public.bo_ap_photo(jsonb), public.bill_counter_info(jsonb), public.bill_counter_draft(jsonb),
  public.bill_counter_photo(jsonb) to authenticated;

-- Moving a Solo shop: `data` is listed with the pictures, which lets a photo row be larger than other rows.
insert into app.import_tables (ord, tbl, cols, mapped, users, images) values
  (108, 'ap_photos', '{id,ap_bill_id,request_id,page,mime,size_bytes,quality,problem,accepted_user,accepted_label,accepted_reason,accepted_at,added_user,added_staff,added_label,created_at}',
        '{id,ap_bill_id,request_id,added_staff}', '{accepted_user,added_user}', '{}'),
  (109, 'ap_photo_data', '{ap_photo_id,data}', '{ap_photo_id}', '{}', '{data}');

select app.apply_permission_gates();
