-- Adding store credit and points, running the points expiry, reading the members' totals and changing pre-orders each ask
-- for their permission, as the screens do: being a back-office manager is not enough.
do $$
declare
  r record;
begin
  for r in select * from (values
    ('public.bo_member_credit(jsonb)'), ('public.bo_member_points_adjust(jsonb)'),
    ('public.bo_expire_points()'), ('public.bo_members_summary(timestamptz)')) as v (sig) loop
    perform app.patch_function_text(r.sig::regprocedure,
      E'  if not is_owner() then\n    raise exception ''rejected: not owner'';\n  end if;',
      E'  if not is_owner() then\n    raise exception ''rejected: not owner'';\n  end if;\n  perform app.assert_bo_permission(''members'');');
  end loop;
  for r in select * from (values
    ('public.bo_create_preorder(jsonb)'), ('public.bo_update_preorder(jsonb)'), ('public.bo_cancel_preorder(jsonb)')) as v (sig) loop
    perform app.patch_function_text(r.sig::regprocedure,
      E'perform require_owner();', E'perform require_owner();\n  perform app.assert_bo_permission(''edit_preorders'');');
  end loop;
end
$$;

-- The same person could also write tables directly through the API. Loyalty rules and tiers ask for 'members'.
create trigger ac_bo_permission before insert or update or delete on loyalty_settings
  for each row execute function app.bo_permission_trigger('members');
create trigger ac_bo_permission before insert or update or delete on member_tiers
  for each row execute function app.bo_permission_trigger('members');

-- Money and its records are written only by the server's own functions, which check who asks and that the totals add up.
-- No screen writes these tables directly, so nobody signed in may.
revoke insert, update, delete on sales, sale_lines, refunds, refund_lines, shifts, cash_movements, preorders, sync_actions,
  device_receipt_seq from anon, authenticated;

-- The dashboard only ticks a flag off.
revoke insert, delete on owner_flags from anon, authenticated;
create policy owner_flags_permission on owner_flags as restrictive for update to authenticated
  using ((select app.has_bo_permission('reports'))) with check ((select app.has_bo_permission('reports')));
