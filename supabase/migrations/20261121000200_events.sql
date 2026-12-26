-- Counter events: shifts, cash, sales, refunds, stock movements and pre-orders pushed by
-- the tablet, plus the idempotency ledger and owner flags. Money is integer sen.
--
-- ---------------------------------------------------------------------------
-- Push payloads (the tablet maps its records to these). Every key is the snake_case of the
-- client field. Every record object below, and every element of every array below, carries
-- `device_id` equal to the calling device; a missing or different one is `rejected: wrong device`.
-- Timestamps are ISO strings. Each RPC takes one jsonb argument `p`.
--
-- sync_push_sale(p)
--   { action_id: uuid,
--     sale: { id, device_id, request_id, receipt_no, shift_id, staff_id, created_at, source,
--             preorder_id, payment_method, tendered_sen, change_sen,
--             subtotal_sen, promotion_discount_sen, voucher_discount_sen, manual_discount_sen,
--             sst_sen, total_before_rounding_sen, rounding_adjustment_sen, total_sen,
--             voucher_code, voucher_status, applied_promotion_ids: text[],
--             cart_promotion_id, manual_discount_reasons: text[], status },
--             -- (summary.* flattened; voucher_status is ignored: the server decides it;
--             --  voucher_provisional is not stored)
--     lines: [ { id, device_id, sale_id, line_index, item_name, variant_name,
--                manual_discount_reason, line_id, variant_id, qty, unit_price_sen,
--                unit_cost_sen, gross_sen, promotion_id, promotion_discount_sen,
--                manual_discount_sen, cart_discount_sen, net_sen, sst_rate_bp, sst_sen } ],
--     movements: [ <movement>, type 'sale', ref_id = sale.id ] }
--   -> { status: 'ok'|'duplicate', voucherStatus: 'none'|'confirmed'|'conflict',
--        voucherUsedCount: int|null }
--
-- <movement> = { id, device_id, variant_id, type, qty (signed), unit_cost_sen, created_at,
--                request_id, staff_id, ref_id, supplier_name, reason }
--
-- sync_push_refund(p)
--   { action_id,
--     refund: { id, device_id, request_id, sale_id, shift_id, staff_id, approved_by, reason,
--               method, is_void, total_before_rounding_sen, rounding_adjustment_sen,
--               total_sen, created_at },            -- refund.lines is not read here
--     refund_lines: [ { device_id, sale_line_id, qty, net_sen, sst_sen, cost_sen, restock } ],
--               -- from refund.lines; refund_id is set by the server to refund.id
--     movements: [ <movement>, type 'refund_return' or 'disposal', ref_id = refund.id ] }
--   -> { status }
--
-- sync_push_stock(p)
--   { action_id, movements: [ <movement> ] }
--     -- 1 row of type supplier_in, baked_in, disposal or adjustment; or a mark-down:
--     -- exactly 2 rows, a markdown_out (qty < 0) and a markdown_in (qty = -out.qty) whose
--     -- variant's clearance_of_variant_id is the markdown_out's variant.
--   -> { status }
--
-- sync_push_shift(p)
--   { action_id, shift: { id, device_id, opened_at, opened_by, opening_float_sen, closed_at,
--                         closed_by, counted_cash_sen, expected_cash_sen, edited_by, version },
--     base_version: int|null }
--     -- version the snapshot was built from (0 for the open). A push that carries neither is
--     -- applied only while the server's shift is open.
--   -> { status: 'ok'|'duplicate' } or { status: 'conflict', server: <shifts row as jsonb> }
--
-- sync_push_cash(p)
--   { action_id, movement: { id, device_id, request_id, shift_id, kind, sen, reason, staff_id,
--                            created_at } }
--   -> { status }
--
-- sync_push_preorder(p)
--   { action_id,
--     preorder: { id, device_id, customer_name, phone, pickup_at, notes, status,
--                 lines: [ { variant_id, qty, item_name, variant_name } ],  -- stored as jsonb
--                 sale_id, version, created_at, updated_at, staff_id },
--     movements: [ <movement>, type 'preorder_collect', ref_id = preorder.id ] }  -- may be []
--   -> { status: 'ok'|'duplicate'|'conflict', server: <preorders row as jsonb>|null }
--
-- Errors: business rejections raise 'rejected: <reason>' (SQLSTATE P0001), permanent for the
-- client. A payload that can never succeed always gets a 'rejected:' reason, never a plain
-- error: a unique violation is 'rejected: id reused'; a sale or cash movement whose shift the
-- server lacks is 'rejected: shift missing' (the tablet queues a shift's open before its sales,
-- so a missing shift is permanent); any other constraint violation or bad value (the
-- integrity_constraint_violation and data_exception classes) is 'rejected: bad payload'.
-- Amounts are checked for internal consistency (the server does not re-run promotions): a sale's
-- or refund's arithmetic, or a cash movement's amount or kind, that does not add up is
-- 'rejected: bad totals'. A movement naming a variant the server lacks is 'rejected: unknown variant'.
-- ---------------------------------------------------------------------------

create table shifts (
  id text primary key,
  device_id text not null,
  opened_at timestamptz not null,
  opened_by text not null,
  opening_float_sen integer not null check (opening_float_sen >= 0),
  closed_at timestamptz null,
  closed_by text null,
  counted_cash_sen integer null check (counted_cash_sen >= 0),
  expected_cash_sen integer null,
  edited_by text null,
  -- Compare-and-swap: bumped by every applied update; a push names the version it was built from.
  version integer not null default 1 check (version >= 1)
);
-- One open shift at a time, across all devices.
create unique index one_open_shift on shifts ((true)) where closed_at is null;

-- Every update moves the version on, including an owner's edit on the back office, so a tablet
-- update built on the older version is answered with 'conflict' instead of overwriting it.
create function shifts_bump_version() returns trigger
language plpgsql set search_path = public, pg_temp
as $$
begin
  if new.version <= old.version then
    new.version := old.version + 1;
  end if;
  return new;
end
$$;
create trigger shifts_bump_version before update on shifts
  for each row execute function shifts_bump_version();

create table cash_movements (
  id text primary key,
  device_id text not null,
  request_id text unique null,
  shift_id text not null references shifts (id),
  kind text not null check (kind in ('cash_in', 'cash_out')),
  sen integer not null check (sen >= 0),
  reason text not null,
  staff_id text not null,
  created_at timestamptz not null
);

create table sales (
  id text primary key,
  device_id text not null,
  request_id text unique not null,
  receipt_no text unique not null check (receipt_no ~ '^[A-Z0-9]{1,8}-[0-9]{6,}$'),
  -- Null only for back-office sales (they have no drawer).
  shift_id text null references shifts (id),
  staff_id text not null,
  created_at timestamptz not null,
  business_date date not null,
  source text not null check (source in ('counter', 'preorder')),
  -- No foreign key: a pre-order's payment sale is pushed before the pre-order.
  preorder_id text null,
  payment_method text not null check (payment_method in ('cash', 'duitnow', 'tng', 'card')),
  tendered_sen integer null check (tendered_sen >= 0),
  change_sen integer null check (change_sen >= 0),
  subtotal_sen integer not null check (subtotal_sen >= 0),
  promotion_discount_sen integer not null check (promotion_discount_sen >= 0),
  voucher_discount_sen integer not null check (voucher_discount_sen >= 0),
  manual_discount_sen integer not null check (manual_discount_sen >= 0),
  sst_sen integer not null check (sst_sen >= 0),
  total_before_rounding_sen integer not null check (total_before_rounding_sen >= 0),
  rounding_adjustment_sen integer not null,
  total_sen integer not null check (total_sen >= 0),
  voucher_code text null,
  voucher_status text not null check (voucher_status in ('none', 'confirmed', 'conflict')),
  applied_promotion_ids text[] not null default '{}',
  cart_promotion_id text null,
  manual_discount_reasons text[] not null default '{}',
  status text not null check (status in ('completed', 'voided'))
);

-- A generated column can't do this: the timezone conversion isn't immutable.
create function sales_set_business_date() returns trigger
language plpgsql set search_path = public, pg_temp
as $$
begin
  new.business_date := (new.created_at at time zone 'Asia/Kuala_Lumpur')::date;
  return new;
end
$$;
create trigger sales_business_date before insert or update of created_at on sales
  for each row execute function sales_set_business_date();

create table sale_lines (
  id text primary key,
  device_id text not null,
  sale_id text not null references sales (id),
  line_index integer not null check (line_index >= 0),
  item_name text not null,
  variant_name text not null,
  manual_discount_reason text null,
  line_id text not null,
  variant_id text not null,
  qty integer not null check (qty > 0),
  unit_price_sen integer not null check (unit_price_sen >= 0),
  unit_cost_sen integer not null check (unit_cost_sen >= 0),
  gross_sen integer not null check (gross_sen >= 0),
  promotion_id text null,
  promotion_discount_sen integer not null check (promotion_discount_sen >= 0),
  manual_discount_sen integer not null check (manual_discount_sen >= 0),
  cart_discount_sen integer not null check (cart_discount_sen >= 0),
  net_sen integer not null check (net_sen >= 0),
  sst_rate_bp integer not null check (sst_rate_bp >= 0),
  sst_sen integer not null check (sst_sen >= 0)
);
create index sale_lines_sale_id on sale_lines (sale_id);

create table refunds (
  id text primary key,
  device_id text not null,
  request_id text unique not null,
  sale_id text not null references sales (id),
  shift_id text null,
  staff_id text not null,
  approved_by text not null references staff (id),
  reason text not null,
  method text not null check (method in ('cash', 'duitnow', 'tng', 'card')),
  is_void boolean not null,
  total_before_rounding_sen integer not null check (total_before_rounding_sen >= 0),
  rounding_adjustment_sen integer not null,
  total_sen integer not null check (total_sen >= 0),
  created_at timestamptz not null
);
-- The sales list and refund checks look a sale's refunds up.
create index refunds_sale_id on refunds (sale_id);

create table refund_lines (
  refund_id text not null references refunds (id),
  device_id text not null,
  sale_line_id text not null references sale_lines (id),
  qty integer not null check (qty > 0),
  net_sen integer not null check (net_sen >= 0),
  sst_sen integer not null check (sst_sen >= 0),
  cost_sen integer not null check (cost_sen >= 0),
  restock boolean not null,
  primary key (refund_id, sale_line_id)
);
create index refund_lines_sale_line_id on refund_lines (sale_line_id);

create table stock_movements (
  id text primary key,
  device_id text not null,
  variant_id text not null references variants (id),
  type text not null check (type in ('supplier_in', 'baked_in', 'sale', 'refund_return', 'disposal',
                                     'markdown_out', 'markdown_in', 'preorder_collect', 'adjustment')),
  qty integer not null,
  unit_cost_sen integer null check (unit_cost_sen >= 0),
  created_at timestamptz not null,
  request_id text unique null,
  staff_id text not null,
  ref_id text null,
  supplier_name text null,
  reason text null
);
create index stock_movements_variant_id on stock_movements (variant_id);

create table preorders (
  id text primary key,
  device_id text not null,
  customer_name text not null,
  phone text not null,
  pickup_at timestamptz not null,
  notes text not null default '',
  status text not null check (status in ('open', 'ready', 'collected', 'cancelled')),
  lines jsonb not null check (jsonb_typeof(lines) = 'array'),
  -- Null while the order is not paid. Payment state is sale_id is not null.
  sale_id text null,
  version integer not null check (version >= 1),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  staff_id text not null,
  -- An unpaid order carries its priced lines, frozen at key-in, and the amount due; both go once
  -- a sale pays it. [ { line_id, variant_id, qty, unit_price_sen, promotion_id, promotion_discount_sen } ]
  frozen_lines jsonb null,
  due_sen integer null check (due_sen >= 0),
  cancel_reason text not null default '',
  cancelled_by text null,
  cancelled_at timestamptz null,
  constraint preorders_frozen_iff_unpaid check ((sale_id is null) = (frozen_lines is not null)),
  constraint preorders_due_iff_unpaid check ((sale_id is null) = (due_sen is not null))
);
create trigger preorders_log_change after insert or update or delete on preorders
  for each row execute function log_change();

-- The idempotency ledger: one row per pushed action, holding the exact result returned.
create table sync_actions (
  action_id uuid primary key,
  device_id text not null,
  kind text not null,
  payload_hash text not null,
  result jsonb not null,
  created_at timestamptz not null default now()
);

create table device_receipt_seq (
  device_id text primary key,
  max_seq integer not null
);

create table owner_flags (
  id bigint generated always as identity primary key,
  kind text not null,
  device_id text not null,
  record_id text not null,
  detail jsonb not null default '{}',
  created_at timestamptz not null default now(),
  resolved_at timestamptz null
);

-- ---------------------------------------------------------------------------
-- Helpers (not granted to anyone: only the sync_* functions call them)
-- ---------------------------------------------------------------------------

-- The common prologue. Returns the stored result (status 'duplicate') for a replay, or null
-- when the caller should go on and apply the action.
create function begin_action(p jsonb, p_kind text) returns jsonb
language plpgsql set search_path = public, pg_temp
as $$
declare
  v_dev text := require_device();
  v_id uuid;
  a sync_actions;
  k text;
  v jsonb;
  e jsonb;
begin
  if coalesce(p->>'action_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'rejected: bad payload';
  end if;
  v_id := (p->>'action_id')::uuid;
  -- Serialises concurrent pushes of one action, so a racing replay sees the first one's row.
  perform pg_advisory_xact_lock(7420002, hashtext(v_id::text));
  select * into a from sync_actions where action_id = v_id for update;
  if found then
    if a.payload_hash = md5(p::text) and a.kind = p_kind and a.device_id = v_dev then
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

  if exists (
    select 1 from shifts
    where id in (p->'sale'->>'shift_id', p->'refund'->>'shift_id', p->'movement'->>'shift_id', p->'shift'->>'id')
      and device_id <> v_dev
  ) or exists (
    select 1 from sales
    where id in (p->'refund'->>'sale_id', p->'preorder'->>'sale_id') and device_id <> v_dev
  ) or exists (
    select 1 from preorders
    where id in (p->'sale'->>'preorder_id', p->'preorder'->>'id') and device_id <> v_dev
  ) then
    raise exception 'rejected: wrong device';
  end if;
  return null;
end
$$;

-- Records the action in the ledger and returns its result.
create function finish_action(p jsonb, p_kind text, p_result jsonb) returns jsonb
language plpgsql set search_path = public, pg_temp
as $$
begin
  insert into sync_actions (action_id, device_id, kind, payload_hash, result)
  values ((p->>'action_id')::uuid, require_device(), p_kind, md5(p::text), p_result);
  return p_result;
end
$$;

-- True when j is a JSON integer (not a string, not a fraction).
create function is_int(j jsonb) returns boolean
language sql immutable set search_path = public, pg_temp
as $$
  select coalesce(jsonb_typeof(j) = 'number' and j::text ~ '^-?[0-9]+$', false)
$$;

-- Inserts child movements after checking their type and (when p_ref is given) their ref_id, that
-- each names an existing variant, that qty is an integer whose sign fits the type, and that a
-- cost, when given, is an integer >= 0.
create function insert_movements(ms jsonb, p_types text[], p_ref text) returns void
language plpgsql set search_path = public, pg_temp
as $$
declare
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
    if not exists (select 1 from variants where id = m->>'variant_id') then
      raise exception 'rejected: unknown variant';
    end if;
  end loop;
  insert into stock_movements select * from jsonb_populate_recordset(null::stock_movements, ms);
end
$$;

-- Checks a sale's arithmetic the way src/domain/pricing.ts forms it (promotions are not re-run):
--   line: gross = qty x unit price; net = gross - promotion - manual - cart share; discounts >= 0;
--         sst = round half up (net x rate bp / 10000)
--   sale: subtotal = sum of gross; promotion + voucher + manual = sum of line discounts, with
--         promotion and manual at least their line parts; sst = sum of line sst;
--         before rounding = sum of net + sst; total = before rounding + adjustment
--   cash: total a multiple of 5 sen within 2 sen of before rounding; tendered >= total;
--         change = tendered - total. Other methods: no adjustment, and change = tendered - total
--         when a tender is recorded.
-- Raises 'rejected: bad totals' otherwise.
create function check_sale_totals(s jsonb, ls jsonb) returns void
language plpgsql immutable set search_path = public, pg_temp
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
  promo bigint; vch bigint; man bigint; tbr bigint; adj bigint; total bigint; tend bigint; chg bigint;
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
  tbr := (s->>'total_before_rounding_sen')::bigint;
  adj := (s->>'rounding_adjustment_sen')::bigint;
  total := (s->>'total_sen')::bigint;
  if (s->>'subtotal_sen')::bigint <> g_sum
     or promo < 0 or vch < 0 or man < 0 or promo < lp_sum or man < lm_sum
     or promo + vch + man <> ld_sum or promo + vch + man > g_sum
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

create function is_active_owner_staff(p_staff_id text) returns boolean
language sql stable set search_path = public, pg_temp
as $$
  select exists (select 1 from staff where id = p_staff_id and role = 'owner' and active)
$$;

-- open < ready < collected; cancelled only from open or ready. Same status is not forward.
create function preorder_moves_forward(p_from text, p_to text) returns boolean
language sql immutable set search_path = public, pg_temp
as $$
  select case
    when p_from in ('collected', 'cancelled') then false
    when p_to = 'cancelled' then true
    else array_position(array['open', 'ready', 'collected'], p_to)
       > array_position(array['open', 'ready', 'collected'], p_from)
  end
$$;

-- Checks the frozen lines of an unpaid order and its amount due: each line has a string line_id
-- (unique) and variant_id of a known variant, an integer qty >= 1, an integer unit price >= 0, a
-- string-or-null promotion_id and an integer promotion discount from 0 to the line's gross. The
-- amount due is the sum of the nets (gross - promotion discount), plus SST per line at the
-- settings rate when SST is on (the tablet prices the order's total, which includes SST).
create function check_frozen_lines(fl jsonb, due bigint) returns void
language plpgsql stable set search_path = public, pg_temp
as $$
declare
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
begin
  if jsonb_typeof(fl) is distinct from 'array' or jsonb_array_length(fl) < 1 then
    raise exception 'rejected: bad payload';
  end if;
  select case when sst_enabled then sst_rate_bp else 0 end into v_bp from settings where id = 'settings';
  v_bp := coalesce(v_bp, 0);
  for l in select value from jsonb_array_elements(fl) loop
    if jsonb_typeof(l) is distinct from 'object'
       or jsonb_typeof(l -> 'line_id') is distinct from 'string'
       or jsonb_typeof(l -> 'variant_id') is distinct from 'string'
       or coalesce(jsonb_typeof(l -> 'promotion_id'), 'null') not in ('string', 'null') then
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
    if not exists (select 1 from variants where id = l ->> 'variant_id') then
      raise exception 'rejected: unknown variant';
    end if;
    net := qty * unit - promo;
    v_sum := v_sum + net;
    v_sst := v_sst + (net * v_bp + 5000) / 10000;
  end loop;
  if due is distinct from v_sum and due is distinct from v_sum + v_sst then
    raise exception 'rejected: bad totals';
  end if;
end
$$;

-- True when a sale's lines are the order's lines, as a multiset by line: variant, qty, unit price,
-- promotion and promotion discount. Voucher, manual and cart discounts are not compared.
create function preorder_sale_lines_match(p_order jsonb, p_sale jsonb) returns boolean
language sql stable set search_path = public, pg_temp
as $$
  select coalesce((
    select array_agg(format('%s|%s|%s|%s|%s', l ->> 'variant_id', l ->> 'qty', l ->> 'unit_price_sen',
                            coalesce(l ->> 'promotion_id', ''), l ->> 'promotion_discount_sen') order by 1)
    from jsonb_array_elements(p_order) l), '{}')
  = coalesce((
    select array_agg(format('%s|%s|%s|%s|%s', l ->> 'variant_id', l ->> 'qty', l ->> 'unit_price_sen',
                            coalesce(l ->> 'promotion_id', ''), l ->> 'promotion_discount_sen') order by 1)
    from jsonb_array_elements(p_sale) l), '{}')
$$;

-- Tells the owner that an unpaid order was cancelled: who, why, and what was due.
create function raise_unpaid_cancel_flag(p_device text, o preorders) returns void
language plpgsql set search_path = public, pg_temp
as $$
begin
  insert into owner_flags (kind, device_id, record_id, detail)
  values ('unpaid_order_cancelled', p_device, o.id,
          jsonb_build_object('order', to_jsonb(o), 'cancelled_by', o.cancelled_by,
                             'reason', o.cancel_reason, 'due_sen', o.due_sen));
end
$$;

-- ---------------------------------------------------------------------------
-- Push RPCs
-- ---------------------------------------------------------------------------

create function sync_push_sale(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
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
  perform require_device();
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
  if s->>'shift_id' is not null and not exists (select 1 from shifts where id = s->>'shift_id') then
    raise exception 'rejected: shift missing';
  end if;

  v_code := nullif(upper(btrim(s->>'voucher_code')), '');
  if v_code is not null then
    select * into vch from vouchers where code = v_code for update;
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
    select * into v_po from preorders where id = s->>'preorder_id' for update;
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

  insert into device_receipt_seq (device_id, max_seq)
  values (v_dev, split_part(s->>'receipt_no', '-', 2)::integer)
  on conflict (device_id) do update set max_seq = greatest(device_receipt_seq.max_seq, excluded.max_seq);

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

create function sync_push_refund(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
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
  select * into v_sale from sales where id = r->>'sale_id' for update;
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
    -- The voucher's used_count is not given back : a used voucher stays used.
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

create function sync_push_stock(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_dev text;
  v_dup jsonb;
  ms jsonb := coalesce(p->'movements', '[]');
  m_out jsonb;
  m_in jsonb;
  v_on_hand integer;
  m jsonb;
begin
  perform require_device();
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
                        and c.item_id = src.item_id) then
      raise exception 'rejected: bad markdown';
    end if;
    -- The tablet enforced on-hand when it happened, and wins; the owner is told.
    select coalesce(sum(qty), 0) into v_on_hand from stock_movements where variant_id = m_out->>'variant_id';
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
    where id = m->>'variant_id' and cost_sen <> (m->>'unit_cost_sen')::integer;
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

create function sync_push_shift(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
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
  select * into v_old from shifts where id = v_new.id for update;
  if not found then
    v_new.version := coalesce(v_new.version, 1);
    if v_new.closed_at is null then
      select * into v_open from shifts where closed_at is null for update;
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

create function sync_push_cash(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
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
  if not exists (select 1 from shifts where id = m->>'shift_id') then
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

create function sync_push_preorder(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_dev text;
  v_dup jsonb;
  v_new preorders;
  v_old preorders;
  v_result jsonb;
begin
  perform require_device();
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
  -- Stock leaves only on collect.
  if jsonb_array_length(coalesce(p->'movements', '[]')) > 0 and v_new.status <> 'collected' then
    raise exception 'rejected: bad payload';
  end if;
  select * into v_old from preorders where id = v_new.id for update;
  if not found then
    -- A new id may already be cancelled or collected (the tablet can merge an order's queued changes into one push).
    if not exists (select 1 from sales where id = v_new.sale_id) then
      raise exception 'rejected: sale missing';
    end if;
    insert into preorders select v_new.*;
    perform insert_movements(p->'movements', array['preorder_collect'], v_new.id);
    v_result := jsonb_build_object('status', 'ok', 'server', null);
  elsif v_new.version = v_old.version + 1 and preorder_moves_forward(v_old.status, v_new.status) then
    if v_new.sale_id is distinct from v_old.sale_id
       and not exists (select 1 from sales where id = v_new.sale_id) then
      raise exception 'rejected: sale missing';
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
      staff_id = v_new.staff_id
    where id = v_new.id;
    perform insert_movements(p->'movements', array['preorder_collect'], v_new.id);
    v_result := jsonb_build_object('status', 'ok', 'server', null);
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

-- ---------------------------------------------------------------------------
-- RLS and grants: the owner has full access; devices only execute sync_* functions.
-- ---------------------------------------------------------------------------
alter table shifts enable row level security;
alter table cash_movements enable row level security;
alter table sales enable row level security;
alter table sale_lines enable row level security;
alter table refunds enable row level security;
alter table refund_lines enable row level security;
alter table stock_movements enable row level security;
alter table preorders enable row level security;
alter table sync_actions enable row level security;
alter table device_receipt_seq enable row level security;
alter table owner_flags enable row level security;

create policy owner_all on shifts for all using (is_owner()) with check (is_owner());
create policy owner_all on cash_movements for all using (is_owner()) with check (is_owner());
create policy owner_all on sales for all using (is_owner()) with check (is_owner());
create policy owner_all on sale_lines for all using (is_owner()) with check (is_owner());
create policy owner_all on refunds for all using (is_owner()) with check (is_owner());
create policy owner_all on refund_lines for all using (is_owner()) with check (is_owner());
create policy owner_all on stock_movements for all using (is_owner()) with check (is_owner());
create policy owner_all on preorders for all using (is_owner()) with check (is_owner());
create policy owner_all on sync_actions for all using (is_owner()) with check (is_owner());
create policy owner_all on device_receipt_seq for all using (is_owner()) with check (is_owner());
create policy owner_all on owner_flags for all using (is_owner()) with check (is_owner());

grant select, insert, update, delete
  on shifts, cash_movements, sales, sale_lines, refunds, refund_lines, stock_movements, preorders,
     sync_actions, device_receipt_seq, owner_flags
  to authenticated;

revoke execute on function begin_action(jsonb, text), finish_action(jsonb, text, jsonb),
  insert_movements(jsonb, text[], text), is_active_owner_staff(text), is_int(jsonb),
  check_sale_totals(jsonb, jsonb), check_frozen_lines(jsonb, bigint), raise_unpaid_cancel_flag(text, preorders),
  preorder_moves_forward(text, text), sales_set_business_date(), shifts_bump_version()
  from public, anon, authenticated;
grant execute on function sync_push_sale(jsonb) to authenticated;
grant execute on function sync_push_refund(jsonb) to authenticated;
grant execute on function sync_push_stock(jsonb) to authenticated;
grant execute on function sync_push_shift(jsonb) to authenticated;
grant execute on function sync_push_cash(jsonb) to authenticated;
grant execute on function sync_push_preorder(jsonb) to authenticated;
