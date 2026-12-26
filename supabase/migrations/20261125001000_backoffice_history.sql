-- History is kept for ever until the owner deletes it on purpose.
-- The purge is recorded in history_purges, which is in the change log, so every tablet applies the
-- same rules to its own copy. Stock on hand never changes: the deleted movements are folded into
-- one carry-forward adjustment per variant.

create table history_purges (
  id text primary key,
  before_date date not null,
  requested_at timestamptz not null default now(),
  counts jsonb not null default '{}'
);

create trigger history_purges_log_change after insert or update or delete on history_purges
  for each row execute function log_change();

alter table history_purges enable row level security;
create policy owner_read on history_purges for select using (is_owner());

-- Written only by bo_delete_history (security definer): the owner can read the record, no more.
revoke all on history_purges from public, anon, authenticated;
grant select on history_purges to authenticated;

-- The sales a purge removed, kept so that a refund or pre-order that arrives for one later can be
-- told apart from one for a sale that never existed (see begin_action below). Never synced.
create table purged_sales (
  sale_id text primary key,
  purge_id text not null,
  purged_at timestamptz not null default now()
);
alter table purged_sales enable row level security;
create policy owner_read on purged_sales for select using (is_owner());
revoke all on purged_sales from public, anon, authenticated;
grant select on purged_sales to authenticated;

-- begin_action again, plus the purged-sale answer above.
create or replace function begin_action(p jsonb, p_kind text) returns jsonb
language plpgsql set search_path = public, pg_temp
as $$
declare
  v_dev text := require_device();
  v_id uuid;
  a sync_actions;
  k text;
  v jsonb;
  e jsonb;
  v_purged text;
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
    -- A refund is only ever the tablet's own sale. A pre-order may point at a back-office sale
    -- only when it is that sale's own existing back-office pre-order.
    select 1 from sales
    where id = p->'refund'->>'sale_id' and device_id <> v_dev
  ) or exists (
    select 1 from sales s
    where s.id = p->'preorder'->>'sale_id' and s.device_id <> v_dev
      and not (s.device_id = 'BO' and exists (
        select 1 from preorders o
        where o.id = p->'preorder'->>'id' and o.device_id = 'BO' and o.sale_id = s.id
      ))
  ) or exists (
    -- (A sale may name any device's pre-order: Collect & pay can run on another tablet, and a real
    -- sale is never refused. sync_push_sale settles the order.)
    select 1 from preorders where id = p->'preorder'->>'id' and device_id not in (v_dev, 'BO')
  ) then
    raise exception 'rejected: wrong device';
  end if;

  -- A refund or pre-order for a sale that a history purge removed cannot be applied. The action is
  -- answered 'rejected' (permanent: the client moves it to its problems), kept as the result so a
  -- replay gets the same answer, and handed to the owner as a flag holding the payload. This is a
  -- returned result and not an exception, because an exception would roll the flag back.
  select ps.sale_id into v_purged from purged_sales ps
  where ps.sale_id in (p->'refund'->>'sale_id', p->'preorder'->>'sale_id') limit 1;
  if v_purged is not null then
    insert into owner_flags (kind, device_id, record_id, detail)
    values ('refund_after_purge', v_dev, v_purged,
            jsonb_build_object('action', p_kind, 'payload', p - 'action_id'));
    return finish_action(p, p_kind, jsonb_build_object('status', 'rejected', 'reason', 'sale purged'));
  end if;
  return null;
end
$$;

-- Deletes the history before p.before_date (a MYT date, at least one day before today).
-- p = { request_id, before_date, confirm, staff_id }. Rules, in order: owner only, the typed
-- confirmation, a replay by request_id, every active tablet synced and clean, then the deletion.
-- Kept always: catalog, staff, settings, sync_actions (so a late replay is still a duplicate),
-- owner_flags, device_receipt_seq, open shifts and open pre-orders with their payment sales.
create function bo_delete_history(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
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
  perform pg_advisory_xact_lock(7420002);
  if exists (select 1 from history_purges where id = v_req) then
    return jsonb_build_object('status', 'duplicate');
  end if;

  -- Nothing left to sync: every tablet that is not revoked reported within 15 minutes (the owner
  -- opens the tablet and taps Sync now first) with nothing waiting and no problems. A tablet that never reported fails too.
  if exists (
    select 1
    from app_users a
    left join device_status s on s.device_id = a.device_id
    where a.role = 'device' and a.revoked_at is null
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
  where s.created_at < v_cutoff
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
  delete from preorders where status = 'cancelled' and sale_id is null and updated_at < v_cutoff;
  get diagnostics v_m = row_count;
  v_counts := v_counts || jsonb_build_object('preorders', v_n + v_m);

  -- Closed shifts from before the cutoff that nothing remaining points at.
  select coalesce(array_agg(sh.id), '{}') into v_shifts
  from shifts sh
  where sh.closed_at is not null and sh.closed_at < v_cutoff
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
        where created_at < v_cutoff group by variant_id having sum(qty) <> 0) m;
  get diagnostics v_carried = row_count;
  delete from stock_movements where created_at < v_cutoff;
  get diagnostics v_n = row_count;
  v_counts := v_counts || jsonb_build_object('stock_movements', v_n, 'carried_forward', v_carried);

  insert into history_purges (id, before_date, counts) values (v_req, v_date, v_counts);
  return jsonb_build_object('status', 'ok', 'counts', v_counts);
end
$$;

revoke execute on function bo_delete_history(jsonb) from public, anon;
grant execute on function bo_delete_history(jsonb) to authenticated;
