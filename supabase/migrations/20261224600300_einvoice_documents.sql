-- What goes into an e-invoice export for one month, and the log of exports.
--
-- app.ei_build works out the documents from the same rows the sales report reads, so the amounts agree to the sen:
--   * sales of the month (business date, voided ones included) with buyer details: one invoice each;
--   * the other sales: one consolidated invoice per outlet, its lines being runs of consecutive receipt numbers, split by SST rate;
--   * every refund and void of the month (by its own Malaysia day): a credit note that names the original document.
-- So (invoices - credit notes) = the report's net sales, and likewise for SST, service charge, rounding and sales before SST.
-- The TypeScript side (src/domain/einvoice.ts) turns each document into MyInvois UBL JSON; the field mapping lives there.

-- A new document checks that its number was never used by another one.
create index einvoice_export_docs_no_idx on einvoice_export_docs (shop_id, doc_no);

create function app.ei_supplier(p_shop uuid, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select (to_jsonb(s) - 'shop_id' - 'updated_at')
         || case when o.outlet_id is null then '{}'::jsonb else
              jsonb_build_object('address1', o.address1, 'address2', o.address2, 'city', o.city, 'postcode', o.postcode,
                                 'state_code', o.state_code, 'phone', coalesce(nullif(o.phone, ''), s.phone)) end
  from (select p_shop as sid) x
  join lateral (
    select * from einvoice_settings where shop_id = x.sid
    union all
    select (jsonb_populate_record(null::einvoice_settings, jsonb_build_object('shop_id', x.sid, 'supplier_name', '', 'tin', '',
              'reg_type', 'BRN', 'reg_no', '', 'sst_no', '', 'ttx_no', '', 'msic_code', '', 'business_activity', '', 'tax_type', '02',
              'address1', '', 'address2', '', 'city', '', 'postcode', '', 'state_code', '', 'email', '', 'phone', ''))).*
    where not exists (select 1 from einvoice_settings where shop_id = x.sid)
  ) s on true
  left join einvoice_outlets o on o.shop_id = p_shop and o.outlet_id = p_outlet
$$;

create function app.ei_line_name(p_item text, p_variant text, p_weight integer) returns text
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select case when p_variant = p_item or position(p_item in p_variant) = 1 then p_variant else p_item || ' ' || p_variant end
         || case when p_weight is null then '' else ' (' || p_weight || ' g)' end
$$;

create function app.ei_docs(p_shop uuid, p_month date, p_outlet uuid) returns jsonb
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  with cfg as (
    select coalesce((select sst_rate_bp from settings where shop_id = p_shop), 0) as rate,
           p_month as d_from, (p_month + interval '1 month')::date - 1 as d_to
  ),
  s as (
    select s.*, b.sale_id is not null as has_buyer,
           case when b.sale_id is null then null else to_jsonb(b) - 'shop_id' - 'sale_id' - 'source' - 'created_at' - 'updated_at' end as buyer
    from sales s
    left join sale_buyers b on b.shop_id = p_shop and b.sale_id = s.id
    where s.shop_id = p_shop and s.business_date between p_month and (select d_to from cfg)
      and (p_outlet is null or s.outlet_id = p_outlet)
  ),
  r as (
    select r.*, s.receipt_no, s.business_date as sale_date, s.outlet_id as sale_outlet, b.sale_id is not null as has_buyer,
           case when b.sale_id is null then null else to_jsonb(b) - 'shop_id' - 'sale_id' - 'source' - 'created_at' - 'updated_at' end as buyer,
           (r.created_at at time zone 'Asia/Kuala_Lumpur')::date as d,
           (select count(*) from refunds x where x.shop_id = p_shop and x.sale_id = r.sale_id
             and (x.created_at, x.id) <= (r.created_at, r.id)) as n
    from refunds r
    join sales s on s.id = r.sale_id and s.shop_id = p_shop
    left join sale_buyers b on b.shop_id = p_shop and b.sale_id = s.id
    where r.shop_id = p_shop and r.created_at >= app.myt_start(p_month) and r.created_at < app.myt_start((select d_to from cfg) + 1)
      and (p_outlet is null or r.outlet_id = p_outlet)
  ),
  -- The rate the service charge of a sale is taxed at: its lines', else the shop's.
  rates as (
    select x.sale_id, coalesce(nullif(max(l.sst_rate_bp), 0), (select rate from cfg)) as rate
    from (select id as sale_id from s union select sale_id from r) x
    join sale_lines l on l.shop_id = p_shop and l.sale_id = x.sale_id
    group by x.sale_id
  ),
  invoices as (
    select jsonb_build_object(
      'key', 'sale:' || s.id, 'kind', 'invoice', 'no', s.receipt_no, 'outletId', s.outlet_id,
      'periodStart', s.business_date, 'periodEnd', s.business_date, 'saleId', s.id, 'refundId', null, 'isVoid', false,
      'buyer', s.buyer, 'original', null,
      'lines', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'description', app.ei_line_name(l.item_name, l.variant_name, l.weight_g), 'qty', l.qty,
                 'unitPriceSen', l.unit_price_sen, 'grossSen', l.gross_sen, 'netSen', l.net_sen, 'sstSen', l.sst_sen,
                 'sstRateBp', l.sst_rate_bp, 'classification', '022') order by l.line_index, l.id)
        from sale_lines l where l.shop_id = p_shop and l.sale_id = s.id), '[]'::jsonb),
      'charges', case when s.service_charge_sen = 0 and s.service_charge_sst_sen = 0 then '[]'::jsonb else
        jsonb_build_array(jsonb_build_object(
          'rateBp', case when s.service_charge_sst_sen > 0 then (select rate from rates where sale_id = s.id) else 0 end,
          'amountSen', s.service_charge_sen, 'sstSen', s.service_charge_sst_sen)) end,
      'roundingSen', s.rounding_adjustment_sen, 'payableSen', s.total_sen,
      'receipts', jsonb_build_array(jsonb_build_object('saleId', s.id, 'refundId', null, 'receiptNo', s.receipt_no,
                                                       'date', s.business_date, 'payableSen', s.total_sen))) as doc,
      1 as ord, s.created_at, s.id
    from s where s.has_buyer
  ),
  c as (
    select s.*, split_part(s.receipt_no, '-', 1) as dev, split_part(s.receipt_no, '-', 2)::bigint as seq
    from s where not s.has_buyer
  ),
  runs as (
    select c.*, c.seq - row_number() over (partition by c.outlet_id, c.dev order by c.seq) as grp from c
  ),
  run_names as (
    select outlet_id, dev, grp, (array_agg(receipt_no order by seq))[1] as first_no,
           (array_agg(receipt_no order by seq desc))[1] as last_no, count(*) as n, min(seq) as first_seq
    from runs group by outlet_id, dev, grp
  ),
  run_lines as (
    select x.outlet_id, x.dev, x.grp, l.sst_rate_bp as rate, sum(l.net_sen)::bigint as net, sum(l.sst_sen)::bigint as sst
    from runs x join sale_lines l on l.shop_id = p_shop and l.sale_id = x.id
    group by x.outlet_id, x.dev, x.grp, l.sst_rate_bp
  ),
  cons_charges as (
    select outlet_id, jsonb_agg(jsonb_build_object('rateBp', rate, 'amountSen', amount, 'sstSen', sst) order by rate) as charges
    from (
      select c.outlet_id, case when c.service_charge_sst_sen > 0 then r.rate else 0 end as rate,
             sum(c.service_charge_sen)::bigint as amount, sum(c.service_charge_sst_sen)::bigint as sst
      from c left join rates r on r.sale_id = c.id
      where c.service_charge_sen <> 0 or c.service_charge_sst_sen <> 0
      group by 1, 2
    ) t group by outlet_id
  ),
  cons_receipts as (
    select outlet_id, sum(rounding_adjustment_sen)::bigint as rounding, sum(total_sen)::bigint as payable,
           min(business_date) as first_date, max(business_date) as last_date,
           jsonb_agg(jsonb_build_object('saleId', id, 'refundId', null, 'receiptNo', receipt_no, 'date', business_date,
                                        'payableSen', total_sen) order by dev, seq) as receipts
    from c group by outlet_id
  ),
  consolidated as (
    select jsonb_build_object(
      'key', 'cons:' || cr.outlet_id || ':' || to_char(p_month, 'YYYYMM'), 'kind', 'consolidated',
      'no', 'CONS-' || to_char(p_month, 'YYYYMM') || '-' || o.code, 'outletId', cr.outlet_id,
      'periodStart', p_month, 'periodEnd', (select d_to from cfg), 'saleId', null, 'refundId', null, 'isVoid', false,
      'buyer', null, 'original', null,
      'lines', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'description', case when n.n = 1 then 'Receipt ' || n.first_no else 'Receipts ' || n.first_no || ' to ' || n.last_no end,
                 'qty', 1, 'unitPriceSen', l.net, 'grossSen', l.net, 'netSen', l.net, 'sstSen', l.sst, 'sstRateBp', l.rate,
                 'classification', '004') order by n.dev, n.first_seq, l.rate)
        from run_lines l join run_names n on n.outlet_id = l.outlet_id and n.dev = l.dev and n.grp = l.grp
        where l.outlet_id = cr.outlet_id), '[]'::jsonb),
      'charges', coalesce(cc.charges, '[]'::jsonb),
      'roundingSen', cr.rounding, 'payableSen', cr.payable, 'receipts', cr.receipts) as doc,
      0 as ord, null::timestamptz as created_at, o.code as id
    from cons_receipts cr
    join outlets o on o.shop_id = p_shop and o.id = cr.outlet_id
    left join cons_charges cc on cc.outlet_id = cr.outlet_id
  ),
  credits as (
    select jsonb_build_object(
      'key', 'refund:' || r.id, 'kind', 'credit_note', 'no', 'CN-' || r.receipt_no || '-' || r.n, 'outletId', r.outlet_id,
      'periodStart', r.d, 'periodEnd', r.d, 'saleId', r.sale_id, 'refundId', r.id, 'isVoid', r.is_void,
      'buyer', r.buyer,
      'original', coalesce(
        (select jsonb_build_object('no', d.doc_no, 'kind', d.kind, 'exported', true)
           from einvoice_export_items i
           join einvoice_export_docs d on d.shop_id = p_shop and d.id = i.doc_id
           join einvoice_exports e on e.shop_id = p_shop and e.id = d.export_id
          where i.shop_id = p_shop and i.sale_id = r.sale_id and i.refund_id is null
          order by e.created_at desc, e.id limit 1),
        case when r.has_buyer then jsonb_build_object('no', r.receipt_no, 'kind', 'invoice', 'exported', false)
             else jsonb_build_object('no', 'CONS-' || to_char(r.sale_date, 'YYYYMM') || '-' || o.code, 'kind', 'consolidated',
                                     'exported', false) end)
        || jsonb_build_object('receiptNo', r.receipt_no, 'date', r.sale_date),
      'lines', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'description', app.ei_line_name(l.item_name, l.variant_name, null), 'qty', rl.qty,
                 'unitPriceSen', null, 'grossSen', rl.net_sen, 'netSen', rl.net_sen, 'sstSen', rl.sst_sen,
                 'sstRateBp', l.sst_rate_bp, 'classification', case when r.has_buyer then '022' else '004' end) order by l.line_index, l.id)
        from refund_lines rl join sale_lines l on l.shop_id = p_shop and l.id = rl.sale_line_id
        where rl.shop_id = p_shop and rl.refund_id = r.id), '[]'::jsonb),
      'charges', case when r.service_charge_sen = 0 and r.service_charge_sst_sen = 0 then '[]'::jsonb else
        jsonb_build_array(jsonb_build_object(
          'rateBp', case when r.service_charge_sst_sen > 0 then (select rate from rates where sale_id = r.sale_id) else 0 end,
          'amountSen', r.service_charge_sen, 'sstSen', r.service_charge_sst_sen)) end,
      'roundingSen', r.rounding_adjustment_sen, 'payableSen', r.total_sen,
      'receipts', jsonb_build_array(jsonb_build_object('saleId', r.sale_id, 'refundId', r.id, 'receiptNo', r.receipt_no,
                                                       'date', r.d, 'payableSen', r.total_sen))) as doc,
      2 as ord, r.created_at, r.id
    from r join outlets o on o.shop_id = p_shop and o.id = r.sale_outlet
  ),
  everything as (
    select * from consolidated union all select * from invoices union all select * from credits
  )
  select coalesce(jsonb_agg(
           doc || jsonb_build_object(
             'netSen', (select coalesce(sum((l ->> 'netSen')::bigint), 0) from jsonb_array_elements(doc -> 'lines') l),
             'chargeSen', (select coalesce(sum((x ->> 'amountSen')::bigint), 0) from jsonb_array_elements(doc -> 'charges') x),
             'sstSen', (select coalesce(sum((l ->> 'sstSen')::bigint), 0) from jsonb_array_elements(doc -> 'lines') l)
                     + (select coalesce(sum((x ->> 'sstSen')::bigint), 0) from jsonb_array_elements(doc -> 'charges') x))
           order by ord, created_at, id), '[]'::jsonb)
  from everything
$$;

-- What stops a buyer's invoice from being complete.
create function app.ei_buyer_problem(b jsonb) returns text
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select nullif(concat_ws('; ',
    case when b ->> 'name' = '' then 'name missing' end,
    case when b ->> 'id_type' = '' or b ->> 'id_no' = '' then 'ID type and number missing' end,
    case when b ->> 'tin' = '' and b ->> 'id_type' = 'BRN' then 'TIN missing (needed for a business)' end,
    case when b ->> 'phone' = '' then 'phone missing' end,
    case when b ->> 'address1' = '' then 'address missing' end,
    case when b ->> 'city' = '' then 'city missing' end,
    case when b ->> 'state_code' = '' then 'state missing' end,
    app.ei_format_problem(b ->> 'tin', b ->> 'id_type', b ->> 'id_no', b ->> 'email', b ->> 'postcode', b ->> 'state_code',
                          b ->> 'country_code')), '')
$$;

create function app.ei_supplier_problem(s jsonb) returns text
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select nullif(concat_ws(', ',
    case when s ->> 'supplier_name' = '' then 'business name' end,
    case when s ->> 'tin' = '' then 'TIN' end,
    case when s ->> 'reg_no' = '' then 'registration number' end,
    case when s ->> 'msic_code' = '' then 'MSIC code' end,
    case when s ->> 'business_activity' = '' then 'business activity' end,
    case when s ->> 'phone' = '' then 'phone' end,
    case when s ->> 'address1' = '' then 'address' end,
    case when s ->> 'city' = '' then 'city' end,
    case when s ->> 'postcode' = '' then 'postcode' end,
    case when s ->> 'state_code' = '' then 'state' end), '')
$$;

-- Everything the screen shows and the files are made from. p_month is the first day of a month.
create function app.ei_build(p_shop uuid, p_month date, p_outlet uuid) returns jsonb
language plpgsql stable set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_docs jsonb;
  v_suppliers jsonb;
  v_out jsonb := '[]'::jsonb;
  v_removed jsonb;
  v_problems jsonb := '[]'::jsonb;
  v_warnings jsonb := '[]'::jsonb;
  v_report jsonb;
  d jsonb;
  v_hash text;
  v_prev record;
  v_status text;
  v_no text;
  v_new_receipts integer;
  v_exported integer := 0;
  v_text text;
  v_last record;
  v_today date := (now() at time zone 'Asia/Kuala_Lumpur')::date;
  v_to date := (p_month + interval '1 month')::date - 1;
begin
  v_docs := app.ei_docs(p_shop, p_month, p_outlet);
  select coalesce(jsonb_object_agg(x.outlet, app.ei_supplier(p_shop, x.outlet::uuid)), '{}'::jsonb) into v_suppliers
    from (select distinct e ->> 'outletId' as outlet from jsonb_array_elements(v_docs) e) x;

  for v_text in
    select distinct app.ei_supplier_problem(value) from jsonb_each(v_suppliers) where app.ei_supplier_problem(value) is not null
  loop
    v_problems := v_problems || jsonb_build_object('saleId', null, 'where', 'Your business details', 'message', 'Missing: ' || v_text);
  end loop;

  for d in select value from jsonb_array_elements(v_docs) loop
    if jsonb_typeof(d -> 'buyer') = 'object' and app.ei_buyer_problem(d -> 'buyer') is not null then
      v_problems := v_problems || jsonb_build_object('saleId', d ->> 'saleId', 'where', 'Receipt ' || (d -> 'receipts' -> 0 ->> 'receiptNo'),
                                                     'message', app.ei_buyer_problem(d -> 'buyer'));
    end if;
    if d ->> 'kind' = 'consolidated' then
      for v_text in
        select x ->> 'receiptNo' from jsonb_array_elements(d -> 'receipts') x where (x ->> 'payableSen')::bigint > 1000000
      loop
        v_warnings := v_warnings || to_jsonb('Receipt ' || v_text || ' is over RM10,000 and has no buyer details. LHDN may require its own e-invoice.');
      end loop;
    elsif d ->> 'kind' = 'credit_note' and not (d -> 'original' ->> 'exported')::boolean
          and (d -> 'original' ->> 'date')::date < p_month then
      v_warnings := v_warnings || to_jsonb((d ->> 'no') || ' refers to ' || (d -> 'original' ->> 'no')
                      || ', which has not been exported yet. Export that month too.');
    end if;

    v_hash := md5(((d - 'original' - 'no') || jsonb_build_object('originalNo', d -> 'original' ->> 'no'))::text
                  || coalesce(v_suppliers -> (d ->> 'outletId'), 'null'::jsonb)::text);
    select x.doc_no, x.payable_sen, x.content_hash, e.created_at, e.created_by_label into v_prev
      from einvoice_export_docs x join einvoice_exports e on e.shop_id = p_shop and e.id = x.export_id
     where x.shop_id = p_shop and x.doc_key = d ->> 'key'
     order by e.created_at desc, e.id limit 1;
    select count(*) filter (where not seen), count(*) filter (where seen) into v_new_receipts, v_exported
      from (select exists (select 1 from einvoice_export_items i where i.shop_id = p_shop and i.sale_id = x ->> 'saleId'
                             and i.refund_id is not distinct from x ->> 'refundId') as seen
              from jsonb_array_elements(d -> 'receipts') x) q;
    v_status := case when v_prev.doc_no is null then 'new' when v_prev.content_hash = v_hash then 'unchanged' else 'changed' end;
    -- A number once exported stays with its document. A refund that syncs late with an earlier time would otherwise be given
    -- the number another credit note already went out with.
    v_no := coalesce(v_prev.doc_no, d ->> 'no');
    if v_prev.doc_no is null then
      while exists (select 1 from einvoice_export_docs x where x.shop_id = p_shop and x.doc_no = v_no and x.doc_key <> d ->> 'key') loop
        v_no := v_no || 'A';
      end loop;
    end if;
    v_out := v_out || (d || jsonb_build_object(
      'no', v_no, 'hash', v_hash, 'status', v_status, 'previousPayableSen', v_prev.payable_sen,
      'newReceipts', v_new_receipts, 'exportedReceipts', v_exported, 'lastExportedAt', v_prev.created_at,
      'lastExportedBy', v_prev.created_by_label));
  end loop;

  -- Documents an earlier export of this month had that there are no longer.
  select coalesce(jsonb_agg(jsonb_build_object('key', q.doc_key, 'no', q.doc_no, 'payableSen', q.payable_sen) order by q.doc_no), '[]'::jsonb)
    into v_removed
    from (select distinct on (x.doc_key) x.doc_key, x.doc_no, x.payable_sen
            from einvoice_export_docs x join einvoice_exports e on e.shop_id = p_shop and e.id = x.export_id
           where x.shop_id = p_shop and e.month = p_month and (p_outlet is null or x.outlet_id = p_outlet)
           order by x.doc_key, e.created_at desc) q
   where not exists (select 1 from jsonb_array_elements(v_docs) n where n ->> 'key' = q.doc_key);

  select jsonb_build_object(
           'netSen', coalesce(sum((e ->> 'netSen')::bigint), 0), 'sstSen', coalesce(sum((e ->> 'sstSen')::bigint), 0),
           'serviceChargeSen', coalesce(sum((e ->> 'serviceChargeSen')::bigint), 0),
           'roundingSen', coalesce(sum((e ->> 'roundingSen')::bigint), 0),
           'revenueSen', coalesce(sum((e ->> 'revenueSen')::bigint), 0))
    into v_report
    from jsonb_array_elements(sales_summary_core(p_shop, p_month, v_to, p_outlet)) e;

  if v_to >= v_today then
    v_warnings := v_warnings || to_jsonb('This month has not ended. Sales and refunds after this export will change the consolidated invoice.'::text);
  end if;

  select count(*) into v_exported from jsonb_array_elements(v_out) e where (e ->> 'exportedReceipts')::int > 0;
  select created_at, created_by_label into v_last from einvoice_exports
   where shop_id = p_shop and month = p_month and (p_outlet is null or outlet_id is null or outlet_id = p_outlet)
   order by created_at desc, id limit 1;

  return jsonb_build_object(
    'month', to_char(p_month, 'YYYY-MM'), 'outletId', p_outlet, 'documents', v_out, 'removed', v_removed, 'suppliers', v_suppliers,
    'problems', v_problems, 'warnings', v_warnings, 'report', v_report,
    'exported', jsonb_build_object(
      'receipts', (select coalesce(sum((e ->> 'exportedReceipts')::int), 0) from jsonb_array_elements(v_out) e),
      'documents', v_exported, 'lastAt', v_last.created_at, 'lastBy', v_last.created_by_label));
end
$$;

create function app.ei_check_month(p_month date) returns void
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_month is null or extract(day from p_month) <> 1 then
    raise exception 'rejected: bad range';
  end if;
end
$$;

create function public.bo_einvoice_preview(p_month date, p_outlet uuid default null) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
begin
  perform require_owner();
  perform app.assert_bo_permission('einvoice');
  perform app.assert_outlet(v_shop, p_outlet);
  perform app.ei_check_month(p_month);
  return app.ei_build(v_shop, p_month, p_outlet);
end
$$;

-- The preview, recorded as exported. Needs p_again when anything in it was exported before. Reading only as far as the shop's
-- data goes, so a lapsed shop can export too.
create function public.bo_einvoice_export(p_month date, p_outlet uuid default null, p_again boolean default false) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v jsonb;
  d jsonb;
  v_export uuid;
  v_doc uuid;
  v_payable bigint;
begin
  perform require_owner();
  perform app.assert_bo_permission('einvoice');
  perform app.assert_outlet(v_shop, p_outlet);
  perform app.ei_check_month(p_month);
  perform pg_advisory_xact_lock(7420010, hashtext(v_shop::text));
  v := app.ei_build(v_shop, p_month, p_outlet);
  if jsonb_array_length(v -> 'problems') > 0 then
    raise exception 'rejected: cannot export, % to fix (%: %)', jsonb_array_length(v -> 'problems'),
      v -> 'problems' -> 0 ->> 'where', v -> 'problems' -> 0 ->> 'message';
  end if;
  if jsonb_array_length(v -> 'documents') = 0 then
    raise exception 'rejected: nothing to export';
  end if;
  if (v -> 'exported' ->> 'receipts')::int > 0 and not coalesce(p_again, false) then
    raise exception 'rejected: already exported';
  end if;
  select coalesce(sum(case when e ->> 'kind' = 'credit_note' then -1 else 1 end * (e ->> 'payableSen')::bigint), 0) into v_payable
    from jsonb_array_elements(v -> 'documents') e;
  insert into einvoice_exports (shop_id, month, outlet_id, created_by, created_by_label, doc_count, payable_sen)
  values (v_shop, p_month, p_outlet, auth.uid(), coalesce((select email from auth.users where id = auth.uid()), ''),
          jsonb_array_length(v -> 'documents'), v_payable)
  returning id into v_export;
  for d in select value from jsonb_array_elements(v -> 'documents') loop
    insert into einvoice_export_docs (shop_id, export_id, doc_key, doc_no, kind, outlet_id, payable_sen, content_hash)
    values (v_shop, v_export, d ->> 'key', d ->> 'no', d ->> 'kind', (d ->> 'outletId')::uuid, (d ->> 'payableSen')::bigint, d ->> 'hash')
    returning id into v_doc;
    insert into einvoice_export_items (shop_id, doc_id, sale_id, refund_id)
    select v_shop, v_doc, x ->> 'saleId', x ->> 'refundId' from jsonb_array_elements(d -> 'receipts') x;
  end loop;
  perform app.audit_write(v_shop, 'einvoice.export', 'einvoice_export', v_export::text, null,
    jsonb_build_object('month', to_char(p_month, 'YYYY-MM'), 'outlet_id', p_outlet, 'documents', jsonb_array_length(v -> 'documents'),
                       'net_sen', v_payable, 'again', (v -> 'exported' ->> 'receipts')::int > 0));
  return v || jsonb_build_object('exportId', v_export, 'exportedAt', now());
end
$$;

create function public.bo_einvoice_history() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
begin
  perform require_owner();
  perform app.assert_bo_permission('einvoice');
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', e.id, 'month', to_char(e.month, 'YYYY-MM'), 'outletId', e.outlet_id, 'at', e.created_at,
                                        'by', e.created_by_label, 'documents', e.doc_count, 'netSen', e.payable_sen)
                     order by e.created_at desc, e.id)
    from (select * from einvoice_exports where shop_id = v_shop order by created_at desc, id limit 100) e), '[]'::jsonb);
end
$$;

revoke all on function app.ei_supplier(uuid, uuid), app.ei_line_name(text, text, integer), app.ei_docs(uuid, date, uuid),
  app.ei_buyer_problem(jsonb), app.ei_supplier_problem(jsonb), app.ei_build(uuid, date, uuid), app.ei_check_month(date),
  public.bo_einvoice_preview(date, uuid), public.bo_einvoice_export(date, uuid, boolean), public.bo_einvoice_history()
  from public, anon, authenticated;
grant execute on function public.bo_einvoice_preview(date, uuid), public.bo_einvoice_export(date, uuid, boolean),
  public.bo_einvoice_history() to authenticated;

select app.apply_permission_gates();
