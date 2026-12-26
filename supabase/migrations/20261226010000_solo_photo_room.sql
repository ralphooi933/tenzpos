-- Bill photos on a device (Solo), and moving them to a server.
--
-- A device holds its whole database in memory and copies it for every backup, so the photos there have a total by size. The
-- owner can save a copy of old ones and then remove the pictures; the rows stay, with the file's hash and who removed it.
-- Nothing is ever removed on a server. A move sends the pictures after the rest of the shop, one at a time.

alter table ap_photos
  add column removed_at timestamptz null,
  add column removed_user uuid null,
  add column removed_label text not null default '',
  -- The hash of the picture that was removed (sha256 itself is never taken from a moved file).
  add column removed_sha256 text null check (removed_sha256 is null or removed_sha256 ~ '^[0-9a-f]{64}$');

alter table app.deployment_config add column solo_photo_max_bytes bigint not null default 104857600;

create table app.photo_writing (txid bigint primary key);
alter table app.photo_writing enable row level security;
revoke all on app.photo_writing from public, anon, authenticated, service_role;

-- True only in the database inside the app: a server has no solo schema.
create function app.on_device() returns boolean
language sql stable set search_path = pg_catalog
as $$
  select to_regclass('solo.shop') is not null
$$;

create or replace function app.ap_photo_usage(p_shop uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select jsonb_build_object('limit', app.ap_photo_limit(p_shop),
    'used', (select count(*) from ap_photos where shop_id = p_shop
               and created_at >= (date_trunc('year', now() at time zone 'Asia/Kuala_Lumpur') at time zone 'Asia/Kuala_Lumpur')))
    || case when app.on_device() then jsonb_build_object(
         'maxBytes', (select c.solo_photo_max_bytes from app.deployment_config c),
         'bytes', (select coalesce(sum(p.size_bytes), 0) from ap_photos p
                    where p.shop_id = p_shop and p.removed_at is null
                      and exists (select 1 from ap_photo_data d where d.shop_id = p_shop and d.ap_photo_id = p.id)))
       else '{}'::jsonb end
$$;

-- As before (20261226007000), plus the two writers above.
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
  -- Only the two writers below set this: removing an old photo from a device, and filling in a moved photo (20261226010000).
  if exists (select 1 from app.photo_writing w where w.txid = txid_current()) then
    if tg_op = 'DELETE' then return old; end if;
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

-- As before (20261226007000), plus the total by size on a device.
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
  -- A device holds its whole database in memory, so its photos have a total by size. The bill itself is never refused.
  if (v_usage ->> 'maxBytes')::bigint < (v_usage ->> 'bytes')::bigint + v_size then
    return jsonb_build_object('status', 'full');
  end if;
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

-- As before (20261226002200); a page also says whether its picture was removed or never arrived.
create or replace function public.bo_ap_photo(p jsonb) returns jsonb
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
                 'addedBy', o.added_label, 'removedAt', o.removed_at, 'removedBy', o.removed_label,
                 'missing', o.removed_at is null and not exists (select 1 from ap_photo_data d where d.shop_id = v_shop and d.ap_photo_id = o.id))
                 order by o.page) from ap_photos o where o.shop_id = v_shop and o.ap_bill_id = b.id), '[]'));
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

-- As before (20261226004200), without pictures that are gone.
create or replace function public.bo_books_export(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_op text;
  v_from date;
  v_to date;
  v_after integer := 0;
  v_ids uuid[];
  v_out jsonb;
begin
  perform require_owner();
  if not (app.books_is_accountant(v_shop) or app.has_bo_permission('bookkeeping')) then
    perform app.assert_bo_permission('bookkeeping');
  end if;
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_op := p ->> 'op';
  if v_op is null or v_op not in ('summary', 'journal', 'photos') then
    raise exception 'rejected: bad payload';
  end if;
  if not exists (select 1 from books_settings where shop_id = v_shop) then
    raise exception 'rejected: bookkeeping is not set up';
  end if;

  if v_op = 'photos' then
    if jsonb_typeof(p -> 'ids') is distinct from 'array' or jsonb_array_length(p -> 'ids') not between 1 and 10 then
      raise exception 'rejected: bad payload';
    end if;
    select coalesce(jsonb_agg(jsonb_build_object('id', h.id, 'mime', h.mime, 'data', d.data)), '[]') into v_out
      from ap_photos h join ap_photo_data d on d.shop_id = v_shop and d.ap_photo_id = h.id
     where h.shop_id = v_shop and h.id::text in (select jsonb_array_elements_text(p -> 'ids'))
       and to_jsonb(h) ->> 'pending' is distinct from 'true';
    perform app.audit_write(v_shop, 'books.export', 'books', 'photos', null,
      jsonb_build_object('photos', jsonb_array_length(v_out)));
    return jsonb_build_object('rows', v_out);
  end if;

  v_from := app.books_date(p, 'from');
  v_to := app.books_date(p, 'to');
  if v_to < v_from then
    raise exception 'rejected: bad date';
  end if;
  if v_op = 'journal' then
    if coalesce(jsonb_typeof(p -> 'after'), 'null') <> 'null' then
      v_after := least(app.books_amount(p, 'after'), 2000000000)::integer;
    end if;
    with e as (
      select * from journal_entries where shop_id = v_shop and entry_date between v_from and v_to and entry_no > v_after
       order by entry_no limit 500
    )
    select jsonb_build_object('next', (select max(entry_no) from e), 'more', (select count(*) from e) = 500,
      'rows', coalesce((
        select jsonb_agg(jsonb_build_array(e.entry_no, e.entry_date, e.source_date, e.source_type, e.memo, a.code, a.name,
                                           l.debit_sen, l.credit_sen, e.posted_by_label) order by e.entry_no, l.line_no)
          from e join journal_lines l on l.shop_id = v_shop and l.entry_id = e.id
          join books_accounts a on a.shop_id = v_shop and a.id = l.account_id), '[]')) into v_out;
    perform app.audit_write(v_shop, 'books.export', 'books', 'journal', null,
      jsonb_build_object('from', v_from, 'to', v_to, 'after', v_after));
    return v_out;
  end if;

  v_out := jsonb_build_object(
    'shop', (select jsonb_build_object('name', business_name, 'regNo', ssm_no, 'sstNo', sst_no) from settings where shop_id = v_shop),
    'lines', (select count(*) from journal_entries e join journal_lines l on l.shop_id = v_shop and l.entry_id = e.id
               where e.shop_id = v_shop and e.entry_date between v_from and v_to),
    'accounts', coalesce((
      select jsonb_agg(jsonb_build_object('code', a.code, 'name', a.name, 'type', a.type,
               'openingSen', coalesce(t.opening, 0), 'debitSen', coalesce(t.debit, 0), 'creditSen', coalesce(t.credit, 0),
               'closingSen', coalesce(t.opening, 0) + coalesce(t.debit, 0) - coalesce(t.credit, 0)) order by a.code)
        from books_accounts a
        left join (
          select l.account_id, sum(l.debit_sen - l.credit_sen) filter (where e.entry_date < v_from)::bigint as opening,
                 sum(l.debit_sen) filter (where e.entry_date >= v_from)::bigint as debit,
                 sum(l.credit_sen) filter (where e.entry_date >= v_from)::bigint as credit
            from journal_entries e join journal_lines l on l.shop_id = v_shop and l.entry_id = e.id
           where e.shop_id = v_shop and e.entry_date <= v_to group by 1) t on t.account_id = a.id
       where a.shop_id = v_shop), '[]'),
    'suppliers', coalesce((
      select jsonb_agg(jsonb_build_object('name', s.name, 'regNo', s.registration_no, 'tin', s.tin, 'owedSen', d.sen) order by s.name)
        from suppliers s join (select supplier_id, sum(amount_sen)::bigint as sen from app.ap_documents(v_shop, v_to) group by 1) d
          on d.supplier_id = s.id
       where s.shop_id = v_shop and d.sen <> 0), '[]'),
    'customers', coalesce((
      select jsonb_agg(jsonb_build_object('name', c.name, 'regNo', c.reg_no, 'tin', c.tin, 'owedSen', coalesce(o.owed, 0),
               'advanceSen', app.ar_advance(v_shop, c.id, v_to)) order by c.name)
        from ar_customers c
        left join (select customer_id, sum(owed_sen)::bigint as owed from app.ar_owed(v_shop, v_to) group by 1) o on o.customer_id = c.id
       where c.shop_id = v_shop and (coalesce(o.owed, 0) <> 0 or app.ar_advance(v_shop, c.id, v_to) <> 0)), '[]'),
    'photos', coalesce((
      select jsonb_agg(jsonb_build_object('id', h.id, 'date', b.bill_date, 'supplier', coalesce(s.name, b.supplier_name, ''),
               'number', coalesce(b.number, ''), 'page', h.page, 'mime', h.mime, 'size', h.size_bytes) order by b.bill_date, h.ap_bill_id, h.page)
        from ap_photos h
        left join ap_bills b on b.shop_id = v_shop and b.id = h.ap_bill_id
        left join suppliers s on s.shop_id = v_shop and s.id = b.supplier_id
       where h.shop_id = v_shop and to_jsonb(h) ->> 'pending' is distinct from 'true'
         -- A picture that is no longer here cannot be in the export.
         and exists (select 1 from ap_photo_data d where d.shop_id = v_shop and d.ap_photo_id = h.id)
         and (b.bill_date between v_from and v_to and b.status <> 'cancelled'
              or exists (select 1 from expenses x where x.shop_id = v_shop and x.photo_id = h.id and x.cancelled_at is null
                           and x.expense_date between v_from and v_to))), '[]'));
  perform app.audit_write(v_shop, 'books.export', 'books', 'summary', null, jsonb_build_object('from', v_from, 'to', v_to));
  return v_out;
end
$$;

-- A copy counts as a move only once a tablet has really switched to it: its own login was made and it has reported in.
-- Tries that stopped earlier are not moves (their bytes count all the same). Kept on the job, so that it is still known
-- after the shop's own rows are gone.
alter table app.import_jobs add column used boolean not null default false;
alter table app.import_past add column counted boolean not null default true;

create function app.import_used() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update app.import_jobs set used = true where shop_id = new.shop_id and status = 'done' and not used;
  return null;
end
$$;
revoke all on function app.import_used() from public, anon, authenticated, service_role;
create trigger import_used after insert or update on public.device_status for each row execute function app.import_used();

-- The limits are those of the account that moved the shop, whichever owner finishes or sends.
select app.patch_function_text('public.bo_import_commit(jsonb)'::regprocedure,
  $find$app.import_over(auth.uid(), true)$find$, $new$app.import_over(j.started_by, true)$new$);
select app.patch_function_text('public.bo_import_chunk(jsonb)'::regprocedure,
  $find$app.import_over(auth.uid(), false)$find$, $new$app.import_over(j.started_by, false)$new$);

-- As before (20261225621000), counting photos sent after a move, and as moves only the copies a tablet switched to.
create or replace function app.import_over(p_user uuid, p_more boolean) returns text
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c app.deployment_config;
  v_paid boolean;
  v_bytes bigint;
  v_count bigint;
begin
  select * into c from app.deployment_config;
  if c.billing_mode = 'selfhost' then
    return null;
  end if;
  v_paid := exists (select 1 from shop_members m join shops s on s.id = m.shop_id
                     where m.user_id = p_user and m.role = 'owner' and s.plan in ('starter', 'pro') and s.plan_status = 'active');
  -- Everything waiting and everything a finished move brought in during the last year.
  select coalesce(sum(k.bytes), 0) into v_bytes from app.import_chunks k join app.import_jobs o on o.id = k.job_id
   where o.started_by = p_user and o.updated_at > now() - interval '365 days';
  v_bytes := v_bytes + coalesce((select sum(p.bytes) from app.import_past p where p.user_id = p_user and p.at > now() - interval '365 days'), 0);
  -- Photos sent after a move, one at a time (20261226010000).
  v_bytes := v_bytes + coalesce((select sum(o.photo_bytes) from app.import_jobs o
                                  where o.started_by = p_user and o.updated_at > now() - interval '365 days'), 0);
  select count(*) into v_count from app.import_jobs o where o.started_by = p_user and o.status = 'done' and o.updated_at > now() - interval '365 days'
     and o.used;
  v_count := v_count + (select count(*) from app.import_past p where p.user_id = p_user and p.counted and p.at > now() - interval '365 days');
  if v_bytes > (case when v_paid then c.import_paid_bytes else c.import_trial_bytes end)
     or (p_more and v_count >= (case when v_paid then c.import_paid_count else c.import_trial_count end)) then
    return case when v_paid then 'this account has moved as much as it can this year; write to us'
                else 'this account has moved as much as a free trial can; subscribe, or write to us' end;
  end if;
  return null;
end
$$;

create or replace function app.import_job_removed() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if old.status = 'done' then
    insert into app.import_past (user_id, bytes, at, counted)
    values (old.started_by, coalesce((select sum(c.bytes) from app.import_chunks c where c.job_id = old.id), 0) + old.photo_bytes, old.updated_at,
            old.used);
  end if;
  return old;
end
$$;

-- ---------------------------------------------------------------------------
-- Removing old photos from a device
-- ---------------------------------------------------------------------------

-- The pictures that may be removed: of a bill that is not a draft, or of an expense, dated in a locked month or over 12
-- months ago.
create function app.photo_removable(p_shop uuid)
returns table (id uuid, day date, supplier text, number text, page integer, mime text, size integer)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select h.id, coalesce(b.bill_date, x.expense_date), coalesce(s.name, b.supplier_name, x.payee, ''), coalesce(b.number, ''),
         h.page, h.mime, h.size_bytes
    from ap_photos h
    join ap_photo_data d on d.shop_id = p_shop and d.ap_photo_id = h.id
    left join ap_bills b on b.shop_id = p_shop and b.id = h.ap_bill_id
    left join suppliers s on s.shop_id = p_shop and s.id = b.supplier_id
    left join expenses x on x.shop_id = p_shop and x.photo_id = h.id
   where h.shop_id = p_shop and h.removed_at is null and (b.status <> 'draft' or x.id is not null)
     and (coalesce(b.bill_date, x.expense_date) < (app.books_day(now()) - interval '12 months')::date
          or app.books_month_locked(p_shop, coalesce(b.bill_date, x.expense_date)))
$$;

-- p: { op: 'list' } or { op: 'remove', ids: [..] }. Only the owner, only on a device, only after the screen has saved a copy.
create function public.bo_ap_photo_prune(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  v_shop uuid := app.active_shop_id();
  v_ids uuid[];
  r record;
  n integer := 0;
begin
  perform require_owner();
  if not exists (select 1 from shop_members where shop_id = v_shop and user_id = auth.uid() and role = 'owner') then
    raise exception 'rejected: not owner';
  end if;
  if not app.on_device() then
    raise exception 'rejected: photos are never removed on a server';
  end if;
  if p ->> 'op' = 'list' then
    return jsonb_build_object('rows', coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'date', o.day, 'supplier', o.supplier,
      'number', o.number, 'page', o.page, 'mime', o.mime, 'size', o.size) order by o.day, o.id) from app.photo_removable(v_shop) o), '[]'));
  end if;
  if p ->> 'op' is distinct from 'remove' or jsonb_typeof(p -> 'ids') is distinct from 'array'
     or jsonb_array_length(p -> 'ids') not between 1 and 1000 then
    raise exception 'rejected: bad payload';
  end if;
  insert into app.photo_writing (txid) values (txid_current()) on conflict do nothing;
  for r in
    select h.id, d.data from app.photo_removable(v_shop) o
      join ap_photos h on h.shop_id = v_shop and h.id = o.id
      join ap_photo_data d on d.shop_id = v_shop and d.ap_photo_id = h.id
     where h.id::text in (select jsonb_array_elements_text(p -> 'ids'))
  loop
    update ap_photos set removed_at = now(), removed_user = auth.uid(), removed_label = app.user_label(),
           removed_sha256 = coalesce(sha256, encode(sha256(decode(r.data, 'base64')), 'hex'))
     where shop_id = v_shop and id = r.id;
    delete from ap_photo_data where shop_id = v_shop and ap_photo_id = r.id;
    n := n + 1;
  end loop;
  delete from app.photo_writing where txid = txid_current();
  if n > 0 then
    perform app.audit_write(v_shop, 'ap.photo_prune', 'books', 'photos', null, jsonb_build_object('photos', n));
  end if;
  return jsonb_build_object('removed', n);
end
$$;

-- ---------------------------------------------------------------------------
-- Moving: the pictures are no longer part of the pieces
-- ---------------------------------------------------------------------------
delete from app.import_tables where tbl = 'ap_photo_data';
update app.import_tables set cols = cols || '{removed_at,removed_user,removed_label,removed_sha256}'::text[],
       users = users || '{removed_user}'::text[] where tbl = 'ap_photos';

alter table app.import_jobs add column photo_bytes bigint not null default 0;

-- What one move may still bring, so the app can say so before it starts. null: no limit (your own server).
create function public.bo_import_limits() returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c app.deployment_config;
  v_paid boolean;
  v_bytes bigint;
begin
  if auth.uid() is null or exists (select 1 from app_users where user_id = auth.uid()) then
    raise exception 'rejected: not owner';
  end if;
  select * into c from app.deployment_config;
  v_paid := exists (select 1 from shop_members m join shops s on s.id = m.shop_id
                     where m.user_id = auth.uid() and m.role = 'owner' and s.plan in ('starter', 'pro') and s.plan_status = 'active');
  select coalesce((select sum(k.bytes) from app.import_chunks k join app.import_jobs o on o.id = k.job_id
                    where o.started_by = auth.uid() and o.updated_at > now() - interval '365 days'), 0)
       + coalesce((select sum(o.photo_bytes) from app.import_jobs o
                    where o.started_by = auth.uid() and o.updated_at > now() - interval '365 days'), 0)
       + coalesce((select sum(p.bytes) from app.import_past p where p.user_id = auth.uid() and p.at > now() - interval '365 days'), 0)
    into v_bytes;
  -- open: what each unfinished copy of the caller's already holds. Trying it again sends none of that twice.
  return jsonb_build_object('maxBytes', c.import_max_bytes, 'leftBytes', case when c.billing_mode = 'selfhost' then null
    else greatest((case when v_paid then c.import_paid_bytes else c.import_trial_bytes end) - v_bytes, 0) end,
    'open', coalesce((select jsonb_object_agg(q.shop_id, q.bytes) from (
      select o.shop_id, sum(k.bytes) as bytes from app.import_jobs o join app.import_chunks k on k.job_id = o.id
       where o.started_by = auth.uid() and o.status = 'uploading' group by o.shop_id) q), '{}'));
end
$$;

-- The finished move of a shop the caller owns, locked.
create function app.import_done_job(p_shop text) returns app.import_jobs
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  j app.import_jobs;
begin
  if coalesce(p_shop, '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'rejected: not owner';
  end if;
  perform app.import_owner(p_shop::uuid);
  select * into j from app.import_jobs where shop_id = p_shop::uuid and status = 'done' for update;
  if not found then
    raise exception 'rejected: the shop has not been moved yet';
  end if;
  return j;
end
$$;

-- p: { shop }. The photos whose picture has not arrived yet, so sending can stop and carry on; and those the server has
-- (or had removed), the only ones a tablet may count as safe.
create function public.bo_import_photos(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  j app.import_jobs := app.import_done_job(p ->> 'shop');
begin
  return (select jsonb_build_object(
      'missing', coalesce(jsonb_agg(q.id order by q.id) filter (where not q.have), '[]'),
      'have', coalesce(jsonb_agg(q.id order by q.id) filter (where q.have), '[]'))
    from (select h.id, h.removed_at is not null
            or exists (select 1 from ap_photo_data d where d.shop_id = j.shop_id and d.ap_photo_id = h.id) as have
            from ap_photos h where h.shop_id = j.shop_id) q);
end
$$;

-- p: { shop, id, data }. One picture of a moved photo, checked like a new one. Sending it again changes nothing.
create function public.bo_import_photo(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p);
  j app.import_jobs := app.import_done_job(p ->> 'shop');
  x ap_photos;
  v_data text := p ->> 'data';
  v_bytes bytea;
  v_why text;
begin
  if not app.rate_hit('import:photo:' || auth.uid()::text, 600, 60) then
    raise exception 'rejected: too fast, wait a minute';
  end if;
  select * into x from ap_photos where shop_id = j.shop_id and id::text = p ->> 'id';
  if not found or x.removed_at is not null then
    raise exception 'rejected: no such photo';
  end if;
  if exists (select 1 from ap_photo_data where shop_id = j.shop_id and ap_photo_id = x.id) then
    return jsonb_build_object('ok', true);
  end if;
  if jsonb_typeof(p -> 'data') is distinct from 'string' or length(v_data) > 1400000 or length(v_data) % 4 <> 0
     or v_data !~ '^[A-Za-z0-9+/]+={0,2}$' then
    raise exception 'rejected: that file cannot be kept: use a photo or a PDF';
  end if;
  v_bytes := decode(v_data, 'base64');
  if octet_length(v_bytes) <> x.size_bytes
     or octet_length(v_bytes) > (case when x.mime = 'application/pdf' then 1000000 else 500000 end)
     or not (case x.mime
       when 'image/jpeg' then substring(v_bytes from 1 for 3) = '\xffd8ff'::bytea
       when 'image/webp' then substring(v_bytes from 1 for 4) = '\x52494646'::bytea and substring(v_bytes from 9 for 4) = '\x57454250'::bytea
       else substring(v_bytes from 1 for 5) = '\x255044462d'::bytea end) then
    raise exception 'rejected: that file is not what it says it is';
  end if;
  -- The bytes go to the account that moved the shop, whoever sends them, and its limit is the one asked. The photos of one
  -- move have the same ceiling as its records.
  if j.photo_bytes + length(v_data) > (select c.import_max_bytes from app.deployment_config c) then
    raise exception 'rejected: too much data for one move';
  end if;
  update app.import_jobs set photo_bytes = photo_bytes + length(v_data), updated_at = now() where id = j.id;
  v_why := app.import_over(j.started_by, false);
  if v_why is not null then
    raise exception 'rejected: %', v_why;
  end if;
  insert into app.photo_writing (txid) values (txid_current()) on conflict do nothing;
  insert into ap_photo_data (shop_id, ap_photo_id, data) values (j.shop_id, x.id, v_data);
  update ap_photos set sha256 = encode(sha256(v_bytes), 'hex') where shop_id = j.shop_id and id = x.id and sha256 is null;
  delete from app.photo_writing where txid = txid_current();
  return jsonb_build_object('ok', true);
end
$$;

revoke all on function app.on_device(), app.photo_removable(uuid), app.import_done_job(text) from public, anon, authenticated;
revoke all on function public.bo_ap_photo_prune(jsonb), public.bo_import_limits(), public.bo_import_photos(jsonb), public.bo_import_photo(jsonb)
  from public, anon, authenticated;
grant execute on function public.bo_ap_photo_prune(jsonb), public.bo_import_limits(), public.bo_import_photos(jsonb), public.bo_import_photo(jsonb)
  to authenticated;

select app.apply_permission_gates();
