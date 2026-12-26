-- Members and loyalty: privacy, request checks and expiry (changes to 20261209000100_members_loyalty.sql).
--
--  * A tablet sees only id, name, masked phone, a salted phone hash, tier and balances of a member (sync_pull, member_lookup);
--    sync_push_member is create-only (phone and name).
--  * Ledger requests carry a payload hash: a reused request id with a different payload is refused.
--  * A top-up's payment method is checked by app.valid_payment_method (20261209310000 redefines that one function).
--  * A refund's points reversal is taken in full: the balance may go negative ("points owed"); redemption needs a positive balance.
--  * Expiry is real first-in-first-out lot consumption, run daily by app.run_points_expiry() (schedule by hand, like the daily
--    report) with bo_expire_points kept as the idempotent manual repair.
--  * The loyalty figures of a sale cannot be changed after the insert; the sales summary counts store credit as a method.

alter table members drop constraint members_points_balance_check;
alter table members add column phone_mask text null, add column phone_hash text null;
alter table loyalty_settings
  add column phone_salt text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
alter table points_ledger add column payload_hash text null;
alter table credit_ledger add column payload_hash text null;

-- The payment methods a top-up may be paid by. Replaced once payment types are wired in (20261209310000).
create function app.valid_payment_method(p_shop uuid, p_method text) returns boolean
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select p_method in ('cash', 'duitnow', 'tng', 'card')
$$;

-- A fingerprint of what a request asked for.
create function app.request_hash(variadic p_parts text[]) returns text
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select md5(coalesce(to_jsonb(p_parts)::text, ''))
$$;

-- The shop's phone salt (a loyalty_settings row is made on first use; loyalty stays off until the owner turns it on).
create function app.phone_salt(p_shop uuid) returns text
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_salt text;
begin
  select phone_salt into v_salt from loyalty_settings where shop_id = p_shop;
  if v_salt is null then
    insert into loyalty_settings (id, shop_id) values ('loyalty', p_shop) on conflict (shop_id) do nothing;
    select phone_salt into v_salt from loyalty_settings where shop_id = p_shop;
  end if;
  return v_salt;
end
$$;

-- sha256(salt || ':' || phone) in hex: src/domain/members.ts phoneHash is the twin.
create function app.phone_hash(p_shop uuid, p_phone text) returns text
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  select encode(sha256(convert_to(app.phone_salt(p_shop) || ':' || p_phone, 'UTF8')), 'hex')
$$;

-- +60123456789 -> 012-***-6789 (src/domain/members.ts maskMyPhone).
create function app.phone_mask(p_phone text) returns text
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select '0' || substr(p_phone, 4, 2) || '-***-' || right(p_phone, 4)
$$;

create function app.members_derive_phone() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  new.phone_mask := app.phone_mask(new.phone);
  new.phone_hash := app.phone_hash(new.shop_id, new.phone);
  return new;
end
$$;
create trigger members_derive_phone before insert or update of phone on members for each row execute function app.members_derive_phone();
create unique index members_shop_phone_hash_idx on members (shop_id, phone_hash);


-- Members that exist already get their mask and hash.
update members set phone = phone;

-- The ledger rows move the cached balances. Credit can never go below 0. Points can only go below 0 through a refund's
-- reversal ('reverse': points the member already spent become points owed); every other row that would overdraw is refused.
create or replace function app.points_ledger_apply() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_bal integer;
begin
  update members set points_balance = points_balance + new.points
  where shop_id = new.shop_id and id = new.member_id
  returning points_balance into v_bal;
  if v_bal < 0 and new.points < 0 and new.kind <> 'reverse' then
    raise exception 'rejected: not enough points';
  end if;
  return null;
end
$$;

-- The loyalty columns of a sale are written once, by the sale's own insert (and the earn figure is the server's). No later
-- UPDATE, from any role, changes them.
create function app.sales_loyalty_frozen() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.member_id is distinct from old.member_id
     or new.points_discount_sen is distinct from old.points_discount_sen
     or new.points_redeemed is distinct from old.points_redeemed
     or new.points_earned is distinct from old.points_earned
     or new.credit_used_sen is distinct from old.credit_used_sen then
    raise exception 'rejected: loyalty figures cannot be changed';
  end if;
  return new;
end
$$;
create trigger ac_sales_loyalty_frozen before update on sales for each row execute function app.sales_loyalty_frozen();


create or replace function app.refund_lines_loyalty() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
  s sales;
  v_sale_net bigint;
  v_already bigint;
  v_rev bigint;
begin
  for r in
    select nr.shop_id, nr.refund_id, rf.sale_id, sum(nr.net_sen)::bigint as net
    from new_rows nr join refunds rf on rf.shop_id = nr.shop_id and rf.id = nr.refund_id
    group by nr.shop_id, nr.refund_id, rf.sale_id
  loop
    select * into s from sales where shop_id = r.shop_id and id = r.sale_id;
    if not found or s.member_id is null then
      continue;
    end if;
    select coalesce(sum(sl.net_sen), 0) into v_sale_net from sale_lines sl where sl.shop_id = s.shop_id and sl.sale_id = s.id;
    select coalesce(sum(rl.net_sen), 0) into v_already
    from refund_lines rl join sale_lines sl on sl.shop_id = rl.shop_id and sl.id = rl.sale_line_id
    where sl.shop_id = s.shop_id and sl.sale_id = s.id and rl.refund_id <> r.refund_id;
    -- Cumulative flooring: src/domain/loyalty.ts reversePoints.
    v_rev := 0;
    if s.points_earned > 0 and v_sale_net > 0 and r.net > 0 then
      v_rev := (s.points_earned::bigint * least(v_sale_net, v_already + r.net)) / v_sale_net
             - (s.points_earned::bigint * least(v_sale_net, v_already)) / v_sale_net;
    end if;
    -- The whole reversal is taken, even when the member has spent the points since: the balance goes negative
    -- ("points owed") and is paid off by what they earn next. Nothing is silently dropped.
    if v_rev > 0 then
      insert into points_ledger (id, shop_id, member_id, request_id, kind, points, sale_id, refund_id, note)
      values (gen_random_uuid()::text, s.shop_id, s.member_id, 'refund:' || r.refund_id || ':points', 'reverse', -v_rev,
              s.id, r.refund_id, 'Refund on ' || s.receipt_no);
    end if;
    update members set lifetime_spend_sen = greatest(0, lifetime_spend_sen - least(r.net, 2147483647)::integer)
    where shop_id = s.shop_id and id = s.member_id;
  end loop;
  return null;
end
$$;

-- What a tablet is sent of a member (patched in, so other migrations' changes to sync_pull stay).
select app.patch_function_text('public.sync_pull(bigint,integer)'::regprocedure,
$find$    execute format('select to_jsonb(t) - ''shop_id'' from public.%I t where t.id = $1 and t.shop_id = $2', r.table_name)$find$,
$repl$    execute format('select %s from public.%I t where t.id = $1 and t.shop_id = $2', case when r.table_name = 'members' then 'jsonb_build_object(''id'', t.id, ''name'', t.name, ''phone_mask'', t.phone_mask, ''phone_hash'', t.phone_hash, ''tier_id'', t.tier_id, ''points_balance'', t.points_balance, ''credit_balance_sen'', t.credit_balance_sen, ''active'', t.active)' else 'to_jsonb(t) - ''shop_id''' end, r.table_name)$repl$);

create or replace function sync_push_member(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  m jsonb := p->'member';
  v_existing members;
  v_name text;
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

  if exists (select 1 from members where shop_id = v_shop and id = m->>'id') then
    raise exception 'rejected: members are edited in the back office';
  end if;
  select * into v_existing from members where shop_id = v_shop and phone = m->>'phone';
  if found then
    -- The number is already a member (another tablet, or the back office, got there first): the tablet adopts that one.
    return finish_action(p, 'member', jsonb_build_object('status', 'conflict', 'memberId', v_existing.id));
  end if;

  insert into members (id, shop_id, phone, name, joined_on, device_id, created_at)
  values (m->>'id', v_shop, m->>'phone', v_name,
          coalesce((m->>'joined_on')::date, (now() at time zone 'Asia/Kuala_Lumpur')::date), v_dev,
          coalesce((m->>'created_at')::timestamptz, now()));
  return finish_action(p, 'member', jsonb_build_object('status', 'ok', 'memberId', m->>'id'));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

-- A tablet looks one member up by the full phone number (+60...), online. The answer is what sync_pull would send.
create or replace function member_lookup(p_phone text) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
begin
  perform require_device();
  if p_phone is null or p_phone !~ '^\+60[1-9][0-9]{7,9}$' then
    raise exception 'rejected: bad phone';
  end if;
  return (select jsonb_build_object('id', m.id, 'name', m.name, 'phone_mask', m.phone_mask, 'phone_hash', m.phone_hash,
                                    'tier_id', m.tier_id, 'points_balance', m.points_balance,
                                    'credit_balance_sen', m.credit_balance_sen, 'active', m.active)
          from members m where m.shop_id = v_shop and m.phone = p_phone and m.active);
end
$$;

create or replace function sync_push_member_topup(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  t jsonb := p->'topup';
  v_hash text;
  v_prior text;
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
     or jsonb_typeof(t->'method') is distinct from 'string' or not app.valid_payment_method(v_shop, t->>'method')
     or coalesce(jsonb_typeof(t->'note'), 'string') <> 'string' or length(coalesce(t->>'note', '')) > 200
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
  insert into credit_ledger (id, shop_id, member_id, request_id, kind, amount_sen, method, note, device_id, payload_hash, created_at)
  values (t->>'id', v_shop, t->>'member_id', t->>'request_id', 'topup', (t->>'amount_sen')::integer,
          t->>'method', coalesce(t->>'note', ''), v_dev, v_hash,
          coalesce((t->>'created_at')::timestamptz, now()));
  return finish_action(p, 'member_topup', jsonb_build_object('status', 'ok'));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

-- ---------------------------------------------------------------------------
-- Back-office RPCs (owner / manager of the active shop)
-- ---------------------------------------------------------------------------
create or replace function bo_member_points_adjust(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_req text;
  v_hash text;
  v_bal integer;
begin
  if not is_owner() then
    raise exception 'rejected: not owner';
  end if;
  if jsonb_typeof(p->'member_id') is distinct from 'string' or not is_int(p->'points') or (p->>'points')::bigint = 0
     or abs((p->>'points')::bigint) > 100000000 or coalesce(jsonb_typeof(p->'note'), 'string') <> 'string'
     or length(coalesce(p->>'note', '')) > 200
     or coalesce(jsonb_typeof(p->'request_id'), 'string') <> 'string' then
    raise exception 'rejected: bad payload';
  end if;
  if not exists (select 1 from members where shop_id = v_shop and id = p->>'member_id') then
    raise exception 'rejected: unknown member';
  end if;
  v_req := coalesce(nullif(btrim(p->>'request_id'), ''), gen_random_uuid()::text);
  v_hash := app.request_hash(p->>'member_id', p->>'points', coalesce(p->>'note', ''));
  insert into points_ledger (id, shop_id, member_id, request_id, kind, points, note, by_user, payload_hash)
  values (gen_random_uuid()::text, v_shop, p->>'member_id', v_req, 'adjust', (p->>'points')::integer, coalesce(p->>'note', ''), auth.uid(), v_hash)
  on conflict (shop_id, request_id) do nothing;
  if not found and not exists (select 1 from points_ledger where shop_id = v_shop and request_id = v_req and payload_hash = v_hash) then
    raise exception 'rejected: request id reused';
  end if;
  select points_balance into v_bal from members where shop_id = v_shop and id = p->>'member_id';
  return jsonb_build_object('balance', v_bal);
end
$$;

create or replace function bo_member_credit(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_req text;
  v_hash text;
  v_kind text := coalesce(p->>'kind', 'topup');
  v_method text := nullif(btrim(coalesce(p->>'method', '')), '');
  v_amt bigint;
  v_bal integer;
begin
  if not is_owner() then
    raise exception 'rejected: not owner';
  end if;
  if jsonb_typeof(p->'member_id') is distinct from 'string' or not is_int(p->'amount_sen')
     or v_kind not in ('topup', 'adjust') or coalesce(jsonb_typeof(p->'note'), 'string') <> 'string'
     or length(coalesce(p->>'note', '')) > 200
     or coalesce(jsonb_typeof(p->'method'), 'string') <> 'string'
     or coalesce(jsonb_typeof(p->'request_id'), 'string') <> 'string' then
    raise exception 'rejected: bad payload';
  end if;
  -- A top-up says how it was paid; an adjustment is not a payment.
  if (v_kind = 'topup' and (v_method is null or not app.valid_payment_method(v_shop, v_method)))
     or (v_kind = 'adjust' and v_method is not null) then
    raise exception 'rejected: bad payment method';
  end if;
  v_amt := (p->>'amount_sen')::bigint;
  if v_amt = 0 or abs(v_amt) > 100000000 or (v_kind = 'topup' and v_amt < 0) then
    raise exception 'rejected: bad payload';
  end if;
  if not exists (select 1 from members where shop_id = v_shop and id = p->>'member_id') then
    raise exception 'rejected: unknown member';
  end if;
  v_req := coalesce(nullif(btrim(p->>'request_id'), ''), gen_random_uuid()::text);
  v_hash := app.request_hash(p->>'member_id', p->>'amount_sen', v_kind, coalesce(v_method, ''), coalesce(p->>'note', ''));
  insert into credit_ledger (id, shop_id, member_id, request_id, kind, amount_sen, method, note, by_user, payload_hash)
  values (gen_random_uuid()::text, v_shop, p->>'member_id', v_req, v_kind, v_amt::integer, v_method, coalesce(p->>'note', ''), auth.uid(), v_hash)
  on conflict (shop_id, request_id) do nothing;
  if not found and not exists (select 1 from credit_ledger where shop_id = v_shop and request_id = v_req and payload_hash = v_hash) then
    raise exception 'rejected: request id reused';
  end if;
  select credit_balance_sen into v_bal from members where shop_id = v_shop and id = p->>'member_id';
  return jsonb_build_object('balance', v_bal);
end
$$;

-- Expires the points whose expiry date has passed, with real first-in-first-out lots: every earn, restore and positive
-- adjustment is a lot, oldest first; every negative row (redeem, expire, reverse, negative adjustment) uses up the oldest lots
-- first; what is left of a lot whose date has passed expires (never more than the balance). Safe to run again: it
-- finds nothing new, and a member's expiry row is keyed by the day.
create or replace function app.expire_points(p_shop uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
  v_members integer := 0;
  v_points bigint := 0;
  v_day text := to_char(now() at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD');
  v_rows integer;
begin
  for r in
    with lots as (
      select l.member_id, l.points, l.expires_at,
             coalesce(sum(l.points) over (partition by l.member_id order by l.created_at, l.id
                                          rows between unbounded preceding and 1 preceding), 0) as before
      from points_ledger l where l.shop_id = p_shop and l.points > 0),
    taken as (
      select member_id, -sum(points) as used from points_ledger where shop_id = p_shop and points < 0 group by member_id),
    expired as (
      select lo.member_id, sum(least(lo.points, greatest(0, lo.before + lo.points - coalesce(t.used, 0)))) as amt
      from lots lo left join taken t on t.member_id = lo.member_id
      where lo.expires_at is not null and lo.expires_at <= now()
      group by lo.member_id)
    select e.member_id, least(e.amt, m.points_balance)::integer as amt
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
    end if;
  end loop;
  return jsonb_build_object('members', v_members, 'points', v_points);
end
$$;

-- What the daily schedule runs, for every shop. Scheduling is a one-time step by hand (pg_cron is not in PGlite), like the daily report:
--   select cron.schedule('points-expiry', '10 16 * * *', 'select app.run_points_expiry()');   -- 00:10 Malaysia time
create or replace function app.run_points_expiry() returns integer
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s record;
  n integer := 0;
begin
  for s in select id from shops loop
    perform app.expire_points(s.id);
    n := n + 1;
  end loop;
  return n;
end
$$;

-- The owner's button: the same pass for this shop, kept as an idempotent repair.
create or replace function bo_expire_points() returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not is_owner() then
    raise exception 'rejected: not owner';
  end if;
  return app.expire_points(app.active_shop_id());
end
$$;

-- The dashboard card: how many members, how many joined since p_since, points and credit outstanding, points owed.
create or replace function bo_members_summary(p_since timestamptz) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
begin
  if not is_owner() then
    raise exception 'rejected: not owner';
  end if;
  return (select jsonb_build_object(
            'total', count(*),
            'newSince', count(*) filter (where created_at >= p_since),
            'pointsOutstanding', coalesce(sum(points_balance) filter (where points_balance > 0), 0),
            'pointsOwed', coalesce(-sum(points_balance) filter (where points_balance < 0), 0),
            'creditOutstandingSen', coalesce(sum(credit_balance_sen), 0))
          from members where shop_id = v_shop and active);
end
$$;


revoke all on function member_lookup(text) from public, anon, authenticated;
grant execute on function member_lookup(text) to authenticated;

-- The sales summary (dashboard series, reports) counts store credit as a payment method of its own.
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
            from (values ('cash'), ('duitnow'), ('tng'), ('card'), ('credit')) k(m)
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

-- Keep the permission gates on the functions above.
select app.apply_permission_gates();
