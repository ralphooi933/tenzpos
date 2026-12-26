-- Stock transfers between the outlets of one shop. Tables, rules, the in-transit view.
--
-- A transfer is a document (TR-0001 and up, per shop) from one outlet to another:
--   draft      being written; no stock has moved
--   sent       the goods left the source outlet (a transfer_out movement per line) and are in transit
--   received   the goods arrived at the destination (a transfer_in per line, plus a transfer_loss for any shortage)
--   cancelled  never sent, or sent and then called back (a transfer_return puts the goods back at the source)
-- Nothing here is written by an API role: the back office reads these tables (row-level security plus the `stock` permission)
-- and writes through the RPCs of the next migration. The triggers below hold the rules whatever writes the rows.
--
-- Lines carry `line_kind` (only 'variant') with a nullable variant_id, like purchase order lines.

create table transfer_counters (
  shop_id uuid primary key references shops (id),
  last_no integer not null default 0 check (last_no >= 0)
);

create table stock_transfers (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  -- TR-0001 and up, per shop.
  transfer_no integer not null check (transfer_no >= 1),
  -- Makes creating a transfer safe to retry.
  request_id text null check (request_id is null or (btrim(request_id) <> '' and char_length(request_id) <= 80)),
  from_outlet_id uuid not null,
  to_outlet_id uuid not null,
  remark text not null default '' check (char_length(remark) <= 1000),
  status text not null default 'draft' check (status in ('draft', 'sent', 'received', 'cancelled')),
  version integer not null default 1,
  created_by uuid null references auth.users (id) on delete set null,
  created_by_label text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Sending
  sent_at timestamptz null,
  sent_by_label text not null default '',
  send_request_id text null check (send_request_id is null or (btrim(send_request_id) <> '' and char_length(send_request_id) <= 80)),
  -- The person confirmed sending more than the source had on hand.
  send_over_confirmed boolean not null default false,
  -- Receiving
  received_at timestamptz null,
  received_by_label text not null default '',
  receive_request_id text null check (receive_request_id is null or (btrim(receive_request_id) <> '' and char_length(receive_request_id) <= 80)),
  -- A fingerprint of what the receiving asked for: the same request id with another payload is refused.
  receive_hash text null,
  receive_note text not null default '' check (char_length(receive_note) <= 500),
  -- The shortage written off, valued at the cost of each line (sen, worked out by the server).
  loss_sen bigint not null default 0 check (loss_sen >= 0),
  -- Cancelling
  cancelled_at timestamptz null,
  cancelled_by_label text not null default '',
  cancel_request_id text null check (cancel_request_id is null or (btrim(cancel_request_id) <> '' and char_length(cancel_request_id) <= 80)),
  cancel_reason text not null default '' check (char_length(cancel_reason) <= 200),
  -- It had been sent when it was cancelled (so the goods were returned to the source).
  cancelled_after_send boolean not null default false,
  unique (shop_id, id),
  unique (shop_id, transfer_no),
  unique (shop_id, request_id),
  constraint stock_transfers_from_fkey foreign key (shop_id, from_outlet_id) references outlets (shop_id, id),
  constraint stock_transfers_to_fkey foreign key (shop_id, to_outlet_id) references outlets (shop_id, id),
  constraint stock_transfers_two_outlets check (from_outlet_id <> to_outlet_id)
);
create index stock_transfers_shop_status_idx on stock_transfers (shop_id, status);
create index stock_transfers_shop_created_idx on stock_transfers (shop_id, created_at desc);
create index stock_transfers_from_idx on stock_transfers (shop_id, from_outlet_id);
create index stock_transfers_to_idx on stock_transfers (shop_id, to_outlet_id);

create table stock_transfer_lines (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id),
  transfer_id uuid not null,
  line_no integer not null check (line_no >= 1),
  line_kind text not null default 'variant',
  variant_id text null,
  description text not null default '' check (char_length(description) <= 300),
  sold_by text not null default 'unit' check (sold_by in ('unit', 'kg', '100g')),
  -- Sent, in stock base units: pieces, or grams for a weighed variant.
  qty integer not null check (qty >= 1),
  -- The variant's cost when it was sent (per piece; per kg or 100 g for a weighed one): what the movements and the loss are valued at.
  unit_cost_sen integer null check (unit_cost_sen is null or unit_cost_sen >= 0),
  -- How much of qty was beyond what the source had on hand when it was sent.
  over_qty integer not null default 0 check (over_qty >= 0),
  -- Filled in when received.
  qty_received integer null check (qty_received is null or qty_received >= 0),
  qty_short integer null check (qty_short is null or qty_short >= 0),
  -- The stock movements this line wrote.
  out_movement text null,
  in_movement text null,
  return_movement text null,
  loss_movement text null,
  unique (shop_id, id),
  unique (shop_id, transfer_id, line_no),
  constraint stock_transfer_lines_transfer_fkey foreign key (shop_id, transfer_id) references stock_transfers (shop_id, id),
  constraint stock_transfer_lines_variant_fkey foreign key (shop_id, variant_id) references variants (shop_id, id),
  constraint stock_transfer_lines_kind_check check (line_kind = 'variant' and variant_id is not null),
  constraint stock_transfer_lines_received_check check (qty_received is null or qty_received <= qty)
);
create unique index stock_transfer_lines_variant_key on stock_transfer_lines (shop_id, transfer_id, variant_id) where variant_id is not null;

-- ---------------------------------------------------------------------------
-- Tenancy plumbing: stamp, write gate, row-level security, reads only for `stock`
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['transfer_counters', 'stock_transfers', 'stock_transfer_lines'] loop
    execute format('create trigger aa_stamp_shop before insert or update on %I for each row execute function app.stamp_shop()', t);
    execute format('create trigger ab_assert_writable before insert or update or delete on public.%I
                      for each row execute function app.writable_trigger()', t);
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on %I from public, anon, authenticated', t);
  end loop;
  foreach t in array array['stock_transfers', 'stock_transfer_lines'] loop
    execute format('create policy shop_isolation on %I for select to authenticated
                    using (shop_id = (select app.active_shop_id()) and shop_id = any ((select app.admin_shop_ids())::uuid[]))', t);
    execute format('create policy stock_read on %I as restrictive for select to authenticated using ((select app.has_bo_permission(%L)))', t, 'stock');
    execute format('grant select on %I to authenticated', t);
  end loop;
end
$$;
-- (transfer_counters: row-level security on, no policy and no grant: only the server functions touch it.)

-- ---------------------------------------------------------------------------
-- Rules that hold however the rows are written
-- ---------------------------------------------------------------------------
-- A transfer: the number and origin never change, a status only moves forward, a final one never changes, and the contents
-- (outlets, remark) change only while it is a draft.
create function app.transfer_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'rejected: a transfer is cancelled, never deleted';
  end if;
  if new.transfer_no is distinct from old.transfer_no or new.request_id is distinct from old.request_id or new.created_at is distinct from old.created_at
     or new.created_by is distinct from old.created_by then
    raise exception 'rejected: the number and origin of a transfer cannot change';
  end if;
  if old.status in ('received', 'cancelled') then
    raise exception 'rejected: a % transfer cannot change', old.status;
  end if;
  if new.status is distinct from old.status and not (
       (old.status = 'draft' and new.status in ('sent', 'cancelled'))
    or (old.status = 'sent' and new.status in ('received', 'cancelled'))) then
    raise exception 'rejected: a % transfer cannot become %', old.status, new.status;
  end if;
  if old.status <> 'draft' and (new.from_outlet_id is distinct from old.from_outlet_id or new.to_outlet_id is distinct from old.to_outlet_id
                                or new.remark is distinct from old.remark) then
    raise exception 'rejected: only a draft can be edited';
  end if;
  return new;
end
$$;
create trigger ac_transfer_guard before update or delete on stock_transfers for each row execute function app.transfer_guard();

-- Lines: contents change only while the transfer is a draft; once sent only the receiving fields and the movement references fill in.
create function app.transfer_line_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_status text;
  v_shop uuid := coalesce(new.shop_id, old.shop_id);
  v_tr uuid := coalesce(new.transfer_id, old.transfer_id);
begin
  select status into v_status from stock_transfers where shop_id = v_shop and id = v_tr;
  if tg_op = 'UPDATE' and v_status = 'sent' then
    if new.line_kind is distinct from old.line_kind or new.variant_id is distinct from old.variant_id or new.sold_by is distinct from old.sold_by
       or new.qty is distinct from old.qty or new.unit_cost_sen is distinct from old.unit_cost_sen or new.over_qty is distinct from old.over_qty
       or new.transfer_id is distinct from old.transfer_id or new.out_movement is distinct from old.out_movement then
      raise exception 'rejected: a sent transfer cannot be edited';
    end if;
    return new;
  end if;
  if v_status is distinct from 'draft' then
    raise exception 'rejected: only a draft can be edited';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end
$$;
create trigger ac_transfer_line_guard before insert or update or delete on stock_transfer_lines for each row execute function app.transfer_line_guard();

revoke all on function app.transfer_guard(), app.transfer_line_guard() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- What is in transit: the lines of sent transfers, by variant and route. Shop on-hand (the sum of every outlet) plus this is the
-- shop's whole stock; the goods are in no outlet's on-hand while they travel. Read with the same row-level security as the
-- tables (the `stock` permission).
-- ---------------------------------------------------------------------------
create view stock_in_transit with (security_invoker = true) as
select t.shop_id, l.variant_id, t.from_outlet_id, t.to_outlet_id, sum(l.qty)::integer as qty, count(distinct t.id)::integer as transfers
from stock_transfers t
join stock_transfer_lines l on l.shop_id = t.shop_id and l.transfer_id = t.id
where t.status = 'sent'
group by t.shop_id, l.variant_id, t.from_outlet_id, t.to_outlet_id;
revoke all on stock_in_transit from public, anon, authenticated;
grant select on stock_in_transit to authenticated;

-- ---------------------------------------------------------------------------
-- Audit: the transfer's own audit rows are written by the RPCs (send, receive, cancel).
-- ---------------------------------------------------------------------------
