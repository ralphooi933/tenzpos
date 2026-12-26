-- Every RPC, trigger function and helper, redefined so that it reads and writes ONE shop: app.active_shop_id()
-- for callers with a JWT, and an explicit p_shop argument for the report functions, which the service role calls.
-- Nothing here reads or writes across shops; a row of another shop is simply unknown to the caller: "unknown
-- variant", "shift missing", not found, and so on.
--
-- Ids stay globally unique text keys (clients make UUIDs). An insert that names another shop's id fails as
-- 'rejected: id reused', and the upserts (bo_save_item, bo_save_campaign) refuse to touch a row of another shop.

-- The report functions and the sales cores now take the shop as their first argument; the old
-- all-shops signatures must not stay callable.
drop function sales_summary_core(date, date);
drop function top_items_core(date, date, integer);
drop function report_claim(date, text, text, boolean, timestamptz);
drop function report_finish(date, integer, text, text, jsonb, text, text[]);
drop function report_snapshot(date, timestamptz);
drop function report_device_claim(date, integer, timestamptz);
drop function report_device_release(date);

create or replace function is_active_owner_staff(p_staff_id text) returns boolean
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
    select 1 from staff
    where id = p_staff_id and role = 'owner' and active and shop_id = app.active_shop_id())
$$;

create or replace function provision_device(p_user_id uuid, p_device_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  existing app_users;
begin
  if not is_owner() then
    raise exception 'rejected: not owner';
  end if;
  -- Never turn a member of any shop into a tablet.
  if exists (select 1 from shop_members where user_id = p_user_id) then
    raise exception 'rejected: not a device user';
  end if;
  select * into existing from app_users where user_id = p_user_id;
  if found and existing.shop_id <> v_shop then
    raise exception 'rejected: device login belongs to another shop';
  end if;
  if exists (select 1 from app_users where shop_id = v_shop and device_id = p_device_id and user_id <> p_user_id) then
    raise exception 'rejected: device id in use';
  end if;
  insert into app_users (shop_id, user_id, role, device_id, revoked_at)
  values (v_shop, p_user_id, 'device', p_device_id, null)
  on conflict (user_id) do update
    set role = 'device', device_id = excluded.device_id, revoked_at = null;
end
$$;

create or replace function revoke_device(p_device_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not is_owner() then
    raise exception 'rejected: not owner';
  end if;
  -- Revoking an already revoked device keeps its original revocation time.
  update app_users set revoked_at = coalesce(revoked_at, now())
  where role = 'device' and device_id = p_device_id and shop_id = app.active_shop_id();
  if not found then
    raise exception 'rejected: unknown device';
  end if;
end
$$;

create or replace function begin_action(p jsonb, p_kind text) returns jsonb
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_dev text := require_device();
  v_shop uuid := app.active_shop_id();
  v_id uuid;
  a sync_actions;
  k text;
  v jsonb;
  e jsonb;
  v_purged text;
begin
  -- A lapsed subscription (more than 7 days past its paid period) stops pushes. This is not a 'rejected:' error
  -- (those are permanent for the client): the tablet keeps the action queued and retries once the shop pays.
  -- SQLSTATE PT402 is answered as HTTP 402 by PostgREST.
  if not app.shop_can_sync(v_shop) then
    raise exception 'sync_suspended: the subscription has lapsed' using errcode = 'PT402';
  end if;
  if coalesce(p->>'action_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'rejected: bad payload';
  end if;
  v_id := (p->>'action_id')::uuid;
  -- Serialises concurrent pushes of one action, so a racing replay sees the first one's row.
  perform pg_advisory_xact_lock(7420002, hashtext(v_id::text));
  select * into a from sync_actions where action_id = v_id for update;
  if found then
    if a.shop_id = v_shop and a.payload_hash = md5(p::text) and a.kind = p_kind and a.device_id = v_dev then
      -- Only an 'ok' becomes 'duplicate'; a stored 'conflict' (or 'duplicate') replays as is,
      -- so a client whose response was lost still learns of the conflict.
      if a.result->>'status' = 'ok' then
        return jsonb_set(a.result, '{status}', '"duplicate"');
      end if;
      return a.result;
    end if;
    raise exception 'rejected: id reused';
  end if;

  for k, v in select key, value from jsonb_each(p) where key <> 'action_id' loop
    if jsonb_typeof(v) = 'object' then
      if (v->>'device_id') is distinct from v_dev then
        raise exception 'rejected: wrong device';
      end if;
    elsif jsonb_typeof(v) = 'array' then
      for e in select value from jsonb_array_elements(v) loop
        if jsonb_typeof(e) <> 'object' or (e->>'device_id') is distinct from v_dev then
          raise exception 'rejected: wrong device';
        end if;
      end loop;
    end if;
  end loop;

  -- Ownership checks look at this shop's rows only (a row of another shop is simply unknown here).
  if exists (
    select 1 from shifts
    where shop_id = v_shop
      and id in (p->'sale'->>'shift_id', p->'refund'->>'shift_id', p->'movement'->>'shift_id', p->'shift'->>'id')
      and device_id <> v_dev
  ) or exists (
    -- A refund is only ever the tablet's own sale. A pre-order may point at a back-office sale
    -- only when it is that sale's own existing back-office pre-order.
    select 1 from sales
    where shop_id = v_shop and id = p->'refund'->>'sale_id' and device_id <> v_dev
  ) or exists (
    select 1 from sales s
    where s.shop_id = v_shop and s.id = p->'preorder'->>'sale_id' and s.device_id <> v_dev
      and not (s.device_id = 'BO' and exists (
        select 1 from preorders o
        where o.shop_id = v_shop and o.id = p->'preorder'->>'id' and o.device_id = 'BO' and o.sale_id = s.id
      ))
  ) or exists (
    -- (A sale may name any device's pre-order: Collect & pay can run on another tablet, and a real
    -- sale is never refused. sync_push_sale settles the order.)
    select 1 from preorders
    where shop_id = v_shop and id = p->'preorder'->>'id' and device_id not in (v_dev, 'BO')
  ) then
    raise exception 'rejected: wrong device';
  end if;

  -- A refund or pre-order for a sale that a history purge removed cannot be applied. The action is
  -- answered 'rejected' (permanent: the client moves it to its problems), kept as the result so a
  -- replay gets the same answer, and handed to the owner as a flag holding the payload. This is a
  -- returned result and not an exception, because an exception would roll the flag back.
  select ps.sale_id into v_purged from purged_sales ps
  where ps.shop_id = v_shop and ps.sale_id in (p->'refund'->>'sale_id', p->'preorder'->>'sale_id') limit 1;
  if v_purged is not null then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('refund_after_purge', v_dev, v_purged,
            jsonb_build_object('action', p_kind, 'payload', p - 'action_id'));
    return finish_action(p, p_kind, jsonb_build_object('status', 'rejected', 'reason', 'sale purged'));
  end if;
  return null;
end
$$;

create or replace function finish_action(p jsonb, p_kind text, p_result jsonb) returns jsonb
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  insert into sync_actions (shop_id, action_id, device_id, kind, payload_hash, result)
  values (app.active_shop_id(), (p->>'action_id')::uuid, require_device(), p_kind, md5(p::text), p_result);
  return p_result;
end
$$;

create or replace function sync_pull(p_after bigint, p_limit int default 500) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_limit int := least(greatest(coalesce(p_limit, 500), 1), 1000);
  v_after bigint := coalesce(p_after, 0);
  v_cursor bigint;
  v_has_more boolean;
  r record;
  v_row jsonb;
  v_changes jsonb := '[]'::jsonb;
begin
  perform require_device();

  -- Find the page's last seq (this shop's change log only). The extra row (limit + 1) tells whether another
  -- page follows.
  select count(*) > v_limit, coalesce(max(seq) filter (where n <= v_limit), v_after)
  into v_has_more, v_cursor
  from (select seq, row_number() over (order by seq) as n
        from (select seq from change_log where shop_id = v_shop and seq > v_after order by seq limit v_limit + 1) c) numbered;

  for r in
    select l.seq, l.table_name, l.row_id
    from (select c.*, row_number() over (partition by c.table_name, c.row_id order by c.seq desc) as rn
          from change_log c where c.shop_id = v_shop and c.seq > v_after and c.seq <= v_cursor) l
    where l.rn = 1
    order by l.seq
  loop
    -- A table this version does not sync (a newer migration's) is skipped, not an error: an
    -- error here would stop every pull for good. The cursor still moves past it.
    if r.table_name not in ('categories', 'items', 'variants', 'promotions', 'campaigns', 'item_addons', 'vouchers',
                            'staff', 'settings', 'preorders', 'stock_movements', 'history_purges') then
      continue;
    end if;
    execute format('select to_jsonb(t) - ''shop_id'' from public.%I t where t.id = $1 and t.shop_id = $2', r.table_name)
      into v_row using r.row_id, v_shop;
    v_changes := v_changes || jsonb_build_object(
      'seq', r.seq,
      'table', r.table_name,
      'id', r.row_id,
      'op', case when v_row is null then 'delete' else 'upsert' end,
      'row', v_row);
  end loop;

  return jsonb_build_object('changes', v_changes, 'cursor', v_cursor, 'hasMore', v_has_more);
end
$$;

create or replace function sync_bootstrap() returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_dev text;
  v_shop uuid := app.active_shop_id();
begin
  v_dev := require_device();
  return jsonb_build_object(
    'deviceId', v_dev,
    'shopId', v_shop,
    'receiptMaxSeq', coalesce((select max_seq from device_receipt_seq where shop_id = v_shop and device_id = v_dev), 0),
    'latestSeq', coalesce((select max(seq) from change_log where shop_id = v_shop), 0),
    'serverTime', now());
end
$$;

create or replace function bo_whoami() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  r text := 'none';
  s shops;
begin
  if auth.uid() is not null then
    if exists (select 1 from app_users where user_id = auth.uid() and revoked_at is null) then
      r := 'device';
    elsif is_owner() then
      r := 'owner';
    end if;
  end if;
  select * into s from shops where id = v_shop;
  return jsonb_build_object(
    'role', r,
    -- Does the active shop have its owner PIN staff row yet? (claim_first_owner makes it.)
    'ownerExists', v_shop is not null and exists (select 1 from staff where shop_id = v_shop and role = 'owner'),
    'shopId', v_shop,
    'shopName', s.name,
    'plan', s.plan,
    'planStatus', s.plan_status,
    'trialEndsAt', s.trial_ends_at,
    'currentPeriodEnd', s.current_period_end,
    'canSync', case when v_shop is null then null else app.shop_can_sync(v_shop) end,
    'shops', coalesce((
      select jsonb_agg(jsonb_build_object('id', m.shop_id, 'name', sh.name, 'role', m.role) order by m.created_at, m.shop_id)
      from shop_members m join shops sh on sh.id = m.shop_id
      where m.user_id = auth.uid()), '[]'::jsonb)
  );
end
$$;

create or replace function claim_first_owner(p_staff_id text, p_name text, p_pin jsonb) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  iter numeric;
begin
  -- Sets up the owner's PIN staff row for the shop the caller owns (create_shop makes the shop and the
  -- membership). Serialised per shop, so two taps cannot both pass the "no owner yet" check.
  if auth.uid() is null or v_shop is null then
    raise exception 'rejected: no shop';
  end if;
  perform pg_advisory_xact_lock(hashtext('claim_first_owner:' || v_shop::text));
  if not exists (select 1 from shop_members where shop_id = v_shop and user_id = auth.uid() and role = 'owner') then
    raise exception 'rejected: not owner';
  end if;
  if exists (select 1 from staff where shop_id = v_shop and role = 'owner') then
    raise exception 'rejected: owner exists';
  end if;
  if coalesce(jsonb_typeof(p_pin), '') <> 'object'
     or coalesce(jsonb_typeof(p_pin -> 'saltB64'), '') <> 'string'
     or coalesce(p_pin ->> 'saltB64', '') = ''
     or coalesce(jsonb_typeof(p_pin -> 'hashB64'), '') <> 'string'
     or coalesce(p_pin ->> 'hashB64', '') = ''
     or coalesce(jsonb_typeof(p_pin -> 'iterations'), '') <> 'number' then
    raise exception 'rejected: bad pin';
  end if;
  iter := (p_pin ->> 'iterations')::numeric;
  if iter <> trunc(iter) or iter < 1000 then
    raise exception 'rejected: bad pin';
  end if;
  if p_name is null or btrim(p_name) = '' then
    raise exception 'rejected: name required';
  end if;
  if p_staff_id is null or btrim(p_staff_id) = '' then
    raise exception 'rejected: staff id required';
  end if;

  insert into staff (shop_id, id, name, role, pin, active)
  values (
    v_shop, p_staff_id, btrim(p_name), 'owner',
    jsonb_build_object(
      'saltB64', p_pin -> 'saltB64', 'hashB64', p_pin -> 'hashB64', 'iterations', p_pin -> 'iterations'
    ),
    true
  );
  insert into settings (shop_id, id, payment_methods)
  values (v_shop, 'settings', array['cash', 'duitnow', 'tng', 'card'])
  on conflict (shop_id) do nothing;
end
$$;

create or replace function bo_provision_device(p_email text, p_device_id text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  uid uuid;
begin
  perform require_owner();
  select id into uid from auth.users where lower(email) = lower(btrim(coalesce(p_email, '')));
  if uid is null then
    raise exception 'rejected: unknown login';
  end if;
  if p_device_id = 'BO' then
    raise exception 'rejected: reserved device id';
  end if;
  perform provision_device(uid, p_device_id);
end
$$;

create or replace function bo_list_devices() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
begin
  perform require_owner();
  return coalesce(
    (
      select jsonb_agg(
        jsonb_build_object(
          'userId', a.user_id,
          'email', u.email,
          'deviceId', a.device_id,
          'revokedAt', a.revoked_at,
          'reportedAt', s.reported_at,
          'pendingActions', s.pending_actions,
          'problems', s.problems,
          'appVersion', s.app_version
        )
        order by a.device_id
      )
      from app_users a
      left join auth.users u on u.id = a.user_id
      left join device_status s on s.shop_id = a.shop_id and s.device_id = a.device_id
      where a.role = 'device' and a.shop_id = v_shop
    ),
    '[]'::jsonb
  );
end
$$;

create or replace function report_device_claim(p_shop uuid, p_date date, p_limit integer, p_now timestamptz) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_runs integer;
begin
  insert into report_device_runs (shop_id, business_date, runs, updated_at) values (p_shop, p_date, 0, p_now)
    on conflict (shop_id, business_date) do nothing;
  update report_device_runs set runs = runs + 1, updated_at = p_now
   where shop_id = p_shop and business_date = p_date and runs < p_limit
  returning runs into v_runs;
  return v_runs is not null;
end
$$;

create or replace function report_device_release(p_shop uuid, p_date date) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update report_device_runs set runs = greatest(runs - 1, 0) where shop_id = p_shop and business_date = p_date;
end
$$;

create or replace function bo_sales_summary(p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform require_owner();
  return sales_summary_core(app.active_shop_id(), p_from, p_to);
end
$$;

create or replace function bo_top_items(p_from date, p_to date, p_limit integer default 5) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform require_owner();
  return top_items_core(app.active_shop_id(), p_from, p_to, p_limit);
end
$$;

create or replace function insert_movements(ms jsonb, p_types text[], p_ref text) returns void
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  m jsonb;
  q bigint;
  v_sign_ok boolean;
begin
  ms := coalesce(ms, '[]'::jsonb);
  if jsonb_typeof(ms) <> 'array' then
    raise exception 'rejected: bad payload';
  end if;
  for m in select value from jsonb_array_elements(ms) loop
    if not coalesce((m->>'type') = any (p_types), false)
       or (p_ref is not null and (m->>'ref_id') is distinct from p_ref) then
      raise exception 'rejected: bad payload';
    end if;
    if not is_int(m->'qty') then
      raise exception 'rejected: bad payload';
    end if;
    q := (m->>'qty')::bigint;
    v_sign_ok := case m->>'type'
                   when 'supplier_in' then q > 0
                   when 'baked_in' then q > 0
                   when 'refund_return' then q > 0
                   when 'markdown_in' then q > 0
                   when 'sale' then q < 0
                   when 'markdown_out' then q < 0
                   when 'preorder_collect' then q < 0
                   when 'disposal' then q <= 0 -- 0: a refunded unit not restocked
                   when 'adjustment' then q <> 0
                   else false
                 end;
    if not v_sign_ok then
      raise exception 'rejected: bad payload';
    end if;
    if coalesce(jsonb_typeof(m->'unit_cost_sen'), 'null') <> 'null'
       and not (is_int(m->'unit_cost_sen') and (m->>'unit_cost_sen')::bigint >= 0) then
      raise exception 'rejected: bad payload';
    end if;
    if not exists (select 1 from variants where id = m->>'variant_id' and shop_id = v_shop) then
      raise exception 'rejected: unknown variant';
    end if;
  end loop;
  insert into stock_movements select * from jsonb_populate_recordset(null::stock_movements, ms);
end
$$;

create or replace function check_frozen_lines(fl jsonb, due bigint) returns void
language plpgsql stable set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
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
  select case when sst_enabled then sst_rate_bp else 0 end into v_bp from settings where id = 'settings' and shop_id = v_shop;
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
    from variants v join items i on i.id = v.item_id where v.id = l ->> 'variant_id' and v.shop_id = v_shop;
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

create or replace function sync_push_sale(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  s jsonb := p->'sale';
  v_code text;
  v_status text := 'none';
  v_used integer := null;
  vch vouchers;
  v_po preorders;
  v_prior text;
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'sale');
  if v_dup is not null then
    return v_dup;
  end if;

  if coalesce(s->>'receipt_no', '') !~ '^[A-Z0-9]{1,8}-[0-9]{6,}$' then
    raise exception 'rejected: bad payload';
  end if;
  if split_part(s->>'receipt_no', '-', 1) <> v_dev then
    raise exception 'rejected: wrong device';
  end if;
  if jsonb_typeof(s) is distinct from 'object'
     or jsonb_typeof(coalesce(p->'lines', '[]')) <> 'array'
     or jsonb_typeof(coalesce(p->'movements', '[]')) <> 'array' then
    raise exception 'rejected: bad payload';
  end if;
  if exists (
    select 1 from jsonb_array_elements(coalesce(p->'lines', '[]')) l where (l->>'sale_id') is distinct from s->>'id'
  ) then
    raise exception 'rejected: bad payload';
  end if;
  perform check_sale_totals(s, p->'lines');
  -- Before the voucher is touched. Back-office sales have no shift.
  if s->>'shift_id' is not null and not exists (select 1 from shifts where id = s->>'shift_id' and shop_id = v_shop) then
    raise exception 'rejected: shift missing';
  end if;

  v_code := nullif(upper(btrim(s->>'voucher_code')), '');
  if v_code is not null then
    select * into vch from vouchers where shop_id = v_shop and code = v_code for update;
    if found and vch.active
       and (vch.expires_at is null or vch.expires_at > (s->>'created_at')::timestamptz)
       and vch.used_count < vch.max_uses then
      update vouchers set used_count = used_count + 1, updated_at = now()
      where id = vch.id returning used_count into v_used;
      v_status := 'confirmed';
    else
      v_status := 'conflict';
      v_used := vch.used_count; -- null when the code is unknown
    end if;
  end if;

  insert into sales
  select * from jsonb_populate_record(null::sales, s || jsonb_build_object('voucher_status', v_status));
  insert into sale_lines select * from jsonb_populate_recordset(null::sale_lines, coalesce(p->'lines', '[]'));
  if s->>'source' = 'preorder' and (s->>'preorder_id') is not null then
    -- Collect & pay: a sale that pays an unpaid pre-order. A sale is never dropped, since the money
    -- was taken: it collects an open or ready order, forces a cancelled one to collected, and
    -- against an order that already has a sale it is kept and flagged for a possible refund.
    select * into v_po from preorders where shop_id = v_shop and id = s->>'preorder_id' for update;
    if found and v_po.frozen_lines is not null
       and not preorder_sale_lines_match(v_po.frozen_lines, coalesce(p->'lines', '[]')) then
      -- An unpaid order is paid exactly as it was priced; only discounts may differ.
      raise exception 'rejected: preorder mismatch';
    end if;
    if not found then
      -- A paid pre-order's sale is pushed before the order: an ordinary sale push. A Collect & pay
      -- sale whose order has not arrived also carries the order's collect movements.
      perform insert_movements(
        (select coalesce(jsonb_agg(m), '[]'::jsonb) from jsonb_array_elements(coalesce(p->'movements', '[]')) m
          where m->>'type' is distinct from 'preorder_collect'),
        array['sale'], s->>'id');
      perform insert_movements(
        (select coalesce(jsonb_agg(m), '[]'::jsonb) from jsonb_array_elements(coalesce(p->'movements', '[]')) m
          where m->>'type' = 'preorder_collect'),
        array['preorder_collect'], s->>'preorder_id');
    elsif v_po.sale_id is null then
      update preorders set
        status = 'collected', sale_id = s->>'id', frozen_lines = null, due_sen = null,
        version = version + 1, updated_at = (s->>'created_at')::timestamptz
      where id = v_po.id;
      perform insert_movements(p->'movements', array['preorder_collect'], v_po.id);
      if v_po.status = 'cancelled' then
        insert into owner_flags (kind, device_id, record_id, detail)
        values ('collect_conflict', v_dev, v_po.id,
                jsonb_build_object('order_id', v_po.id, 'sale_id', s->>'id', 'prior_state', 'cancelled'));
      end if;
    else
      -- Stock left once, with the first sale: this sale's movements are not written.
      v_prior := case when v_po.status = 'collected' then 'collected' else 'paid' end;
      insert into owner_flags (kind, device_id, record_id, detail)
      values ('collect_conflict', v_dev, v_po.id,
              jsonb_build_object('order_id', v_po.id, 'sale_id', s->>'id', 'prior_state', v_prior,
                                 'existing_sale_id', v_po.sale_id));
    end if;
  else
    perform insert_movements(p->'movements', array['sale'], s->>'id');
  end if;

  if v_status = 'conflict' then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('voucher_conflict', v_dev, s->>'id',
            jsonb_build_object('voucher_code', v_code, 'used_count', v_used,
                               'receipt_no', s->>'receipt_no'));
  end if;

  insert into device_receipt_seq (shop_id, device_id, max_seq)
  values (v_shop, v_dev, split_part(s->>'receipt_no', '-', 2)::integer)
  on conflict (shop_id, device_id) do update set max_seq = greatest(device_receipt_seq.max_seq, excluded.max_seq);

  return finish_action(p, 'sale',
    jsonb_build_object('status', 'ok', 'voucherStatus', v_status, 'voucherUsedCount', v_used));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: shift missing';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

create or replace function sync_push_refund(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dup jsonb;
  r jsonb := p->'refund';
  v_lines jsonb;
  v_sale sales;
  v_tbr bigint;
  v_adj bigint;
  v_total bigint;
  v_empties boolean;
begin
  perform require_device();
  v_dup := begin_action(p, 'refund');
  if v_dup is not null then
    return v_dup;
  end if;

  if not is_active_owner_staff(r->>'approved_by') then
    raise exception 'rejected: approver not owner';
  end if;
  if jsonb_typeof(r) is distinct from 'object'
     or jsonb_typeof(coalesce(p->'refund_lines', '[]')) <> 'array'
     or jsonb_typeof(coalesce(p->'movements', '[]')) <> 'array' then
    raise exception 'rejected: bad payload';
  end if;
  select * into v_sale from sales where shop_id = v_shop and id = r->>'sale_id' for update;
  if not found then
    raise exception 'rejected: sale missing';
  end if;
  -- One refund names each sale line at most once.
  if exists (
    select 1 from jsonb_array_elements(p->'refund_lines') e
    group by e->>'sale_line_id' having count(*) > 1
  ) then
    raise exception 'rejected: bad payload';
  end if;

  select coalesce(jsonb_agg(e || jsonb_build_object('refund_id', r->>'id')), '[]')
    into v_lines from jsonb_array_elements(coalesce(p->'refund_lines', '[]')) e;
  -- Every line is a line of this sale, with integer amounts.
  if exists (
    select 1 from jsonb_array_elements(v_lines) e
    left join sale_lines sl on sl.id = e->>'sale_line_id' and sl.sale_id = v_sale.id
    where sl.id is null
       or not (is_int(e->'qty') and is_int(e->'net_sen') and is_int(e->'sst_sen') and is_int(e->'cost_sen'))
  ) then
    raise exception 'rejected: bad totals';
  end if;
  -- Per sale line: earlier refunds plus this one may not exceed what was sold on this sale.
  if exists (
    select 1
    from jsonb_array_elements(v_lines) e
    join sale_lines sl on sl.id = e->>'sale_line_id'
    where (e->>'qty')::bigint + coalesce((select sum(rl.qty) from refund_lines rl where rl.sale_line_id = sl.id), 0) > sl.qty
  ) then
    raise exception 'rejected: over-refund';
  end if;
  -- Amounts (src/domain/refunds.ts refundLineAmount): the tablet prorates per unit with a
  -- cumulative floor, so a refund of q more units after `already` refunded ones is
  -- floor(total x (already + q) / qty) - floor(total x already / qty), for net and SST alike;
  -- all refunds of a line then add up to exactly its net and SST. Cost = unit cost x qty.
  if exists (
    select 1
    from jsonb_array_elements(v_lines) e
    join sale_lines sl on sl.id = e->>'sale_line_id'
    cross join lateral (
      select coalesce(sum(rl.qty), 0)::bigint as already from refund_lines rl where rl.sale_line_id = sl.id
    ) a
    where (e->>'qty')::bigint < 1
       or (e->>'cost_sen')::bigint <> sl.unit_cost_sen::bigint * (e->>'qty')::bigint
       or (e->>'net_sen')::bigint <>
          (sl.net_sen::bigint * (a.already + (e->>'qty')::bigint)) / sl.qty - (sl.net_sen::bigint * a.already) / sl.qty
       or (e->>'sst_sen')::bigint <>
          (sl.sst_sen::bigint * (a.already + (e->>'qty')::bigint)) / sl.qty - (sl.sst_sen::bigint * a.already) / sl.qty
  ) then
    raise exception 'rejected: bad totals';
  end if;
  -- Refunds go back by the sale's own payment method, with cash as an option.
  if r->>'method' is distinct from v_sale.payment_method and r->>'method' is distinct from 'cash' then
    raise exception 'rejected: bad totals';
  end if;
  -- Totals (src/domain/refunds.ts): before rounding = sum of net + SST; total = before rounding +
  -- adjustment. Cash rounds to 5 sen (within 2 sen), except the refund that empties a cash sale,
  -- which pays exactly what is left of the cash taken. Other methods are not rounded.
  if not (is_int(r->'total_before_rounding_sen') and is_int(r->'rounding_adjustment_sen') and is_int(r->'total_sen')) then
    raise exception 'rejected: bad totals';
  end if;
  v_tbr := (r->>'total_before_rounding_sen')::bigint;
  v_adj := (r->>'rounding_adjustment_sen')::bigint;
  v_total := (r->>'total_sen')::bigint;
  if v_tbr <> (select coalesce(sum((e->>'net_sen')::bigint + (e->>'sst_sen')::bigint), 0) from jsonb_array_elements(v_lines) e)
     or v_total <> v_tbr + v_adj or v_total < 0 then
    raise exception 'rejected: bad totals';
  end if;
  if r->>'method' = 'cash' then
    v_empties := not exists (
      select 1 from sale_lines sl
      where sl.sale_id = v_sale.id
        and sl.qty <> coalesce((select sum(rl.qty) from refund_lines rl where rl.sale_line_id = sl.id), 0)
                      + coalesce((select sum((e->>'qty')::bigint) from jsonb_array_elements(v_lines) e
                                  where e->>'sale_line_id' = sl.id), 0));
    if not (v_total % 5 = 0 and abs(v_adj) <= 2)
       and not (v_empties and v_sale.payment_method = 'cash'
                and v_total = greatest(0, v_sale.total_sen
                                          - coalesce((select sum(x.total_sen) from refunds x where x.sale_id = v_sale.id), 0))) then
      raise exception 'rejected: bad totals';
    end if;
  elsif v_adj <> 0 then
    raise exception 'rejected: bad totals';
  end if;

  insert into refunds select * from jsonb_populate_record(null::refunds, r);
  insert into refund_lines select * from jsonb_populate_recordset(null::refund_lines, v_lines);
  perform insert_movements(p->'movements', array['refund_return', 'disposal'], r->>'id');
  if (r->>'is_void')::boolean then
    -- The voucher's used_count is not given back: a used voucher stays used.
    update sales set status = 'voided' where id = v_sale.id;
  end if;

  return finish_action(p, 'refund', jsonb_build_object('status', 'ok'));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

create or replace function sync_push_stock(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  ms jsonb := coalesce(p->'movements', '[]');
  m_out jsonb;
  m_in jsonb;
  v_on_hand integer;
  m jsonb;
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'stock');
  if v_dup is not null then
    return v_dup;
  end if;
  if jsonb_typeof(ms) <> 'array' then
    raise exception 'rejected: bad payload';
  end if;

  if exists (select 1 from jsonb_array_elements(ms) e where e->>'type' in ('markdown_out', 'markdown_in')) then
    select e into m_out from jsonb_array_elements(ms) e where e->>'type' = 'markdown_out' limit 1;
    select e into m_in from jsonb_array_elements(ms) e where e->>'type' = 'markdown_in' limit 1;
    if jsonb_array_length(ms) <> 2 or m_out is null or m_in is null
       or (m_out->>'qty')::integer >= 0
       or (m_in->>'qty')::integer <> -(m_out->>'qty')::integer
       -- The clearance variant is the source's own (src/counter/services/stock.ts markDown) and
       -- belongs to the same item.
       or not exists (select 1 from variants c join variants src on src.id = c.clearance_of_variant_id
                      where c.id = m_in->>'variant_id' and src.id = m_out->>'variant_id'
                        and c.shop_id = v_shop and src.shop_id = v_shop
                        and c.item_id = src.item_id) then
      raise exception 'rejected: bad markdown';
    end if;
    -- The tablet enforced on-hand when it happened, and wins; the owner is told.
    select coalesce(sum(qty), 0) into v_on_hand from stock_movements where shop_id = v_shop and variant_id = m_out->>'variant_id';
    if -(m_out->>'qty')::integer > v_on_hand then
      insert into owner_flags (kind, device_id, record_id, detail)
      values ('markdown_over_on_hand', v_dev, m_out->>'id',
              jsonb_build_object('variant_id', m_out->>'variant_id', 'qty', -(m_out->>'qty')::integer,
                                 'on_hand', v_on_hand));
    end if;
  elsif jsonb_array_length(ms) <> 1 then
    raise exception 'rejected: bad payload';
  end if;

  -- 'adjustment' is owner-only (back office); devices have no adjustment flow.
  perform insert_movements(ms, array['supplier_in', 'baked_in', 'disposal',
                                     'markdown_out', 'markdown_in'], null);

  m := ms->0;
  if m->>'type' = 'supplier_in' and coalesce((m->>'unit_cost_sen')::integer, 0) > 0 then
    update variants set cost_sen = (m->>'unit_cost_sen')::integer, updated_at = now()
    where shop_id = v_shop and id = m->>'variant_id' and cost_sen <> (m->>'unit_cost_sen')::integer;
  end if;

  return finish_action(p, 'stock', jsonb_build_object('status', 'ok'));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

create or replace function sync_push_shift(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dup jsonb;
  v_dev text;
  v_new shifts;
  v_old shifts;
  v_open shifts;
  v_base integer;
  v_constraint text;
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'shift');
  if v_dup is not null then
    return v_dup;
  end if;

  if jsonb_typeof(p->'shift') is distinct from 'object'
     or coalesce(jsonb_typeof(p->'base_version'), 'null') not in ('null', 'number') then
    raise exception 'rejected: bad payload';
  end if;
  v_new := jsonb_populate_record(null::shifts, p->'shift');
  v_base := (p->>'base_version')::integer;
  select * into v_old from shifts where shop_id = v_shop and id = v_new.id for update;
  if not found then
    v_new.version := coalesce(v_new.version, 1);
    if v_new.closed_at is null then
      select * into v_open from shifts where shop_id = v_shop and closed_at is null for update;
      if found then
        if v_open.device_id <> v_dev then
          raise exception 'rejected: shift already open';
        end if;
        -- This device's own old shift never got its close here (a lost close, a restored
        -- backup): close it at the new shift's start, uncounted, and tell the owner.
        update shifts set closed_at = greatest(v_open.opened_at, v_new.opened_at), counted_cash_sen = null,
                          version = v_open.version + 1
        where id = v_open.id;
        insert into owner_flags (kind, device_id, record_id, detail)
        values ('auto_closed_shift', v_dev, v_open.id, jsonb_build_object('new_shift_id', v_new.id));
      end if;
    end if;
    insert into shifts select v_new.*;
  else
    -- Compare-and-swap: the update must be built from the server's current version. A push that
    -- names no base version is applied only while the server's shift is still open.
    if (v_base is null and v_old.closed_at is not null) or (v_base is not null and v_base <> v_old.version) then
      insert into owner_flags (kind, device_id, record_id, detail)
      values ('shift_conflict', v_dev, v_old.id, jsonb_build_object('local', p->'shift', 'server', to_jsonb(v_old)));
      return finish_action(p, 'shift', jsonb_build_object('status', 'conflict', 'server', to_jsonb(v_old)));
    end if;
    if v_old.closed_at is not null and v_new.closed_at is null then
      raise exception 'rejected: shift reopened';
    end if;
    -- The float is owner-only at any time; a closed shift's counted cash too.
    if (v_new.opening_float_sen is distinct from v_old.opening_float_sen
        or (v_old.closed_at is not null and v_new.counted_cash_sen is distinct from v_old.counted_cash_sen))
       and not is_active_owner_staff(v_new.edited_by) then
      raise exception 'rejected: approver not owner';
    end if;
    update shifts set
      opened_at = v_new.opened_at,
      opened_by = v_new.opened_by,
      opening_float_sen = v_new.opening_float_sen,
      closed_at = v_new.closed_at,
      closed_by = v_new.closed_by,
      counted_cash_sen = v_new.counted_cash_sen,
      expected_cash_sen = v_new.expected_cash_sen,
      edited_by = v_new.edited_by,
      version = greatest(coalesce(v_new.version, 0), v_old.version + 1)
    where id = v_new.id;
  end if;

  return finish_action(p, 'shift', jsonb_build_object('status', 'ok'));
exception
  when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'one_open_shift' then
      raise exception 'rejected: shift already open';
    end if;
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

create or replace function sync_push_cash(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dup jsonb;
  m jsonb := p->'movement';
begin
  perform require_device();
  v_dup := begin_action(p, 'cash');
  if v_dup is not null then
    return v_dup;
  end if;
  if jsonb_typeof(m) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  if coalesce(m->>'kind', '') not in ('cash_in', 'cash_out') or not is_int(m->'sen') or (m->>'sen')::bigint <= 0 then
    raise exception 'rejected: bad totals';
  end if;
  if not exists (select 1 from shifts where id = m->>'shift_id' and shop_id = v_shop) then
    raise exception 'rejected: shift missing';
  end if;
  insert into cash_movements select * from jsonb_populate_record(null::cash_movements, m);
  return finish_action(p, 'cash', jsonb_build_object('status', 'ok'));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: shift missing';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

create or replace function sync_push_preorder(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  v_new preorders;
  v_old preorders;
  v_result jsonb;
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'preorder');
  if v_dup is not null then
    return v_dup;
  end if;

  if jsonb_typeof(p->'preorder') is distinct from 'object'
     or jsonb_typeof(coalesce(p->'movements', '[]')) <> 'array' then
    raise exception 'rejected: bad payload';
  end if;
  v_new := jsonb_populate_record(null::preorders, p->'preorder');
  v_new.shop_id := v_shop; -- (a shop_id in the payload is never used; this also keeps the row comparison below honest)
  v_new.cancel_reason := coalesce(v_new.cancel_reason, '');
  if btrim(coalesce(v_new.phone, '')) = '' then
    raise exception 'rejected: phone required';
  end if;
  -- Stock leaves only on collect.
  if jsonb_array_length(coalesce(p->'movements', '[]')) > 0 and v_new.status <> 'collected' then
    raise exception 'rejected: bad payload';
  end if;
  select * into v_old from preorders where shop_id = v_shop and id = v_new.id for update;
  if found and v_old.device_id = 'BO' then
    -- A tablet only moves a back-office order along: what was sold, the payment and who took it
    -- stay as the owner entered them.
    v_new.lines := v_old.lines;
    v_new.sale_id := v_old.sale_id;
    v_new.created_at := v_old.created_at;
    v_new.staff_id := v_old.staff_id;
  end if;
  -- Cancelling an unpaid order is logged against the cashier, who must be an active staff member.
  if v_new.sale_id is null and v_new.status = 'cancelled'
     and not exists (select 1 from staff where id = v_new.cancelled_by and active and shop_id = v_shop) then
    raise exception 'rejected: bad staff';
  end if;
  if not found then
    -- A new id may already be cancelled or collected (the tablet can merge an order's queued changes into one push).
    if v_new.sale_id is null then
      -- Not paid: priced lines frozen at key-in, and no sale. It can be collected only by a sale.
      if v_new.status = 'collected' then
        raise exception 'rejected: bad payload';
      end if;
      perform check_frozen_lines(v_new.frozen_lines, v_new.due_sen);
    else
      if not exists (select 1 from sales where id = v_new.sale_id and shop_id = v_shop) then
        raise exception 'rejected: sale missing';
      end if;
      v_new.frozen_lines := null;
      v_new.due_sen := null;
    end if;
    insert into preorders select v_new.*;
    perform insert_movements(p->'movements', array['preorder_collect'], v_new.id);
    if v_new.sale_id is null and v_new.status = 'cancelled' then
      perform raise_unpaid_cancel_flag(v_dev, v_new);
    end if;
    v_result := jsonb_build_object('status', 'ok', 'server', null);
  elsif v_new.version = v_old.version + 1 and preorder_moves_forward(v_old.status, v_new.status) then
    if v_old.sale_id is not null and v_new.sale_id is null then
      raise exception 'rejected: bad payload';
    end if;
    if v_new.sale_id is null then
      -- Still not paid: what was sold and what is due stay as keyed in, and only a sale collects it.
      if v_new.status = 'collected' then
        raise exception 'rejected: bad payload';
      end if;
      v_new.lines := v_old.lines;
      v_new.frozen_lines := v_old.frozen_lines;
      v_new.due_sen := v_old.due_sen;
    else
      if v_new.sale_id is distinct from v_old.sale_id
         and not exists (select 1 from sales where id = v_new.sale_id and shop_id = v_shop) then
        raise exception 'rejected: sale missing';
      end if;
      v_new.frozen_lines := null;
      v_new.due_sen := null;
    end if;
    update preorders set
      customer_name = v_new.customer_name,
      phone = v_new.phone,
      pickup_at = v_new.pickup_at,
      notes = v_new.notes,
      status = v_new.status,
      lines = v_new.lines,
      sale_id = v_new.sale_id,
      version = v_new.version,
      created_at = v_new.created_at,
      updated_at = v_new.updated_at,
      staff_id = v_new.staff_id,
      frozen_lines = v_new.frozen_lines,
      due_sen = v_new.due_sen,
      cancel_reason = v_new.cancel_reason,
      cancelled_by = v_new.cancelled_by,
      cancelled_at = v_new.cancelled_at
    where id = v_new.id;
    perform insert_movements(p->'movements', array['preorder_collect'], v_new.id);
    if v_old.sale_id is null and v_new.sale_id is null and v_new.status = 'cancelled' then
      perform raise_unpaid_cancel_flag(v_dev, v_new);
    end if;
    v_result := jsonb_build_object('status', 'ok', 'server', null);
  elsif v_new.version = v_old.version and v_old.status = 'collected' and v_new.status = 'collected'
        and v_new.sale_id is not distinct from v_old.sale_id then
    -- Collect & pay already marked it collected when its sale arrived: nothing left to apply.
    v_result := jsonb_build_object('status', 'duplicate', 'server', null);
  elsif v_new.version <= v_old.version and v_new is not distinct from v_old then
    v_result := jsonb_build_object('status', 'duplicate', 'server', null);
  else
    -- Stale or backwards: the server row stands, and the owner is told.
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('preorder_conflict', v_dev, v_old.id,
            jsonb_build_object('local', p->'preorder', 'server', to_jsonb(v_old)));
    v_result := jsonb_build_object('status', 'conflict', 'server', to_jsonb(v_old));
  end if;

  return finish_action(p, 'preorder', v_result);
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

create or replace function variants_set_category() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  select i.category_id into new.category_id from items i where i.id = new.item_id and i.shop_id = new.shop_id;
  if not found then
    raise exception 'rejected: unknown item';
  end if;
  return new;
end
$$;

create or replace function items_cascade_category() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update variants set category_id = new.category_id, updated_at = now() where item_id = new.id and shop_id = new.shop_id;
  return null;
end
$$;

create or replace function variants_check_clearance() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  base variants%rowtype;
begin
  -- A missing link is left to the check constraint above.
  if new.is_clearance and new.clearance_of_variant_id is not null then
    select * into base from variants where id = new.clearance_of_variant_id and shop_id = new.shop_id;
    if not found or base.item_id <> new.item_id or base.is_clearance or base.id = new.id then
      raise exception 'rejected: bad clearance link';
    end if;
  end if;
  -- A variant that other variants are a clearance of cannot become a clearance itself.
  if tg_op = 'UPDATE' and new.is_clearance and exists (
    select 1 from variants v where v.clearance_of_variant_id = new.id and v.shop_id = new.shop_id
  ) then
    raise exception 'rejected: bad clearance link';
  end if;
  -- A base cannot move to another item while it has a clearance on the old one.
  if tg_op = 'UPDATE' and new.item_id <> old.item_id and exists (
    select 1 from variants v where v.clearance_of_variant_id = new.id and v.item_id <> new.item_id
      and v.shop_id = new.shop_id
  ) then
    raise exception 'rejected: bad clearance link';
  end if;
  return new;
end
$$;

create or replace function staff_keep_owner() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  -- Only a change that takes an active owner away can matter.
  if old.role = 'owner' and old.active
     and (tg_op = 'DELETE' or new.role <> 'owner' or not new.active) then
    -- Serialise, so two owners deactivating each other at once cannot both pass.
    perform pg_advisory_xact_lock(hashtext('staff_keep_owner:' || old.shop_id::text));
    if not exists (
      select 1 from staff where shop_id = old.shop_id and role = 'owner' and active and id <> old.id
    ) then
      raise exception 'rejected: last owner';
    end if;
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end
$$;

create or replace function sync_report(p jsonb) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  dev text := require_device();
  pend numeric;
  prob numeric;
  ver text;
begin
  if coalesce(jsonb_typeof(p), '') <> 'object'
     or coalesce(jsonb_typeof(p -> 'pending'), '') <> 'number'
     or coalesce(jsonb_typeof(p -> 'problems'), '') <> 'number'
     or (p ? 'app_version' and jsonb_typeof(p -> 'app_version') not in ('string', 'null')) then
    raise exception 'rejected: bad payload';
  end if;
  pend := (p ->> 'pending')::numeric;
  prob := (p ->> 'problems')::numeric;
  if pend <> trunc(pend) or pend < 0 or pend > 2147483647
     or prob <> trunc(prob) or prob < 0 or prob > 2147483647 then
    raise exception 'rejected: bad payload';
  end if;
  ver := p ->> 'app_version';
  insert into device_status (shop_id, device_id, reported_at, pending_actions, problems, app_version)
  values (v_shop, dev, now(), pend::integer, prob::integer, ver)
  on conflict (shop_id, device_id) do update
    set reported_at = excluded.reported_at,
        pending_actions = excluded.pending_actions,
        problems = excluded.problems,
        app_version = excluded.app_version;
end
$$;

create or replace function bo_adjust_stock(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_id text;
  v_req text;
  v_reason text;
  v_qty bigint;
  v_on_hand bigint;
  v_done integer;
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  if not is_active_owner_staff(p ->> 'staff_id') then
    raise exception 'rejected: approver not owner';
  end if;
  v_reason := btrim(coalesce(p ->> 'reason', ''));
  if jsonb_typeof(p -> 'reason') is distinct from 'string' or v_reason = '' then
    raise exception 'rejected: reason required';
  end if;
  v_id := p ->> 'id';
  v_req := p ->> 'request_id';
  if jsonb_typeof(p -> 'id') is distinct from 'string' or btrim(v_id) = ''
     or jsonb_typeof(p -> 'request_id') is distinct from 'string' or btrim(v_req) = '' then
    raise exception 'rejected: bad payload';
  end if;
  if jsonb_typeof(p -> 'variant_id') is distinct from 'string'
     or not exists (select 1 from variants where id = p ->> 'variant_id' and shop_id = v_shop) then
    raise exception 'rejected: unknown variant';
  end if;
  if not is_int(p -> 'qty') or length(p ->> 'qty') > 7 then
    raise exception 'rejected: bad quantity';
  end if;
  v_qty := (p ->> 'qty')::bigint;
  if v_qty = 0 or abs(v_qty) > 100000 then
    raise exception 'rejected: bad quantity';
  end if;
  if p ? 'expected_on_hand' and jsonb_typeof(p -> 'expected_on_hand') <> 'null'
     and not is_int(p -> 'expected_on_hand') then
    raise exception 'rejected: bad payload';
  end if;

  -- One adjustment at a time per variant, so the on-hand check and the insert agree.
  perform 1 from variants where id = p ->> 'variant_id' and shop_id = v_shop for update;

  if exists (select 1 from stock_movements where shop_id = v_shop and request_id = v_req) then
    return jsonb_build_object('status', 'duplicate');
  end if;
  if exists (select 1 from stock_movements where id = v_id) then
    raise exception 'rejected: id reused';
  end if;

  select coalesce(sum(qty), 0) into v_on_hand from stock_movements where shop_id = v_shop and variant_id = p ->> 'variant_id';
  if p ? 'expected_on_hand' and jsonb_typeof(p -> 'expected_on_hand') = 'number'
     and (p ->> 'expected_on_hand')::bigint <> v_on_hand then
    raise exception 'rejected: stock changed';
  end if;

  insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at,
                               request_id, staff_id, reason)
  values (v_id, 'BO', p ->> 'variant_id', 'adjustment', v_qty::integer, null, now(),
          v_req, p ->> 'staff_id', v_reason);
  return jsonb_build_object('status', 'ok', 'onHand', v_on_hand + v_qty);
end
$$;

create or replace function bo_create_preorder(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_req text;
  v_staff text;
  pre jsonb;
  s jsonb;
  sls jsonb;
  v_id text;
  v_name text;
  v_phone text;
  v_notes text;
  v_pickup timestamptz;
  v_created timestamptz;
  v_n integer;
  i integer;
  pl jsonb;
  sl jsonb;
  v_lines jsonb := '[]'::jsonb;
  v_sls jsonb := '[]'::jsonb;
  v_prior sales;
  v_seq integer;
  v_receipt text;
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_staff := p ->> 'staff_id';
  if not is_active_owner_staff(v_staff) then
    raise exception 'rejected: approver not owner';
  end if;
  v_req := p ->> 'request_id';
  pre := p -> 'preorder';
  s := p -> 'sale';
  sls := p -> 'sale_lines';
  if jsonb_typeof(p -> 'request_id') is distinct from 'string' or btrim(v_req) = ''
     or jsonb_typeof(pre) is distinct from 'object' or jsonb_typeof(s) is distinct from 'object'
     or jsonb_typeof(sls) is distinct from 'array' or jsonb_typeof(pre -> 'lines') is distinct from 'array' then
    raise exception 'rejected: bad payload';
  end if;

  -- One creation per request id at a time, so a racing replay sees the first one's rows.
  perform pg_advisory_xact_lock(7420003, hashtext(v_req));
  select * into v_prior from sales where shop_id = v_shop and request_id = v_req;
  if found then
    if v_prior.device_id = 'BO' and v_prior.source = 'preorder' and v_prior.preorder_id is not null then
      return jsonb_build_object('status', 'duplicate', 'preorderId', v_prior.preorder_id, 'receiptNo', v_prior.receipt_no);
    end if;
    raise exception 'rejected: id reused';
  end if;

  v_id := pre ->> 'id';
  if jsonb_typeof(pre -> 'id') is distinct from 'string' or btrim(v_id) = ''
     or jsonb_typeof(s -> 'id') is distinct from 'string' or btrim(s ->> 'id') = ''
     or jsonb_typeof(pre -> 'customer_name') is distinct from 'string' or btrim(pre ->> 'customer_name') = ''
     or coalesce(jsonb_typeof(pre -> 'phone'), 'string') not in ('string', 'null')
     or coalesce(jsonb_typeof(pre -> 'notes'), 'string') not in ('string', 'null')
     or jsonb_array_length(pre -> 'lines') < 1 then
    raise exception 'rejected: bad payload';
  end if;
  v_name := btrim(pre ->> 'customer_name');
  v_phone := btrim(coalesce(pre ->> 'phone', ''));
  if v_phone = '' then
    raise exception 'rejected: phone required';
  end if;
  v_notes := btrim(coalesce(pre ->> 'notes', ''));
  v_pickup := preorder_ts(pre ->> 'pickup_at');
  v_created := preorder_ts(s ->> 'created_at');
  if v_pickup is null or v_created is null then
    raise exception 'rejected: bad payload';
  end if;

  v_n := jsonb_array_length(pre -> 'lines');
  if jsonb_array_length(sls) <> v_n then
    raise exception 'rejected: lines mismatch';
  end if;
  for i in 0 .. v_n - 1 loop
    pl := pre -> 'lines' -> i;
    sl := sls -> i;
    if jsonb_typeof(pl) is distinct from 'object' or jsonb_typeof(sl) is distinct from 'object'
       or jsonb_typeof(pl -> 'variant_id') is distinct from 'string'
       or jsonb_typeof(pl -> 'item_name') is distinct from 'string'
       or jsonb_typeof(pl -> 'variant_name') is distinct from 'string'
       or not is_int(pl -> 'qty') or (pl ->> 'qty')::bigint < 1
       or jsonb_typeof(sl -> 'id') is distinct from 'string' or btrim(sl ->> 'id') = ''
       or not is_int(sl -> 'unit_cost_sen') or (sl ->> 'unit_cost_sen')::bigint < 0 then
      raise exception 'rejected: bad payload';
    end if;
    if (sl ->> 'variant_id') is distinct from (pl ->> 'variant_id')
       or (sl ->> 'qty') is distinct from (pl ->> 'qty') then
      raise exception 'rejected: lines mismatch';
    end if;
    if not exists (select 1 from variants where id = pl ->> 'variant_id' and shop_id = v_shop) then
      raise exception 'rejected: unknown variant';
    end if;
    v_lines := v_lines || jsonb_build_object(
      'variant_id', pl ->> 'variant_id',
      'qty', (pl ->> 'qty')::integer,
      'item_name', pl ->> 'item_name',
      'variant_name', pl ->> 'variant_name',
      'unit_cost_sen', (sl ->> 'unit_cost_sen')::integer);
    v_sls := v_sls || (sl || jsonb_build_object('device_id', 'BO', 'sale_id', s ->> 'id', 'line_index', i));
  end loop;

  perform check_sale_totals(s, v_sls);
  -- The order carries no voucher, so a voucher discount has nothing to stand on.
  if (s ->> 'voucher_discount_sen')::bigint <> 0 then
    raise exception 'rejected: bad totals';
  end if;

  insert into device_receipt_seq (shop_id, device_id, max_seq) values (v_shop, 'BO', 1)
  on conflict (shop_id, device_id) do update set max_seq = device_receipt_seq.max_seq + 1
  returning max_seq into v_seq;
  v_receipt := 'BO-' || lpad(v_seq::text, greatest(6, length(v_seq::text)), '0');

  insert into sales
  select * from jsonb_populate_record(null::sales, s || jsonb_build_object(
    'device_id', 'BO', 'shift_id', null, 'source', 'preorder', 'preorder_id', v_id,
    'voucher_code', null, 'voucher_status', 'none', 'status', 'completed',
    'request_id', v_req, 'receipt_no', v_receipt, 'staff_id', v_staff, 'created_at', v_created));
  insert into sale_lines select * from jsonb_populate_recordset(null::sale_lines, v_sls);
  insert into preorders (id, device_id, customer_name, phone, pickup_at, notes, status, lines, sale_id,
                         version, created_at, updated_at, staff_id)
  values (v_id, 'BO', v_name, v_phone, v_pickup, v_notes, 'open', v_lines, s ->> 'id', 1, now(), now(), v_staff);

  return jsonb_build_object('status', 'ok', 'preorderId', v_id, 'receiptNo', v_receipt);
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

create or replace function bo_update_preorder(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_staff text;
  v_id text;
  v_patch jsonb;
  k text;
  old preorders;
  new preorders;
  v_status text;
  v_pickup timestamptz;
  l jsonb;
  i integer;
  v_cost integer;
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_staff := p ->> 'staff_id';
  if not is_active_owner_staff(v_staff) then
    raise exception 'rejected: approver not owner';
  end if;
  v_id := p ->> 'id';
  v_patch := p -> 'patch';
  if jsonb_typeof(p -> 'id') is distinct from 'string' or not is_int(p -> 'base_version')
     or jsonb_typeof(v_patch) is distinct from 'object' or v_patch = '{}'::jsonb then
    raise exception 'rejected: bad payload';
  end if;
  for k in select jsonb_object_keys(v_patch) loop
    if k not in ('customer_name', 'phone', 'pickup_at', 'notes', 'status') then
      raise exception 'rejected: bad payload';
    end if;
  end loop;
  if v_patch ? 'customer_name'
     and (jsonb_typeof(v_patch -> 'customer_name') is distinct from 'string' or btrim(v_patch ->> 'customer_name') = '') then
    raise exception 'rejected: bad payload';
  end if;
  if (v_patch ? 'phone' and jsonb_typeof(v_patch -> 'phone') is distinct from 'string')
     or (v_patch ? 'notes' and jsonb_typeof(v_patch -> 'notes') is distinct from 'string') then
    raise exception 'rejected: bad payload';
  end if;
  if v_patch ? 'pickup_at' then
    v_pickup := preorder_ts(v_patch ->> 'pickup_at');
    if v_pickup is null then
      raise exception 'rejected: bad payload';
    end if;
  end if;

  select * into old from preorders where shop_id = v_shop and id = v_id for update;
  if not found then
    raise exception 'rejected: not found';
  end if;
  if (p ->> 'base_version')::bigint <> old.version then
    return jsonb_build_object('status', 'conflict', 'server', to_jsonb(old));
  end if;
  if old.status in ('collected', 'cancelled') then
    raise exception 'rejected: order closed';
  end if;
  if v_patch ? 'status' then
    v_status := v_patch ->> 'status';
    if jsonb_typeof(v_patch -> 'status') is distinct from 'string'
       or v_status not in ('ready', 'collected') or not preorder_moves_forward(old.status, v_status) then
      raise exception 'rejected: bad status';
    end if;
    -- An unpaid order is collected only by the sale that pays it (Collect & pay on a tablet).
    if v_status = 'collected' and old.sale_id is null then
      raise exception 'rejected: bad status';
    end if;
  end if;

  update preorders set
    customer_name = case when v_patch ? 'customer_name' then btrim(v_patch ->> 'customer_name') else customer_name end,
    phone = case when v_patch ? 'phone' then btrim(v_patch ->> 'phone') else phone end,
    notes = case when v_patch ? 'notes' then btrim(v_patch ->> 'notes') else notes end,
    pickup_at = coalesce(v_pickup, pickup_at),
    status = coalesce(v_status, status),
    version = old.version + 1,
    updated_at = now()
  where id = v_id
  returning * into new;

  if v_status = 'collected' then
    for i in 0 .. jsonb_array_length(old.lines) - 1 loop
      l := old.lines -> i;
      select sl.unit_cost_sen into v_cost from sale_lines sl
      where sl.sale_id = old.sale_id and sl.line_index = i and sl.variant_id = l ->> 'variant_id';
      if not found then
        v_cost := coalesce((l ->> 'unit_cost_sen')::integer, (select cost_sen from variants where id = l ->> 'variant_id' and shop_id = v_shop));
      end if;
      insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at,
                                   request_id, staff_id, ref_id)
      values (gen_random_uuid()::text, 'BO', l ->> 'variant_id', 'preorder_collect', -(l ->> 'qty')::integer,
              v_cost, now(), null, v_staff, old.id);
    end loop;
  end if;

  return jsonb_build_object('status', 'ok', 'version', new.version);
exception
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

create or replace function bo_cancel_preorder(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_staff text;
  v_id text;
  v_req text;
  v_reason text;
  v_method text;
  old preorders;
  v_new preorders;
  v_sale sales;
  v_ref refunds;
  v_tbr bigint;
  v_total bigint;
  v_adj bigint;
  v_rid text;
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_staff := p ->> 'staff_id';
  if not is_active_owner_staff(v_staff) then
    raise exception 'rejected: approver not owner';
  end if;
  v_id := p ->> 'id';
  v_req := p ->> 'request_id';
  if jsonb_typeof(p -> 'id') is distinct from 'string' or not is_int(p -> 'base_version')
     or jsonb_typeof(p -> 'request_id') is distinct from 'string' or btrim(v_req) = '' then
    raise exception 'rejected: bad payload';
  end if;
  v_reason := btrim(coalesce(p ->> 'reason', ''));
  if coalesce(jsonb_typeof(p -> 'reason'), 'string') <> 'string' then
    raise exception 'rejected: reason required';
  end if;
  v_method := p ->> 'method';
  if p ? 'method' and (jsonb_typeof(p -> 'method') is distinct from 'string'
                       or v_method not in ('cash', 'duitnow', 'tng', 'card')) then
    raise exception 'rejected: bad method';
  end if;

  select * into old from preorders where shop_id = v_shop and id = v_id for update;
  if not found then
    raise exception 'rejected: not found';
  end if;
  select * into v_ref from refunds where shop_id = v_shop and request_id = v_req;
  if found then
    if v_ref.device_id = 'BO' and v_ref.sale_id = old.sale_id then
      return jsonb_build_object('status', 'duplicate');
    end if;
    raise exception 'rejected: id reused';
  end if;
  if (p ->> 'base_version')::bigint <> old.version then
    return jsonb_build_object('status', 'conflict', 'server', to_jsonb(old));
  end if;
  if old.status not in ('open', 'ready') then
    raise exception 'rejected: order closed';
  end if;
  if old.sale_id is null then
    update preorders set status = 'cancelled', cancel_reason = v_reason, cancelled_by = v_staff,
                         cancelled_at = now(), version = old.version + 1, updated_at = now()
    where id = v_id returning * into v_new;
    perform raise_unpaid_cancel_flag('BO', v_new);
    return jsonb_build_object('status', 'ok', 'refundId', null, 'totalSen', 0);
  end if;
  if v_method is null then
    raise exception 'rejected: bad method';
  end if;
  -- A refund needs a reason; an unpaid cancel (above) does not.
  if v_reason = '' then
    raise exception 'rejected: reason required';
  end if;

  select * into v_sale from sales where shop_id = v_shop and id = old.sale_id for update;
  if not found then
    raise exception 'rejected: sale missing';
  end if;
  if v_method <> 'cash' and v_method <> v_sale.payment_method then
    raise exception 'rejected: bad method';
  end if;
  if exists (
    select 1 from refund_lines rl join sale_lines sl on sl.id = rl.sale_line_id where sl.sale_id = v_sale.id
  ) then
    raise exception 'rejected: over-refund';
  end if;
  select sum(net_sen::bigint + sst_sen::bigint) into v_tbr from sale_lines where sale_id = v_sale.id;
  if v_tbr is null then
    raise exception 'rejected: sale missing';
  end if;
  if v_method = 'cash' then
    if v_sale.payment_method = 'cash' then
      v_total := v_sale.total_sen; -- the refund that empties a cash sale pays what the sale took
    else
      v_total := ((v_tbr + 2) / 5) * 5;
    end if;
  else
    v_total := v_tbr;
  end if;
  v_adj := v_total - v_tbr;

  v_rid := gen_random_uuid()::text;
  insert into refunds (id, device_id, request_id, sale_id, shift_id, staff_id, approved_by, reason, method,
                       is_void, total_before_rounding_sen, rounding_adjustment_sen, total_sen, created_at)
  values (v_rid, 'BO', v_req, v_sale.id, null, v_staff, v_staff, v_reason, v_method,
          false, v_tbr, v_adj, v_total, now());
  insert into refund_lines (refund_id, device_id, sale_line_id, qty, net_sen, sst_sen, cost_sen, restock)
  select v_rid, 'BO', sl.id, sl.qty, sl.net_sen, sl.sst_sen, sl.unit_cost_sen * sl.qty, false
  from sale_lines sl where sl.sale_id = v_sale.id;
  update preorders set status = 'cancelled', cancel_reason = v_reason, cancelled_by = v_staff, cancelled_at = now(),
    version = old.version + 1, updated_at = now() where id = v_id;

  return jsonb_build_object('status', 'ok', 'refundId', v_rid, 'totalSen', v_total);
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

create or replace function sales_summary_core(p_shop uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_start timestamptz;
  v_end timestamptz;
begin
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'rejected: bad range';
  end if;
  if p_to - p_from > 366 then
    raise exception 'rejected: range too large';
  end if;
  v_start := p_from::timestamp at time zone 'Asia/Kuala_Lumpur';
  v_end := (p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';

  return coalesce(
    (
      with s as (
        select x.id, x.business_date as d, x.payment_method as m, x.total_sen, x.sst_sen,
               x.rounding_adjustment_sen, x.promotion_discount_sen, x.voucher_discount_sen, x.manual_discount_sen,
               coalesce(l.rev, 0) as rev, coalesce(l.cost, 0) as cost
        from sales x
        left join (
          select sale_id, sum(net_sen)::bigint as rev, sum(unit_cost_sen::bigint * qty) as cost
          from sale_lines where shop_id = p_shop group by sale_id
        ) l on l.sale_id = x.id
        where x.shop_id = p_shop and x.business_date between p_from and p_to
      ),
      r as (
        select x.id, (x.created_at at time zone 'Asia/Kuala_Lumpur')::date as d, x.method as m, x.total_sen,
               x.rounding_adjustment_sen,
               coalesce(l.rev, 0) as rev, coalesce(l.cost, 0) as cost, coalesce(l.sst, 0) as sst
        from refunds x
        left join (
          select refund_id, sum(net_sen)::bigint as rev, sum(cost_sen)::bigint as cost, sum(sst_sen)::bigint as sst
          from refund_lines where shop_id = p_shop group by refund_id
        ) l on l.refund_id = x.id
        where x.shop_id = p_shop and x.created_at >= v_start and x.created_at < v_end
      ),
      sd as (
        select d, count(*) as n, sum(total_sen)::bigint as total, sum(rev) as rev, sum(cost) as cost,
               sum(sst_sen)::bigint as sst, sum(rounding_adjustment_sen)::bigint as rounding,
               sum(promotion_discount_sen)::bigint as promo, sum(voucher_discount_sen)::bigint as voucher,
               sum(manual_discount_sen)::bigint as manual
        from s group by d
      ),
      rd as (
        select d, count(*) as n, sum(total_sen)::bigint as total, sum(rev) as rev, sum(cost) as cost,
               sum(sst) as sst, sum(rounding_adjustment_sen)::bigint as rounding
        from r group by d
      ),
      sm as (select d, m, sum(total_sen)::bigint as total from s group by d, m),
      rm as (select d, m, sum(total_sen)::bigint as total from r group by d, m),
      days as (select d from sd union select d from rd)
      select jsonb_agg(
        jsonb_build_object(
          'date', to_char(days.d, 'YYYY-MM-DD'),
          'salesSen', coalesce(sd.total, 0),
          'salesCount', coalesce(sd.n, 0),
          'refundsSen', coalesce(rd.total, 0),
          'refundsCount', coalesce(rd.n, 0),
          'netSen', coalesce(sd.total, 0) - coalesce(rd.total, 0),
          'revenueSen', coalesce(sd.rev, 0) - coalesce(rd.rev, 0),
          'costSen', coalesce(sd.cost, 0) - coalesce(rd.cost, 0),
          'profitSen', (coalesce(sd.rev, 0) - coalesce(rd.rev, 0)) - (coalesce(sd.cost, 0) - coalesce(rd.cost, 0)),
          'sstSen', coalesce(sd.sst, 0) - coalesce(rd.sst, 0),
          'roundingSen', coalesce(sd.rounding, 0) - coalesce(rd.rounding, 0),
          'promotionDiscountSen', coalesce(sd.promo, 0),
          'voucherDiscountSen', coalesce(sd.voucher, 0),
          'manualDiscountSen', coalesce(sd.manual, 0),
          'byMethod', (
            select jsonb_object_agg(
              k.m,
              jsonb_build_object(
                'salesSen', coalesce((select sm.total from sm where sm.d = days.d and sm.m = k.m), 0),
                'refundsSen', coalesce((select rm.total from rm where rm.d = days.d and rm.m = k.m), 0)
              )
            )
            from (values ('cash'), ('duitnow'), ('tng'), ('card')) k(m)
          )
        )
        order by days.d
      )
      from days
      left join sd on sd.d = days.d
      left join rd on rd.d = days.d
    ),
    '[]'::jsonb
  );
end
$$;

create or replace function top_items_core(p_shop uuid, p_from date, p_to date, p_limit integer default 5) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_start timestamptz;
  v_end timestamptz;
begin
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'rejected: bad range';
  end if;
  if p_to - p_from > 366 then
    raise exception 'rejected: range too large';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception 'rejected: bad limit';
  end if;
  v_start := p_from::timestamp at time zone 'Asia/Kuala_Lumpur';
  v_end := (p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';

  return coalesce(
    (
      with moved as (
        select l.variant_id, l.item_name || ' ' || l.variant_name as name, l.qty::bigint as qty, l.net_sen::bigint as net
        from sale_lines l join sales s on s.id = l.sale_id
        where s.shop_id = p_shop and s.business_date between p_from and p_to
        union all
        select l.variant_id, l.item_name || ' ' || l.variant_name, -rl.qty::bigint, -rl.net_sen::bigint
        from refund_lines rl
        join refunds r on r.id = rl.refund_id
        join sale_lines l on l.id = rl.sale_line_id
        where r.shop_id = p_shop and r.created_at >= v_start and r.created_at < v_end
      ),
      agg as (
        select variant_id, max(name) as name, sum(qty) as qty, sum(net) as net
        from moved group by variant_id
        having sum(qty) > 0
      ),
      picked as (
        select * from agg order by qty desc, net desc, variant_id limit p_limit
      )
      select jsonb_agg(
        jsonb_build_object('variantId', variant_id, 'name', name, 'qty', qty, 'netSen', net)
        order by qty desc, net desc, variant_id
      )
      from picked
    ),
    '[]'::jsonb
  );
end
$$;

create or replace function report_claim(
  p_shop uuid,
  p_date date,
  p_kind text,
  p_data_hash text default null,
  p_allow_new boolean default true,
  p_now timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c_max_attempts constant integer := 5;
  c_max_version constant integer := 4;
  c_stale constant interval := interval '10 minutes';
  v_latest report_runs;
  v_fresh_sending boolean;
  v_delivered boolean;
begin
  if p_date is null or p_kind is null or p_kind not in ('scheduled', 'updated', 'resend') then
    raise exception 'rejected: bad kind';
  end if;
  perform pg_advisory_xact_lock(hashtext('report_claim:' || p_shop::text || ':' || p_date::text));

  select * into v_latest from report_runs where shop_id = p_shop and business_date = p_date order by version desc limit 1;
  v_fresh_sending := found and v_latest.status = 'sending' and v_latest.started_at > p_now - c_stale;
  v_delivered := exists (select 1 from report_runs where shop_id = p_shop and business_date = p_date and status in ('sent', 'incomplete'));

  if p_kind = 'scheduled' then
    if v_delivered then
      return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'already sent');
    end if;
    if v_latest.business_date is null then
      if not coalesce(p_allow_new, true) then
        return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'not due');
      end if;
      insert into report_runs (shop_id, business_date, version, kind, status, started_at)
      values (p_shop, p_date, 1, 'scheduled', 'sending', p_now);
      return jsonb_build_object('claimed', true, 'version', 1, 'attempts', 1, 'reason', 'claimed');
    end if;
    if v_fresh_sending then
      return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'in progress');
    end if;
    -- Latest row is failed, or a sending row that has been silent too long (the run crashed).
    if v_latest.attempts >= c_max_attempts then
      return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'gave up');
    end if;
    update report_runs
       set status = 'sending', attempts = attempts + 1, started_at = p_now, finished_at = null, error = null
     where shop_id = p_shop and business_date = p_date and version = v_latest.version;
    return jsonb_build_object('claimed', true, 'version', v_latest.version, 'attempts', v_latest.attempts + 1, 'reason', 'claimed');
  end if;

  if p_kind = 'updated' then
    if v_fresh_sending then
      return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'in progress');
    end if;
    -- The latest row is an updated or resend version that failed, or went silent (the run crashed): it is
    -- unfinished business of its own version, so it is picked up again exactly like a scheduled row.
    if v_latest.business_date is not null and v_latest.status in ('failed', 'sending') and v_delivered then
      if v_latest.attempts >= c_max_attempts then
        return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'gave up');
      end if;
      update report_runs
         set status = 'sending', attempts = attempts + 1, started_at = p_now, finished_at = null, error = null
       where shop_id = p_shop and business_date = p_date and version = v_latest.version;
      return jsonb_build_object('claimed', true, 'version', v_latest.version, 'attempts', v_latest.attempts + 1, 'reason', 'claimed');
    end if;
    if v_latest.business_date is null or v_latest.status not in ('sent', 'incomplete')
       or p_data_hash is null or v_latest.data_hash is not distinct from p_data_hash then
      return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'unchanged');
    end if;
    if v_latest.version >= c_max_version then
      return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'version cap');
    end if;
    insert into report_runs (shop_id, business_date, version, kind, status, data_hash, started_at)
    values (p_shop, p_date, v_latest.version + 1, 'updated', 'sending', null, p_now);
    return jsonb_build_object('claimed', true, 'version', v_latest.version + 1, 'attempts', 1, 'reason', 'claimed');
  end if;

  -- resend
  if v_fresh_sending then
    return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'in progress');
  end if;
  -- A failed or silent row is finished first, whatever its kind. The owner pressing Resend is explicit, so
  -- this one ignores the automatic-retry cap.
  if v_latest.business_date is not null and v_latest.status in ('failed', 'sending') then
    update report_runs
       set status = 'sending', attempts = attempts + 1, started_at = p_now, finished_at = null, error = null
     where shop_id = p_shop and business_date = p_date and version = v_latest.version;
    return jsonb_build_object('claimed', true, 'version', v_latest.version, 'attempts', v_latest.attempts + 1, 'reason', 'claimed');
  end if;
  if coalesce(v_latest.version, 0) >= c_max_version then
    return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'version cap');
  end if;
  insert into report_runs (shop_id, business_date, version, kind, status, started_at)
  values (p_shop, p_date, coalesce(v_latest.version, 0) + 1, 'resend', 'sending', p_now);
  return jsonb_build_object('claimed', true, 'version', coalesce(v_latest.version, 0) + 1, 'attempts', 1, 'reason', 'claimed');
end
$$;

create or replace function report_finish(
  p_shop uuid,
  p_date date,
  p_version integer,
  p_status text,
  p_error text,
  p_response jsonb,
  p_data_hash text,
  p_warnings text[]
) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_status is null or p_status not in ('sent', 'incomplete', 'failed') then
    raise exception 'rejected: bad status';
  end if;
  update report_runs
     set status = p_status,
         error = left(p_error, 500),
         provider_response = p_response,
         data_hash = p_data_hash,
         warnings = coalesce(p_warnings, '{}'),
         finished_at = now()
   where shop_id = p_shop and business_date = p_date and version = p_version and status = 'sending';
  if not found then
    raise exception 'rejected: not sending';
  end if;
end
$$;

create or replace function report_snapshot(p_shop uuid, p_date date, p_now timestamptz default now()) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_start timestamptz;
  v_end timestamptz;
  v_summary jsonb;
  v_zero jsonb := jsonb_build_object('salesSen', 0, 'refundsSen', 0);
begin
  if p_date is null then
    raise exception 'rejected: bad date';
  end if;
  v_start := p_date::timestamp at time zone 'Asia/Kuala_Lumpur';
  v_end := (p_date + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';

  v_summary := sales_summary_core(p_shop, p_date, p_date) -> 0;
  if v_summary is null then
    v_summary := jsonb_build_object(
      'date', to_char(p_date, 'YYYY-MM-DD'),
      'salesSen', 0, 'salesCount', 0, 'refundsSen', 0, 'refundsCount', 0, 'netSen', 0,
      'revenueSen', 0, 'costSen', 0, 'profitSen', 0, 'sstSen', 0, 'roundingSen', 0,
      'promotionDiscountSen', 0, 'voucherDiscountSen', 0, 'manualDiscountSen', 0,
      'byMethod', jsonb_build_object('cash', v_zero, 'duitnow', v_zero, 'tng', v_zero, 'card', v_zero)
    );
  end if;

  return jsonb_build_object(
    'date', to_char(p_date, 'YYYY-MM-DD'),
    'generatedAt', report_iso(p_now),
    'business', jsonb_build_object(
      'name', coalesce((select business_name from settings where id = 'settings' and shop_id = p_shop), ''),
      'sstEnabled', coalesce((select sst_enabled from settings where id = 'settings' and shop_id = p_shop), false)),
    'summary', v_summary,
    -- top_items_core names a line "Item Variant" (the back office); the report writes "Item - Variant"
    -- everywhere, like the stock lists.
    'topItems', coalesce((
      select jsonb_agg(t.e || jsonb_build_object('name', coalesce(n.name, t.e ->> 'name')) order by t.ord)
      from jsonb_array_elements(top_items_core(p_shop, p_date, p_date, 5)) with ordinality as t(e, ord)
      left join lateral (
        -- the names as printed on that day's sale lines, like top_items_core, only with the dash
        select max(l.item_name || ' - ' || l.variant_name) as name
        from sale_lines l join sales sl on sl.id = l.sale_id
        where l.variant_id = t.e ->> 'variantId' and sl.shop_id = p_shop and sl.business_date = p_date
      ) n on true
    ), '[]'::jsonb),
    'manualDiscounts', coalesce((
      select jsonb_agg(
        jsonb_build_object('receiptNo', s.receipt_no, 'sen', s.manual_discount_sen, 'reasons', to_jsonb(s.manual_discount_reasons))
        order by s.created_at, s.id)
      from sales s where s.shop_id = p_shop and s.business_date = p_date and s.manual_discount_sen > 0
    ), '[]'::jsonb),
    'preorders', jsonb_build_object(
      'takenCount', (select count(*) from preorders p where p.shop_id = p_shop and p.created_at >= v_start and p.created_at < v_end),
      'takenSen', coalesce((
        select sum(s.total_sen)::bigint from preorders p join sales s on s.id = p.sale_id
        where p.shop_id = p_shop and p.created_at >= v_start and p.created_at < v_end), 0),
      'collectedCount', (
        select count(distinct m.ref_id) from stock_movements m
        where m.shop_id = p_shop and m.type = 'preorder_collect' and m.ref_id is not null and m.created_at >= v_start and m.created_at < v_end),
      'cancelledCount', (
        select count(*) from preorders p
        where p.shop_id = p_shop and p.status = 'cancelled' and p.updated_at >= v_start and p.updated_at < v_end)
    ),
    -- Shifts as they stood at the end of the day: one that opened later is left out, and one that closed
    -- after the day ended still counts as open (no counted cash yet), so a past day never changes
    -- because of what happened afterwards.
    -- Which shifts: only those that overlap the day (opened before its end, and still open or closed
    -- after its start), so old shifts are never listed. Cash movements: each listed shift's own, in full
    -- up to the end of the day (no lower bound), so an overnight shift shows the cash in and out of the
    -- evening before as well; its expected and counted cash cover the whole shift too.
    'shifts', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', sh.id,
          'openedAt', report_iso(sh.opened_at),
          'closedAt', case when sh.closed_at is null or sh.closed_at >= v_end then null else to_jsonb(report_iso(sh.closed_at)) end,
          'openedBy', coalesce(st.name, sh.opened_by),
          'openingFloatSen', sh.opening_float_sen,
          'cashInSen', coalesce((select sum(c.sen) from cash_movements c
                                 where c.shift_id = sh.id and c.kind = 'cash_in' and c.created_at < v_end), 0)::bigint,
          'cashOutSen', coalesce((select sum(c.sen) from cash_movements c
                                  where c.shift_id = sh.id and c.kind = 'cash_out' and c.created_at < v_end), 0)::bigint,
          'expectedCashSen', case when sh.closed_at is null or sh.closed_at >= v_end then null else to_jsonb(sh.expected_cash_sen) end,
          'countedCashSen', case when sh.closed_at is null or sh.closed_at >= v_end then null else to_jsonb(sh.counted_cash_sen) end
        )
        order by sh.opened_at, sh.id)
      from shifts sh left join staff st on st.shop_id = p_shop and st.id = sh.opened_by
      where sh.shop_id = p_shop and sh.opened_at < v_end
        and (sh.closed_at is null or sh.closed_at >= v_start)
    ), '[]'::jsonb),
    'openShift', exists (
      select 1 from shifts where shop_id = p_shop and opened_at < v_end and (closed_at is null or closed_at >= v_end)
    ),
    'stock', jsonb_build_object(
      'wastage', coalesce((
        select jsonb_agg(
          jsonb_build_object('item', i.name || ' - ' || v.name, 'qty', abs(m.qty),
                             'costSen', abs(m.qty)::bigint * coalesce(m.unit_cost_sen, 0), 'reason', m.reason)
          order by m.created_at, m.id)
        from stock_movements m join variants v on v.id = m.variant_id join items i on i.id = v.item_id
        where m.shop_id = p_shop and m.type = 'disposal' and m.created_at >= v_start and m.created_at < v_end
      ), '[]'::jsonb),
      'markdowns', coalesce((
        select jsonb_agg(jsonb_build_object('item', i.name || ' - ' || v.name, 'qty', abs(m.qty)) order by m.created_at, m.id)
        from stock_movements m join variants v on v.id = m.variant_id join items i on i.id = v.item_id
        where m.shop_id = p_shop and m.type = 'markdown_out' and m.created_at >= v_start and m.created_at < v_end
      ), '[]'::jsonb),
      'stockIns', coalesce((
        select jsonb_agg(
          jsonb_build_object('item', i.name || ' - ' || v.name, 'type', m.type, 'qty', m.qty,
                             'costSen', m.qty::bigint * coalesce(m.unit_cost_sen, 0))
          order by m.created_at, m.id)
        from stock_movements m join variants v on v.id = m.variant_id join items i on i.id = v.item_id
        where m.shop_id = p_shop and m.type in ('supplier_in', 'baked_in') and m.created_at >= v_start and m.created_at < v_end
      ), '[]'::jsonb),
      'low', coalesce((
        select jsonb_agg(
          jsonb_build_object('item', l.item_name || ' - ' || l.name, 'available', l.available, 'threshold', l.low_stock_threshold)
          order by l.item_name, l.name, l.variant_id)
        from stock_levels l where l.shop_id = p_shop and l.active and l.low and l.on_hand >= 0
      ), '[]'::jsonb),
      'negative', coalesce((
        select jsonb_agg(
          jsonb_build_object('item', l.item_name || ' - ' || l.name, 'onHand', l.on_hand)
          order by l.item_name, l.name, l.variant_id)
        from stock_levels l where l.shop_id = p_shop and l.active and l.on_hand < 0
      ), '[]'::jsonb)
    ),
    'devices', coalesce((
      select jsonb_agg(
        jsonb_build_object('deviceId', d.device_id, 'reportedAt', report_iso(d.reported_at),
                           'pendingActions', d.pending_actions, 'problems', d.problems)
        order by d.device_id)
      from device_status d where d.shop_id = p_shop
    ), '[]'::jsonb),
    'detail', jsonb_build_object(
      'saleLines', coalesce((
        select jsonb_agg(x.j order by x.ts, x.kind, x.id, x.idx)
        from (
          select s.created_at as ts, 'sale'::text as kind, s.id as id, l.line_index as idx,
                 jsonb_build_object(
                   'kind', 'sale', 'id', s.id, 'receiptNo', s.receipt_no,
                   'date', to_char(s.business_date, 'YYYY-MM-DD'),
                   'time', to_char(s.created_at at time zone 'Asia/Kuala_Lumpur', 'HH24:MI:SS'),
                   'lineIndex', l.line_index, 'item', l.item_name, 'variant', l.variant_name,
                   'qty', l.qty, 'unitPriceSen', l.unit_price_sen, 'grossSen', l.gross_sen,
                   'discountSen', l.promotion_discount_sen + l.manual_discount_sen + l.cart_discount_sen,
                   'discountReason', l.manual_discount_reason,
                   'netSen', l.net_sen, 'sstSen', l.sst_sen, 'costSen', l.unit_cost_sen::bigint * l.qty,
                   'status', s.status) as j
          from sale_lines l join sales s on s.id = l.sale_id
          where s.shop_id = p_shop and s.business_date = p_date
          union all
          select r.created_at, 'refund', r.id, sl.line_index,
                 jsonb_build_object(
                   'kind', 'refund', 'id', r.id, 'receiptNo', s.receipt_no,
                   'date', to_char(r.created_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD'),
                   'time', to_char(r.created_at at time zone 'Asia/Kuala_Lumpur', 'HH24:MI:SS'),
                   'lineIndex', sl.line_index, 'item', sl.item_name, 'variant', sl.variant_name,
                   'qty', -rl.qty, 'unitPriceSen', sl.unit_price_sen, 'grossSen', 0,
                   'discountSen', 0, 'discountReason', null,
                   'netSen', -rl.net_sen, 'sstSen', -rl.sst_sen, 'costSen', -rl.cost_sen::bigint,
                   'status', case when r.is_void then 'void' else 'refund' end)
          from refund_lines rl
          join refunds r on r.id = rl.refund_id
          join sale_lines sl on sl.id = rl.sale_line_id
          join sales s on s.id = r.sale_id
          where r.shop_id = p_shop and r.created_at >= v_start and r.created_at < v_end
        ) x
      ), '[]'::jsonb),
      'payments', coalesce((
        select jsonb_agg(x.j order by x.ts, x.kind, x.id)
        from (
          select s.created_at as ts, 'sale'::text as kind, s.id as id,
                 jsonb_build_object(
                   'kind', 'sale', 'id', s.id, 'receiptNo', s.receipt_no,
                   'date', to_char(s.business_date, 'YYYY-MM-DD'),
                   'time', to_char(s.created_at at time zone 'Asia/Kuala_Lumpur', 'HH24:MI:SS'),
                   'method', s.payment_method, 'subtotalSen', s.subtotal_sen,
                   'discountSen', s.promotion_discount_sen + s.voucher_discount_sen + s.manual_discount_sen,
                   'sstSen', s.sst_sen, 'roundingSen', s.rounding_adjustment_sen, 'totalSen', s.total_sen,
                   'staff', coalesce(st.name, s.staff_id), 'reason', null, 'status', s.status) as j
          from sales s left join staff st on st.shop_id = p_shop and st.id = s.staff_id
          where s.shop_id = p_shop and s.business_date = p_date
          union all
          select r.created_at, 'refund', r.id,
                 jsonb_build_object(
                   'kind', 'refund', 'id', r.id, 'receiptNo', s.receipt_no,
                   'date', to_char(r.created_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD'),
                   'time', to_char(r.created_at at time zone 'Asia/Kuala_Lumpur', 'HH24:MI:SS'),
                   'method', r.method, 'subtotalSen', -r.total_before_rounding_sen, 'discountSen', 0,
                   'sstSen', -coalesce((select sum(rl.sst_sen) from refund_lines rl where rl.refund_id = r.id), 0)::bigint,
                   'roundingSen', -r.rounding_adjustment_sen, 'totalSen', -r.total_sen,
                   'staff', coalesce(st.name, r.staff_id), 'reason', r.reason,
                   'status', case when r.is_void then 'void' else 'refund' end)
          from refunds r join sales s on s.id = r.sale_id left join staff st on st.shop_id = p_shop and st.id = r.staff_id
          where r.shop_id = p_shop and r.created_at >= v_start and r.created_at < v_end
        ) x
      ), '[]'::jsonb),
      'stockMovements', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', m.id,
            'date', to_char(m.created_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD'),
            'time', to_char(m.created_at at time zone 'Asia/Kuala_Lumpur', 'HH24:MI:SS'),
            'item', i.name || ' - ' || v.name, 'type', m.type, 'qty', m.qty,
            'unitCostSen', m.unit_cost_sen,
            'costSen', case when m.unit_cost_sen is null then null else to_jsonb(m.qty::bigint * m.unit_cost_sen) end,
            'supplier', m.supplier_name, 'reason', m.reason,
            'staff', coalesce(st.name, m.staff_id), 'refId', m.ref_id)
          order by m.created_at, m.id)
        from stock_movements m
        join variants v on v.id = m.variant_id
        join items i on i.id = v.item_id
        left join staff st on st.shop_id = p_shop and st.id = m.staff_id
        where m.shop_id = p_shop and m.created_at >= v_start and m.created_at < v_end
      ), '[]'::jsonb)
    )
  );
end
$$;

create or replace function shifts_audit() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.opening_float_sen is distinct from old.opening_float_sen
     or (old.closed_at is not null and new.counted_cash_sen is distinct from old.counted_cash_sen) then
    insert into shift_edits (shop_id, shift_id, by_user, source, edited_by, reason,
                             old_float_sen, new_float_sen, old_counted_sen, new_counted_sen,
                             old_expected_sen, new_expected_sen)
    values (new.shop_id, new.id, auth.uid(), case when is_owner() then 'back_office' else 'device' end, new.edited_by,
            nullif(current_setting('bo.edit_reason', true), ''),
            old.opening_float_sen, new.opening_float_sen, old.counted_cash_sen, new.counted_cash_sen,
            old.expected_cash_sen, new.expected_cash_sen);
  end if;
  return new;
end
$$;

create or replace function bo_edit_shift(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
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

  select * into v_old from shifts where shop_id = v_shop and id = v_id for update;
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

create or replace function bo_delete_history(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_req text;
  v_date date;
  v_cutoff timestamptz;
  v_staff text;
  v_sales text[];
  v_shifts text[];
  v_n integer;
  v_counts jsonb := '{}'::jsonb;
  v_carried integer;
  v_m integer;
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  v_staff := p ->> 'staff_id';
  if jsonb_typeof(p -> 'staff_id') is distinct from 'string' or not is_active_owner_staff(v_staff) then
    raise exception 'rejected: approver not owner';
  end if;
  v_req := p ->> 'request_id';
  if jsonb_typeof(p -> 'request_id') is distinct from 'string' or btrim(v_req) = '' then
    raise exception 'rejected: bad payload';
  end if;
  if jsonb_typeof(p -> 'before_date') is distinct from 'string'
     or (p ->> 'before_date') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    raise exception 'rejected: bad date';
  end if;
  begin
    v_date := (p ->> 'before_date')::date;
  exception when others then
    raise exception 'rejected: bad date';
  end;
  if p ->> 'before_date' <> v_date::text then
    raise exception 'rejected: bad date';
  end if;
  if jsonb_typeof(p -> 'confirm') is distinct from 'string'
     or (p ->> 'confirm') <> 'DELETE HISTORY BEFORE ' || v_date::text then
    raise exception 'rejected: confirmation text';
  end if;
  -- At least one full day in the past (MYT): today's own sales can never be deleted.
  if v_date > (now() at time zone 'Asia/Kuala_Lumpur')::date - 1 then
    raise exception 'rejected: bad date';
  end if;

  -- One purge at a time; the replay check below then sees a finished one.
  perform pg_advisory_xact_lock(7420002, hashtext(v_shop::text));
  if exists (select 1 from history_purges where shop_id = v_shop and id = v_req) then
    return jsonb_build_object('status', 'duplicate');
  end if;
  if exists (select 1 from history_purges where id = v_req) then
    raise exception 'rejected: id reused';
  end if;

  -- Nothing left to sync: every tablet that is not revoked reported within 15 minutes (the owner
  -- opens the tablet and taps Sync now first) with nothing waiting and no problems. A tablet that never reported fails too.

  if exists (
    select 1
    from app_users a
    left join device_status s on s.shop_id = a.shop_id and s.device_id = a.device_id
    where a.shop_id = v_shop and a.role = 'device' and a.revoked_at is null
      and (s.device_id is null
           or s.reported_at < now() - interval '15 minutes'
           or s.pending_actions <> 0
           or s.problems <> 0)
  ) then
    raise exception 'rejected: device not synced';
  end if;

  v_cutoff := v_date::timestamp at time zone 'Asia/Kuala_Lumpur';

  -- Sales before the cutoff, except the payment sale of an open pre-order and any sale that has a
  -- refund on or after the cutoff (it stays whole, with its lines and earlier refunds).
  select coalesce(array_agg(s.id), '{}') into v_sales
  from sales s
  where s.shop_id = v_shop and s.created_at < v_cutoff
    and not exists (select 1 from preorders po where po.sale_id = s.id and po.status in ('open', 'ready'))
    and not exists (select 1 from refunds r where r.sale_id = s.id and r.created_at >= v_cutoff);

  insert into purged_sales (sale_id, purge_id) select unnest(v_sales), v_req on conflict do nothing;
  delete from refund_lines where refund_id in (select id from refunds where sale_id = any (v_sales));
  get diagnostics v_n = row_count;
  v_counts := v_counts || jsonb_build_object('refund_lines', v_n);
  delete from refunds where sale_id = any (v_sales);
  get diagnostics v_n = row_count;
  v_counts := v_counts || jsonb_build_object('refunds', v_n);
  delete from sale_lines where sale_id = any (v_sales);
  get diagnostics v_n = row_count;
  v_counts := v_counts || jsonb_build_object('sale_lines', v_n);
  delete from sales where id = any (v_sales);
  get diagnostics v_n = row_count;
  v_counts := v_counts || jsonb_build_object('sales', v_n);

  -- A finished pre-order goes with its deleted sale; its delete reaches the tablets through the
  -- change log (preorders is synced), where an unsent local edit still wins.
  delete from preorders where status in ('collected', 'cancelled') and sale_id = any (v_sales);
  get diagnostics v_n = row_count;
  -- An unpaid order that was cancelled has no sale; it goes under the same cutoff, by the day it
  -- was cancelled. An unpaid order that is still open is never deleted.
  delete from preorders where shop_id = v_shop and status = 'cancelled' and sale_id is null and updated_at < v_cutoff;
  get diagnostics v_m = row_count;
  v_counts := v_counts || jsonb_build_object('preorders', v_n + v_m);

  -- Closed shifts from before the cutoff that nothing remaining points at.
  select coalesce(array_agg(sh.id), '{}') into v_shifts
  from shifts sh
  where sh.shop_id = v_shop and sh.closed_at is not null and sh.closed_at < v_cutoff
    and not exists (select 1 from sales s where s.shift_id = sh.id)
    and not exists (select 1 from refunds r where r.shift_id = sh.id);
  delete from cash_movements where shift_id = any (v_shifts);
  get diagnostics v_n = row_count;
  v_counts := v_counts || jsonb_build_object('cash_movements', v_n);
  delete from shifts where id = any (v_shifts);
  get diagnostics v_n = row_count;
  v_counts := v_counts || jsonb_build_object('shifts', v_n);

  -- Stock on hand is kept: one adjustment per variant carries what the deleted movements added up
  -- to. It is dated at the cutoff, so it is not itself deleted, and (an adjustment) it reaches the
  -- tablets through the change log. Done before the movements go.
  insert into stock_movements (id, device_id, variant_id, type, qty, unit_cost_sen, created_at,
                               request_id, staff_id, reason)
  select 'purge:' || v_req || ':' || m.variant_id, 'BO', m.variant_id, 'adjustment', m.total::integer, null,
         v_cutoff, 'purge:' || v_req || ':' || m.variant_id, v_staff,
         'Balance carried forward after history deletion before ' || v_date::text
  from (select variant_id, sum(qty) as total from stock_movements
        where shop_id = v_shop and created_at < v_cutoff group by variant_id having sum(qty) <> 0) m;
  get diagnostics v_carried = row_count;
  delete from stock_movements where shop_id = v_shop and created_at < v_cutoff;
  get diagnostics v_n = row_count;
  v_counts := v_counts || jsonb_build_object('stock_movements', v_n, 'carried_forward', v_carried);

  insert into history_purges (id, before_date, counts) values (v_req, v_date, v_counts);
  return jsonb_build_object('status', 'ok', 'counts', v_counts);
end
$$;

create or replace function bo_search_sales(
  p_from date, p_to date, p_text text, p_refunded_only boolean, p_limit integer, p_offset integer,
  p_method text default null, p_status text default null
) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_start timestamptz;
  v_end timestamptz;
  v_limit integer := least(200, greatest(1, coalesce(p_limit, 50)));
  v_offset integer := greatest(0, coalesce(p_offset, 0));
  v_like text;
  v_rows jsonb;
  v_found integer;
begin
  perform require_owner();
  if p_from is not null and p_to is not null and p_to < p_from then
    raise exception 'rejected: bad range';
  end if;
  if p_from is not null then
    v_start := p_from::timestamp at time zone 'Asia/Kuala_Lumpur';
  end if;
  if p_to is not null then
    v_end := (p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';
  end if;
  if nullif(btrim(coalesce(p_text, '')), '') is not null then
    v_like := '%' || replace(replace(replace(btrim(p_text), '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;

  -- One row more than the page, to learn whether there is a next page.
  with found as (
    select s.*, row_number() over (order by s.created_at desc, s.id desc) as rn
    from (
      select x.* from sales x
      where x.shop_id = v_shop
        and (v_start is null or x.created_at >= v_start)
        and (v_end is null or x.created_at < v_end)
        and (p_method is null or x.payment_method = p_method)
        and (p_status is null or x.status = p_status)
        and (v_like is null
             or x.receipt_no ilike v_like
             or x.voucher_code ilike v_like
             or exists (select 1 from sale_lines l
                        where l.sale_id = x.id and (l.item_name ilike v_like or l.variant_name ilike v_like)))
        and (not coalesce(p_refunded_only, false) or exists (select 1 from refunds r where r.sale_id = x.id))
      order by x.created_at desc, x.id desc
      limit v_limit + 1 offset v_offset
    ) s
  )
  select coalesce(jsonb_agg(
           (to_jsonb(f) - 'rn')
           || jsonb_build_object('refunded_sen',
                (select coalesce(sum(r.total_sen), 0)::bigint from refunds r where r.sale_id = f.id))
           order by f.rn) filter (where f.rn <= v_limit), '[]'::jsonb),
         count(*)::integer
    into v_rows, v_found
  from found f;

  return jsonb_build_object('rows', v_rows, 'hasMore', v_found > v_limit);
end
$$;

create or replace function bo_count_sales_before(p_cutoff date) returns integer
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_cutoff timestamptz;
begin
  perform require_owner();
  if p_cutoff is null then
    raise exception 'rejected: bad date';
  end if;
  v_cutoff := p_cutoff::timestamp at time zone 'Asia/Kuala_Lumpur';
  return (
    select count(*)::integer from sales s
    where s.shop_id = v_shop and s.created_at < v_cutoff
      and not exists (select 1 from preorders po where po.sale_id = s.id and po.status in ('open', 'ready'))
      and not exists (select 1 from refunds r where r.sale_id = s.id and r.created_at >= v_cutoff)
  );
end
$$;

create or replace function bo_import_items(p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  r jsonb;
  v_line text;
  v_action text;
  v_cat text;
  v_item text;
  v_variant text;
  v_sku text;
  v_price integer;
  v_cost integer;
  v_thr integer;
  v_clear integer;
  v_dear integer;
  v_cat_id text;
  v_item_id text;
  v_base variants%rowtype;
  v_cl variants%rowtype;
  v_created integer := 0;
  v_updated integer := 0;
begin
  perform require_owner();
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'rejected: bad rows';
  end if;

  for r in select e from jsonb_array_elements(p_rows) e loop
    v_line := coalesce(r ->> 'line', '?');
    v_action := r ->> 'action';
    if v_action not in ('create', 'update') then
      raise exception 'rejected: line %: unknown action', v_line;
    end if;

    -- Amounts must be JSON numbers with no fraction, 0 or more.
    if jsonb_typeof(r -> 'price_sen') is distinct from 'number' or (r ->> 'price_sen')::numeric <> trunc((r ->> 'price_sen')::numeric)
       or (r ->> 'price_sen')::numeric < 0 or (r ->> 'price_sen')::numeric > 2000000000 then
      raise exception 'rejected: line %: price must be a whole number of sen, 0 or more', v_line;
    end if;
    v_price := (r ->> 'price_sen')::integer;
    v_cost := null;
    if jsonb_typeof(r -> 'cost_sen') is distinct from 'null' and r ? 'cost_sen' then
      if jsonb_typeof(r -> 'cost_sen') is distinct from 'number' or (r ->> 'cost_sen')::numeric <> trunc((r ->> 'cost_sen')::numeric)
         or (r ->> 'cost_sen')::numeric < 0 or (r ->> 'cost_sen')::numeric > 2000000000 then
        raise exception 'rejected: line %: cost must be a whole number of sen, 0 or more', v_line;
      end if;
      v_cost := (r ->> 'cost_sen')::integer;
    end if;
    v_thr := null;
    if jsonb_typeof(r -> 'low_stock_threshold') is distinct from 'null' and r ? 'low_stock_threshold' then
      if jsonb_typeof(r -> 'low_stock_threshold') is distinct from 'number'
         or (r ->> 'low_stock_threshold')::numeric <> trunc((r ->> 'low_stock_threshold')::numeric)
         or (r ->> 'low_stock_threshold')::numeric < 0 or (r ->> 'low_stock_threshold')::numeric > 2000000000 then
        raise exception 'rejected: line %: low-stock threshold must be a whole number, 0 or more', v_line;
      end if;
      v_thr := (r ->> 'low_stock_threshold')::integer;
    end if;
    v_clear := null;
    if jsonb_typeof(r -> 'clearance_sen') is distinct from 'null' and r ? 'clearance_sen' then
      if jsonb_typeof(r -> 'clearance_sen') is distinct from 'number'
         or (r ->> 'clearance_sen')::numeric <> trunc((r ->> 'clearance_sen')::numeric)
         or (r ->> 'clearance_sen')::numeric < 0 or (r ->> 'clearance_sen')::numeric > 2000000000 then
        raise exception 'rejected: line %: clearance price must be a whole number of sen, 0 or more', v_line;
      end if;
      v_clear := (r ->> 'clearance_sen')::integer;
      if v_clear > v_price then
        raise exception 'rejected: line %: clearance price cannot exceed the price', v_line;
      end if;
    end if;

    v_variant := btrim(coalesce(r ->> 'variant', ''));
    if v_variant = '' then
      raise exception 'rejected: line %: variant is required', v_line;
    end if;

    if v_action = 'update' then
      select * into v_base from variants where shop_id = v_shop and id = r ->> 'variant_id';
      if not found then
        raise exception 'rejected: line %: variant not found', v_line;
      end if;
      if v_base.is_clearance then
        raise exception 'rejected: line %: clearance versions are managed from their base variant', v_line;
      end if;
      v_dear := v_clear;
      if v_dear is null then
        select price_sen into v_dear from variants where clearance_of_variant_id = v_base.id and active;
      end if;
      if v_dear is not null and v_dear > v_price then
        raise exception 'rejected: line %: price cannot go below the clearance price', v_line;
      end if;
      -- The SKU, item and category of an existing variant are never changed by an import.
      update variants
         set name = v_variant, price_sen = v_price, cost_sen = coalesce(v_cost, cost_sen),
             low_stock_threshold = coalesce(v_thr, low_stock_threshold), updated_at = now()
       where id = v_base.id
       returning * into v_base;
      v_updated := v_updated + 1;
    else
      v_cat_id := null;
      v_item_id := null;
      v_cat := btrim(coalesce(r ->> 'category', ''));
      v_item := btrim(coalesce(r ->> 'item', ''));
      v_sku := btrim(coalesce(r ->> 'sku', ''));
      if v_cat = '' then raise exception 'rejected: line %: category is required', v_line; end if;
      if v_item = '' then raise exception 'rejected: line %: item is required', v_line; end if;
      if v_sku = '' then raise exception 'rejected: line %: SKU is required', v_line; end if;
      if exists (select 1 from variants where shop_id = v_shop and lower(sku) = lower(v_sku)) then
        raise exception 'rejected: line %: SKU already used', v_line;
      end if;

      -- An active category of that name wins; else an archived one is an error; else a new one.
      select id into v_cat_id from categories where shop_id = v_shop and lower(btrim(name)) = lower(v_cat) and active order by id limit 1;
      if v_cat_id is null then
        if exists (select 1 from categories where shop_id = v_shop and lower(btrim(name)) = lower(v_cat)) then
          raise exception 'rejected: line %: category "%" is archived', v_line, v_cat;
        end if;
        v_cat_id := gen_random_uuid()::text;
        insert into categories (id, name, sort_order, active)
          values (v_cat_id, v_cat, (select coalesce(max(sort_order), 0) + 1 from categories where shop_id = v_shop), true);
      end if;

      select id into v_item_id from items where shop_id = v_shop and category_id = v_cat_id and lower(btrim(name)) = lower(v_item) and active order by id limit 1;
      if v_item_id is null then
        if exists (select 1 from items where shop_id = v_shop and category_id = v_cat_id and lower(btrim(name)) = lower(v_item)) then
          raise exception 'rejected: line %: item "%" is archived', v_line, v_item;
        end if;
        v_item_id := gen_random_uuid()::text;
        insert into items (id, name, category_id, sort_order, active)
          values (v_item_id, v_item, v_cat_id, (select coalesce(max(sort_order), 0) + 1 from items where shop_id = v_shop and category_id = v_cat_id), true);
      end if;

      if exists (select 1 from variants where item_id = v_item_id and not is_clearance and lower(btrim(name)) = lower(v_variant)) then
        raise exception 'rejected: line %: that variant already exists', v_line;
      end if;

      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold, active)
        values (gen_random_uuid()::text, v_sku, v_item_id, v_cat_id, v_variant, v_price, coalesce(v_cost, 0), coalesce(v_thr, 0), true)
        returning * into v_base;
      v_created := v_created + 1;
    end if;

    -- The clearance version follows its base: name, SKU, cost.
    if v_clear is not null then
      if not v_base.active then
        raise exception 'rejected: line %: the base variant is archived, so it cannot have a clearance version', v_line;
      end if;
      select * into v_cl from variants where clearance_of_variant_id = v_base.id;
      if found then
        update variants
           set sku = v_base.sku || '-CL', name = v_base.name || ' (Clearance)', price_sen = v_clear,
               cost_sen = v_base.cost_sen, active = true, updated_at = now()
         where id = v_cl.id;
      else
        if exists (select 1 from variants where shop_id = v_shop and lower(sku) = lower(v_base.sku || '-CL')) then
          raise exception 'rejected: line %: SKU already used', v_line;
        end if;
        insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold,
                              is_clearance, clearance_of_variant_id, active)
          values (gen_random_uuid()::text, v_base.sku || '-CL', v_base.item_id, v_base.category_id,
                  v_base.name || ' (Clearance)', v_clear, v_base.cost_sen, 0, true, v_base.id, true);
      end if;
    elsif v_action = 'update' then
      -- A renamed or re-costed base moves its clearance along.
      update variants set name = v_base.name || ' (Clearance)', cost_sen = v_base.cost_sen, updated_at = now()
       where clearance_of_variant_id = v_base.id;
    end if;
  end loop;

  return jsonb_build_object('created', v_created, 'updated', v_updated);
end
$$;

create or replace function sync_push_catalog_item(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dup jsonb;
  i jsonb := p->'item';
  v jsonb := p->'variant';
  v_name text;
  v_sku text;
  v_sort integer;
  v_base text;
  v_suffix text;
  n integer;
begin
  perform require_device();
  v_dup := begin_action(p, 'catalog_item');
  if v_dup is not null then
    return v_dup;
  end if;

  if jsonb_typeof(i) <> 'object' or jsonb_typeof(v) <> 'object'
     or jsonb_typeof(i->'id') <> 'string' or btrim(i->>'id') = ''
     or jsonb_typeof(v->'id') <> 'string' or btrim(v->>'id') = ''
     or jsonb_typeof(i->'name') <> 'string' or jsonb_typeof(i->'category_id') <> 'string'
     or (v->>'item_id') is distinct from (i->>'id') then
    raise exception 'rejected: bad payload';
  end if;
  if jsonb_typeof(p->'approved_by') <> 'string' or not is_active_owner_staff(p->>'approved_by') then
    raise exception 'rejected: owner approval needed';
  end if;
  v_name := btrim(i->>'name');
  if char_length(v_name) < 1 or char_length(v_name) > 60 then
    raise exception 'rejected: bad name';
  end if;
  if not exists (select 1 from categories c where c.id = i->>'category_id' and c.shop_id = v_shop) then
    raise exception 'rejected: unknown category';
  end if;
  if not exists (select 1 from categories c where c.id = i->>'category_id' and c.active and c.shop_id = v_shop) then
    raise exception 'rejected: inactive category';
  end if;
  if not is_int(v->'price_sen') or (v->>'price_sen')::bigint < 1 or (v->>'price_sen')::bigint > 99999999 then
    raise exception 'rejected: bad price';
  end if;
  if i ? 'sort_order' and jsonb_typeof(i->'sort_order') <> 'null' then
    if not is_int(i->'sort_order') or (i->>'sort_order')::bigint < 0 or (i->>'sort_order')::bigint > 1000000 then
      raise exception 'rejected: bad payload';
    end if;
    v_sort := (i->>'sort_order')::integer;
  else
    v_sort := 0;
  end if;

  -- Insert-only: nothing of an existing item or variant is ever changed.
  if exists (select 1 from items where id = i->>'id' and shop_id = v_shop) or exists (select 1 from variants where id = v->>'id' and shop_id = v_shop) then
    return finish_action(p, 'catalog_item', jsonb_build_object('status', 'exists'));
  end if;

  v_base := btrim(coalesce(v->>'sku', ''));
  if v_base = '' then
    v_base := 'SKU';
  end if;
  v_suffix := substr(regexp_replace(v->>'id', '[^A-Za-z0-9]', '', 'g'), 1, 6);
  v_sku := null;
  for n in 1..20 loop
    v_sku := case
      when n = 1 then v_base
      when n = 2 then v_base || '-' || v_suffix
      else v_base || '-' || v_suffix || '-' || (n - 1)
    end;
    exit when not exists (select 1 from variants where shop_id = v_shop and lower(sku) = lower(v_sku));
    v_sku := null;
  end loop;
  if v_sku is null then
    raise exception 'rejected: no free sku';
  end if;

  insert into items (id, name, category_id, photo_url, sort_order, active)
    values (i->>'id', v_name, i->>'category_id', null, v_sort, true);
  insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold,
                        is_clearance, clearance_of_variant_id, active)
    values (v->>'id', v_sku, i->>'id', i->>'category_id', v_name, (v->>'price_sen')::integer, 0, 0,
            false, null, true);

  return finish_action(p, 'catalog_item', jsonb_build_object('status', 'ok'));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when foreign_key_violation then
    raise exception 'rejected: bad payload';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

create or replace function bo_save_item(p_item jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_id text := p_item ->> 'id';
  v_name text := btrim(coalesce(p_item ->> 'name', ''));
  v_cat text := coalesce(p_item ->> 'category_id', '');
  v_cur items;
  v_sort integer;
  v_active boolean := true;
  v_ing text;
  vr jsonb;
  a jsonb;
  v_vname text;
  v_vid text;
  v_sku text;
  v_ex variants;
  v_cl variants;
  v_price bigint;
  v_cprice bigint;
  v_names text[] := '{}';
  v_vids text[] := '{}';
  v_aids text[] := '{}';
  v_taken text[];
  v_base text;
  v_n int;
  v_i int := 0;
  v_rid text;
  v_item items;
begin
  perform require_owner();
  if jsonb_typeof(p_item) is distinct from 'object'
     or jsonb_typeof(p_item -> 'variants') is distinct from 'array'
     or coalesce(jsonb_typeof(p_item -> 'removed_variant_ids'), 'array') <> 'array'
     or coalesce(jsonb_typeof(p_item -> 'addons'), 'array') <> 'array' then
    raise exception 'rejected: bad item';
  end if;
  if coalesce(v_id, '') = '' then raise exception 'rejected: item id is required'; end if;
  if v_name = '' then raise exception 'rejected: Name is required'; end if;
  if v_cat = '' or not exists (select 1 from categories where id = v_cat and shop_id = v_shop) then
    raise exception 'rejected: Category is required';
  end if;
  if jsonb_array_length(p_item -> 'variants') = 0 then raise exception 'rejected: Add a price'; end if;
  -- Ids are global: one that belongs to another shop is never overwritten.
  if exists (select 1 from items where id = v_id and shop_id <> v_shop) then
    raise exception 'rejected: id reused';
  end if;

  -- Validate every variant and add-on before the first write (the transaction would undo it anyway).
  for vr in select value from jsonb_array_elements(p_item -> 'variants') loop
    if jsonb_typeof(vr) <> 'object' or coalesce(vr ->> 'id', '') = '' or btrim(coalesce(vr ->> 'name', '')) = '' then
      raise exception 'rejected: bad variant';
    end if;
    if lower(btrim(vr ->> 'name')) = any (v_names) then raise exception 'rejected: Two variants share a name'; end if;
    v_names := v_names || lower(btrim(vr ->> 'name'));
    if (vr ->> 'id') = any (v_vids) then raise exception 'rejected: duplicate variant id'; end if;
    v_vids := v_vids || (vr ->> 'id');
    if exists (select 1 from variants where id = vr ->> 'id' and shop_id <> v_shop) then
      raise exception 'rejected: id reused';
    end if;
    if not is_int(vr -> 'price_sen') or (vr ->> 'price_sen')::bigint < 0
       or not is_int(vr -> 'cost_sen') or (vr ->> 'cost_sen')::bigint < 0
       or not is_int(vr -> 'low_stock_threshold') or (vr ->> 'low_stock_threshold')::bigint < 0
       or (coalesce(jsonb_typeof(vr -> 'clearance_price_sen'), 'null') <> 'null'
           and (not is_int(vr -> 'clearance_price_sen') or (vr ->> 'clearance_price_sen')::bigint < 0)) then
      raise exception 'rejected: bad variant price';
    end if;
    if coalesce(jsonb_typeof(vr -> 'clearance_price_sen'), 'null') <> 'null'
       and (vr ->> 'clearance_price_sen')::bigint > (vr ->> 'price_sen')::bigint then
      raise exception 'rejected: Clearance price cannot exceed the base price';
    end if;
  end loop;
  for a in select value from jsonb_array_elements(p_item -> 'addons') loop
    if jsonb_typeof(a) <> 'object' or coalesce(a ->> 'id', '') = '' or btrim(coalesce(a ->> 'name', '')) = ''
       or char_length(btrim(a ->> 'name')) > 40 or not is_int(a -> 'price_sen') or (a ->> 'price_sen')::bigint < 0 then
      raise exception 'rejected: bad add-on';
    end if;
    if (a ->> 'id') = any (v_aids) then raise exception 'rejected: duplicate add-on id'; end if;
    v_aids := v_aids || (a ->> 'id');
    if exists (select 1 from item_addons where id = a ->> 'id' and item_id <> v_id) then
      raise exception 'rejected: add-on belongs to another item';
    end if;
  end loop;
  if (p_item ? 'ingredients') and char_length(btrim(coalesce(p_item ->> 'ingredients', ''))) > 500 then
    raise exception 'rejected: Ingredients: 500 characters at most';
  end if;

  -- The item
  select * into v_cur from items where shop_id = v_shop and id = v_id;
  if found then
    v_active := v_cur.active;
    v_sort := coalesce((p_item ->> 'sort_order')::integer, v_cur.sort_order);
  else
    v_sort := coalesce((p_item ->> 'sort_order')::integer,
                       (select coalesce(max(sort_order), 0) + 1 from items where shop_id = v_shop and category_id = v_cat));
  end if;
  v_ing := case when p_item ? 'ingredients'
                then nullif(btrim(coalesce(p_item ->> 'ingredients', '')), '')
                else v_cur.ingredients end;
  insert into items (id, name, category_id, sort_order, active, ingredients, sst_applicable, photo_url, updated_at)
  values (v_id, v_name, v_cat, v_sort, v_active, v_ing,
          coalesce((p_item ->> 'sst_applicable')::boolean, v_cur.sst_applicable, true),
          case when p_item ? 'photo_url' then nullif(p_item ->> 'photo_url', '') else v_cur.photo_url end,
          now())
  on conflict (id) do update set
    name = excluded.name, category_id = excluded.category_id, sort_order = excluded.sort_order,
    active = excluded.active, ingredients = excluded.ingredients, sst_applicable = excluded.sst_applicable,
    photo_url = excluded.photo_url, updated_at = excluded.updated_at
  where items.shop_id = excluded.shop_id;
  -- A hidden item keeps its variants as they are; hiding only switches the item off.

  -- Variants the form dropped are archived (and their clearance with them).
  for v_rid in select jsonb_array_elements_text(p_item -> 'removed_variant_ids') loop
    update variants set active = false, updated_at = now()
    where item_id = v_id and active and not is_clearance and id = v_rid;
    update variants set active = false, updated_at = now()
    where item_id = v_id and active and is_clearance and clearance_of_variant_id = v_rid;
  end loop;

  select coalesce(array_agg(upper(sku)), '{}') into v_taken from variants where shop_id = v_shop and id <> all (v_vids);
  for vr in select value from jsonb_array_elements(p_item -> 'variants') loop
    v_vid := vr ->> 'id';
    v_vname := btrim(vr ->> 'name');
    v_price := (vr ->> 'price_sen')::bigint;
    select * into v_ex from variants where shop_id = v_shop and id = v_vid;
    if found and v_ex.is_clearance then
      raise exception 'rejected: Clearance versions are managed from their base variant';
    end if;
    if found and v_ex.item_id <> v_id then
      raise exception 'rejected: variant belongs to another item';
    end if;

    v_sku := btrim(coalesce(vr ->> 'sku', ''));
    if v_sku = '' then
      v_base := coalesce(nullif(trim(both '-' from regexp_replace(upper(v_name || '-' || v_vname), '[^A-Z0-9]+', '-', 'g')), ''), 'SKU');
      v_sku := v_base;
      v_n := 2;
      while upper(v_sku) = any (v_taken) loop
        v_sku := v_base || '-' || v_n;
        v_n := v_n + 1;
      end loop;
    elsif upper(v_sku) = any (v_taken) then
      raise exception 'rejected: SKU already used';
    end if;
    v_taken := v_taken || upper(v_sku);

    insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold,
                          is_clearance, clearance_of_variant_id, active, updated_at)
    values (v_vid, v_sku, v_id, v_cat, v_vname, v_price, (vr ->> 'cost_sen')::int,
            (vr ->> 'low_stock_threshold')::int, false, null, true, now())
    on conflict (id) do update set
      sku = excluded.sku, name = excluded.name, price_sen = excluded.price_sen, cost_sen = excluded.cost_sen,
      low_stock_threshold = excluded.low_stock_threshold, active = true, updated_at = excluded.updated_at
    where variants.shop_id = excluded.shop_id;

    -- Clearance version: follows its base (name, SKU, cost), and has the price the form gives.
    select * into v_cl from variants where clearance_of_variant_id = v_vid;
    v_cprice := case when coalesce(jsonb_typeof(vr -> 'clearance_price_sen'), 'null') = 'null' then null
                     else (vr ->> 'clearance_price_sen')::bigint end;
    if v_cprice is null then
      if found and v_cl.active then
        update variants set active = false, updated_at = now() where id = v_cl.id;
      end if;
    elsif found then
      update variants set name = v_vname || ' (Clearance)', sku = v_sku || '-CL', price_sen = v_cprice,
             cost_sen = (vr ->> 'cost_sen')::int, active = true, updated_at = now()
      where id = v_cl.id;
    else
      insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen, low_stock_threshold,
                            is_clearance, clearance_of_variant_id, active, updated_at)
      values (gen_random_uuid()::text, v_sku || '-CL', v_id, v_cat, v_vname || ' (Clearance)', v_cprice,
              (vr ->> 'cost_sen')::int, 0, true, v_vid, true, now());
    end if;
  end loop;

  -- Add-ons: exactly the list given, in order.
  delete from item_addons where item_id = v_id and id <> all (v_aids);
  v_i := 0;
  for a in select value from jsonb_array_elements(p_item -> 'addons') loop
    insert into item_addons (id, item_id, name, price_sen, sort_order, active, updated_at)
    values (a ->> 'id', v_id, btrim(a ->> 'name'), (a ->> 'price_sen')::int, v_i, true, now())
    on conflict (id) do update set
      name = excluded.name, price_sen = excluded.price_sen, sort_order = excluded.sort_order,
      active = true, updated_at = excluded.updated_at
    where item_addons.shop_id = excluded.shop_id;
    v_i := v_i + 1;
  end loop;

  select * into v_item from items where id = v_id;
  return jsonb_build_object(
    'item', to_jsonb(v_item),
    'variants', coalesce((select jsonb_agg(to_jsonb(x) order by x.name, x.id) from variants x where x.item_id = v_id), '[]'::jsonb),
    'addons', coalesce((select jsonb_agg(to_jsonb(x) order by x.sort_order, x.id) from item_addons x where x.item_id = v_id), '[]'::jsonb));
end
$$;

create or replace function bo_save_campaign(p_campaign jsonb, p_conditions jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_id text;
  v_draft boolean;
  cond jsonb;
  n int := 0;
  ids text[] := '{}';
  v_cid text;
  v_found boolean;
  v_campaign campaigns;
  v_conditions jsonb;
begin
  perform require_owner();
  if jsonb_typeof(p_campaign) is distinct from 'object' or jsonb_typeof(p_conditions) is distinct from 'array' then
    raise exception 'rejected: bad campaign';
  end if;
  v_id := p_campaign ->> 'id';
  if coalesce(v_id, '') = '' then
    raise exception 'rejected: campaign id is required';
  end if;
  if exists (select 1 from campaigns where id = v_id and shop_id <> v_shop) then
    raise exception 'rejected: id reused';
  end if;
  v_draft := coalesce((p_campaign ->> 'is_draft')::boolean, false);
  if not v_draft and jsonb_array_length(p_conditions) = 0 then
    raise exception 'rejected: add at least one discount condition';
  end if;

  insert into campaigns (id, name, description, trigger_type, starts_at, ends_at, time_limitation_type, days_of_week,
                         start_time, end_time, target_audience_type, target_audience_config, location_scope,
                         location_ids, promotion_image, active, is_draft, updated_at)
  values (
    v_id,
    p_campaign ->> 'name',
    coalesce(p_campaign ->> 'description', ''),
    coalesce(p_campaign ->> 'trigger_type', 'making_order'),
    (p_campaign ->> 'starts_at')::timestamptz,
    (p_campaign ->> 'ends_at')::timestamptz,
    coalesce(p_campaign ->> 'time_limitation_type', 'all_time'),
    case when jsonb_typeof(p_campaign -> 'days_of_week') = 'array'
         then array(select jsonb_array_elements_text(p_campaign -> 'days_of_week')::int) end,
    p_campaign ->> 'start_time',
    p_campaign ->> 'end_time',
    coalesce(p_campaign ->> 'target_audience_type', 'all'),
    coalesce(p_campaign -> 'target_audience_config', '{}'::jsonb),
    coalesce(p_campaign ->> 'location_scope', 'all'),
    case when jsonb_typeof(p_campaign -> 'location_ids') = 'array'
         then array(select jsonb_array_elements_text(p_campaign -> 'location_ids')) else '{}' end,
    p_campaign ->> 'promotion_image',
    coalesce((p_campaign ->> 'active')::boolean, true),
    v_draft,
    now())
  on conflict (id) do update set
    name = excluded.name, description = excluded.description, trigger_type = excluded.trigger_type,
    starts_at = excluded.starts_at, ends_at = excluded.ends_at, time_limitation_type = excluded.time_limitation_type,
    days_of_week = excluded.days_of_week, start_time = excluded.start_time, end_time = excluded.end_time,
    target_audience_type = excluded.target_audience_type, target_audience_config = excluded.target_audience_config,
    location_scope = excluded.location_scope, location_ids = excluded.location_ids,
    promotion_image = excluded.promotion_image, active = excluded.active, is_draft = excluded.is_draft,
    updated_at = excluded.updated_at
  where campaigns.shop_id = excluded.shop_id;

  for cond in select value from jsonb_array_elements(p_conditions) loop
    if jsonb_typeof(cond) <> 'object' or coalesce(cond ->> 'id', '') = '' then
      raise exception 'rejected: bad condition';
    end if;
    if cond ->> 'id' = any (ids) then
      raise exception 'rejected: duplicate condition id';
    end if;
    ids := ids || (cond ->> 'id');

    select campaign_id into v_cid from promotions where id = cond ->> 'id';
    v_found := found;
    if v_found and v_cid <> v_id then
      raise exception 'rejected: condition belongs to another campaign';
    end if;

    insert into promotions (id, campaign_id, name, discount_type, display_order, rule, scope, optional_settings, updated_at)
    values (
      cond ->> 'id', v_id, coalesce(cond ->> 'name', ''), cond ->> 'discount_type', n,
      cond -> 'rule', cond -> 'scope', coalesce(cond -> 'optional_settings', '{}'::jsonb), now())
    on conflict (id) do update set
      name = excluded.name, discount_type = excluded.discount_type, display_order = excluded.display_order,
      rule = excluded.rule, scope = excluded.scope, optional_settings = excluded.optional_settings,
      updated_at = excluded.updated_at
    where promotions.shop_id = excluded.shop_id;
    n := n + 1;
  end loop;

  delete from promotions where campaign_id = v_id and id <> all (ids);

  select * into v_campaign from campaigns where shop_id = v_shop and id = v_id;
  select coalesce(jsonb_agg(to_jsonb(x) order by x.display_order, x.id), '[]'::jsonb) into v_conditions
  from promotions x where x.campaign_id = v_id;
  return jsonb_build_object('campaign', to_jsonb(v_campaign), 'conditions', v_conditions);
end
$$;

create or replace function bo_campaign_analytics(p_campaign_id text) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_ids text[];
  v_sales bigint;
  v_revenue bigint;
  v_item bigint;
  v_bill bigint;
  v_units bigint;
begin
  perform require_owner();
  select coalesce(array_agg(id), '{}') into v_ids from promotions where shop_id = v_shop and campaign_id = p_campaign_id;
  if cardinality(v_ids) = 0 then
    return jsonb_build_object('salesCount', 0, 'revenueSen', 0, 'discountSen', 0, 'unitsDiscounted', 0);
  end if;

  select count(*), coalesce(sum(total_sen), 0) into v_sales, v_revenue
  from sales where shop_id = v_shop and status = 'completed' and applied_promotion_ids && v_ids;

  select coalesce(sum(l.promotion_discount_sen), 0),
         coalesce(sum(l.qty) filter (where l.promotion_discount_sen > 0), 0)
  into v_item, v_units
  from sale_lines l join sales s on s.id = l.sale_id
  where s.shop_id = v_shop and s.status = 'completed' and l.promotion_id = any (v_ids);

  select coalesce(sum(s.promotion_discount_sen - coalesce(
           (select sum(l.promotion_discount_sen) from sale_lines l where l.sale_id = s.id), 0)), 0)
  into v_bill
  from sales s where s.shop_id = v_shop and s.status = 'completed' and s.cart_promotion_id = any (v_ids);

  return jsonb_build_object('salesCount', v_sales, 'revenueSen', v_revenue, 'discountSen', v_item + v_bill,
                            'unitsDiscounted', v_units);
end
$$;

create or replace function bo_dashboard(p_from date, p_to date, p_time_from text default '00:00', p_time_to text default '23:59')
returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_start timestamptz;
  v_end timestamptz;
  v_tf time;
  v_tt_ex time;
  v_result jsonb;
begin
  perform require_owner();
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'rejected: bad range';
  end if;
  if p_to - p_from > 366 then
    raise exception 'rejected: range too large';
  end if;
  if p_time_from is null or p_time_to is null
     or p_time_from !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' or p_time_to !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    raise exception 'rejected: bad time window';
  end if;
  v_tf := p_time_from::time;
  if p_time_to::time < v_tf then
    raise exception 'rejected: bad time window';
  end if;
  v_tt_ex := case when p_time_to::time >= '23:59'::time then null else p_time_to::time + interval '1 minute' end;
  v_start := p_from::timestamp at time zone 'Asia/Kuala_Lumpur';
  v_end := (p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';

  with
  s as (
    select x.id, x.business_date as d, extract(hour from x.created_at at time zone 'Asia/Kuala_Lumpur')::int as h,
           x.payment_method as m, x.status, x.total_sen, x.sst_sen,
           x.promotion_discount_sen + x.voucher_discount_sen + x.manual_discount_sen as disc,
           x.voucher_discount_sen as voucher, x.manual_discount_sen as manual,
           coalesce(l.qty, 0) as items
    from sales x
    left join lateral (select sum(qty)::bigint as qty from sale_lines where shop_id = v_shop and sale_id = x.id) l on true
    where x.shop_id = v_shop and x.business_date between p_from and p_to
      and (x.created_at at time zone 'Asia/Kuala_Lumpur')::time >= v_tf
      and (v_tt_ex is null or (x.created_at at time zone 'Asia/Kuala_Lumpur')::time < v_tt_ex)
  ),
  ev as (
    select case when status = 'completed' then 'sale' else 'void' end as kind, d, h, m,
           total_sen::bigint as total, sst_sen::bigint as sst, disc::bigint as disc, items
    from s
    union all
    select 'refund', (r.created_at at time zone 'Asia/Kuala_Lumpur')::date,
           extract(hour from r.created_at at time zone 'Asia/Kuala_Lumpur')::int, r.method,
           r.total_sen::bigint, 0, 0, 0
    from refunds r
    where r.shop_id = v_shop and not r.is_void
      and not exists (select 1 from sales vs where vs.id = r.sale_id and vs.status = 'voided')
      and r.created_at >= v_start and r.created_at < v_end
      and (r.created_at at time zone 'Asia/Kuala_Lumpur')::time >= v_tf
      and (v_tt_ex is null or (r.created_at at time zone 'Asia/Kuala_Lumpur')::time < v_tt_ex)
    union all
    select 'unpaid', (p.created_at at time zone 'Asia/Kuala_Lumpur')::date,
           extract(hour from p.created_at at time zone 'Asia/Kuala_Lumpur')::int, null,
           p.due_sen::bigint, 0, 0, 0
    from preorders p
    where p.shop_id = v_shop and p.sale_id is null and p.status in ('open', 'ready')
      and p.created_at >= v_start and p.created_at < v_end
      and (p.created_at at time zone 'Asia/Kuala_Lumpur')::time >= v_tf
      and (v_tt_ex is null or (p.created_at at time zone 'Asia/Kuala_Lumpur')::time < v_tt_ex)
  ),
  b as (
    select grouping(d) as gd, grouping(h) as gh, grouping(m) as gm, d, h, m,
      jsonb_build_object(
        'billCount', count(*) filter (where kind = 'sale'),
        'billNettSen', coalesce(sum(total) filter (where kind = 'sale'), 0),
        'itemCount', coalesce(sum(items) filter (where kind = 'sale'), 0),
        'discountSen', coalesce(sum(disc) filter (where kind = 'sale'), 0),
        'sstSen', coalesce(sum(sst) filter (where kind = 'sale'), 0),
        'voidCount', count(*) filter (where kind = 'void'),
        'refundsSen', coalesce(sum(total) filter (where kind = 'refund'), 0),
        'refundCount', count(*) filter (where kind = 'refund'),
        'unpaidCount', count(*) filter (where kind = 'unpaid'),
        'unpaidSen', coalesce(sum(total) filter (where kind = 'unpaid'), 0)
      ) as j
    from ev
    group by grouping sets ((d), (h), (m), ())
  ),
  lines as (
    select l.variant_id, l.item_name || ' ' || l.variant_name as name, l.qty::bigint as qty, l.net_sen::bigint as net,
           l.promotion_id, l.promotion_discount_sen::bigint as promo,
           coalesce(v.category_id, 'uncategorised') as category_id, coalesce(c.name, 'Uncategorised') as category
    from sale_lines l
    join s on s.id = l.sale_id and s.status = 'completed'
    left join variants v on v.id = l.variant_id and v.shop_id = v_shop
    left join categories c on c.id = v.category_id and c.shop_id = v_shop
  ),
  by_item as (
    select variant_id, max(name) as name, sum(qty) as qty, sum(net) as net
    from lines group by variant_id
    order by sum(qty) desc, sum(net) desc, variant_id limit 100
  ),
  by_cat as (
    select category_id, max(category) as category, sum(qty) as qty, sum(net) as net from lines group by category_id
  ),
  by_promo as (
    select l.promotion_id as k, coalesce(max(p.name), l.promotion_id) as name, sum(l.promo) as amount, count(*) as uses
    from lines l left join promotions p on p.id = l.promotion_id and p.shop_id = v_shop
    where l.promotion_id is not null and l.promo > 0
    group by l.promotion_id
  )
  select jsonb_build_object(
    'totals', coalesce((select j from b where gd = 1 and gh = 1 and gm = 1), '{}'::jsonb),
    'byDay', coalesce((select jsonb_agg(jsonb_build_object('date', to_char(d, 'YYYY-MM-DD')) || j order by d) from b where gd = 0), '[]'::jsonb),
    'byHour', coalesce((select jsonb_agg(jsonb_build_object('hour', h) || j order by h) from b where gh = 0), '[]'::jsonb),
    'byMethod', coalesce((select jsonb_agg(jsonb_build_object('method', m) || j order by m) from b where gm = 0 and m is not null), '[]'::jsonb),
    'byItem', coalesce((select jsonb_agg(jsonb_build_object('variantId', variant_id, 'name', name, 'qty', qty, 'netSen', net)
                                         order by qty desc, net desc, variant_id) from by_item), '[]'::jsonb),
    'byCategory', coalesce((select jsonb_agg(jsonb_build_object('id', category_id, 'name', category, 'qty', qty, 'netSen', net)
                                             order by net desc, category, category_id) from by_cat), '[]'::jsonb),
    'byDiscount', coalesce((
      select jsonb_agg(jsonb_build_object('key', k, 'name', name, 'discountSen', amount, 'count', uses) order by amount desc, k)
      from (
        select k, name, amount, uses from by_promo
        union all
        select 'voucher', 'Voucher', sum(voucher)::bigint, count(*) filter (where voucher > 0) from s
          where status = 'completed' having sum(voucher) > 0
        union all
        select 'manual', 'Manual discount', sum(manual)::bigint, count(*) filter (where manual > 0) from s
          where status = 'completed' having sum(manual) > 0
      ) u
    ), '[]'::jsonb)
  ) into v_result;
  return v_result;
end
$$;

create or replace function bo_sales_series(
  p_from date, p_to date, p_time_from text default '00:00', p_time_to text default '23:59',
  p_group text default 'day', p_item_id text default null, p_category_id text default null
)
returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_tf time;
  v_tt_ex time;
  v_start timestamptz;
  v_end timestamptz;
  v_result jsonb;
begin
  perform require_owner();
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'rejected: bad range';
  end if;
  if p_to - p_from > 366 then
    raise exception 'rejected: range too large';
  end if;
  if p_time_from is null or p_time_to is null
     or p_time_from !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' or p_time_to !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    raise exception 'rejected: bad time window';
  end if;
  v_tf := p_time_from::time;
  if p_time_to::time < v_tf then
    raise exception 'rejected: bad time window';
  end if;
  if p_group is null or p_group not in ('day', 'hour', 'dow') then
    raise exception 'rejected: bad grouping';
  end if;
  if p_item_id is not null and p_category_id is not null then
    raise exception 'rejected: choose an item or a category, not both';
  end if;
  v_tt_ex := case when p_time_to::time >= '23:59'::time then null else p_time_to::time + interval '1 minute' end;
  v_start := p_from::timestamp at time zone 'Asia/Kuala_Lumpur';
  v_end := (p_to + 1)::timestamp at time zone 'Asia/Kuala_Lumpur';

  with
  s as (
    select x.id, x.business_date as d, extract(hour from x.created_at at time zone 'Asia/Kuala_Lumpur')::int as h,
           extract(isodow from x.business_date)::int as w, x.total_sen::bigint as total
    from sales x
    where x.shop_id = v_shop and x.status = 'completed'
      and x.business_date between p_from and p_to
      and (x.created_at at time zone 'Asia/Kuala_Lumpur')::time >= v_tf
      and (v_tt_ex is null or (x.created_at at time zone 'Asia/Kuala_Lumpur')::time < v_tt_ex)
  ),
  r as (
    select s.d, s.h, s.w, s.id as sale_id, s.total as sen, coalesce(l.qty, 0)::bigint as qty
    from s
    left join lateral (select sum(qty)::bigint as qty from sale_lines where shop_id = v_shop and sale_id = s.id) l on true
    where p_item_id is null and p_category_id is null
    union all
    select s.d, s.h, s.w, s.id, l.net_sen::bigint, l.qty::bigint
    from s
    join sale_lines l on l.sale_id = s.id
    left join variants v on v.id = l.variant_id and v.shop_id = v_shop
    where (p_item_id is not null and l.variant_id = p_item_id)
       or (p_category_id is not null and coalesce(v.category_id, 'uncategorised') = p_category_id)
    union all
    -- Refunds come off on the MYT day and hour of the refund (as bo_dashboard does), with the same
    -- time-of-day window. They are not bills (sale_id null), and take their qty off. Void refunds are
    -- left out, and so are refunds of a sale voided later: the voided sale is already out.
    select (f.created_at at time zone 'Asia/Kuala_Lumpur')::date, extract(hour from f.created_at at time zone 'Asia/Kuala_Lumpur')::int,
           extract(isodow from f.created_at at time zone 'Asia/Kuala_Lumpur')::int, null::text,
           -f.total_sen::bigint, -coalesce(rl.qty, 0)::bigint
    from refunds f
    left join lateral (select sum(qty)::bigint as qty from refund_lines where shop_id = v_shop and refund_id = f.id) rl on true
    where f.shop_id = v_shop and p_item_id is null and p_category_id is null
      and not f.is_void
      and not exists (select 1 from sales vs where vs.id = f.sale_id and vs.status = 'voided')
      and f.created_at >= v_start and f.created_at < v_end
      and (f.created_at at time zone 'Asia/Kuala_Lumpur')::time >= v_tf
      and (v_tt_ex is null or (f.created_at at time zone 'Asia/Kuala_Lumpur')::time < v_tt_ex)
    union all
    select (f.created_at at time zone 'Asia/Kuala_Lumpur')::date, extract(hour from f.created_at at time zone 'Asia/Kuala_Lumpur')::int,
           extract(isodow from f.created_at at time zone 'Asia/Kuala_Lumpur')::int, null::text,
           -rl.net_sen::bigint, -rl.qty::bigint
    from refunds f
    join refund_lines rl on rl.refund_id = f.id
    join sale_lines l on l.id = rl.sale_line_id
    left join variants v on v.id = l.variant_id and v.shop_id = v_shop
    where f.shop_id = v_shop
      and ((p_item_id is not null and l.variant_id = p_item_id)
        or (p_category_id is not null and coalesce(v.category_id, 'uncategorised') = p_category_id))
      and not f.is_void
      and not exists (select 1 from sales vs where vs.id = f.sale_id and vs.status = 'voided')
      and f.created_at >= v_start and f.created_at < v_end
      and (f.created_at at time zone 'Asia/Kuala_Lumpur')::time >= v_tf
      and (v_tt_ex is null or (f.created_at at time zone 'Asia/Kuala_Lumpur')::time < v_tt_ex)
  ),
  g as (
    select case p_group when 'day' then to_char(d, 'YYYY-MM-DD') when 'hour' then h::text else w::text end as k,
           case p_group when 'day' then d - date '2000-01-01' when 'hour' then h else w end as ord,
           count(distinct sale_id) as bills, sum(sen)::bigint as sen, sum(qty)::bigint as qty
    from r
    group by 1, 2
  )
  select coalesce(jsonb_agg(jsonb_build_object('key', k, 'bills', bills, 'sen', sen, 'qty', qty) order by ord), '[]'::jsonb)
  into v_result from g;
  return v_result;
end
$$;

create or replace function sync_push_category_order(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dup jsonb;
  v_ids text[];
  v_bad boolean;
begin
  perform require_device();
  v_dup := begin_action(p, 'category_order');
  if v_dup is not null then
    return v_dup;
  end if;

  if jsonb_typeof(p->'order') is distinct from 'array'
     or jsonb_array_length(p->'order') < 1 or jsonb_array_length(p->'order') > 200 then
    raise exception 'rejected: bad payload';
  end if;
  select bool_or(jsonb_typeof(e->'id') is distinct from 'string' or btrim(e->>'id') = ''),
         array_agg(e->>'id' order by ord)
    into v_bad, v_ids
    from jsonb_array_elements(p->'order') with ordinality as t(e, ord);
  if v_bad or cardinality(v_ids) <> (select count(distinct x) from unnest(v_ids) as x) then
    raise exception 'rejected: bad payload';
  end if;

  update categories c
     set sort_order = n.pos - 1, updated_at = now()
    from unnest(v_ids) with ordinality as n(id, pos)
   where c.shop_id = v_shop and c.id = n.id and c.sort_order is distinct from (n.pos - 1);

  return finish_action(p, 'category_order', jsonb_build_object('status', 'ok'));
end
$$;

create or replace function sync_push_item_rename(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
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

  select * into v_item from items where shop_id = v_shop and id = p->>'item_id' for update;
  if not found then
    raise exception 'rejected: unknown item';
  end if;
  if exists (
    select 1 from items o
     where o.shop_id = v_shop and o.category_id = v_item.category_id and o.id <> v_item.id and o.active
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

-- ---------------------------------------------------------------------------
-- Grants for the functions whose signature changed (create or replace keeps the others' grants).
-- ---------------------------------------------------------------------------
revoke execute on function sales_summary_core(uuid, date, date), top_items_core(uuid, date, date, integer)
  from public, anon, authenticated, service_role;
revoke execute on function report_claim(uuid, date, text, text, boolean, timestamptz),
  report_finish(uuid, date, integer, text, text, jsonb, text, text[]),
  report_snapshot(uuid, date, timestamptz),
  report_device_claim(uuid, date, integer, timestamptz),
  report_device_release(uuid, date)
  from public, anon, authenticated;
grant execute on function report_claim(uuid, date, text, text, boolean, timestamptz),
  report_finish(uuid, date, integer, text, text, jsonb, text, text[]),
  report_snapshot(uuid, date, timestamptz),
  report_device_claim(uuid, date, integer, timestamptz),
  report_device_release(uuid, date)
  to service_role;

-- The shops the scheduled daily report runs for: every shop whose subscription still allows syncing.
-- Service role only (the edge function calls it with no user).
create function list_active_shops() returns setof uuid
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select s.id from shops s where app.shop_can_sync(s.id) order by s.created_at, s.id
$$;
revoke execute on function list_active_shops() from public, anon, authenticated;
grant execute on function list_active_shops() to service_role;

-- ---------------------------------------------------------------------------
-- Service-only functions: the daily report and the schedule. create or replace keeps old grants, and these are now
-- security definer over every shop, so say it outright: nobody but service_role may run them.
-- ---------------------------------------------------------------------------
do $$
declare
  f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p
            where p.pronamespace = 'public'::regnamespace
              and p.proname in ('report_claim', 'report_finish', 'report_snapshot', 'report_device_claim',
                                'report_device_release', 'report_alert_claim', 'report_alert_release',
                                'list_active_shops', 'schedule_daily_report')
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end
$$;
