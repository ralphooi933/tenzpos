-- Promotion campaign module. A campaign is the parent (schedule, audience, location, image, draft
-- and on/off); its discount conditions are the promotions rows. A condition has no schedule or
-- on/off of its own: it runs while its campaign does.
--
-- Existing data is migrated here (see the DO block): every standalone promotion gets its own
-- campaign (same name, dates, days, time window and on/off); a promotion that sat in a campaign
-- stays in it when it ran at least as widely as the campaign did, otherwise it moves to its own
-- campaign that keeps the overlap of the two schedules (and is off if either was off).
--
-- rule/scope stay the configuration columns; discount_type says which kind of condition a row is and
-- the CHECK below keeps the three in step. A buy-X-get-Y rule now says `getQty` (it was `freeQty`) and
-- has a `reward`. The campaigns and promotions tables are synced to tablets as before (change log).

-- ---------------------------------------------------------------------------
-- 1. campaigns
-- ---------------------------------------------------------------------------
alter table campaigns
  add column description text not null default '' check (char_length(description) <= 500),
  add column trigger_type text not null default 'making_order' check (trigger_type in ('making_order')),
  add column is_draft boolean not null default false,
  add column time_limitation_type text not null default 'all_time' check (time_limitation_type in ('all_time', 'custom')),
  add column target_audience_type text not null default 'all' check (target_audience_type in ('all', 'member_segment', 'custom')),
  add column target_audience_config jsonb not null default '{}'::jsonb
    check (jsonb_typeof(target_audience_config) = 'object'),
  add column location_scope text not null default 'all' check (location_scope in ('all', 'selected')),
  add column location_ids text[] not null default '{}',
  add column promotion_image text null check (promotion_image is null or btrim(promotion_image) <> ''),
  add column created_at timestamptz not null default now();

-- A campaign may never end (ends_at null); an end date is not before the start.
alter table campaigns alter column ends_at drop not null;
alter table campaigns drop constraint campaigns_window_check;
alter table campaigns add constraint campaigns_window_check check (ends_at is null or ends_at >= starts_at);

update campaigns
  set time_limitation_type = case when days_of_week is not null or start_time is not null then 'custom' else 'all_time' end,
      created_at = updated_at;

alter table campaigns
  add constraint campaigns_time_limitation check (
    (time_limitation_type = 'all_time' and days_of_week is null and start_time is null and end_time is null)
    or (time_limitation_type = 'custom' and (days_of_week is not null or start_time is not null))
  ),
  add constraint campaigns_location_check check (location_scope = 'all' or cardinality(location_ids) > 0);

-- ---------------------------------------------------------------------------
-- 2. promotions become discount conditions
-- ---------------------------------------------------------------------------
alter table promotions
  add column discount_type text null,
  add column display_order integer not null default 0 check (display_order >= 0),
  add column optional_settings jsonb not null default '{}'::jsonb;

do $$
declare
  p promotions;
  c campaigns;
  v_camp text;
  v_type text;
  v_rule jsonb;
  v_start timestamptz;
  v_end timestamptz;
  v_days int[];
  v_st text;
  v_et text;
  v_empty boolean;
  v_stays boolean;
begin
  for p in select * from promotions order by id loop
    v_camp := p.campaign_id;

    if v_camp is null then
      v_camp := 'cmp-' || p.id;
      insert into campaigns (id, name, starts_at, ends_at, days_of_week, start_time, end_time, active,
                             time_limitation_type, updated_at, created_at)
      values (v_camp, p.name, p.starts_at, p.ends_at, p.days_of_week, p.start_time, p.end_time, p.active,
              case when p.days_of_week is not null or p.start_time is not null then 'custom' else 'all_time' end,
              p.updated_at, p.updated_at);
    else
      select * into c from campaigns where id = v_camp;
      -- Stays when the promotion ran at least as widely as its campaign (so the campaign's own schedule
      -- is what applied) and was on.
      v_stays := p.active
        and p.starts_at <= c.starts_at and p.ends_at >= c.ends_at
        and (p.days_of_week is null or (c.days_of_week is not null and c.days_of_week <@ p.days_of_week))
        and (p.start_time is null or (c.start_time is not null and p.start_time <= c.start_time and p.end_time >= c.end_time));
      if not v_stays then
        v_start := greatest(p.starts_at, c.starts_at);
        v_end := least(p.ends_at, c.ends_at);
        v_days := case
          when p.days_of_week is null then c.days_of_week
          when c.days_of_week is null then p.days_of_week
          else coalesce((select array_agg(d order by d) from unnest(p.days_of_week) d where d = any (c.days_of_week)), '{}')
        end;
        v_st := case
          when p.start_time is null then c.start_time
          when c.start_time is null then p.start_time
          else greatest(p.start_time, c.start_time)
        end;
        v_et := case
          when p.end_time is null then c.end_time
          when c.end_time is null then p.end_time
          else least(p.end_time, c.end_time)
        end;
        v_empty := v_end < v_start
          or (v_days is not null and cardinality(v_days) = 0)
          or (v_st is not null and v_st >= v_et);
        if v_empty then
          -- The two schedules never overlap, so it never ran: keep its own, switched off.
          v_start := p.starts_at; v_end := p.ends_at; v_days := p.days_of_week; v_st := p.start_time; v_et := p.end_time;
        end if;
        v_camp := 'cmp-' || p.id;
        insert into campaigns (id, name, starts_at, ends_at, days_of_week, start_time, end_time, active,
                               time_limitation_type, updated_at, created_at)
        values (v_camp, p.name, v_start, v_end, v_days, v_st, v_et, p.active and c.active and not v_empty,
                case when v_days is not null or v_st is not null then 'custom' else 'all_time' end,
                p.updated_at, p.updated_at);
      end if;
    end if;

    v_type := case
      when p.scope ->> 'kind' = 'cart' and p.rule ->> 'type' in ('percent_off', 'amount_off') then 'bill_discount'
      when p.scope ->> 'kind' = 'items' and p.rule ->> 'type' in ('percent_off', 'amount_off') then 'item_discount'
      when p.scope ->> 'kind' = 'items' and p.rule ->> 'type' = 'fixed_price' then 'different_price'
      when p.scope ->> 'kind' = 'items' and p.rule ->> 'type' = 'buy_x_get_y' then 'bxgy_mixed'
      when p.scope ->> 'kind' = 'items' and p.rule ->> 'type' = 'bundle_price' then 'combo'
    end;
    if v_type is null then
      raise exception 'promotion % has a rule and scope no discount type fits', p.id;
    end if;
    v_rule := p.rule;
    if v_type = 'bxgy_mixed' then
      v_rule := jsonb_build_object('type', 'buy_x_get_y', 'buyQty', p.rule -> 'buyQty', 'getQty', p.rule -> 'freeQty',
                                   'reward', jsonb_build_object('type', 'free'));
    end if;

    update promotions set campaign_id = v_camp, discount_type = v_type, rule = v_rule where id = p.id;
  end loop;

  -- Order inside each campaign: by name, then id.
  update promotions x set display_order = o.n
  from (select id, (row_number() over (partition by campaign_id order by name, id) - 1)::int as n from promotions) o
  where o.id = x.id;
end
$$;

-- Deleting a campaign deletes its conditions (the change log tells the tablets).
alter table promotions drop constraint promotions_campaign_id_fkey;
alter table promotions
  alter column campaign_id set not null,
  alter column discount_type set not null,
  add constraint promotions_campaign_id_fkey foreign key (campaign_id) references campaigns (id) on delete cascade;

-- A condition's schedule and on/off now live on its campaign.
alter table promotions
  drop column starts_at,
  drop column ends_at,
  drop column days_of_week,
  drop column start_time,
  drop column end_time,
  drop column active;

-- ---------------------------------------------------------------------------
-- 3. Configuration checks (the server's own guard; the back office validates first)
-- ---------------------------------------------------------------------------
-- A JSON integer from lo to hi (at most 9 digits). CASE keeps the cast from running on anything else.
create function cfg_int_between(j jsonb, lo bigint, hi bigint) returns boolean
language sql immutable set search_path = public, pg_temp
as $$
  select case
    when jsonb_typeof(j) = 'number' and (j #>> '{}') ~ '^[0-9]{1,9}$'
      then (j #>> '{}')::bigint >= lo and (j #>> '{}')::bigint <= hi
    else false
  end
$$;

create function cfg_pos_int(j jsonb) returns boolean
language sql immutable set search_path = public, pg_temp
as $$ select cfg_int_between(j, 1, 999999999) $$;

create function cfg_nonneg_int(j jsonb) returns boolean
language sql immutable set search_path = public, pg_temp
as $$ select cfg_int_between(j, 0, 999999999) $$;

-- A JSON array of non-empty strings (null counts as not an array).
create function cfg_id_list(j jsonb) returns boolean
language sql immutable set search_path = public, pg_temp
as $$
  select coalesce(jsonb_typeof(j) = 'array'
    and not exists (select 1 from jsonb_array_elements(j) e where jsonb_typeof(e) <> 'string' or (e #>> '{}') = ''), false)
$$;

create function cfg_has_ids(variant_ids jsonb, category_ids jsonb) returns boolean
language sql immutable set search_path = public, pg_temp
as $$
  select case
    when cfg_id_list(variant_ids) and cfg_id_list(category_ids)
      then jsonb_array_length(variant_ids) > 0 or jsonb_array_length(category_ids) > 0
    else false
  end
$$;

create function cfg_reward_valid(j jsonb) returns boolean
language sql immutable set search_path = public, pg_temp
as $$
  select coalesce(
    jsonb_typeof(j) = 'object' and case j ->> 'type'
      when 'free' then true
      when 'percent' then cfg_int_between(j -> 'bp', 1, 10000)
      when 'fixed_price' then cfg_nonneg_int(j -> 'sen')
      else false
    end, false)
$$;

-- Whether a rule and scope are a valid configuration of the discount type. Mirrors validateCondition
-- in src/domain/promotions/schedule.ts.
create function condition_config_valid(p_type text, p_rule jsonb, p_scope jsonb) returns boolean
language plpgsql immutable set search_path = public, pg_temp
as $$
declare
  r text := p_rule ->> 'type';
  k text := p_scope ->> 'kind';
  ok boolean := false;
  slots jsonb;
begin
  if coalesce(jsonb_typeof(p_rule), '') <> 'object' or coalesce(jsonb_typeof(p_scope), '') <> 'object' then
    return false;
  end if;
  if k = 'items' and not (cfg_id_list(p_scope -> 'variantIds') and cfg_id_list(p_scope -> 'categoryIds')) then
    return false;
  end if;

  case p_type
    when 'bill_discount' then
      ok := k = 'cart' and r in ('percent_off', 'amount_off');
    when 'item_discount' then
      ok := k = 'items' and r in ('percent_off', 'amount_off')
        and cfg_has_ids(p_scope -> 'variantIds', p_scope -> 'categoryIds');
    when 'different_price' then
      ok := k = 'items' and r = 'fixed_price' and cfg_has_ids(p_scope -> 'variantIds', p_scope -> 'categoryIds');
    when 'bxgy_mixed' then
      ok := k = 'items' and r = 'buy_x_get_y' and cfg_has_ids(p_scope -> 'variantIds', p_scope -> 'categoryIds')
        and cfg_pos_int(p_rule -> 'buyQty') and cfg_pos_int(p_rule -> 'getQty')
        and (not (p_rule ? 'reward') or cfg_reward_valid(p_rule -> 'reward'));
    when 'bxgy_same' then
      ok := k = 'items' and r = 'bxgy_same' and cfg_has_ids(p_scope -> 'variantIds', p_scope -> 'categoryIds')
        and cfg_pos_int(p_rule -> 'buyQty') and cfg_pos_int(p_rule -> 'getQty') and cfg_reward_valid(p_rule -> 'reward');
    when 'bxgy_different' then
      ok := k = 'items' and r = 'bxgy_different' and cfg_has_ids(p_scope -> 'variantIds', p_scope -> 'categoryIds')
        and cfg_pos_int(p_rule -> 'buyQty') and cfg_pos_int(p_rule -> 'getQty') and cfg_reward_valid(p_rule -> 'reward')
        and cfg_has_ids(p_rule -> 'rewardVariantIds', p_rule -> 'rewardCategoryIds');
    when 'combo' then
      if k = 'items' and r = 'bundle_price' then
        ok := cfg_has_ids(p_scope -> 'variantIds', p_scope -> 'categoryIds')
          and cfg_pos_int(p_rule -> 'qty') and cfg_nonneg_int(p_rule -> 'sen');
      elsif k = 'items' and r = 'combo_fixed' then
        slots := p_rule -> 'slots';
        ok := jsonb_typeof(slots) = 'array' and jsonb_array_length(slots) >= 2 and jsonb_array_length(slots) <= 6
          and cfg_nonneg_int(p_rule -> 'sen')
          and not exists (
            select 1 from jsonb_array_elements(slots) s
            where jsonb_typeof(s) <> 'object' or not cfg_has_ids(s -> 'variantIds', s -> 'categoryIds'));
      end if;
    else
      ok := false;
  end case;

  if ok is not true then
    return false;
  end if;
  -- Percent and amount values (the cases above only checked the shape of the set).
  if r = 'percent_off' then
    return cfg_int_between(p_rule -> 'bp', 1, 10000);
  elsif r = 'amount_off' then
    return cfg_pos_int(p_rule -> 'sen');
  elsif r = 'fixed_price' then
    return cfg_nonneg_int(p_rule -> 'sen');
  end if;
  return true;
end
$$;

create function optional_settings_valid(j jsonb) returns boolean
language sql immutable set search_path = public, pg_temp
as $$
  select coalesce(
    jsonb_typeof(j) = 'object'
    and (j - array['maxSets', 'minSpendSen', 'capSen']) = '{}'::jsonb
    and (not (j ? 'maxSets') or cfg_pos_int(j -> 'maxSets'))
    and (not (j ? 'minSpendSen') or cfg_pos_int(j -> 'minSpendSen'))
    and (not (j ? 'capSen') or cfg_pos_int(j -> 'capSen')), false)
$$;

alter table promotions
  add constraint promotions_discount_type_check check (
    discount_type in ('bill_discount', 'item_discount', 'bxgy_same', 'bxgy_different', 'bxgy_mixed', 'combo', 'different_price')),
  add constraint promotions_config_valid check (condition_config_valid(discount_type, rule, scope)),
  add constraint promotions_optional_settings_valid check (optional_settings_valid(optional_settings));

create index promotions_campaign_order_idx on promotions (campaign_id, display_order);

-- ---------------------------------------------------------------------------
-- 4. Save a campaign and its conditions in one go
-- ---------------------------------------------------------------------------
-- p_campaign: the campaigns columns in snake_case (id required). p_conditions: an array of
-- { id, name, discount_type, rule, scope, optional_settings }; the array order is the display order.
-- The conditions of the campaign become exactly this list: new ids are added, listed ids are
-- updated, others are deleted. A draft may have no conditions; anything else needs at least one.
-- All checks are the tables' own constraints, so a bad value rolls the whole save back.
create function bo_save_campaign(p_campaign jsonb, p_conditions jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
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
    updated_at = excluded.updated_at;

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
      updated_at = excluded.updated_at;
    n := n + 1;
  end loop;

  delete from promotions where campaign_id = v_id and id <> all (ids);

  select * into v_campaign from campaigns where id = v_id;
  select coalesce(jsonb_agg(to_jsonb(x) order by x.display_order, x.id), '[]'::jsonb) into v_conditions
  from promotions x where x.campaign_id = v_id;
  return jsonb_build_object('campaign', to_jsonb(v_campaign), 'conditions', v_conditions);
end
$$;

-- ---------------------------------------------------------------------------
-- 5. Analytics from sale lines
-- ---------------------------------------------------------------------------
-- What a campaign did, from completed sales that applied one of its conditions (a sale's
-- applied_promotion_ids). sales_count: those sales. revenue_sen: their totals. discount_sen: what the
-- conditions took off - the item-level discount on the lines that carry a condition id (sale_lines.promotion_id)
-- plus the bill discount of a sale whose cart_promotion_id is one of them (the sale's promotion discount
-- less its lines' item-level discounts). units_discounted: units on lines that carry a condition id
-- with a discount above 0. Deleting a campaign removes its conditions, so its history is no longer matched.
create function bo_campaign_analytics(p_campaign_id text) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_ids text[];
  v_sales bigint;
  v_revenue bigint;
  v_item bigint;
  v_bill bigint;
  v_units bigint;
begin
  perform require_owner();
  select coalesce(array_agg(id), '{}') into v_ids from promotions where campaign_id = p_campaign_id;
  if cardinality(v_ids) = 0 then
    return jsonb_build_object('salesCount', 0, 'revenueSen', 0, 'discountSen', 0, 'unitsDiscounted', 0);
  end if;

  select count(*), coalesce(sum(total_sen), 0) into v_sales, v_revenue
  from sales where status = 'completed' and applied_promotion_ids && v_ids;

  select coalesce(sum(l.promotion_discount_sen), 0),
         coalesce(sum(l.qty) filter (where l.promotion_discount_sen > 0), 0)
  into v_item, v_units
  from sale_lines l join sales s on s.id = l.sale_id
  where s.status = 'completed' and l.promotion_id = any (v_ids);

  select coalesce(sum(s.promotion_discount_sen - coalesce(
           (select sum(l.promotion_discount_sen) from sale_lines l where l.sale_id = s.id), 0)), 0)
  into v_bill
  from sales s where s.status = 'completed' and s.cart_promotion_id = any (v_ids);

  return jsonb_build_object('salesCount', v_sales, 'revenueSen', v_revenue, 'discountSen', v_item + v_bill,
                            'unitsDiscounted', v_units);
end
$$;

revoke execute on function bo_save_campaign(jsonb, jsonb) from public, anon;
revoke execute on function bo_campaign_analytics(text) from public, anon;
grant execute on function bo_save_campaign(jsonb, jsonb) to authenticated;
grant execute on function bo_campaign_analytics(text) to authenticated;
