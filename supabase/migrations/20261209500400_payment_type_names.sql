-- Payment type names are unique ignoring case AND runs of spaces ("Bank  Transfer" = "Bank Transfer").
--
-- A before-write trigger stores the name trimmed with every run of whitespace collapsed to one space, and the unique index
-- compares that collapsed form. Names already stored are collapsed here; a name that then collides with another of the shop
-- gets the start of its type id appended so nothing is lost and the index can be built.

create function app.payment_type_name_clean() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  new.name := btrim(regexp_replace(new.name, '\s+', ' ', 'g'));
  return new;
end
$$;
revoke all on function app.payment_type_name_clean() from public, anon, authenticated;

drop index payment_types_name_idx;

-- (The guard triggers allow a name change; the new trigger below is not yet in place, so collapse by hand.)
update payment_types set name = btrim(regexp_replace(name, '\s+', ' ', 'g')) where name <> btrim(regexp_replace(name, '\s+', ' ', 'g'));
update payment_types p
   set name = left(p.name, 23) || ' (' || left(p.id, 4) || ')'
 where exists (select 1 from payment_types q
                where q.shop_id = p.shop_id and lower(q.name) = lower(p.name) and q.id < p.id);

create unique index payment_types_name_idx on payment_types (shop_id, lower(name));
create trigger aa_payment_type_name_clean before insert or update on payment_types
  for each row execute function app.payment_type_name_clean();
