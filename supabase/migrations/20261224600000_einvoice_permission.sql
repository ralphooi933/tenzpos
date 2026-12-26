-- The `einvoice` back-office permission (the MyInvois export). Added the same way as `purchasing`
-- (20261210200000): one more row in permission_catalogue (src/domain/permissions.ts is the TypeScript copy), and the Manager
-- role of every existing shop is given it. A new shop's Manager role is built from the whole catalogue.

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
  ('purchasing', 'backoffice', 'Suppliers and purchase orders'),
  ('einvoice', 'backoffice', 'E-invoice export')
) as v (key, scope, label);

update shop_roles
   set permissions = array_append(permissions, 'einvoice')
 where preset = 'manager' and not ('einvoice' = any (permissions));
