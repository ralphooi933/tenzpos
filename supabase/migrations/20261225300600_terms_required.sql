-- On the hosted service no shop is made without accepting the current terms, whoever calls the database.

-- Must equal TERMS_VERSION in src/shared/terms.ts (tests/server/shop-terms.test.ts). New terms: a new migration.
create function app.terms_version() returns text
language sql immutable set search_path = pg_catalog
as $$ select '2026-12-24'::text $$;

-- How create_shop knows it was called by create_shop_accepting: a row for this transaction that no API role can write
-- (a session setting would not do, because a caller can set those).
create table app.terms_accepting (
  txid bigint primary key
);
revoke all on app.terms_accepting from public, anon, authenticated, service_role;

revoke all on function app.terms_version() from public, anon, authenticated, service_role;

-- A self-hosted server has no terms. The second exception is the test harness: a superuser login, which an API request
-- never is (it logs in as authenticator), with a flag only the harness sets.
create function app.terms_ok() returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  delete from app.terms_accepting where txid = txid_current();
  return found
    or (select c.billing_mode from app.deployment_config c) = 'selfhost'
    or (session_user in ('postgres', 'supabase_admin') and current_setting('app.test_no_terms', true) = 'on');
end
$$;
revoke all on function app.terms_ok() from public, anon, authenticated, service_role;

select app.patch_function_text('public.create_shop(text)'::regprocedure,
  $find$-- Serialise one user's creations$find$,
  $new$if not app.terms_ok() then
    raise exception 'rejected: terms not accepted';
  end if;
  -- Serialise one user's creations$new$);

create or replace function public.create_shop_accepting(p_name text, p_terms_version text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_id uuid;
begin
  if p_terms_version = app.terms_version() then
    insert into app.terms_accepting (txid) values (txid_current()) on conflict do nothing;
  end if;
  -- create_shop first: it says who may not make a shop, and refuses a hosted shop without the row above.
  v_id := create_shop(p_name);
  if p_terms_version is distinct from app.terms_version() then
    raise exception 'rejected: terms not accepted';
  end if;
  update shops set terms_version = p_terms_version, terms_accepted_at = now(), terms_accepted_by = auth.uid() where id = v_id;
  return v_id;
end
$$;
