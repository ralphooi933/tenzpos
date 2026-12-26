-- Product photos: a public-read Storage bucket the back office uploads item images to. Only the
-- owner (is_owner(), the same check as every table's RLS) may insert, update or delete files;
-- anyone can read, so the tablet's <img src> needs no sign-in. The file's public URL is saved in
-- items.photo_url.
--
-- Guarded: plain Postgres (and the PGlite test server) has no storage schema, only Supabase does.
do $$
begin
  if to_regclass('storage.buckets') is null or to_regclass('storage.objects') is null then
    raise notice 'storage schema not present: skipping product-photos bucket';
    return;
  end if;

  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('product-photos', 'product-photos', true, 2097152, array['image/png', 'image/jpeg', 'image/webp'])
  on conflict (id) do update
    set public = true, file_size_limit = 2097152, allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp'];

  create policy product_photos_public_read on storage.objects
    for select to anon, authenticated using (bucket_id = 'product-photos');
  create policy product_photos_owner_insert on storage.objects
    for insert to authenticated with check (bucket_id = 'product-photos' and public.is_owner());
  create policy product_photos_owner_update on storage.objects
    for update to authenticated
    using (bucket_id = 'product-photos' and public.is_owner())
    with check (bucket_id = 'product-photos' and public.is_owner());
  create policy product_photos_owner_delete on storage.objects
    for delete to authenticated using (bucket_id = 'product-photos' and public.is_owner());
end
$$;
