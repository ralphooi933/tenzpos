-- The `purchasing` back-office permission (suppliers and purchase orders).
--
-- Added the same way as the other back-office permissions: one more row in the permission_catalogue view (src/domain/permissions.ts
-- is the TypeScript copy, a server test keeps the two equal). A new shop's Manager role is built from the whole catalogue
-- (app.seed_default_roles), so it has `purchasing` from the start; the Manager role of an existing shop is given it here.
-- Cashier and Supervisor are counter roles and do not get it. An owner, or a manager with no role override, has every
-- back-office permission; a manager limited to a custom role has it only if the role lists it.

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
  ('catalog', 'backoffice', 'Catalog'),
  ('promotions', 'backoffice', 'Promotions'),
  ('stock', 'backoffice', 'Stock'),
  ('reports', 'backoffice', 'Reports'),
  ('staff', 'backoffice', 'Staff and roles'),
  ('settings', 'backoffice', 'Settings'),
  ('purchasing', 'backoffice', 'Suppliers and purchase orders')
) as v (key, scope, label);

-- The Manager role of every existing shop (the guard trigger puts the list back in catalogue order).
update shop_roles
   set permissions = array_append(permissions, 'purchasing')
 where preset = 'manager' and not ('purchasing' = any (permissions));

-- A purchase order receipt writes its stock-in through app.po_post_stock (20261210200300). That function is allowed to write
-- stock_movements for a caller who holds `purchasing` but not `stock`: it raises a transaction-local flag around the insert, which
-- no API caller can set. Every other write to stock_movements keeps the `stock` permission.
select app.patch_function_text('app.bo_permission_trigger()'::regprocedure,
$find$  if app.device_shop_id() is null then$find$,
$repl$  if app.device_shop_id() is null
     and not (tg_table_name = 'stock_movements' and current_setting('app.po_receiving', true) = 'on') then$repl$);
