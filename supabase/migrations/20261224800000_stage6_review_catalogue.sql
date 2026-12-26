-- 20261224700000 re-created permission_catalogue without `einvoice`. The whole list again, and a check that fails the
-- migration if a key is ever dropped.

create or replace view permission_catalogue as
select v.key::text as key, v.scope::text as scope, v.label::text as label
from (values
  ('sell', 'counter', 'Sell'),
  ('manual_discount', 'counter', 'Apply manual discount'),
  ('void_line', 'counter', 'Void a line before payment'),
  ('refund', 'counter', 'Refund or void a sale'),
  ('open_drawer', 'counter', 'Open the cash drawer without a sale'),
  ('cash_in_out', 'counter', 'Cash in and out'),
  ('close_shift', 'counter', 'Close the shift'),
  ('reprint_receipt', 'counter', 'Reprint a receipt'),
  ('stock_in', 'counter', 'Stock in'),
  ('markdown_wastage', 'counter', 'Mark down and wastage'),
  ('view_reports_tablet', 'counter', 'View reports on the tablet'),
  ('edit_preorders', 'counter', 'Edit and cancel pre-orders'),
  ('reservations', 'counter', 'Reservations and deposits'),
  ('catalog', 'backoffice', 'Catalog'),
  ('promotions', 'backoffice', 'Promotions'),
  ('stock', 'backoffice', 'Stock'),
  ('reports', 'backoffice', 'Reports'),
  ('staff', 'backoffice', 'Staff and roles'),
  ('settings', 'backoffice', 'Settings'),
  ('purchasing', 'backoffice', 'Suppliers and purchase orders'),
  ('einvoice', 'backoffice', 'E-invoice export')
) as v (key, scope, label);

do $do$
declare
  v_missing text;
begin
  select string_agg(k, ', ') into v_missing
  from unnest(array['sell', 'manual_discount', 'void_line', 'refund', 'open_drawer', 'cash_in_out', 'close_shift',
    'reprint_receipt', 'stock_in', 'markdown_wastage', 'view_reports_tablet', 'edit_preorders', 'reservations', 'catalog',
    'promotions', 'stock', 'reports', 'staff', 'settings', 'purchasing', 'einvoice']) k
  where not exists (select 1 from permission_catalogue c where c.key = k);
  if v_missing is not null then
    raise exception 'permission_catalogue is missing: %', v_missing;
  end if;
end
$do$;

-- The role guard again (off since 20261224650000), then every existing Manager role is given `einvoice` where it lacks it.
alter table shop_roles enable trigger ad_shop_roles_guard;

update shop_roles
   set permissions = array_append(permissions, 'einvoice')
 where preset = 'manager' and not ('einvoice' = any (permissions));
-- Roles changed while the guard was off are put back into catalogue order.
update shop_roles set permissions = permissions where preset in ('supervisor', 'manager');
