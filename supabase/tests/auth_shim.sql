-- Test-only shim for PGlite. Real Supabase already provides all of this:
-- the API roles, the auth schema with auth.users, and auth.uid().
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin;
  end if;
end $$;

create schema if not exists auth;

create table if not exists auth.users (
  id uuid primary key,
  email text,
  email_confirmed_at timestamptz default now()
);

create or replace function auth.uid() returns uuid
language sql stable
as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

-- The claims of the current caller, as far as the tests need them: the subject and its email.
-- (Real Supabase reads them from the request's JWT.)
create or replace function auth.jwt() returns jsonb
language sql stable
as $$ select jsonb_build_object('sub', auth.uid(), 'email', (select u.email from auth.users u where u.id = auth.uid())) $$;

grant usage on schema auth to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant execute on function auth.jwt() to anon, authenticated, service_role;
