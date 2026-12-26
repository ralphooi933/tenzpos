-- Tablet auto-update: a registry of web-bundle releases. The publish script (service role) inserts
-- rows; signed-in tablets read the newest non-withdrawn one through latest_app_release(). No client
-- role can write. The bundle zips live in the public app-updates Storage bucket.

create table app_releases (
  version text primary key check (version ~ '^\d+\.\d+\.\d+$'),
  bundle_url text not null,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  min_native_build int not null default 1,
  apk_url text,
  notes text not null default '',
  created_at timestamptz not null default now(),
  withdrawn boolean not null default false
);

alter table app_releases enable row level security;
revoke all on app_releases from public, anon, authenticated;
grant select on app_releases to authenticated;
create policy app_releases_select on app_releases for select to authenticated using (true);

create function latest_app_release() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'version', version,
    'bundle_url', bundle_url,
    'sha256', sha256,
    'min_native_build', min_native_build,
    'apk_url', apk_url)
  from app_releases
  where not withdrawn
  order by string_to_array(version, '.')::int[] desc
  limit 1
$$;
revoke all on function latest_app_release() from public, anon;
grant execute on function latest_app_release() to authenticated;

-- Guarded: plain Postgres (and the PGlite test server) has no storage schema, only Supabase does.
-- No storage policies: only the service role uploads; reads go through the public bucket URL.
do $$
begin
  if to_regclass('storage.buckets') is null then
    raise notice 'storage schema not present: skipping app-updates bucket';
    return;
  end if;

  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('app-updates', 'app-updates', true, 52428800, array['application/zip'])
  on conflict (id) do update
    set public = true, file_size_limit = 52428800, allowed_mime_types = array['application/zip'];
end
$$;
