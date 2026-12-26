-- Bookkeeping, part 1: the `bookkeeping` back-office permission. Added as `einvoice` was (20261224600000): one more
-- row in permission_catalogue (src/domain/permissions.ts is the TypeScript copy), and every existing Manager role is given it.
-- A new shop's Manager role is built from the whole catalogue. An owner always has it.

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
  ('einvoice', 'backoffice', 'E-invoice export'),
  ('members', 'backoffice', 'Members'),
  ('bookkeeping', 'backoffice', 'Bookkeeping')
) as v (key, scope, label);

update shop_roles
   set permissions = array_append(permissions, 'bookkeeping')
 where preset = 'manager' and not ('bookkeeping' = any (permissions));

select app.apply_permission_gates();
