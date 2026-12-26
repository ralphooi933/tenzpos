-- The daily report. The Edge Function runs as service_role and calls only the three
-- report_* functions below; nothing here is reachable by a signed-in user except the owner's
-- read of report_runs (so Settings can show delivery history).
-- Days are Asia/Kuala_Lumpur days. A sale belongs to its business_date, a refund (a void is one)
-- to the MYT date of its created_at, a stock movement to the MYT date of its created_at.

-- ---------------------------------------------------------------------------
-- Delivery records: one row per (day, version). Version 1 is the normal report, later versions are
-- "Updated report" emails or owner resends. sent and incomplete (sent with a warning) both count as delivered.
-- ---------------------------------------------------------------------------
create table report_runs (
  business_date date not null,
  version integer not null check (version >= 1),
  kind text not null check (kind in ('scheduled', 'updated', 'resend')),
  status text not null check (status in ('sending', 'sent', 'incomplete', 'failed')),
  attempts integer not null default 1,
  data_hash text null,
  warnings text[] not null default '{}',
  error text null,
  provider_response jsonb null,
  started_at timestamptz not null default now(),
  finished_at timestamptz null,
  primary key (business_date, version)
);

alter table report_runs enable row level security;
create policy owner_select on report_runs for select using (is_owner());
-- Written only by report_claim and report_finish (security definer). Take back the platform's default grants.
revoke all on report_runs from public, anon, authenticated;
grant select on report_runs to authenticated;

-- ---------------------------------------------------------------------------
-- Claim a run. The only way a row is made, so "one report per day" is a database fact:
-- the advisory lock serialises every claim for a date, and the row it inserts or reclaims is the claim.
-- Returns { claimed, version, attempts, reason }.
-- ---------------------------------------------------------------------------
create function report_claim(
  p_date date,
  p_kind text,
  p_data_hash text default null,
  p_allow_new boolean default true,
  p_now timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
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
  perform pg_advisory_xact_lock(hashtext('report_claim:' || p_date::text));

  select * into v_latest from report_runs where business_date = p_date order by version desc limit 1;
  v_fresh_sending := found and v_latest.status = 'sending' and v_latest.started_at > p_now - c_stale;
  v_delivered := exists (select 1 from report_runs where business_date = p_date and status in ('sent', 'incomplete'));

  if p_kind = 'scheduled' then
    if v_delivered then
      return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'already sent');
    end if;
    if v_latest.business_date is null then
      if not coalesce(p_allow_new, true) then
        return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'not due');
      end if;
      insert into report_runs (business_date, version, kind, status, started_at)
      values (p_date, 1, 'scheduled', 'sending', p_now);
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
     where business_date = p_date and version = v_latest.version;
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
       where business_date = p_date and version = v_latest.version;
      return jsonb_build_object('claimed', true, 'version', v_latest.version, 'attempts', v_latest.attempts + 1, 'reason', 'claimed');
    end if;
    if v_latest.business_date is null or v_latest.status not in ('sent', 'incomplete')
       or p_data_hash is null or v_latest.data_hash is not distinct from p_data_hash then
      return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'unchanged');
    end if;
    if v_latest.version >= c_max_version then
      return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'version cap');
    end if;
    insert into report_runs (business_date, version, kind, status, data_hash, started_at)
    values (p_date, v_latest.version + 1, 'updated', 'sending', null, p_now);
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
     where business_date = p_date and version = v_latest.version;
    return jsonb_build_object('claimed', true, 'version', v_latest.version, 'attempts', v_latest.attempts + 1, 'reason', 'claimed');
  end if;
  if coalesce(v_latest.version, 0) >= c_max_version then
    return jsonb_build_object('claimed', false, 'version', null, 'attempts', null, 'reason', 'version cap');
  end if;
  insert into report_runs (business_date, version, kind, status, started_at)
  values (p_date, coalesce(v_latest.version, 0) + 1, 'resend', 'sending', p_now);
  return jsonb_build_object('claimed', true, 'version', coalesce(v_latest.version, 0) + 1, 'attempts', 1, 'reason', 'claimed');
end
$$;

-- Record the outcome of a claimed run. Only a sending row can be finished.
create function report_finish(
  p_date date,
  p_version integer,
  p_status text,
  p_error text,
  p_response jsonb,
  p_data_hash text,
  p_warnings text[]
) returns void
language plpgsql security definer set search_path = public, pg_temp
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
   where business_date = p_date and version = p_version and status = 'sending';
  if not found then
    raise exception 'rejected: not sending';
  end if;
end
$$;

-- UTC instant as ISO text with milliseconds, which JavaScript's Date parses.
create function report_iso(p_ts timestamptz) returns text
language sql immutable set search_path = public, pg_temp
as $$ select to_char(p_ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') $$;

-- ---------------------------------------------------------------------------
-- Every figure and detail row of one MYT day. Lists are ordered by time then id, so the same data
-- always gives the same JSON (the report fingerprint depends on that).
-- Quantities in wastage, mark-downs and stock-ins are positive units; detail.stockMovements keep their sign.
-- Refund rows in detail are negative (qty, sen), so a column sums to the day's net.
-- ---------------------------------------------------------------------------
create function report_snapshot(p_date date, p_now timestamptz default now()) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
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

  v_summary := sales_summary_core(p_date, p_date) -> 0;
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
      'name', coalesce((select business_name from settings where id = 'settings'), ''),
      'sstEnabled', coalesce((select sst_enabled from settings where id = 'settings'), false)),
    'summary', v_summary,
    -- top_items_core names a line "Item Variant" (the back office); the report writes "Item - Variant"
    -- everywhere, like the stock lists.
    'topItems', coalesce((
      select jsonb_agg(t.e || jsonb_build_object('name', coalesce(n.name, t.e ->> 'name')) order by t.ord)
      from jsonb_array_elements(top_items_core(p_date, p_date, 5)) with ordinality as t(e, ord)
      left join lateral (
        -- the names as printed on that day's sale lines, like top_items_core, only with the dash
        select max(l.item_name || ' - ' || l.variant_name) as name
        from sale_lines l join sales sl on sl.id = l.sale_id
        where l.variant_id = t.e ->> 'variantId' and sl.business_date = p_date
      ) n on true
    ), '[]'::jsonb),
    'manualDiscounts', coalesce((
      select jsonb_agg(
        jsonb_build_object('receiptNo', s.receipt_no, 'sen', s.manual_discount_sen, 'reasons', to_jsonb(s.manual_discount_reasons))
        order by s.created_at, s.id)
      from sales s where s.business_date = p_date and s.manual_discount_sen > 0
    ), '[]'::jsonb),
    'preorders', jsonb_build_object(
      'takenCount', (select count(*) from preorders p where p.created_at >= v_start and p.created_at < v_end),
      'takenSen', coalesce((
        select sum(s.total_sen)::bigint from preorders p join sales s on s.id = p.sale_id
        where p.created_at >= v_start and p.created_at < v_end), 0),
      'collectedCount', (
        select count(distinct m.ref_id) from stock_movements m
        where m.type = 'preorder_collect' and m.ref_id is not null and m.created_at >= v_start and m.created_at < v_end),
      'cancelledCount', (
        select count(*) from preorders p
        where p.status = 'cancelled' and p.updated_at >= v_start and p.updated_at < v_end)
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
      from shifts sh left join staff st on st.id = sh.opened_by
      where sh.opened_at < v_end
        and (sh.closed_at is null or sh.closed_at >= v_start)
    ), '[]'::jsonb),
    'openShift', exists (
      select 1 from shifts where opened_at < v_end and (closed_at is null or closed_at >= v_end)
    ),
    'stock', jsonb_build_object(
      'wastage', coalesce((
        select jsonb_agg(
          jsonb_build_object('item', i.name || ' - ' || v.name, 'qty', abs(m.qty),
                             'costSen', abs(m.qty)::bigint * coalesce(m.unit_cost_sen, 0), 'reason', m.reason)
          order by m.created_at, m.id)
        from stock_movements m join variants v on v.id = m.variant_id join items i on i.id = v.item_id
        where m.type = 'disposal' and m.created_at >= v_start and m.created_at < v_end
      ), '[]'::jsonb),
      'markdowns', coalesce((
        select jsonb_agg(jsonb_build_object('item', i.name || ' - ' || v.name, 'qty', abs(m.qty)) order by m.created_at, m.id)
        from stock_movements m join variants v on v.id = m.variant_id join items i on i.id = v.item_id
        where m.type = 'markdown_out' and m.created_at >= v_start and m.created_at < v_end
      ), '[]'::jsonb),
      'stockIns', coalesce((
        select jsonb_agg(
          jsonb_build_object('item', i.name || ' - ' || v.name, 'type', m.type, 'qty', m.qty,
                             'costSen', m.qty::bigint * coalesce(m.unit_cost_sen, 0))
          order by m.created_at, m.id)
        from stock_movements m join variants v on v.id = m.variant_id join items i on i.id = v.item_id
        where m.type in ('supplier_in', 'baked_in') and m.created_at >= v_start and m.created_at < v_end
      ), '[]'::jsonb),
      'low', coalesce((
        select jsonb_agg(
          jsonb_build_object('item', l.item_name || ' - ' || l.name, 'available', l.available, 'threshold', l.low_stock_threshold)
          order by l.item_name, l.name, l.variant_id)
        from stock_levels l where l.active and l.low and l.on_hand >= 0
      ), '[]'::jsonb),
      'negative', coalesce((
        select jsonb_agg(
          jsonb_build_object('item', l.item_name || ' - ' || l.name, 'onHand', l.on_hand)
          order by l.item_name, l.name, l.variant_id)
        from stock_levels l where l.active and l.on_hand < 0
      ), '[]'::jsonb)
    ),
    'devices', coalesce((
      select jsonb_agg(
        jsonb_build_object('deviceId', d.device_id, 'reportedAt', report_iso(d.reported_at),
                           'pendingActions', d.pending_actions, 'problems', d.problems)
        order by d.device_id)
      from device_status d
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
          where s.business_date = p_date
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
          where r.created_at >= v_start and r.created_at < v_end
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
          from sales s left join staff st on st.id = s.staff_id
          where s.business_date = p_date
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
          from refunds r join sales s on s.id = r.sale_id left join staff st on st.id = r.staff_id
          where r.created_at >= v_start and r.created_at < v_end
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
        left join staff st on st.id = m.staff_id
        where m.created_at >= v_start and m.created_at < v_end
      ), '[]'::jsonb)
    )
  );
end
$$;

revoke execute on function report_claim(date, text, text, boolean, timestamptz) from public, anon, authenticated;
revoke execute on function report_finish(date, integer, text, text, jsonb, text, text[]) from public, anon, authenticated;
revoke execute on function report_snapshot(date, timestamptz) from public, anon, authenticated;
revoke execute on function report_iso(timestamptz) from public, anon, authenticated;
grant execute on function report_claim(date, text, text, boolean, timestamptz) to service_role;
grant execute on function report_finish(date, integer, text, text, jsonb, text, text[]) to service_role;
grant execute on function report_snapshot(date, timestamptz) to service_role;
