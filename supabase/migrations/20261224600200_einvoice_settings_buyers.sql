-- E-invoice supplier settings, buyer details (back office and counter) and their validation.
-- The formats checked here are the ones we are sure of (MSIC 5 digits, Malaysian postcode 5 digits, NRIC 12 digits, state code
-- list, an email shape). The TIN shape is deliberately loose; SST, BRN and phone formats are not confirmed.

create function app.ei_text(p jsonb, k text, p_max integer) returns text
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
declare
  v text;
begin
  if p -> k is null or jsonb_typeof(p -> k) = 'null' then
    return '';
  end if;
  if jsonb_typeof(p -> k) <> 'string' then
    raise exception 'rejected: bad payload';
  end if;
  v := btrim(p ->> k);
  if char_length(v) > p_max then
    raise exception 'rejected: % is too long', k;
  end if;
  return v;
end
$$;

-- What is wrong with a buyer's formats (not whether it is complete), or null.
create function app.ei_format_problem(p_tin text, p_id_type text, p_id_no text, p_email text, p_postcode text, p_state text,
                                      p_country text) returns text
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select case
    when p_tin <> '' and p_tin !~ '^[A-Z]{1,3}[0-9]{8,13}$' then 'TIN should be letters followed by digits'
    when p_id_type = 'NRIC' and p_id_no <> '' and p_id_no !~ '^[0-9]{12}$' then 'NRIC (MyKad) number is 12 digits'
    when p_id_type <> 'NRIC' and p_id_no <> '' and p_id_no !~ '^[A-Za-z0-9 /-]{1,20}$' then 'ID number has characters that are not allowed'
    when p_id_type = '' and p_id_no <> '' then 'choose the ID type'
    when p_email <> '' and p_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then 'email does not look right'
    when p_country = 'MYS' and p_postcode <> '' and p_postcode !~ '^[0-9]{5}$' then 'postcode is 5 digits'
    when p_state <> '' and p_state !~ '^(0[1-9]|1[0-7])$' then 'unknown state'
  end
$$;

create function app.ei_mask(v text) returns text
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$ select case when v = '' then '' else '****' || case when char_length(v) > 6 then right(v, 4) else '' end end $$;

-- ---------------------------------------------------------------------------
-- Settings
-- ---------------------------------------------------------------------------
create function public.bo_einvoice_settings() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
begin
  perform require_owner();
  perform app.assert_bo_permission('einvoice');
  return jsonb_build_object(
    'supplier', (select to_jsonb(s) - 'shop_id' - 'updated_at' from einvoice_settings s where s.shop_id = v_shop),
    'outlets', coalesce((select jsonb_agg(to_jsonb(o) - 'shop_id' - 'updated_at') from einvoice_outlets o where o.shop_id = v_shop), '[]'::jsonb),
    -- What the shop already typed in its receipt settings, to start the form from.
    'prefill', (select jsonb_build_object('supplier_name', business_name, 'sst_no', sst_no, 'phone', phone) from settings where shop_id = v_shop));
end
$$;

create function public.bo_einvoice_settings_save(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  n einvoice_settings;
  o einvoice_settings;
  v_before jsonb;
  v_after jsonb;
begin
  perform require_owner();
  perform app.assert_bo_permission('einvoice');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  perform app.assert_shop_writable(v_shop);
  n.shop_id := v_shop;
  n.supplier_name := app.ei_text(p, 'supplier_name', 300);
  n.tin := upper(app.ei_text(p, 'tin', 20));
  n.reg_type := coalesce(nullif(app.ei_text(p, 'reg_type', 10), ''), 'BRN');
  n.reg_no := upper(app.ei_text(p, 'reg_no', 20));
  n.sst_no := app.ei_text(p, 'sst_no', 35);
  n.ttx_no := app.ei_text(p, 'ttx_no', 35);
  n.msic_code := app.ei_text(p, 'msic_code', 5);
  n.business_activity := app.ei_text(p, 'business_activity', 300);
  n.tax_type := coalesce(nullif(app.ei_text(p, 'tax_type', 2), ''), '02');
  n.address1 := app.ei_text(p, 'address1', 150);
  n.address2 := app.ei_text(p, 'address2', 150);
  n.city := app.ei_text(p, 'city', 50);
  n.postcode := app.ei_text(p, 'postcode', 5);
  n.state_code := app.ei_text(p, 'state_code', 2);
  n.email := app.ei_text(p, 'email', 320);
  n.phone := app.ei_text(p, 'phone', 20);
  n.updated_at := now();
  if n.reg_type not in ('BRN', 'NRIC', 'PASSPORT', 'ARMY') or n.tax_type not in ('01', '02') then
    raise exception 'rejected: bad payload';
  end if;
  if n.tin <> '' and n.tin !~ '^[A-Z]{1,3}[0-9]{8,13}$' then
    raise exception 'rejected: TIN should be letters followed by digits';
  end if;
  if n.reg_type = 'NRIC' and n.reg_no <> '' and n.reg_no !~ '^[0-9]{12}$' then
    raise exception 'rejected: NRIC (MyKad) number is 12 digits';
  end if;
  if n.reg_no <> '' and n.reg_no !~ '^[A-Z0-9 /()-]{1,20}$' then
    raise exception 'rejected: registration number has characters that are not allowed';
  end if;
  if n.msic_code <> '' and n.msic_code !~ '^[0-9]{5}$' then
    raise exception 'rejected: MSIC code is 5 digits';
  end if;
  if n.postcode <> '' and n.postcode !~ '^[0-9]{5}$' then
    raise exception 'rejected: postcode is 5 digits';
  end if;
  if n.state_code <> '' and n.state_code !~ '^(0[1-9]|1[0-6])$' then
    raise exception 'rejected: unknown state';
  end if;
  if n.email <> '' and n.email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'rejected: email does not look right';
  end if;

  select * into o from einvoice_settings where shop_id = v_shop for update;
  delete from einvoice_settings where shop_id = v_shop;
  insert into einvoice_settings select n.*;
  select jsonb_object_agg(k, to_jsonb(o) -> k), jsonb_object_agg(k, to_jsonb(n) -> k) into v_before, v_after
    from jsonb_object_keys(to_jsonb(n)) k
   where k not in ('shop_id', 'updated_at') and (o.shop_id is null or to_jsonb(o) -> k is distinct from to_jsonb(n) -> k);
  if v_after is not null then
    -- A sole proprietor's registration number is their NRIC: masked in the audit trail.
    if n.reg_type = 'NRIC' and v_after ? 'reg_no' then v_after := v_after || jsonb_build_object('reg_no', app.ei_mask(n.reg_no)); end if;
    if o.reg_type = 'NRIC' and v_before ? 'reg_no' then v_before := v_before || jsonb_build_object('reg_no', app.ei_mask(o.reg_no)); end if;
    perform app.audit_write(v_shop, 'einvoice.settings', 'einvoice_settings', 'settings',
                            case when o.shop_id is null then null else v_before end, v_after);
  end if;
  return jsonb_build_object('status', 'ok');
end
$$;

-- p: { outlet_id, address1, ... } sets the outlet's own address; an empty address1 removes it (the shop's is used again).
create function public.bo_einvoice_outlet_save(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_outlet uuid;
  v1 text; v2 text; vc text; vp text; vs text; vph text;
begin
  perform require_owner();
  perform app.assert_bo_permission('einvoice');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  perform app.assert_shop_writable(v_shop);
  v_outlet := app.po_uuid(p, 'outlet_id');
  if v_outlet is null then
    raise exception 'rejected: unknown outlet';
  end if;
  perform app.assert_outlet(v_shop, v_outlet);
  v1 := app.ei_text(p, 'address1', 150);
  if v1 = '' then
    delete from einvoice_outlets where shop_id = v_shop and outlet_id = v_outlet;
    if found then
      perform app.audit_write(v_shop, 'einvoice.outlet_address', 'outlet', v_outlet::text, null, '{"removed": true}'::jsonb);
    end if;
    return jsonb_build_object('status', 'ok');
  end if;
  v2 := app.ei_text(p, 'address2', 150);
  vc := app.ei_text(p, 'city', 50);
  vp := app.ei_text(p, 'postcode', 5);
  vs := app.ei_text(p, 'state_code', 2);
  vph := app.ei_text(p, 'phone', 20);
  if vc = '' then raise exception 'rejected: enter the city'; end if;
  if vp !~ '^[0-9]{5}$' then raise exception 'rejected: postcode is 5 digits'; end if;
  if vs !~ '^(0[1-9]|1[0-6])$' then raise exception 'rejected: choose the state'; end if;
  insert into einvoice_outlets (shop_id, outlet_id, address1, address2, city, postcode, state_code, phone)
  values (v_shop, v_outlet, v1, v2, vc, vp, vs, vph)
  on conflict (shop_id, outlet_id) do update set address1 = excluded.address1, address2 = excluded.address2, city = excluded.city,
    postcode = excluded.postcode, state_code = excluded.state_code, phone = excluded.phone, updated_at = now();
  perform app.audit_write(v_shop, 'einvoice.outlet_address', 'outlet', v_outlet::text, null,
    jsonb_build_object('address1', v1, 'address2', v2, 'city', vc, 'postcode', vp, 'state_code', vs, 'phone', vph));
  return jsonb_build_object('status', 'ok');
end
$$;

-- ---------------------------------------------------------------------------
-- Buyer details typed at the counter, arriving with the sale. A sale is never refused over them (the money was taken):
-- anything unusable is cut to size and kept, and the export refuses it until it is fixed in the back office.
-- ---------------------------------------------------------------------------
create function app.ei_save_counter_buyer(p_shop uuid, p_sale text, b jsonb) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  t record;
  v_id_type text;
  v_state text;
  v_country text;
begin
  if jsonb_typeof(b) is distinct from 'object' then
    return;
  end if;
  v_id_type := upper(left(btrim(coalesce(b ->> 'id_type', '')), 10));
  if v_id_type not in ('BRN', 'NRIC', 'PASSPORT', 'ARMY') then v_id_type := ''; end if;
  v_state := left(btrim(coalesce(b ->> 'state_code', '')), 2);
  if v_state !~ '^(0[1-9]|1[0-7])$' then v_state := ''; end if;
  v_country := upper(left(btrim(coalesce(b ->> 'country_code', '')), 3));
  if v_country !~ '^[A-Z]{3}$' then v_country := 'MYS'; end if;
  insert into sale_buyers (shop_id, sale_id, name, tin, id_type, id_no, email, phone, address1, address2, city, postcode,
                           state_code, country_code, source)
  values (p_shop, p_sale,
          left(btrim(coalesce(b ->> 'name', '')), 300), upper(left(btrim(coalesce(b ->> 'tin', '')), 20)), v_id_type,
          left(btrim(coalesce(b ->> 'id_no', '')), 20), left(btrim(coalesce(b ->> 'email', '')), 320),
          left(btrim(coalesce(b ->> 'phone', '')), 20), left(btrim(coalesce(b ->> 'address1', '')), 150),
          left(btrim(coalesce(b ->> 'address2', '')), 150), left(btrim(coalesce(b ->> 'city', '')), 50),
          left(btrim(coalesce(b ->> 'postcode', '')), 10), v_state, v_country, 'counter')
  on conflict (shop_id, sale_id) do nothing;
exception when others then
  raise warning 'buyer details of sale % skipped: %', p_sale, sqlstate;
end
$$;

select app.patch_function_text('public.sync_push_sale(jsonb)'::regprocedure,
$f$perform app.kitchen_accept_sale(v_shop, p);$f$,
$f$perform app.ei_save_counter_buyer(v_shop, s->>'id', p -> 'buyer');
  perform app.kitchen_accept_sale(v_shop, p);$f$);

-- ---------------------------------------------------------------------------
-- Buyer details in the back office
-- ---------------------------------------------------------------------------
-- Sales by receipt number (p_text, any date) or, without it, the sales of the month that have buyer details.
create function public.bo_einvoice_sales(p_month date, p_text text default null) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_from date;
  v_text text := upper(btrim(coalesce(p_text, '')));
begin
  perform require_owner();
  perform app.assert_bo_permission('einvoice');
  if p_month is null and v_text = '' then
    raise exception 'rejected: bad range';
  end if;
  v_from := date_trunc('month', p_month)::date;
  return coalesce((
    select jsonb_agg(x.j order by x.created_at desc, x.id)
    from (
      select s.created_at, s.id, jsonb_build_object(
               'saleId', s.id, 'receiptNo', s.receipt_no, 'date', to_char(s.business_date, 'YYYY-MM-DD'), 'totalSen', s.total_sen,
               'voided', s.status <> 'completed', 'outletId', s.outlet_id,
               'buyerName', b.name, 'hasBuyer', b.sale_id is not null,
               'exported', exists (select 1 from einvoice_export_items i where i.shop_id = v_shop and i.sale_id = s.id)) as j
      from sales s
      left join sale_buyers b on b.shop_id = v_shop and b.sale_id = s.id
      where s.shop_id = v_shop
        and case when v_text = '' then b.sale_id is not null and s.business_date >= v_from and s.business_date < v_from + interval '1 month'
                 else position(v_text in s.receipt_no) > 0 end
      order by s.created_at desc, s.id
      limit 200) x), '[]'::jsonb);
end
$$;

create function public.bo_einvoice_buyer(p_sale_id text) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
begin
  perform require_owner();
  perform app.assert_bo_permission('einvoice');
  if not exists (select 1 from sales where shop_id = v_shop and id = p_sale_id) then
    raise exception 'rejected: unknown sale';
  end if;
  return jsonb_build_object(
    'buyer', (select to_jsonb(b) - 'shop_id' - 'sale_id' - 'created_at' - 'updated_at' from sale_buyers b
              where b.shop_id = v_shop and b.sale_id = p_sale_id),
    'exported', exists (select 1 from einvoice_export_items where shop_id = v_shop and sale_id = p_sale_id));
end
$$;

-- p: { sale_id, name, tin, id_type, id_no, email, phone, address1, address2, city, postcode, state_code, country_code }
-- or { sale_id, remove: true }. Refused once the sale has been exported.
create function public.bo_einvoice_buyer_save(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
  v_sale sales;
  b sale_buyers;
  v_problem text;
  v_had boolean;
begin
  perform require_owner();
  perform app.assert_bo_permission('einvoice');
  if jsonb_typeof(p) is distinct from 'object' then
    raise exception 'rejected: bad payload';
  end if;
  perform app.assert_shop_writable(v_shop);
  -- Also taken by the export, so a sale cannot be exported while its buyer changes.
  perform pg_advisory_xact_lock(7420010, hashtext(v_shop::text));
  select * into v_sale from sales where shop_id = v_shop and id = p ->> 'sale_id';
  if v_sale.id is null then
    raise exception 'rejected: unknown sale';
  end if;
  if exists (select 1 from einvoice_export_items where shop_id = v_shop and sale_id = v_sale.id) then
    raise exception 'rejected: sale already exported';
  end if;
  v_had := exists (select 1 from sale_buyers where shop_id = v_shop and sale_id = v_sale.id);
  if coalesce((p ->> 'remove')::boolean, false) then
    delete from sale_buyers where shop_id = v_shop and sale_id = v_sale.id;
    if v_had then
      perform app.audit_write(v_shop, 'einvoice.buyer_remove', 'sale', v_sale.id, null, jsonb_build_object('receipt_no', v_sale.receipt_no));
    end if;
    return jsonb_build_object('status', 'ok');
  end if;
  b.name := app.ei_text(p, 'name', 300);
  b.tin := upper(app.ei_text(p, 'tin', 20));
  b.id_type := upper(app.ei_text(p, 'id_type', 10));
  b.id_no := app.ei_text(p, 'id_no', 20);
  b.email := app.ei_text(p, 'email', 320);
  b.phone := app.ei_text(p, 'phone', 20);
  b.address1 := app.ei_text(p, 'address1', 150);
  b.address2 := app.ei_text(p, 'address2', 150);
  b.city := app.ei_text(p, 'city', 50);
  b.postcode := app.ei_text(p, 'postcode', 10);
  b.state_code := app.ei_text(p, 'state_code', 2);
  b.country_code := upper(coalesce(nullif(app.ei_text(p, 'country_code', 3), ''), 'MYS'));
  if b.name = '' then
    raise exception 'rejected: enter the buyer name';
  end if;
  if b.id_type not in ('', 'BRN', 'NRIC', 'PASSPORT', 'ARMY') or b.country_code !~ '^[A-Z]{3}$' then
    raise exception 'rejected: bad payload';
  end if;
  v_problem := app.ei_format_problem(b.tin, b.id_type, b.id_no, b.email, b.postcode, b.state_code, b.country_code);
  if v_problem is not null then
    raise exception 'rejected: %', v_problem;
  end if;
  insert into sale_buyers (shop_id, sale_id, name, tin, id_type, id_no, email, phone, address1, address2, city, postcode,
                           state_code, country_code, source)
  values (v_shop, v_sale.id, b.name, b.tin, b.id_type, b.id_no, b.email, b.phone, b.address1, b.address2, b.city, b.postcode,
          b.state_code, b.country_code, 'backoffice')
  on conflict (shop_id, sale_id) do update set name = excluded.name, tin = excluded.tin, id_type = excluded.id_type,
    id_no = excluded.id_no, email = excluded.email, phone = excluded.phone, address1 = excluded.address1,
    address2 = excluded.address2, city = excluded.city, postcode = excluded.postcode, state_code = excluded.state_code,
    country_code = excluded.country_code, source = 'backoffice', updated_at = now();
  -- Personal data stays out of the audit trail: only masked numbers, never the name, address, email or phone.
  perform app.audit_write(v_shop, case when v_had then 'einvoice.buyer_update' else 'einvoice.buyer_add' end, 'sale', v_sale.id, null,
    jsonb_build_object('receipt_no', v_sale.receipt_no, 'tin', app.ei_mask(b.tin), 'id_type', b.id_type, 'id_no', app.ei_mask(b.id_no)));
  return jsonb_build_object('status', 'ok');
end
$$;

revoke all on function app.ei_text(jsonb, text, integer), app.ei_format_problem(text, text, text, text, text, text, text),
  app.ei_mask(text), app.ei_save_counter_buyer(uuid, text, jsonb),
  public.bo_einvoice_settings(), public.bo_einvoice_settings_save(jsonb), public.bo_einvoice_outlet_save(jsonb),
  public.bo_einvoice_sales(date, text), public.bo_einvoice_buyer(text), public.bo_einvoice_buyer_save(jsonb)
  from public, anon, authenticated;
grant execute on function public.bo_einvoice_settings(), public.bo_einvoice_settings_save(jsonb), public.bo_einvoice_outlet_save(jsonb),
  public.bo_einvoice_sales(date, text), public.bo_einvoice_buyer(text), public.bo_einvoice_buyer_save(jsonb) to authenticated;

select app.apply_permission_gates();
