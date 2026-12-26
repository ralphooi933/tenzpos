-- The daily-report function asks whether this server is hosted or self-hosted: the Google Drive export (one set of
-- secrets for the whole server) is for self-host only.
create function public.deployment_billing_mode() returns text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$ select billing_mode from app.deployment_config $$;
revoke all on function public.deployment_billing_mode() from public, anon, authenticated;
grant execute on function public.deployment_billing_mode() to service_role;
