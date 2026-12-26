-- Members and loyalty.
--
-- Tables: member_tiers, loyalty_settings, members, points_ledger, credit_ledger (all per shop, RLS, shop stamp, write gate).
-- The ledgers are append-only and the only way a balance changes: members.points_balance and members.credit_balance_sen are
-- caches the ledger triggers keep in step (the API roles have no UPDATE privilege on them, and a check keeps them >= 0, so an
-- overdrawn redemption or credit spend is refused by the database itself).
--
-- Counter writes arrive through the sync pipeline:
--   sync_push_member         quick-add / edit of a member made on a tablet (a phone already on file answers 'conflict')
--   sync_push_member_topup   a store-credit top-up taken at the counter
--   sync_push_sale           the sale row carries member_id, points_redeemed, points_discount_sen,
--                            credit_used_sen; triggers on sales write the ledger rows. Ledger request ids are derived from
--                            the sale's request id, so a replayed sale never earns or spends twice.
--   sync_push_refund         also allows the refund method 'credit' when the sale had a member
-- Back office: bo_member_points_adjust, bo_member_credit, bo_expire_points, bo_members_summary.
-- The earn / redeem / reversal formulas are the SQL twins of src/domain/loyalty.ts.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table member_tiers (
  id text primary key,
  shop_id uuid not null references shops (id),
  name text not null check (btrim(name) <> ''),
  -- Lifetime spend (after discounts, before SST) at which a member reaches the tier.
  min_spend_sen integer not null default 0 check (min_spend_sen >= 0),
  -- 10000 = 1x points, 15000 = 1.5x.
  multiplier_bp integer not null default 10000 check (multiplier_bp between 1 and 100000),
  updated_at timestamptz not null default now(),
  unique (shop_id, id),
  unique (shop_id, name)
);

-- One row per shop (the tablet pulls it as row id 'loyalty'). No row = loyalty is off.
create table loyalty_settings (
  id text not null default 'loyalty' check (id = 'loyalty'),
  shop_id uuid primary key references shops (id),
  enabled boolean not null default false,
  earn_points_per_rm integer not null default 1 check (earn_points_per_rm >= 0 and earn_points_per_rm <= 10000),
  -- Points that are worth RM1 off.
  redeem_points_per_rm integer not null default 100 check (redeem_points_per_rm >= 1 and redeem_points_per_rm <= 1000000),
  min_redeem_points integer not null default 100 check (min_redeem_points >= 0),
  expiry_months integer null check (expiry_months is null or expiry_months between 1 and 120),
  updated_at timestamptz not null default now(),
  unique (shop_id, id)
);

create table members (
  id text primary key,
  shop_id uuid not null references shops (id),
  -- Malaysian number in one form: +60 and the national number without its leading zero (src/domain/members.ts).
  phone text not null check (phone ~ '^\+60[1-9][0-9]{7,9}$'),
  name text not null check (btrim(name) <> '' and length(name) <= 120),
  email text null check (email is null or (email ~ '^[^@[:space:]]+@[^@[:space:]]+$' and length(email) <= 200)),
  birthday date null,
  notes text not null default '' check (length(notes) <= 1000),
  tier_id text null,
  -- Caches of the ledgers (see the header): only the ledger triggers change them.
  points_balance integer not null default 0 check (points_balance >= 0),
  credit_balance_sen integer not null default 0 check (credit_balance_sen >= 0),
  lifetime_spend_sen integer not null default 0 check (lifetime_spend_sen >= 0),
  joined_on date not null default ((now() at time zone 'Asia/Kuala_Lumpur')::date),
  marketing_consent boolean not null default false,
  active boolean not null default true,
  -- The tablet that quick-added the member; null for the back office.
  device_id text null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (shop_id, id),
  unique (shop_id, phone),
  constraint members_tier_id_fkey foreign key (shop_id, tier_id) references member_tiers (shop_id, id) on delete set null (tier_id)
);
create index members_shop_name_idx on members (shop_id, lower(name));
create index members_shop_created_idx on members (shop_id, created_at);

create table points_ledger (
  id text primary key,
  shop_id uuid not null references shops (id),
  member_id text not null,
  -- The idempotency key. A sale's rows use "<sale request id>:earn" / ":redeem".
  request_id text not null,
  kind text not null check (kind in ('earn', 'redeem', 'adjust', 'expire', 'reverse', 'restore')),
  -- Signed: earn and restore are positive, redeem, expire and reverse negative, adjust either.
  points integer not null check (points <> 0),
  sale_id text null,
  refund_id text null,
  -- For an earn: when it expires (null = never).
  expires_at timestamptz null,
  note text not null default '' check (length(note) <= 200),
  device_id text null,
  by_user uuid null,
  created_at timestamptz not null default now(),
  unique (shop_id, id),
  unique (shop_id, request_id),
  constraint points_ledger_sign_check check (
    (kind in ('earn', 'restore') and points > 0) or (kind in ('redeem', 'expire', 'reverse') and points < 0) or kind = 'adjust'),
  constraint points_ledger_member_id_fkey foreign key (shop_id, member_id) references members (shop_id, id)
);
create index points_ledger_member_idx on points_ledger (shop_id, member_id, created_at desc);

create table credit_ledger (
  id text primary key,
  shop_id uuid not null references shops (id),
  member_id text not null,
  request_id text not null,
  kind text not null check (kind in ('topup', 'spend', 'refund', 'adjust')),
  -- Signed sen: topup and refund positive, spend negative, adjust either.
  amount_sen integer not null check (amount_sen <> 0),
  -- How a top-up was paid (cash, duitnow, ...); free text, at most 30 characters.
  method text null check (method is null or length(method) <= 30),
  sale_id text null,
  refund_id text null,
  note text not null default '' check (length(note) <= 200),
  device_id text null,
  by_user uuid null,
  created_at timestamptz not null default now(),
  unique (shop_id, id),
  unique (shop_id, request_id),
  constraint credit_ledger_sign_check check (
    (kind in ('topup', 'refund') and amount_sen > 0) or (kind = 'spend' and amount_sen < 0) or kind = 'adjust'),
  constraint credit_ledger_member_id_fkey foreign key (shop_id, member_id) references members (shop_id, id)
);
create index credit_ledger_member_idx on credit_ledger (shop_id, member_id, created_at desc);

-- Soft references (a sale or refund may be purged by "delete history"; the ledger keeps its rows).
create trigger zz_check_tenant_refs before insert or update on points_ledger
  for each row execute function app.check_tenant_refs('refund_id:refunds', 'sale_id:sales');
create trigger zz_check_tenant_refs before insert or update on credit_ledger
  for each row execute function app.check_tenant_refs('refund_id:refunds', 'sale_id:sales');

-- The sale's member and loyalty figures.
alter table sales
  add column member_id text null,
  add column points_discount_sen integer null,
  add column points_redeemed integer null,
  add column points_earned integer null,
  add column credit_used_sen integer null,
  add constraint sales_member_id_fkey foreign key (shop_id, member_id) references members (shop_id, id),
  add constraint sales_loyalty_check check (
    coalesce(points_discount_sen, 0) >= 0 and coalesce(points_redeemed, 0) >= 0
    and coalesce(points_earned, 0) >= 0 and coalesce(credit_used_sen, 0) >= 0);
create index sales_member_idx on sales (shop_id, member_id) where member_id is not null;

-- Store credit is a payment method (and a refund method) for a sale that has a member.
alter table sales drop constraint sales_payment_method_check;
alter table sales add constraint sales_payment_method_check check (payment_method in ('cash', 'duitnow', 'tng', 'card', 'credit'));
alter table refunds drop constraint refunds_method_check;
alter table refunds add constraint refunds_method_check check (method in ('cash', 'duitnow', 'tng', 'card', 'credit'));

-- ---------------------------------------------------------------------------
-- Standard per-shop plumbing: stamp, write gate, change log (what the tablet pulls), row-level security
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['member_tiers', 'loyalty_settings', 'members', 'points_ledger', 'credit_ledger'] loop
    execute format('create trigger aa_stamp_shop before insert or update on %I for each row execute function app.stamp_shop()', t);
    execute format('create trigger ab_assert_writable before insert or update or delete on public.%I
                      for each row execute function app.writable_trigger()', t);
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from public, anon, authenticated', t);
  end loop;
  -- The tablet pulls these three (the ledgers stay on the server).
  foreach t in array array['member_tiers', 'loyalty_settings', 'members'] loop
    execute format('create trigger %I after insert or update or delete on %I for each row execute function log_change()', t || '_log_change', t);
  end loop;
  -- The owner and managers manage tiers and settings directly; members through column grants (below); ledgers are read-only.
  foreach t in array array['member_tiers', 'loyalty_settings'] loop
    execute format('create policy shop_isolation on %I for all to authenticated
                    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))
                    with check (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))', t);
    execute format('grant select, insert, update, delete on %I to authenticated', t);
  end loop;
  create policy shop_isolation on members for all to authenticated
    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))
    with check (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]));
  create policy shop_isolation on points_ledger for select to authenticated
    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]));
  create policy shop_isolation on credit_ledger for select to authenticated
    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]));
  grant select on members, points_ledger, credit_ledger to authenticated;
end
$$;
-- Balances, lifetime spend and tier are never written by the API roles.
grant insert (id, shop_id, phone, name, email, birthday, notes, joined_on, marketing_consent, active, device_id, created_at, updated_at)
  on members to authenticated;
grant update (phone, name, email, birthday, notes, joined_on, marketing_consent, active, updated_at) on members to authenticated;

-- ---------------------------------------------------------------------------
-- Internal functions (nothing here is callable by the API roles)
-- ---------------------------------------------------------------------------
create function app.touch_updated_at() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  new.updated_at := now();
  return new;
end
$$;
create trigger members_touch before update on members for each row execute function app.touch_updated_at();
create trigger member_tiers_touch before update on member_tiers for each row execute function app.touch_updated_at();
create trigger loyalty_settings_touch before update on loyalty_settings for each row execute function app.touch_updated_at();

create function app.ledger_immutable() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  raise exception 'rejected: the ledger is append-only';
end
$$;
create trigger points_ledger_immutable before update or delete on points_ledger for each row execute function app.ledger_immutable();
create trigger credit_ledger_immutable before update or delete on credit_ledger for each row execute function app.ledger_immutable();

-- The tier for a lifetime spend: the one with the highest threshold the spend reaches.
create function app.loyalty_best_tier(p_shop uuid, p_spend bigint) returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select t.id from member_tiers t where t.shop_id = p_shop and t.min_spend_sen <= p_spend
  order by t.min_spend_sen desc, t.id limit 1
$$;

-- Tiers only go up: a member moves to the best tier their spend reaches, and keeps a higher one they hold.
create function app.loyalty_refresh_tiers(p_shop uuid, p_member text default null) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update members m set tier_id = b.id
  from (select mm.id as member_id, app.loyalty_best_tier(p_shop, mm.lifetime_spend_sen) as id
          from members mm where mm.shop_id = p_shop and (p_member is null or mm.id = p_member)) b
  where m.shop_id = p_shop and m.id = b.member_id and b.id is not null and b.id is distinct from m.tier_id
    and (m.tier_id is null
         or (select t.min_spend_sen from member_tiers t where t.shop_id = p_shop and t.id = b.id)
            > (select t.min_spend_sen from member_tiers t where t.shop_id = p_shop and t.id = m.tier_id));
end
$$;

create function app.members_set_tier() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.tier_id is null then
    new.tier_id := app.loyalty_best_tier(new.shop_id, new.lifetime_spend_sen);
  end if;
  return new;
end
$$;
create trigger members_set_tier before insert on members for each row execute function app.members_set_tier();

create function app.member_tiers_changed() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform app.loyalty_refresh_tiers(coalesce(new.shop_id, old.shop_id));
  return null;
end
$$;
create trigger member_tiers_changed after insert or update or delete on member_tiers for each row execute function app.member_tiers_changed();

-- The ledger rows move the cached balances; a balance that would go below 0 refuses the whole write.
create function app.points_ledger_apply() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update members set points_balance = points_balance + new.points
  where shop_id = new.shop_id and id = new.member_id;
  return null;
exception
  when check_violation then
    raise exception 'rejected: not enough points';
end
$$;
create trigger points_ledger_apply after insert on points_ledger for each row execute function app.points_ledger_apply();

create function app.credit_ledger_apply() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update members set credit_balance_sen = credit_balance_sen + new.amount_sen
  where shop_id = new.shop_id and id = new.member_id;
  return null;
exception
  when check_violation then
    raise exception 'rejected: not enough store credit';
end
$$;
create trigger credit_ledger_apply after insert on credit_ledger for each row execute function app.credit_ledger_apply();

-- ---------------------------------------------------------------------------
-- A sale with a member (BEFORE: defaults, member check, the server's own earn figure; AFTER: the ledger rows)
-- ---------------------------------------------------------------------------
create function app.loyalty_earn(p_shop uuid, p_member text, p_net bigint) returns bigint
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  ls loyalty_settings;
  v_mult bigint;
begin
  select * into ls from loyalty_settings where shop_id = p_shop;
  if not found or not ls.enabled or ls.earn_points_per_rm <= 0 or p_net <= 0 then
    return 0;
  end if;
  select coalesce(t.multiplier_bp, 10000) into v_mult
  from members m left join member_tiers t on t.shop_id = m.shop_id and t.id = m.tier_id
  where m.shop_id = p_shop and m.id = p_member;
  -- floor(net sen x points per RM x multiplier bp / (100 sen x 10000 bp)): src/domain/loyalty.ts earnPoints.
  return (p_net * ls.earn_points_per_rm * coalesce(v_mult, 10000)) / 1000000;
end
$$;

create function app.sales_loyalty_before() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  new.points_discount_sen := coalesce(new.points_discount_sen, 0);
  new.points_redeemed := coalesce(new.points_redeemed, 0);
  new.credit_used_sen := coalesce(new.credit_used_sen, 0);
  if new.member_id is null then
    -- Points and store credit need a member.
    if new.points_discount_sen <> 0 or new.points_redeemed <> 0 or new.credit_used_sen <> 0 or new.payment_method = 'credit' then
      raise exception 'rejected: a member is required';
    end if;
    new.points_earned := 0;
    return new;
  end if;
  if not exists (select 1 from members where shop_id = new.shop_id and id = new.member_id) then
    raise exception 'rejected: unknown member';
  end if;
  -- The server's figure is the one that counts (the tablet's own is only what its receipt showed).
  new.points_earned := app.loyalty_earn(new.shop_id, new.member_id, new.total_before_rounding_sen::bigint - new.sst_sen);
  return new;
end
$$;
create trigger ac_sales_loyalty_before before insert on sales for each row execute function app.sales_loyalty_before();

create function app.sales_loyalty_after() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  ls loyalty_settings;
  m members;
  v_exp timestamptz;
begin
  if new.member_id is null then
    return null;
  end if;
  select * into m from members where shop_id = new.shop_id and id = new.member_id for update;
  select * into ls from loyalty_settings where shop_id = new.shop_id;

  if new.points_redeemed > 0 then
    if not coalesce(ls.enabled, false) then
      raise exception 'rejected: loyalty is not switched on';
    end if;
    if new.points_redeemed < ls.min_redeem_points then
      raise exception 'rejected: below the minimum points to redeem';
    end if;
    -- floor(points x 100 / points per RM): src/domain/loyalty.ts pointsValueSen.
    if new.points_discount_sen <> (new.points_redeemed::bigint * 100) / ls.redeem_points_per_rm then
      raise exception 'rejected: bad points discount';
    end if;
    insert into points_ledger (id, shop_id, member_id, request_id, kind, points, sale_id, note, device_id)
    values (gen_random_uuid()::text, new.shop_id, new.member_id, new.request_id || ':redeem', 'redeem', -new.points_redeemed,
            new.id, 'Redeemed on ' || new.receipt_no, new.device_id);
  elsif new.points_discount_sen <> 0 then
    raise exception 'rejected: bad points discount';
  end if;

  if new.payment_method = 'credit' then
    if new.credit_used_sen <> new.total_sen then
      raise exception 'rejected: store credit must pay the whole sale';
    end if;
    if new.credit_used_sen > 0 then
      insert into credit_ledger (id, shop_id, member_id, request_id, kind, amount_sen, sale_id, note, device_id)
      values (gen_random_uuid()::text, new.shop_id, new.member_id, new.request_id || ':credit', 'spend', -new.credit_used_sen,
              new.id, 'Paid ' || new.receipt_no, new.device_id);
    end if;
  elsif new.credit_used_sen <> 0 then
    raise exception 'rejected: bad store credit amount';
  end if;

  if new.points_earned > 0 then
    v_exp := case when ls.expiry_months is null then null else new.created_at + make_interval(months => ls.expiry_months) end;
    insert into points_ledger (id, shop_id, member_id, request_id, kind, points, sale_id, expires_at, note, device_id)
    values (gen_random_uuid()::text, new.shop_id, new.member_id, new.request_id || ':earn', 'earn', new.points_earned,
            new.id, v_exp, 'Earned on ' || new.receipt_no, new.device_id);
  end if;

  -- Spend counts toward the tier (net of discounts, before SST); tiers only go up.
  update members set lifetime_spend_sen = lifetime_spend_sen + greatest(0, new.total_before_rounding_sen - new.sst_sen)
  where shop_id = new.shop_id and id = new.member_id;
  perform app.loyalty_refresh_tiers(new.shop_id, new.member_id);
  return null;
end
$$;
create trigger ac_sales_loyalty_after after insert on sales for each row execute function app.sales_loyalty_after();

-- A voided sale gives the redeemed points back.
create function app.sales_loyalty_void() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.member_id is not null and new.points_redeemed > 0 then
    insert into points_ledger (id, shop_id, member_id, request_id, kind, points, sale_id, note, device_id)
    values (gen_random_uuid()::text, new.shop_id, new.member_id, 'void:' || new.id, 'restore', new.points_redeemed, new.id,
            'Returned: ' || new.receipt_no || ' voided', new.device_id)
    on conflict (shop_id, request_id) do nothing;
  end if;
  return null;
end
$$;
create trigger ac_sales_loyalty_void after update of status on sales
  for each row when (new.status = 'voided' and old.status is distinct from 'voided') execute function app.sales_loyalty_void();

-- ---------------------------------------------------------------------------
-- Refunds: points earned on the refunded lines are taken back; a refund to store credit adds credit.
-- ---------------------------------------------------------------------------
create function app.refund_lines_loyalty() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  r record;
  s sales;
  v_sale_net bigint;
  v_already bigint;
  v_rev bigint;
  v_bal integer;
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
    -- Points already spent cannot be taken back: a refund is never refused for that.
    select points_balance into v_bal from members where shop_id = s.shop_id and id = s.member_id for update;
    v_rev := least(v_rev, coalesce(v_bal, 0));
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
create trigger ac_refund_lines_loyalty after insert on refund_lines
  referencing new table as new_rows for each statement execute function app.refund_lines_loyalty();

create function app.refunds_credit() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s sales;
begin
  if new.method <> 'credit' then
    return null;
  end if;
  select * into s from sales where shop_id = new.shop_id and id = new.sale_id;
  if not found or s.member_id is null then
    raise exception 'rejected: the sale has no member to refund to';
  end if;
  if new.total_sen > 0 then
    insert into credit_ledger (id, shop_id, member_id, request_id, kind, amount_sen, sale_id, refund_id, note, device_id)
    values (gen_random_uuid()::text, new.shop_id, s.member_id, 'refund:' || new.id || ':credit', 'refund', new.total_sen,
            s.id, new.id, 'Refund on ' || s.receipt_no, new.device_id);
  end if;
  return null;
end
$$;
create trigger ac_refunds_credit after insert on refunds for each row execute function app.refunds_credit();

-- ---------------------------------------------------------------------------
-- Sale and refund checks that know about members
-- ---------------------------------------------------------------------------
-- A sale's discounts now include the points redemption: promotion + voucher + manual + points = the lines' discounts.
create or replace function check_sale_totals(s jsonb, ls jsonb) returns void
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
declare
  l jsonb;
  k text;
  g_sum bigint := 0;
  n_sum bigint := 0;
  t_sum bigint := 0;
  lp_sum bigint := 0;
  lm_sum bigint := 0;
  ld_sum bigint := 0;
  qty bigint; gross bigint; lp bigint; lm bigint; lc bigint; net bigint; bp bigint; sst bigint;
  promo bigint; vch bigint; man bigint; pts bigint := 0; tbr bigint; adj bigint; total bigint; tend bigint; chg bigint;
begin
  for l in select value from jsonb_array_elements(coalesce(ls, '[]')) loop
    foreach k in array array['qty', 'unit_price_sen', 'gross_sen', 'promotion_discount_sen', 'manual_discount_sen',
                             'cart_discount_sen', 'net_sen', 'sst_rate_bp', 'sst_sen'] loop
      if not is_int(l->k) then
        raise exception 'rejected: bad totals';
      end if;
    end loop;
    qty := (l->>'qty')::bigint;
    gross := (l->>'gross_sen')::bigint;
    lp := (l->>'promotion_discount_sen')::bigint;
    lm := (l->>'manual_discount_sen')::bigint;
    lc := (l->>'cart_discount_sen')::bigint;
    net := (l->>'net_sen')::bigint;
    bp := (l->>'sst_rate_bp')::bigint;
    sst := (l->>'sst_sen')::bigint;
    if qty < 1 or (l->>'unit_price_sen')::bigint < 0 or gross <> qty * (l->>'unit_price_sen')::bigint
       or lp < 0 or lm < 0 or lc < 0 or net < 0 or net <> gross - lp - lm - lc
       or bp < 0 or bp > 10000 or sst <> (net * bp + 5000) / 10000 then
      raise exception 'rejected: bad totals';
    end if;
    g_sum := g_sum + gross;
    n_sum := n_sum + net;
    t_sum := t_sum + sst;
    lp_sum := lp_sum + lp;
    lm_sum := lm_sum + lm;
    ld_sum := ld_sum + lp + lm + lc;
  end loop;

  foreach k in array array['subtotal_sen', 'promotion_discount_sen', 'voucher_discount_sen', 'manual_discount_sen',
                           'sst_sen', 'total_before_rounding_sen', 'rounding_adjustment_sen', 'total_sen'] loop
    if not is_int(s->k) then
      raise exception 'rejected: bad totals';
    end if;
  end loop;
  promo := (s->>'promotion_discount_sen')::bigint;
  vch := (s->>'voucher_discount_sen')::bigint;
  man := (s->>'manual_discount_sen')::bigint;
  if coalesce(jsonb_typeof(s->'points_discount_sen'), 'null') <> 'null' then
    if not is_int(s->'points_discount_sen') then
      raise exception 'rejected: bad totals';
    end if;
    pts := (s->>'points_discount_sen')::bigint;
  end if;
  tbr := (s->>'total_before_rounding_sen')::bigint;
  adj := (s->>'rounding_adjustment_sen')::bigint;
  total := (s->>'total_sen')::bigint;
  if (s->>'subtotal_sen')::bigint <> g_sum
     or promo < 0 or vch < 0 or man < 0 or pts < 0 or promo < lp_sum or man < lm_sum
     or promo + vch + man + pts <> ld_sum or promo + vch + man + pts > g_sum
     or (s->>'sst_sen')::bigint <> t_sum
     or tbr <> n_sum + t_sum or total <> tbr + adj or total < 0 then
    raise exception 'rejected: bad totals';
  end if;

  foreach k in array array['tendered_sen', 'change_sen'] loop
    if coalesce(jsonb_typeof(s->k), 'null') <> 'null' and not is_int(s->k) then
      raise exception 'rejected: bad totals';
    end if;
  end loop;
  tend := (s->>'tendered_sen')::bigint;
  chg := (s->>'change_sen')::bigint;
  if s->>'payment_method' = 'cash' then
    if total % 5 <> 0 or abs(adj) > 2 or tend is null or tend < total or chg is distinct from tend - total then
      raise exception 'rejected: bad totals';
    end if;
  elsif adj <> 0 or (tend is null) <> (chg is null) or (tend is not null and (tend < total or chg <> tend - total)) then
    raise exception 'rejected: bad totals';
  end if;
end
$$;

-- Refunds may go to store credit when the sale had a member.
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
  if r->>'method' is distinct from v_sale.payment_method and r->>'method' is distinct from 'cash'
     and not (r->>'method' = 'credit' and v_sale.member_id is not null) then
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

-- The tablet also pulls members, tiers and the loyalty settings.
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
                            'staff', 'settings', 'preorders', 'stock_movements', 'history_purges',
                            'members', 'member_tiers', 'loyalty_settings') then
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

-- ---------------------------------------------------------------------------
-- Counter RPCs (sync actions)
-- ---------------------------------------------------------------------------
create function sync_push_member(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  m jsonb := p->'member';
  v_existing members;
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'member');
  if v_dup is not null then
    return v_dup;
  end if;
  if jsonb_typeof(m) is distinct from 'object'
     or jsonb_typeof(m->'id') is distinct from 'string' or btrim(m->>'id') = ''
     or jsonb_typeof(m->'phone') is distinct from 'string'
     or jsonb_typeof(m->'name') is distinct from 'string'
     or coalesce(jsonb_typeof(m->'email'), 'null') not in ('string', 'null')
     or coalesce(jsonb_typeof(m->'birthday'), 'null') not in ('string', 'null')
     or coalesce(jsonb_typeof(m->'marketing_consent'), 'boolean') <> 'boolean'
     or coalesce(jsonb_typeof(m->'notes'), 'string') <> 'string' then
    raise exception 'rejected: bad payload';
  end if;

  select * into v_existing from members where shop_id = v_shop and id = m->>'id' for update;
  if found then
    -- An edit: contact details only. Balances and tier are the server's.
    update members set
      name = btrim(m->>'name'), email = nullif(btrim(coalesce(m->>'email', '')), ''),
      birthday = (m->>'birthday')::date, notes = coalesce(m->>'notes', ''),
      marketing_consent = coalesce((m->>'marketing_consent')::boolean, false)
    where shop_id = v_shop and id = v_existing.id;
    return finish_action(p, 'member', jsonb_build_object('status', 'ok', 'memberId', v_existing.id));
  end if;

  select * into v_existing from members where shop_id = v_shop and phone = m->>'phone';
  if found then
    -- The number is already a member (another tablet, or the back office, got there first): the tablet adopts that one.
    return finish_action(p, 'member', jsonb_build_object('status', 'conflict', 'memberId', v_existing.id));
  end if;

  insert into members (id, shop_id, phone, name, email, birthday, notes, joined_on, marketing_consent, device_id, created_at)
  values (m->>'id', v_shop, m->>'phone', btrim(m->>'name'), nullif(btrim(coalesce(m->>'email', '')), ''),
          (m->>'birthday')::date, coalesce(m->>'notes', ''),
          coalesce((m->>'joined_on')::date, (now() at time zone 'Asia/Kuala_Lumpur')::date),
          coalesce((m->>'marketing_consent')::boolean, false), v_dev,
          coalesce((m->>'created_at')::timestamptz, now()));
  return finish_action(p, 'member', jsonb_build_object('status', 'ok', 'memberId', m->>'id'));
exception
  when unique_violation then
    raise exception 'rejected: id reused';
  when data_exception or integrity_constraint_violation then
    raise exception 'rejected: bad payload';
end
$$;

create function sync_push_member_topup(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_dev text;
  v_dup jsonb;
  t jsonb := p->'topup';
begin
  v_dev := require_device();
  v_dup := begin_action(p, 'member_topup');
  if v_dup is not null then
    return v_dup;
  end if;
  if jsonb_typeof(t) is distinct from 'object'
     or jsonb_typeof(t->'id') is distinct from 'string' or btrim(t->>'id') = ''
     or jsonb_typeof(t->'member_id') is distinct from 'string'
     or jsonb_typeof(t->'request_id') is distinct from 'string' or btrim(t->>'request_id') = ''
     or not is_int(t->'amount_sen') or (t->>'amount_sen')::bigint < 1 or (t->>'amount_sen')::bigint > 100000000
     or coalesce(jsonb_typeof(t->'method'), 'null') not in ('string', 'null')
     or coalesce(jsonb_typeof(t->'note'), 'string') <> 'string' then
    raise exception 'rejected: bad payload';
  end if;
  if not exists (select 1 from members where shop_id = v_shop and id = t->>'member_id') then
    raise exception 'rejected: unknown member';
  end if;
  insert into credit_ledger (id, shop_id, member_id, request_id, kind, amount_sen, method, note, device_id, created_at)
  values (t->>'id', v_shop, t->>'member_id', t->>'request_id', 'topup', (t->>'amount_sen')::integer,
          nullif(btrim(coalesce(t->>'method', '')), ''), coalesce(t->>'note', ''), v_dev,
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
create function bo_member_points_adjust(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_req text;
  v_bal integer;
begin
  if not is_owner() then
    raise exception 'rejected: not owner';
  end if;
  if jsonb_typeof(p->'member_id') is distinct from 'string' or not is_int(p->'points') or (p->>'points')::bigint = 0
     or abs((p->>'points')::bigint) > 100000000 or coalesce(jsonb_typeof(p->'note'), 'string') <> 'string'
     or length(coalesce(p->>'note', '')) > 200 then
    raise exception 'rejected: bad payload';
  end if;
  if not exists (select 1 from members where shop_id = v_shop and id = p->>'member_id') then
    raise exception 'rejected: unknown member';
  end if;
  v_req := coalesce(nullif(btrim(p->>'request_id'), ''), gen_random_uuid()::text);
  insert into points_ledger (id, shop_id, member_id, request_id, kind, points, note, by_user)
  values (gen_random_uuid()::text, v_shop, p->>'member_id', v_req, 'adjust', (p->>'points')::integer, coalesce(p->>'note', ''), auth.uid())
  on conflict (shop_id, request_id) do nothing;
  select points_balance into v_bal from members where shop_id = v_shop and id = p->>'member_id';
  return jsonb_build_object('balance', v_bal);
end
$$;

create function bo_member_credit(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_req text;
  v_kind text := coalesce(p->>'kind', 'topup');
  v_amt bigint;
  v_bal integer;
begin
  if not is_owner() then
    raise exception 'rejected: not owner';
  end if;
  if jsonb_typeof(p->'member_id') is distinct from 'string' or not is_int(p->'amount_sen')
     or v_kind not in ('topup', 'adjust') or coalesce(jsonb_typeof(p->'note'), 'string') <> 'string'
     or length(coalesce(p->>'note', '')) > 200 or length(coalesce(p->>'method', '')) > 30 then
    raise exception 'rejected: bad payload';
  end if;
  v_amt := (p->>'amount_sen')::bigint;
  if v_amt = 0 or abs(v_amt) > 100000000 or (v_kind = 'topup' and v_amt < 0) then
    raise exception 'rejected: bad payload';
  end if;
  if not exists (select 1 from members where shop_id = v_shop and id = p->>'member_id') then
    raise exception 'rejected: unknown member';
  end if;
  v_req := coalesce(nullif(btrim(p->>'request_id'), ''), gen_random_uuid()::text);
  insert into credit_ledger (id, shop_id, member_id, request_id, kind, amount_sen, method, note, by_user)
  values (gen_random_uuid()::text, v_shop, p->>'member_id', v_req, v_kind, v_amt::integer,
          nullif(btrim(coalesce(p->>'method', '')), ''), coalesce(p->>'note', ''), auth.uid())
  on conflict (shop_id, request_id) do nothing;
  select credit_balance_sen into v_bal from members where shop_id = v_shop and id = p->>'member_id';
  return jsonb_build_object('balance', v_bal);
end
$$;

-- Expires the points whose expiry date has passed (the oldest points are spent first: src/domain/loyalty.ts expirablePoints).
-- Safe to run again: a member's expiry row is keyed by the day.
create function bo_expire_points() returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  r record;
  v_members integer := 0;
  v_points bigint := 0;
  v_exp bigint;
begin
  if not is_owner() then
    raise exception 'rejected: not owner';
  end if;
  for r in
    select m.id, m.points_balance,
           coalesce(sum(l.points) filter (where l.kind = 'earn' and l.expires_at is not null and l.expires_at <= now()), 0) as expired_earned,
           coalesce(-sum(l.points) filter (where l.kind in ('redeem', 'expire', 'reverse')), 0) as taken
    from members m join points_ledger l on l.shop_id = m.shop_id and l.member_id = m.id
    where m.shop_id = v_shop
    group by m.id, m.points_balance
  loop
    v_exp := greatest(0, least(r.points_balance, r.expired_earned - r.taken));
    if v_exp > 0 then
      insert into points_ledger (id, shop_id, member_id, request_id, kind, points, note, by_user)
      values (gen_random_uuid()::text, v_shop, r.id, 'expire:' || r.id || ':' || to_char(now() at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD'),
              'expire', -v_exp::integer, 'Points expired', auth.uid())
      on conflict (shop_id, request_id) do nothing;
      if found then
        v_members := v_members + 1;
        v_points := v_points + v_exp;
      end if;
    end if;
  end loop;
  return jsonb_build_object('members', v_members, 'points', v_points);
end
$$;

-- The dashboard card: how many members, how many joined since p_since, points and credit outstanding.
create function bo_members_summary(p_since timestamptz) returns jsonb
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
            'pointsOutstanding', coalesce(sum(points_balance), 0),
            'creditOutstandingSen', coalesce(sum(credit_balance_sen), 0))
          from members where shop_id = v_shop and active);
end
$$;

revoke all on function sync_push_member(jsonb), sync_push_member_topup(jsonb), bo_member_points_adjust(jsonb), bo_member_credit(jsonb),
  bo_expire_points(), bo_members_summary(timestamptz) from public, anon, authenticated;
grant execute on function sync_push_member(jsonb), sync_push_member_topup(jsonb), bo_member_points_adjust(jsonb), bo_member_credit(jsonb),
  bo_expire_points(), bo_members_summary(timestamptz) to authenticated;
