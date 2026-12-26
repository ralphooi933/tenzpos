-- Naming a manager is no proof that the manager allowed it: closing a shift over open tables goes unflagged only with the
-- proof signed by that manager's PIN (orders_override_proof). The close itself is still never refused.
select app.patch_function_text('public.sync_push_shift(jsonb)'::regprocedure,
$f$if not coalesce(app.staff_can(p ->> 'orders_override_by', 'refund'), false) then$f$,
$f$if not coalesce(app.staff_can(p ->> 'orders_override_by', 'refund')
         and app.verify_approval(p || jsonb_build_object('approval_proof', p -> 'orders_override_proof'), 'shift', p ->> 'orders_override_by'), false) then$f$);

select app.apply_permission_gates();
