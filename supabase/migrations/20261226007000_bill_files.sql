-- Where bill and receipt photos are kept. Solo keeps them as they were: base64 in ap_photo_data. On a Supabase server
-- (hosted and self-hosted) the file goes into the PRIVATE Storage bucket bill-photos as <shop id>/<photo id>, and the
-- database keeps the row, its size and its SHA-256; ap_photo_data then holds only the marker 'file:<photo id>'.
--
-- Only the bill-files Edge Function touches the bucket (service role): no signed-in person or tablet has any policy on it, so
-- there are no links, no uploads without a row and no way to read, list, replace or delete another shop's files, or one's own.
-- The function works as the caller for the database (the same functions and permission checks as before), checks the bytes
-- itself, and passes the database their size and hash; the row stays "pending" until it confirms the file is stored.

alter table app.deployment_config add column bill_files boolean not null default false;

alter table ap_photos add column sha256 text null check (sha256 is null or sha256 ~ '^[0-9a-f]{64}$');
alter table ap_photos add column pending boolean not null default false;

-- Files whose row has gone (a page removed, a draft thrown away), waiting for the function to delete them.
create table app.ap_file_trash (
  shop_id uuid not null,
  photo_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (shop_id, photo_id)
);
alter table app.ap_file_trash enable row level security;
revoke all on app.ap_file_trash from public, anon, authenticated, service_role;

-- Pictures inside the database that could not be moved into the bucket (not a picture, refused by Storage). They are left alone
-- for a week, so that one shop's bad picture never holds up the others.
create table app.ap_file_left (
  shop_id uuid not null,
  photo_id uuid not null,
  tried_at timestamptz not null default now(),
  primary key (shop_id, photo_id)
);
alter table app.ap_file_left enable row level security;
revoke all on app.ap_file_left from public, anon, authenticated, service_role;

create function app.ap_files_on() returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce((select c.bill_files from app.deployment_config c), false)
$$;

create function app.ap_file_dropped() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if app.import_shop() is not null then
    -- An import empties the new shop first; there is no file of it to delete.
    if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
  end if;
  if app.ap_files_on() then
    insert into app.ap_file_trash (shop_id, photo_id) values (old.shop_id, old.id) on conflict do nothing;
  end if;
  return null;
end
$$;
create trigger zz_file_dropped after delete on ap_photos for each row execute function app.ap_file_dropped();

-- As before (20261226002200), with two changes that move no byte of a kept file: a row stops being pending once its file is
-- stored, and a photo still in the database (a shop moved from a tablet) is replaced by the marker once it is in the bucket.
create or replace function app.ap_photo_guard() returns trigger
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
    -- A tablet's file only ever brings pictures, never a pointer to one.
    if tg_table_name = 'ap_photo_data' then
      if new.data like 'file:%' then
        raise exception 'rejected: a picture points somewhere else';
      end if;
    end if;
    return new;
  end if;
  -- A photo whose file never arrived holds no picture: it can make way for one that does.
  if tg_op = 'DELETE' then
    if tg_table_name = 'ap_photos' then
      if old.pending then return old; end if;
    elsif exists (select 1 from ap_photos where shop_id = old.shop_id and id = old.ap_photo_id and pending) then
      return old;
    end if;
  end if;
  if tg_op = 'UPDATE' then
    if tg_table_name = 'ap_photos' then
      if (to_jsonb(new) - array['pending', 'sha256']) = (to_jsonb(old) - array['pending', 'sha256'])
         and (new.pending = old.pending or (old.pending and not new.pending))
         and (new.sha256 is not distinct from old.sha256 or old.sha256 is null)
         and (new.pending, new.sha256) is distinct from (old.pending, old.sha256) then
        return new;
      end if;
    else
      if new.shop_id = old.shop_id and new.ap_photo_id = old.ap_photo_id
         and old.data not like 'file:%' and new.data = 'file:' || old.ap_photo_id::text then
        return new;
      end if;
    end if;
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
  -- What the device said and the file's own facts never change; a draft's page can be accepted, or removed whole.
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

-- The one way a picture gets in. p: { request_id, mime, quality, problem } and either data (base64: the database checks and
-- keeps it) or, where files are kept in Storage, file: { size, sha256 } from the bill-files function, which has checked the
-- bytes. Sent with data to such a server it answers 'files': send it to the function.
create or replace function app.ap_store_photo(p_shop uuid, p_bill uuid, p jsonb, p_user uuid, p_staff text, p_label text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_req text := app.po_text(p, 'request_id', 80, true);
  v_mime text := p ->> 'mime';
  v_data text := p ->> 'data';
  v_quality text := p ->> 'quality';
  v_files boolean := app.ap_files_on();
  v_bytes bytea;
  v_size integer;
  v_sha text;
  v_usage jsonb;
  v_id uuid := gen_random_uuid();
  v_page integer;
begin
  if v_files and jsonb_typeof(p -> 'file') is distinct from 'object' then
    return jsonb_build_object('status', 'files');
  end if;
  if v_mime is null or v_mime not in ('image/jpeg', 'image/webp', 'application/pdf') then
    raise exception 'rejected: that file cannot be kept: use a photo or a PDF';
  end if;
  if v_files then
    v_sha := p -> 'file' ->> 'sha256';
    if coalesce(v_sha, '') !~ '^[0-9a-f]{64}$' or coalesce(p -> 'file' ->> 'size', '') !~ '^[1-9][0-9]{0,6}$' then
      raise exception 'rejected: bad payload';
    end if;
    v_size := (p -> 'file' ->> 'size')::integer;
  else
    if jsonb_typeof(p -> 'data') is distinct from 'string'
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
    v_size := octet_length(v_bytes);
    v_sha := encode(sha256(v_bytes), 'hex');
  end if;
  if v_size > (case when v_mime = 'application/pdf' then 1000000 else 500000 end) then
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
  insert into ap_photos (shop_id, id, ap_bill_id, request_id, page, mime, size_bytes, quality, problem, added_user, added_staff, added_label, sha256, pending)
  values (p_shop, v_id, p_bill, v_req, v_page, v_mime, v_size, v_quality,
          case when v_quality = 'unclear' then app.po_text(p, 'problem', 200) else '' end, p_user, p_staff, p_label, v_sha, v_files);
  insert into ap_photo_data (shop_id, ap_photo_id, data) values (p_shop, v_id, case when v_files then 'file:' || v_id::text else v_data end);
  return jsonb_build_object('id', v_id, 'status', 'ok', 'page', v_page, 'quality', v_quality);
end
$$;

-- Removes a photo that never arrived, so its replacement is not counted twice towards the year's number.
create function app.ap_drop_pending(p_shop uuid, p_id uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  delete from ap_photo_data where shop_id = p_shop and ap_photo_id = p_id;
  delete from ap_photos where shop_id = p_shop and id = p_id and pending;
end
$$;
revoke all on function app.ap_drop_pending(uuid, uuid) from public, anon, authenticated;

create or replace function app.ap_add_photo(p_shop uuid, b ap_bills, p jsonb, p_user uuid, p_staff text, p_label text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_req text := app.po_text(p, 'request_id', 80, true);
  v_old ap_photos;
  v_replace uuid := app.po_uuid(p, 'replace');
  v jsonb;
begin
  select * into v_old from ap_photos where shop_id = p_shop and request_id = v_req;
  if found then
    if v_old.ap_bill_id is distinct from b.id then
      raise exception 'rejected: request id reused';
    end if;
    -- Sent again while the file never arrived: it must still be sent.
    if v_old.pending and jsonb_typeof(p -> 'file') is distinct from 'object' then
      return jsonb_build_object('status', 'files');
    end if;
    return jsonb_build_object('id', v_old.id, 'status', 'ok');
  end if;
  if b.status = 'cancelled' or (b.status = 'approved' and b.photos_at_approval > 0) then
    raise exception 'rejected: photos of an approved bill cannot be changed';
  end if;
  if v_replace is not null then
    select * into v_old from ap_photos where shop_id = p_shop and id = v_replace and ap_bill_id = b.id;
    if found then
      if not v_old.pending then
        raise exception 'rejected: that photo has arrived; it is kept';
      end if;
      if app.ap_files_on() and jsonb_typeof(p -> 'file') is distinct from 'object' then
        return jsonb_build_object('status', 'files');
      end if;
      perform app.ap_drop_pending(p_shop, v_replace);
    end if;
  end if;
  v := app.ap_store_photo(p_shop, b.id, p, p_user, p_staff, p_label);
  if v_replace is not null and v ->> 'status' <> 'ok' then
    raise exception 'rejected: the new photo could not be kept';
  end if;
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
  if exists (select 1 from ap_photos where shop_id = p_shop and ap_bill_id = p_bill and pending) then
    raise exception 'rejected: a photo has not finished arriving; wait for the device to send it, or remove it';
  end if;
  if exists (select 1 from ap_photos where shop_id = p_shop and ap_bill_id = p_bill and quality = 'unclear' and accepted_reason = '') then
    raise exception 'rejected: a photo is unclear; retake it, or accept it with a reason';
  end if;
  return (select count(*)::integer from ap_photos where shop_id = p_shop and ap_bill_id = p_bill);
end
$$;

create or replace function app.b5_expense_photo(p_shop uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  x expenses;
  f ap_photos;
  v jsonb;
begin
  select * into x from expenses where shop_id = p_shop and id = app.po_uuid(p, 'id') for update;
  if not found then
    raise exception 'rejected: no such expense';
  end if;
  if x.photo_id is not null then
    -- Sent again (no answer the first time).
    select * into f from ap_photos where shop_id = p_shop and id = x.photo_id and request_id = app.po_text(p, 'request_id', 80, true);
    if found then
      if f.pending and jsonb_typeof(p -> 'file') is distinct from 'object' then
        return jsonb_build_object('status', 'files');
      end if;
      return jsonb_build_object('status', 'ok', 'id', x.photo_id);
    end if;
    if not exists (select 1 from ap_photos where shop_id = p_shop and id = x.photo_id and pending) then
      raise exception 'rejected: that expense already has its photo';
    end if;
  end if;
  if x.cancelled_at is not null then
    raise exception 'rejected: that expense was cancelled';
  end if;
  if exists (select 1 from ap_photos where shop_id = p_shop and request_id = app.po_text(p, 'request_id', 80, true)) then
    raise exception 'rejected: request id reused';
  end if;
  if x.photo_id is not null then
    -- The one before never arrived.
    if app.ap_files_on() and jsonb_typeof(p -> 'file') is distinct from 'object' then
      return jsonb_build_object('status', 'files');
    end if;
    update expenses set photo_id = null where shop_id = p_shop and id = x.id;
    perform app.ap_drop_pending(p_shop, x.photo_id);
  end if;
  v := app.ap_store_photo(p_shop, null, p, auth.uid(), null, app.user_label());
  if v ->> 'status' <> 'ok' then
    if x.photo_id is not null then
      raise exception 'rejected: the new photo could not be kept';
    end if;
    return v;
  end if;
  update expenses set photo_id = (v ->> 'id')::uuid where shop_id = p_shop and id = x.id;
  perform app.audit_write(p_shop, 'books.receipt_photo', 'expense', x.id::text, null, jsonb_build_object('quality', v -> 'quality'));
  return jsonb_build_object('status', 'ok', 'id', v -> 'id');
end
$$;

-- ---------------------------------------------------------------------------
-- For the bill-files function, as the caller: where one of the caller's shop's photos belongs. It shows nothing of the file;
-- whether the caller may see it is decided by the call that handed out its marker.
-- ---------------------------------------------------------------------------
create function public.bill_file_target(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not is_owner() then
    perform require_device();
  end if;
  return (select jsonb_build_object('shop', shop_id, 'id', id, 'mime', mime, 'size', size_bytes, 'sha256', sha256, 'pending', pending)
            from ap_photos where shop_id = app.active_shop_id() and id = p_id);
end
$$;

-- The caller's shop, only for its owner or manager (moving a tablet's photos into the bucket).
create function public.bill_file_shop() returns uuid
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform require_owner();
  return app.active_shop_id();
end
$$;

-- ---------------------------------------------------------------------------
-- For the function alone (service role)
-- ---------------------------------------------------------------------------
-- The file of this row is in the bucket. False: the row has gone meanwhile (the file is then removed again).
create function public.bill_file_stored(p_shop uuid, p_id uuid, p_sha text, p_size integer) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update ap_photos set pending = false where shop_id = p_shop and id = p_id and sha256 = p_sha and size_bytes = p_size and pending;
  return exists (select 1 from ap_photos where shop_id = p_shop and id = p_id and sha256 = p_sha and size_bytes = p_size and not pending);
end
$$;

-- Photos still inside the database (a shop moved from a tablet), a few at a time. p_shop null: any shop.
create function public.bill_files_inline(p_shop uuid, p_limit integer) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object('shop', q.shop_id, 'id', q.ap_photo_id, 'mime', q.mime, 'data', q.data)), '[]')
    from (select d.shop_id, d.ap_photo_id, p.mime, d.data
            from ap_photo_data d join ap_photos p on p.shop_id = d.shop_id and p.id = d.ap_photo_id
           where app.ap_files_on() and d.data not like 'file:%' and (p_shop is null or d.shop_id = p_shop)
             and not exists (select 1 from app.ap_file_left l
                              where l.shop_id = d.shop_id and l.photo_id = d.ap_photo_id and l.tried_at > now() - interval '7 days')
           order by d.shop_id, d.ap_photo_id limit least(greatest(p_limit, 0), 20)) q
$$;

create function public.bill_file_left(p_shop uuid, p_id uuid) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  insert into app.ap_file_left (shop_id, photo_id) values (p_shop, p_id)
  on conflict (shop_id, photo_id) do update set tried_at = now()
$$;

create function public.bill_file_moved(p_shop uuid, p_id uuid, p_sha text) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_data text;
begin
  select data into v_data from ap_photo_data where shop_id = p_shop and ap_photo_id = p_id for update;
  if v_data = 'file:' || p_id::text then
    return true;
  end if;
  -- The database's own copy goes only when the uploaded one is byte for byte the same.
  if v_data is null or encode(sha256(decode(v_data, 'base64')), 'hex') is distinct from p_sha then
    return false;
  end if;
  update ap_photos set sha256 = p_sha where shop_id = p_shop and id = p_id and sha256 is null;
  update ap_photo_data set data = 'file:' || p_id::text where shop_id = p_shop and ap_photo_id = p_id;
  return true;
end
$$;

create function public.bill_files_trash(p_shop uuid, p_limit integer) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(jsonb_agg(q.shop_id::text || '/' || q.photo_id::text), '[]')
    from (select shop_id, photo_id from app.ap_file_trash where p_shop is null or shop_id = p_shop
           order by created_at limit least(greatest(p_limit, 0), 100)) q
$$;

create function public.bill_files_trash_done(p_paths text[]) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  delete from app.ap_file_trash where shop_id::text || '/' || photo_id::text = any (p_paths)
$$;

-- Files in the bucket that no row accounts for (an upload that finished after its page was removed, say), a week old.
create function public.bill_files_orphans(p_limit integer) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v jsonb := '[]';
begin
  if to_regclass('storage.objects') is null then
    return v;
  end if;
  execute $q$
    select coalesce(jsonb_agg(q.name), '[]') from (
      select o.name from storage.objects o
       where o.bucket_id = 'bill-photos' and o.created_at < now() - interval '7 days'
         and not exists (select 1 from public.ap_photos p where p.shop_id::text || '/' || p.id::text = o.name)
       limit least(greatest($1, 0), 100)) q
  $q$ into v using p_limit;
  return v;
end
$$;

-- The cron job's target, like schedule_shop_purge(). Vault secrets bill_files_url and bill_files_cron_secret.
create function public.schedule_bill_files() returns bigint
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_url text;
  v_secret text;
begin
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'bill_files_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'bill_files_cron_secret';
  if coalesce(v_url, '') = '' or coalesce(v_secret, '') = '' then
    raise exception 'rejected: the bill photo clean-up is not configured (vault secrets bill_files_url and bill_files_cron_secret)';
  end if;
  return net.http_post(url := v_url, body := '{"action":"sweep"}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', v_secret), timeout_milliseconds := 90000);
end
$$;

revoke all on function app.ap_files_on(), app.ap_file_dropped() from public, anon, authenticated;
revoke all on function public.bill_file_target(uuid), public.bill_file_shop(), public.bill_file_stored(uuid, uuid, text, integer),
  public.bill_files_inline(uuid, integer), public.bill_file_left(uuid, uuid), public.bill_file_moved(uuid, uuid, text), public.bill_files_trash(uuid, integer),
  public.bill_files_trash_done(text[]), public.bill_files_orphans(integer), public.schedule_bill_files()
  from public, anon, authenticated;
grant execute on function public.bill_file_target(uuid), public.bill_file_shop() to authenticated;
grant execute on function public.bill_file_stored(uuid, uuid, text, integer), public.bill_files_inline(uuid, integer),
  public.bill_file_left(uuid, uuid), public.bill_file_moved(uuid, uuid, text), public.bill_files_trash(uuid, integer), public.bill_files_trash_done(text[]),
  public.bill_files_orphans(integer), public.schedule_bill_files() to service_role;

-- The bucket, and no way into it for anyone but the service role. Guarded: plain Postgres (Solo, the tests) has no storage
-- schema, and there the pictures stay in the database. To keep them in the database on a server too:
-- update app.deployment_config set bill_files = false;
do $$
begin
  if to_regclass('storage.buckets') is null or to_regclass('storage.objects') is null then
    return;
  end if;
  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('bill-photos', 'bill-photos', false, 1000000, array['image/jpeg', 'image/webp', 'application/pdf'])
  on conflict (id) do update
    set public = false, file_size_limit = 1000000, allowed_mime_types = array['image/jpeg', 'image/webp', 'application/pdf'];
  drop policy if exists bill_photos_closed on storage.objects;
  -- Restrictive: no other policy, whenever it is added, can open this bucket to a signed-in person or a stranger.
  create policy bill_photos_closed on storage.objects as restrictive
    for all to anon, authenticated using (bucket_id <> 'bill-photos') with check (bucket_id <> 'bill-photos');
  update app.deployment_config set bill_files = true;
end
$$;

select app.apply_permission_gates();
