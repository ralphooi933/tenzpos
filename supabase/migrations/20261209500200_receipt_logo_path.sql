-- The receipt logo is an object path in the shop's own folder, nothing else.
--
-- Free text would let a tampered or buggy client point every receipt at an external URL or another shop's picture, so
-- settings.receipt_logo_url holds only `<shop id>/<name>.png`: the object path inside the
-- product-photos bucket, under the shop's own folder (the storage policies already let an owner write only there). The back
-- office always converts the logo to PNG before uploading it. A tablet builds the public URL from its own server address.
--
-- A stored full URL of the shop's own folder is turned into its path; any other value is cleared.

update settings s
   set receipt_logo_url = case
         when s.receipt_logo_url ~ ('/storage/v1/object/public/product-photos/' || s.shop_id::text || '/[A-Za-z0-9_-]{1,80}\.png([?#].*)?$')
           then substring(s.receipt_logo_url from (s.shop_id::text || '/[A-Za-z0-9_-]{1,80}\.png'))
         else null end
 where s.receipt_logo_url is not null;

create function app.settings_logo_check() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.receipt_logo_url is not null and btrim(new.receipt_logo_url) = '' then
    new.receipt_logo_url := null;
  end if;
  if new.receipt_logo_url is not null
     and new.receipt_logo_url !~ ('^' || new.shop_id::text || '/[A-Za-z0-9_-]{1,80}\.png$') then
    raise exception 'rejected: the receipt logo must be an image in your shop''s own folder';
  end if;
  return new;
end
$$;
revoke all on function app.settings_logo_check() from public, anon, authenticated;
create trigger ae_settings_logo_check before insert or update on settings for each row execute function app.settings_logo_check();

-- The bucket keeps a size limit and the image types it accepts (set already by the photos migration; set here only if missing).
do $$
begin
  if to_regclass('storage.buckets') is not null then
    update storage.buckets
       set file_size_limit = coalesce(file_size_limit, 2097152),
           allowed_mime_types = coalesce(allowed_mime_types, array['image/png', 'image/jpeg', 'image/webp'])
     where id = 'product-photos';
  end if;
end
$$;
