-- Sweep over everything created so far: nothing in public or app is executable by anon or authenticated
-- except the explicit allowlist below, matched by exact signature (the client-facing RPCs and the helpers row-level security calls). Everything else
-- (internal helpers, triggers, billing, report and service functions) is revoked from public, anon and authenticated.
-- service_role keeps whatever it was granted. tests/server/grant-audit.test.ts re-checks this against its own copy of the list.
-- Also pins search_path = pg_catalog, public, pg_temp on every security definer function of ours (billing keeps '').

do $$
declare
  allowed text[] := array[
    'public.accept_invites()',
    'app.active_shop_id()',
    'app.admin_shop_ids()',
    'app.current_shop_ids()',
    'app.photo_path_writable(text)',
    'public.bo_adjust_stock(jsonb)',
    'public.bo_campaign_analytics(text)',
    'public.bo_cancel_preorder(jsonb)',
    'public.bo_count_sales_before(date)',
    'public.bo_create_preorder(jsonb)',
    'public.bo_dashboard(date,date,text,text)',
    'public.bo_delete_history(jsonb)',
    'public.bo_edit_shift(jsonb)',
    'public.bo_import_items(jsonb)',
    'public.bo_list_devices()',
    'public.bo_provision_device(text,text)',
    'public.bo_sales_series(date,date,text,text,text,text,text)',
    'public.bo_sales_summary(date,date)',
    'public.bo_save_campaign(jsonb,jsonb)',
    'public.bo_save_item(jsonb)',
    'public.bo_search_sales(date,date,text,boolean,integer,integer,text,text)',
    'public.bo_top_items(date,date,integer)',
    'public.bo_update_preorder(jsonb)',
    'public.bo_whoami()',
    'public.claim_first_owner(text,text,jsonb)',
    'public.create_shop(text)',
    'public.invite_member(uuid,text,text)',
    'public.is_owner()',
    'public.latest_app_release()',
    'public.list_members(uuid)',
    'public.provision_device(uuid,text)',
    'public.require_device()',
    'public.revoke_device(text)',
    'public.set_active_shop(uuid)',
    'public.sync_bootstrap()',
    'public.sync_pull(bigint,integer)',
    'public.sync_push_cash(jsonb)',
    'public.sync_push_catalog_item(jsonb)',
    'public.sync_push_category_order(jsonb)',
    'public.sync_push_item_rename(jsonb)',
    'public.sync_push_preorder(jsonb)',
    'public.sync_push_refund(jsonb)',
    'public.sync_push_sale(jsonb)',
    'public.sync_push_shift(jsonb)',
    'public.sync_push_stock(jsonb)',
    'public.sync_report(jsonb)'];
  f record;
begin
  -- Exact schema-qualified signatures, so an overload that is not listed is revoked.
  for f in
    select p.oid::regprocedure as sig, n.nspname || '.' || p.proname || '(' || pg_catalog.replace(pg_catalog.oidvectortypes(p.proargtypes), ', ', ',') || ')' as sigtxt, n.nspname, p.proname, p.prosecdef, p.proconfig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname in ('public', 'app') and p.prokind = 'f'
       and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', f.sig);
    if f.sigtxt = any (allowed) then
      execute format('grant execute on function %s to authenticated', f.sig);
    end if;
    if (f.prosecdef or f.proname = 'preorder_moves_forward') and f.proname not like 'billing\_%'
       and not (coalesce(f.proconfig, '{}') @> array['search_path=pg_catalog, public, pg_temp']) then
      execute format('alter function %s set search_path = pg_catalog, public, pg_temp', f.sig);
    end if;
  end loop;
end
$$;

-- Functions made from now on start with no API access.
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;
alter default privileges in schema app revoke execute on functions from public, anon, authenticated;
