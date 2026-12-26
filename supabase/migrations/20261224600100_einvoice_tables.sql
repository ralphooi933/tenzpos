-- E-invoice (MyInvois) export tables.
--
--   einvoice_settings      the supplier (shop) details an e-invoice needs, one row per shop.
--   einvoice_outlets       an outlet's own address, when it differs from the shop's.
--   sale_buyers            the buyer details of a sale. PERSONAL DATA (TIN, ID number, address ...): no table access for the API
--                          roles, never in change_log or sync_pull, never in audit rows except masked. It goes with its sale
--                          (history clean-up) through the cascading foreign key.
--   einvoice_exports, einvoice_export_docs, einvoice_export_items
--                          the log of what was exported, by whom and when. It holds document numbers, amounts and a hash,
--                          no buyer details. Deliberately NOT under the write gate: a lapsed shop may still export (read).

create table einvoice_settings (
  shop_id uuid primary key references shops (id) on delete cascade,
  supplier_name text not null default '' check (char_length(supplier_name) <= 300),
  tin text not null default '' check (char_length(tin) <= 20),
  reg_type text not null default 'BRN' check (reg_type in ('BRN', 'NRIC', 'PASSPORT', 'ARMY')),
  reg_no text not null default '' check (char_length(reg_no) <= 20),
  sst_no text not null default '' check (char_length(sst_no) <= 35),
  ttx_no text not null default '' check (char_length(ttx_no) <= 35),
  msic_code text not null default '' check (msic_code = '' or msic_code ~ '^[0-9]{5}$'),
  business_activity text not null default '' check (char_length(business_activity) <= 300),
  -- LHDN tax type of the shop's SST: 01 Sales Tax, 02 Service Tax.
  tax_type text not null default '02' check (tax_type in ('01', '02')),
  address1 text not null default '' check (char_length(address1) <= 150),
  address2 text not null default '' check (char_length(address2) <= 150),
  city text not null default '' check (char_length(city) <= 50),
  postcode text not null default '' check (postcode = '' or postcode ~ '^[0-9]{5}$'),
  state_code text not null default '' check (state_code = '' or state_code ~ '^(0[1-9]|1[0-6])$'),
  email text not null default '' check (char_length(email) <= 320),
  phone text not null default '' check (char_length(phone) <= 20),
  updated_at timestamptz not null default now()
);

create table einvoice_outlets (
  shop_id uuid not null references shops (id) on delete cascade,
  outlet_id uuid not null,
  address1 text not null check (btrim(address1) <> '' and char_length(address1) <= 150),
  address2 text not null default '' check (char_length(address2) <= 150),
  city text not null check (btrim(city) <> '' and char_length(city) <= 50),
  postcode text not null check (postcode ~ '^[0-9]{5}$'),
  state_code text not null check (state_code ~ '^(0[1-9]|1[0-6])$'),
  phone text not null default '' check (char_length(phone) <= 20),
  updated_at timestamptz not null default now(),
  primary key (shop_id, outlet_id),
  constraint einvoice_outlets_outlet_id_fkey foreign key (shop_id, outlet_id) references outlets (shop_id, id) on delete cascade
);

create table sale_buyers (
  shop_id uuid not null references shops (id) on delete cascade,
  sale_id text not null,
  name text not null default '' check (char_length(name) <= 300),
  tin text not null default '' check (char_length(tin) <= 20),
  id_type text not null default '' check (id_type in ('', 'BRN', 'NRIC', 'PASSPORT', 'ARMY')),
  id_no text not null default '' check (char_length(id_no) <= 20),
  email text not null default '' check (char_length(email) <= 320),
  phone text not null default '' check (char_length(phone) <= 20),
  address1 text not null default '' check (char_length(address1) <= 150),
  address2 text not null default '' check (char_length(address2) <= 150),
  city text not null default '' check (char_length(city) <= 50),
  postcode text not null default '' check (char_length(postcode) <= 10),
  state_code text not null default '' check (state_code = '' or state_code ~ '^(0[1-9]|1[0-7])$'),
  country_code text not null default 'MYS' check (country_code ~ '^[A-Z]{3}$'),
  source text not null default 'backoffice' check (source in ('counter', 'backoffice')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (shop_id, sale_id),
  constraint sale_buyers_sale_id_fkey foreign key (shop_id, sale_id) references sales (shop_id, id) on delete cascade
);

create table einvoice_exports (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id) on delete cascade,
  month date not null check (extract(day from month) = 1),
  outlet_id uuid null,
  created_at timestamptz not null default now(),
  created_by uuid null references auth.users (id) on delete set null,
  created_by_label text not null default '',
  doc_count integer not null check (doc_count >= 0),
  payable_sen bigint not null,
  unique (shop_id, id),
  constraint einvoice_exports_outlet_id_fkey foreign key (shop_id, outlet_id) references outlets (shop_id, id)
);
create index einvoice_exports_month_idx on einvoice_exports (shop_id, month, created_at);

create table einvoice_export_docs (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references shops (id) on delete cascade,
  export_id uuid not null,
  doc_key text not null,
  doc_no text not null,
  kind text not null check (kind in ('invoice', 'consolidated', 'credit_note')),
  outlet_id uuid not null,
  payable_sen bigint not null,
  content_hash text not null,
  unique (shop_id, id),
  unique (shop_id, export_id, doc_key),
  constraint einvoice_export_docs_export_id_fkey foreign key (shop_id, export_id) references einvoice_exports (shop_id, id) on delete cascade,
  constraint einvoice_export_docs_outlet_id_fkey foreign key (shop_id, outlet_id) references outlets (shop_id, id)
);
create index einvoice_export_docs_key_idx on einvoice_export_docs (shop_id, doc_key);

create table einvoice_export_items (
  shop_id uuid not null references shops (id) on delete cascade,
  doc_id uuid not null,
  sale_id text not null,
  refund_id text null,
  constraint einvoice_export_items_doc_id_fkey foreign key (shop_id, doc_id) references einvoice_export_docs (shop_id, id) on delete cascade,
  constraint einvoice_export_items_sale_id_fkey foreign key (shop_id, sale_id) references sales (shop_id, id) on delete cascade,
  constraint einvoice_export_items_refund_id_fkey foreign key (shop_id, refund_id) references refunds (shop_id, id) on delete cascade
);
create index einvoice_export_items_sale_idx on einvoice_export_items (shop_id, sale_id);
create index einvoice_export_items_refund_idx on einvoice_export_items (shop_id, refund_id);
create index einvoice_export_items_doc_idx on einvoice_export_items (shop_id, doc_id);

do $$
declare
  t text;
begin
  foreach t in array array['einvoice_settings', 'einvoice_outlets', 'sale_buyers', 'einvoice_exports', 'einvoice_export_docs',
                           'einvoice_export_items'] loop
    execute format('create trigger aa_stamp_shop before insert or update on %I for each row execute function app.stamp_shop()', t);
    execute format('alter table %I enable row level security', t);
    -- No API access at all: every read and write goes through the bo_einvoice_* functions.
    execute format('revoke all on %I from public, anon, authenticated', t);
  end loop;
  foreach t in array array['einvoice_settings', 'einvoice_outlets', 'sale_buyers'] loop
    execute format('create trigger ab_assert_writable before insert or update or delete on public.%I
                      for each row execute function app.writable_trigger()', t);
  end loop;
end
$$;

