-- Replacing a table's code is how staff clear abuse, so the table's hourly count starts afresh with the new code.
select app.patch_function_text('public.bo_qr_table(jsonb)'::regprocedure,
$f$  perform app.audit_write(v_shop, 'qr.table_' || v_action, $f$,
$f$  if v_action = 'replace' then
    delete from qr_attempts where shop_id = v_shop and table_id = p ->> 'table_id';
  end if;
  perform app.audit_write(v_shop, 'qr.table_' || v_action, $f$);

select app.apply_permission_gates();
