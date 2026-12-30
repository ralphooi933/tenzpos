-- Members, points and stock-take fixes.

-- ---------------------------------------------------------------------------
-- Who took a counter top-up
-- ---------------------------------------------------------------------------
alter table credit_ledger add column staff_id text null;
update app.import_tables set cols = cols || '{staff_id}'::text[], mapped = mapped || '{staff_id}'::text[] where tbl = 'credit_ledger';
drop trigger zz_check_tenant_refs on credit_ledger;
create trigger zz_check_tenant_refs before insert or update on credit_ledger
  for each row execute function app.check_tenant_refs('refund_id:refunds', 'sale_id:sales', 'staff_id:staff');

create or replace function app.audit_member_ledger() returns trigger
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
  if tg_table_name = 'points_ledger' then
    if new.kind = 'adjust' then
      perform app.audit_write(new.shop_id, 'member.points_adjust', 'member', new.member_id, null,
        jsonb_build_object('points', new.points, 'note', new.note));
    end if;
  elsif new.kind in ('topup', 'adjust') then
    perform app.audit_write(new.shop_id, 'member.credit_' || new.kind, 'member', new.member_id, null,
      jsonb_build_object('amount_sen', new.amount_sen, 'method', new.method, 'note', new.note), new.staff_id);
  end if;
  return null;
end
$$;

-- The money was taken, so the top-up is always kept; a missing permission or cash record is flagged for the owner.
create or replace function public.sync_push_member_topup(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $function$
declare
  v_json_checked_1 boolean := app.check_json(p::jsonb);
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  t jsonb := p->'topup';
  v_hash text;
  v_prior text;
  v_staff text;
  v_detail jsonb;
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'member_topup');
  if v_dup is not null then
    return v_dup;
  end if;
  if jsonb_typeof(t) is distinct from 'object'
     or jsonb_typeof(t->'id') is distinct from 'string' or btrim(t->>'id') = '' or length(t->>'id') > 64
     or jsonb_typeof(t->'member_id') is distinct from 'string'
     or jsonb_typeof(t->'request_id') is distinct from 'string' or btrim(t->>'request_id') = '' or length(t->>'request_id') > 100
     or not is_int(t->'amount_sen') or (t->>'amount_sen')::bigint < 1 or (t->>'amount_sen')::bigint > 100000000
     or jsonb_typeof(t->'method') is distinct from 'string' or not app.known_payment_method(v_shop, t->>'method')
     or coalesce(jsonb_typeof(t->'note'), 'string') <> 'string' or length(coalesce(t->>'note', '')) > 200
     or coalesce(jsonb_typeof(t->'staff_id'), 'string') not in ('string', 'null') or length(coalesce(t->>'staff_id', '')) > 80
     or coalesce(jsonb_typeof(t->'created_at'), 'string') <> 'string' then
    raise exception 'rejected: bad payload';
  end if;
  if not exists (select 1 from members where shop_id = v_shop and id = t->>'member_id') then
    raise exception 'rejected: unknown member';
  end if;
  v_hash := app.request_hash(t->>'member_id', t->>'amount_sen', t->>'method', coalesce(t->>'note', ''));
  select payload_hash into v_prior from credit_ledger where shop_id = v_shop and request_id = t->>'request_id';
  if found then
    if v_prior is distinct from v_hash then
      raise exception 'rejected: request id reused';
    end if;
    return finish_action(p, 'member_topup', jsonb_build_object('status', 'ok'));
  end if;
  v_staff := case when app.staff_known(t->>'staff_id') then t->>'staff_id' end;
  insert into credit_ledger (id, shop_id, member_id, request_id, kind, amount_sen, method, note, device_id, payload_hash, created_at, staff_id)
  values (t->>'id', v_shop, t->>'member_id', t->>'request_id', 'topup', (t->>'amount_sen')::integer,
          t->>'method', coalesce(t->>'note', ''), v_dev, v_hash,
          coalesce((t->>'created_at')::timestamptz, now()), v_staff);
  v_detail := jsonb_build_object('member_id', t->>'member_id', 'method', t->>'method', 'amount_sen', (t->>'amount_sen')::bigint,
                                 'staff_id', t->>'staff_id');
  if v_staff is null or not app.staff_can(v_staff, 'sell') then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('topup_not_permitted', v_dev, t->>'id', v_detail);
  end if;
  -- The tablet sends the cash first, so it is here by now unless it was refused or never made.
  if t->>'method' = 'cash' and not exists (
       select 1 from cash_movements c where c.shop_id = v_shop and c.request_id = (t->>'request_id') || ':cash'
          and c.kind = 'cash_in' and c.sen = (t->>'amount_sen')::integer) then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('topup_no_cash', v_dev, t->>'id', v_detail);
  end if;
  if not app.valid_payment_method(v_shop, t->>'method') then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('topup_payment_type_inactive', v_dev, t->>'id',
            jsonb_build_object('member_id', t->>'member_id', 'method', t->>'method', 'amount_sen', (t->>'amount_sen')::bigint));
  end if;
  return finish_action(p, 'member_topup', jsonb_build_object('status', 'ok'));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$function$;

-- ---------------------------------------------------------------------------
-- Signing up the number of a switched-off member: the tablet is told, nobody is switched on
-- ---------------------------------------------------------------------------
create or replace function public.sync_push_member(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $function$
declare
  v_json_checked_1 boolean := app.check_json(p::jsonb);
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  m jsonb := p->'member';
  v_existing members;
  v_name text;
  v_joined date;
  v_created timestamptz;
  v_key text;
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'member');
  if v_dup is not null then
    return v_dup;
  end if;
  -- Create only, phone and name: nothing else a tablet sends is read, and a key we do not know is refused.
  if jsonb_typeof(m) is distinct from 'object'
     or exists (select 1 from jsonb_object_keys(m) k where k not in ('id', 'device_id', 'phone', 'name', 'created_at', 'joined_on'))
     or jsonb_typeof(m->'id') is distinct from 'string' or btrim(m->>'id') = '' or length(m->>'id') > 64
     or jsonb_typeof(m->'phone') is distinct from 'string' or (m->>'phone') !~ '^\+60[1-9][0-9]{7,9}$'
     or jsonb_typeof(m->'name') is distinct from 'string'
     or coalesce(jsonb_typeof(m->'created_at'), 'string') <> 'string'
     or coalesce(jsonb_typeof(m->'joined_on'), 'string') <> 'string' then
    raise exception 'rejected: bad payload';
  end if;
  v_name := btrim(m->>'name');
  if v_name = '' or length(v_name) > 120 then
    raise exception 'rejected: bad payload';
  end if;

  -- Read before the phone is looked up: a sign-up made to fail must not tell whether the number is a member.
  v_joined := coalesce((m->>'joined_on')::date, (now() at time zone 'Asia/Kuala_Lumpur')::date);
  v_created := coalesce((m->>'created_at')::timestamptz, now());

  if exists (select 1 from members where shop_id = v_shop and id = m->>'id') then
    raise exception 'rejected: members are edited in the back office';
  end if;
  -- A sign-up that finds a member is a phone lookup, under the same hourly limit. With the hour used up no sign-up is
  -- answered, found or not, or the difference would tell.
  v_key := 'member_lookup:' || v_shop::text || ':' || v_dev;
  if exists (select 1 from app.rate_counters c where c.key = v_key and c.n >= 60
              and c.window_start = to_timestamp(floor(extract(epoch from now()) / 3600) * 3600)) then
    raise exception 'rejected: too many phone lookups';
  end if;
  select * into v_existing from members where shop_id = v_shop and phone = m->>'phone';
  if found then
    if not app.rate_hit(v_key, 60, 3600) then
      raise exception 'rejected: too many phone lookups';
    end if;
    if (select c.n from app.rate_counters c where c.key = v_key) = 60 then
      insert into owner_flags (kind, device_id, record_id, detail) values ('member_lookup_limit', v_dev, v_dev, '{}');
    end if;
    -- The number is already a member (another tablet, or the back office, got there first): the tablet adopts that one,
    -- so its queued sales are still kept.
    if not v_existing.active then
      insert into owner_flags (kind, device_id, record_id, detail)
      values ('member_switched_off', v_dev, v_existing.id, jsonb_build_object('member_id', v_existing.id));
      return finish_action(p, 'member', jsonb_build_object('status', 'conflict', 'memberId', v_existing.id, 'inactive', true));
    end if;
    return finish_action(p, 'member', jsonb_build_object('status', 'conflict', 'memberId', v_existing.id));
  end if;

  insert into members (id, shop_id, phone, name, joined_on, device_id, created_at)
  values (m->>'id', v_shop, m->>'phone', v_name, v_joined, v_dev, v_created);
  return finish_action(p, 'member', jsonb_build_object('status', 'ok', 'memberId', m->>'id'));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$function$;

-- ---------------------------------------------------------------------------
-- Phone lookups: 60 an hour for each tablet, found or not (and a switched-off number says only that)
-- ---------------------------------------------------------------------------
create or replace function public.member_lookup(p_phone text) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $function$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_key text;
  m members;
begin
  v_dev := require_device();
  if p_phone is null or p_phone !~ '^\+60[1-9][0-9]{7,9}$' then
    raise exception 'rejected: bad phone';
  end if;
  v_key := 'member_lookup:' || v_shop::text || ':' || v_dev;
  if not app.rate_hit(v_key, 60, 3600) then
    raise exception 'rejected: too many phone lookups';
  end if;
  -- Told once, by the lookup that uses up the hour (a refused one rolls back, so it could not write this).
  if (select c.n from app.rate_counters c where c.key = v_key) = 60 then
    insert into owner_flags (kind, device_id, record_id, detail) values ('member_lookup_limit', v_dev, v_dev, '{}');
  end if;
  select * into m from members where shop_id = v_shop and phone = p_phone;
  if not found then
    return null;
  end if;
  if not m.active then
    return jsonb_build_object('inactive', true);
  end if;
  return jsonb_build_object('id', m.id, 'name', m.name, 'phone_mask', m.phone_mask, 'tier_id', m.tier_id,
                            'points_balance', m.points_balance, 'credit_balance_sen', m.credit_balance_sen, 'active', m.active);
end
$function$;

-- ---------------------------------------------------------------------------
-- Erasing a member also takes the name out of old top-up cash records, the audit log and the books
-- ---------------------------------------------------------------------------
-- Only bo_erase_member sets app.member_erase, and only the free text may change.
create or replace function app.audit_log_immutable() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  -- The purge function sets this flag for its own transaction; nothing else does.
  if tg_op = 'DELETE' and current_setting('app.audit_purge', true) = 'on' then
    return old;
  end if;
  if tg_op = 'UPDATE' and coalesce(current_setting('app.member_erase', true), '') = 'on'
     and current_user not in ('anon', 'authenticated', 'authenticator', 'service_role')
     and to_jsonb(new) - 'before' - 'after' = to_jsonb(old) - 'before' - 'after' then
    return new;
  end if;
  raise exception 'audit_log is append-only';
end
$$;

create or replace function app.books_immutable() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' and tg_table_name = 'journal_entries'
     and coalesce(current_setting('app.member_erase', true), '') = 'on'
     and current_user not in ('anon', 'authenticated', 'authenticator', 'service_role')
     and to_jsonb(new) - 'memo' = to_jsonb(old) - 'memo' then
    return new;
  end if;
  raise exception 'rejected: the books are never edited or deleted, only reversed' using errcode = 'restrict_violation';
end
$$;

create function app.erase_topup_names(p_shop uuid, p_member text, p_name text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_old text := 'Store credit top-up: ' || p_name;
  v_new constant text := 'Store credit top-up';
  v_ids text[];
begin
  -- By the top-up they belong to (the member may have been renamed since), and by the name itself.
  select coalesce(array_agg(c.id), '{}') into v_ids from cash_movements c
   where c.shop_id = p_shop and starts_with(c.reason, 'Store credit top-up: ')
     and (c.reason = v_old or exists (select 1 from credit_ledger l
           where l.shop_id = p_shop and l.member_id = p_member and l.request_id || ':cash' = c.request_id));
  update cash_movements set reason = v_new where shop_id = p_shop and id = any (v_ids);
  perform set_config('app.member_erase', 'on', true);
  update audit_log set after = jsonb_set(after, '{reason}', to_jsonb(v_new))
   where shop_id = p_shop and entity = 'cash_movement' and after ? 'reason'
     and (entity_id = any (v_ids) or after->>'reason' = v_old);
  update journal_entries set memo = regexp_replace(memo, 'Store credit top-up: .*$', v_new)
   where shop_id = p_shop and strpos(memo, 'Store credit top-up: ') > 0
     and (source_id = any (v_ids) or right(memo, length(v_old)) = v_old);
  perform set_config('app.member_erase', '', true);
end
$$;
revoke all on function app.erase_topup_names(uuid, text, text) from public, anon, authenticated, service_role;

-- Old owner alerts and stored answers to tablets may hold the order's name, phone and notes. (They are not part of the
-- append-only audit log.) p_hit: the object around this one is already known to be the member's.
create function app.scrub_person(j jsonb, p_orders text[], p_national text, p_hit boolean) returns jsonb
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_hit boolean;
  v_out jsonb;
begin
  if jsonb_typeof(j) = 'array' then
    select coalesce(jsonb_agg(app.scrub_person(e, p_orders, p_national, p_hit) order by i), '[]') into v_out
      from jsonb_array_elements(j) with ordinality x(e, i);
    return v_out;
  end if;
  if jsonb_typeof(j) is distinct from 'object' then
    return j;
  end if;
  v_hit := p_hit or coalesce(j ->> 'id' = any (p_orders), false)
    or coalesce(regexp_replace(regexp_replace(j ->> 'phone', '\D', '', 'g'), '^(60|0)', '') = p_national, false);
  select coalesce(jsonb_object_agg(k, case
           when v_hit and k = 'customer_name' then to_jsonb('Deleted member'::text)
           when v_hit and k in ('phone', 'notes') then to_jsonb(''::text)
           else app.scrub_person(v, p_orders, p_national, v_hit) end), '{}')
    into v_out from jsonb_each(j) x(k, v);
  return v_out;
end
$$;
revoke all on function app.scrub_person(jsonb, text[], text, boolean) from public, anon, authenticated, service_role;

create function app.erase_in_alerts(p_shop uuid, p_national text) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_orders text[];
begin
  -- (Before the orders themselves lose their phone.)
  select coalesce(array_agg(id), '{}') into v_orders from preorders
   where shop_id = p_shop and regexp_replace(regexp_replace(phone, '\D', '', 'g'), '^(60|0)', '') = p_national;
  update owner_flags f set detail = app.scrub_person(f.detail, v_orders, p_national, f.record_id = any (v_orders))
   where f.shop_id = p_shop and app.scrub_person(f.detail, v_orders, p_national, f.record_id = any (v_orders)) <> f.detail;
  update sync_actions a set result = app.scrub_person(a.result, v_orders, p_national, false)
   where a.shop_id = p_shop and app.scrub_person(a.result, v_orders, p_national, false) <> a.result;
end
$$;
revoke all on function app.erase_in_alerts(uuid, text) from public, anon, authenticated, service_role;

select app.patch_function_text('public.bo_erase_member(text)'::regprocedure,
  $find$  v_national := substr(m.phone, 4);$find$,
  $new$  perform app.erase_topup_names(v_shop, p_id, m.name);
  v_national := substr(m.phone, 4);
  perform app.erase_in_alerts(v_shop, v_national);$new$);

-- ---------------------------------------------------------------------------
-- Points taken back by a refund come off the points of that sale, not the oldest ones
-- ---------------------------------------------------------------------------
-- Which sale's points went with each expiry, so that a later refund of that sale does not take them again
-- (app.refund_lines_loyalty).
create table app.points_expired (
  id bigint generated always as identity primary key,
  shop_id uuid not null references public.shops (id) on delete cascade,
  sale_id text not null,
  points integer not null check (points > 0),
  created_at timestamptz not null default now()
);
create index points_expired_sale_idx on app.points_expired (shop_id, sale_id);
revoke all on app.points_expired from public, anon, authenticated, service_role;

create or replace function app.expire_points_members(p_shop uuid, p_members text[]) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $function$
declare
  r record;
  v_members integer := 0;
  v_points bigint := 0;
  v_day text := to_char(now() at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD');
  v_rows integer;
  v_part jsonb;
  v_left bigint;
  v_take bigint;
begin
  -- Nothing to expire, nothing locked.
  if not exists (select 1 from points_ledger l join members m on m.shop_id = l.shop_id and m.id = l.member_id
                  where l.shop_id = p_shop and l.points > 0 and l.expires_at <= now() and m.points_balance > 0
                    and (p_members is null or l.member_id = any (p_members))) then
    return jsonb_build_object('members', 0, 'points', 0);
  end if;
  perform app.change_lock(p_shop);
  for r in
    with back as (
      select member_id, sale_id, -sum(points) as pts from points_ledger
       where shop_id = p_shop and kind = 'reverse' and sale_id is not null and (p_members is null or member_id = any (p_members))
       group by member_id, sale_id),
    own as (
      -- netted: the part of an earn that a refund of its own sale already took back.
      select l.member_id, l.id, l.created_at, l.expires_at, l.points,
             case when l.kind = 'earn' then l.sale_id end as sale_id,
             least(l.points, coalesce(b.pts, 0)) as netted
      from points_ledger l
      left join back b on l.kind = 'earn' and b.member_id = l.member_id and b.sale_id = l.sale_id
      where l.shop_id = p_shop and l.points > 0 and (p_members is null or l.member_id = any (p_members))),
    lots as (
      select member_id, sale_id, points - netted as points, netted, expires_at,
             coalesce(sum(points - netted) over (partition by member_id order by created_at, id
                                                 rows between unbounded preceding and 1 preceding), 0) as before
      from own),
    taken as (
      select t.member_id, t.used - coalesce(n.netted, 0) as used
      from (select member_id, -sum(points) as used from points_ledger
             where shop_id = p_shop and points < 0 and (p_members is null or member_id = any (p_members)) group by member_id) t
      left join (select member_id, sum(netted) as netted from own group by member_id) n on n.member_id = t.member_id),
    expired as (
      select lo.member_id, sum(least(lo.points, greatest(0, lo.before + lo.points - coalesce(t.used, 0)))) as amt,
             jsonb_agg(jsonb_build_object('sale', lo.sale_id,
                         'amt', least(lo.points, greatest(0, lo.before + lo.points - coalesce(t.used, 0)))) order by lo.before) as parts
      from lots lo left join taken t on t.member_id = lo.member_id
      where lo.expires_at is not null and lo.expires_at <= now()
      group by lo.member_id)
    select e.member_id, least(e.amt, m.points_balance)::integer as amt, e.parts
    from expired e join members m on m.shop_id = p_shop and m.id = e.member_id
    where least(e.amt, m.points_balance) > 0
  loop
    insert into points_ledger (id, shop_id, member_id, request_id, kind, points, note, payload_hash)
    values (gen_random_uuid()::text, p_shop, r.member_id, 'expire:' || r.member_id || ':' || v_day, 'expire', -r.amt,
            'Points expired', app.request_hash(r.member_id, (-r.amt)::text))
    on conflict (shop_id, request_id) do nothing;
    get diagnostics v_rows = row_count;
    if v_rows > 0 then
      v_members := v_members + 1;
      v_points := v_points + r.amt;
      v_left := r.amt;
      for v_part in select e from jsonb_array_elements(r.parts) e loop
        v_take := least(v_left, (v_part ->> 'amt')::bigint);
        continue when v_take <= 0;
        if v_part ->> 'sale' is not null then
          insert into app.points_expired (shop_id, sale_id, points) values (p_shop, v_part ->> 'sale', v_take);
        end if;
        v_left := v_left - v_take;
      end loop;
    end if;
  end loop;
  return jsonb_build_object('members', v_members, 'points', v_points);
end
$function$;

-- ---------------------------------------------------------------------------
-- A movement dated before an item was counted, arriving after the count: tell the owner (once per sale)
-- ---------------------------------------------------------------------------
-- With no newer count this is one index probe that finds nothing.
create index stock_take_lines_counted_idx on stock_take_lines (shop_id, variant_id, counted_at);

create function app.stock_after_count() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v record;
  v_record text := coalesce(new.ref_id, new.id);
begin
  if current_user not in ('anon', 'authenticated', 'authenticator', 'service_role') then
    if app.import_shop() is not null then
      if tg_level = 'STATEMENT' or tg_when = 'AFTER' then return null; end if;
      if tg_op = 'DELETE' then return old; end if;
      return new;
    end if;
  end if;
  -- The balances that deleting old history carries forward are not stock that moved.
  if new.device_id = 'BO' and new.type = 'adjustment' and starts_with(coalesce(new.request_id, ''), 'purge:') then
    return null;
  end if;
  select t.take_no, l.description into v
    from stock_take_lines l
    join stock_takes t on t.shop_id = l.shop_id and t.id = l.stocktake_id
   where l.shop_id = new.shop_id and l.variant_id = new.variant_id and l.counted_at > new.created_at
     and t.outlet_id = new.outlet_id and t.status <> 'cancelled'
   order by l.counted_at desc limit 1;
  if not found then
    return null;
  end if;
  -- One alert for each item of a receipt.
  if not exists (select 1 from owner_flags where shop_id = new.shop_id and kind = 'stock_after_count' and record_id = v_record
                    and detail ->> 'item' = v.description) then
    insert into owner_flags (shop_id, kind, device_id, record_id, detail)
    values (new.shop_id, 'stock_after_count', new.device_id, v_record, jsonb_build_object(
      'take', 'ST-' || lpad(v.take_no::text, 4, '0'), 'item', v.description,
      'receipt_no', (select s.receipt_no from sales s where s.shop_id = new.shop_id and s.id = new.ref_id)));
  end if;
  return null;
end
$$;
revoke all on function app.stock_after_count() from public, anon, authenticated, service_role;
create trigger zz_stock_after_count after insert on stock_movements for each row execute function app.stock_after_count();
