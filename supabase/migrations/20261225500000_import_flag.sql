-- Moving a Solo shop to a server (part 1 of 3): while the one function that imports a shop is writing, the triggers that
-- would post things a second time (points, credit, stock use, audit rows, change log, kitchen tickets ...) stand aside.
-- The history in the file already holds what they posted on the tablet.
--
-- "An import is writing" is a row for this transaction in a table no API role can touch (not a session setting, which a
-- caller could set). Only public.bo_import_commit writes it, and it removes it before it returns.

create table app.import_writing (
  txid bigint primary key,
  shop_id uuid not null
);
revoke all on app.import_writing from public, anon, authenticated, service_role;

create function app.import_shop() returns uuid
language sql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$ select shop_id from app.import_writing where txid = txid_current_if_assigned() $$;
revoke all on function app.import_shop() from public, anon, authenticated, service_role;

-- Every trigger function that must not run during an import. Its body gets one guard at the top; a later migration that
-- re-creates one of them must add the guard again (tests/server/import.test.ts lists them and checks).
-- The guard is never reached by a direct API write, so no role needs the right to run app.import_shop().
do $$
declare
  f text;
begin
  foreach f in array array[
    'app.audit_generic()', 'app.audit_cash()', 'app.audit_stock()', 'app.audit_shift()', 'app.audit_refund()',
    'app.audit_member_ledger()', 'app.audit_price_change()', 'public.shifts_audit()', 'app.staff_pin_guard()',
    'app.bo_permission_trigger()', 'public.log_change()', 'app.credit_ledger_apply()', 'app.points_ledger_apply()',
    'app.sales_loyalty_before()', 'app.sales_loyalty_after()', 'app.sales_loyalty_frozen()', 'app.sales_loyalty_void()',
    'app.sales_deposit()', 'app.sales_open_order()', 'app.sales_void_open_order()', 'app.sales_review_guard()',
    'app.member_tiers_changed()', 'app.members_set_tier()', 'app.touch_updated_at()', 'app.refunds_credit()',
    'app.refund_lines_loyalty()', 'app.refund_line_ingredients()', 'app.stock_movement_ingredients()',
    'app.kitchen_sweep_order_line()', 'app.kitchen_sweep_sale_line()', 'app.kitchen_sweep_void()',
    'app.kitchen_sale_voided()', 'app.kitchen_order_moved()', 'app.staff_default_role()', 'app.staff_role_guard()',
    'app.outlet_stamp()', 'app.guard_payment_type()', 'app.guard_outlet()', 'app.shop_roles_guard()',
    'app.shop_roles_escalation()', 'app.po_line_guard()', 'app.stocktake_line_guard()', 'app.transfer_line_guard()'
  ]
  loop
    perform app.patch_function_text(f::regprocedure, E'\nbegin\n', E'\nbegin\n' ||
      E'  if current_user not in (''anon'', ''authenticated'', ''authenticator'', ''service_role'') then\n' ||
      E'    if app.import_shop() is not null then\n' ||
      E'      if tg_level = ''STATEMENT'' or tg_when = ''AFTER'' then return null; end if;\n' ||
      E'      if tg_op = ''DELETE'' then return old; end if;\n' ||
      E'      return new;\n' ||
      E'    end if;\n' ||
      E'  end if;\n');
  end loop;
end
$$;

-- The shop stamp normally gives a new row the caller's active shop. During an import every row is for the shop being
-- imported into (the importer may own several), and nothing else.
select app.patch_function_text('app.stamp_shop()'::regprocedure, E'\nbegin\n', E'\nbegin\n' ||
  E'  if tg_op = ''INSERT'' and app.import_shop() is not null then\n' ||
  E'    if new.shop_id is distinct from app.import_shop() then raise exception ''rejected: wrong shop''; end if;\n' ||
  E'    return new;\n' ||
  E'  end if;\n');

-- The same-shop check says whether a value is another shop's id. In a file that could be used to guess ids that are not
-- UUIDs (UUIDs get new ones first), so during an import only UUIDs and nothing are taken as references.
select app.patch_function_text('app.check_tenant_refs()'::regprocedure,
$f$    foreach p in array v_parents loop
$f$,
$f$    if app.import_shop() is not null and exists (select 1 from unnest(v_vals) x
         where x <> '' and x !~ '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}') then
      raise exception 'rejected: an id in the file is not a proper id';
    end if;
    foreach p in array v_parents loop
$f$);

select app.apply_permission_gates();
