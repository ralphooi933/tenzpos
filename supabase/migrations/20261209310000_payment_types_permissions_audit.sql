-- Payment types follow the back-office permission and audit rules of the other settings.
--
-- This file sorts after 20261209200000-20261209200300 (roles, audit log) on purpose: it uses their app.bo_permission_trigger
-- and app.audit_generic, which do not exist earlier.
--
--  * Writing payment_types from the back office needs the "settings" permission, like settings and report_settings.
--  * Adding, renaming, switching off or reordering a payment type is audited (payment_type.create / .update).
--  * The receipt logo and footer QR live in settings: the existing settings audit trigger already records a change of
--    receipt_logo_url or receipt_qr_text (settings.update, with the changed columns).
--  * The new item fields (description, names, limits) and variant pricing fields are columns of items and variants, which
--    the catalog permission trigger already covers; bo_save_item and bo_import_items keep their catalog gate.

create trigger ac_bo_permission before insert or update on payment_types
  for each row execute function app.bo_permission_trigger('settings');

create trigger zz_audit after insert or update or delete on payment_types
  for each row execute function app.audit_generic('payment_type', 'payment_type');
