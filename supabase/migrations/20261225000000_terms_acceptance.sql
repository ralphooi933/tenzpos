-- Acceptance of the hosted service's Terms of Service and Privacy Policy, recorded on the shop when it is created.
-- A shop made before this, or on a self-hosted server, has nulls.

alter table shops
  add column terms_version text null check (terms_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  add column terms_accepted_at timestamptz null,
  add column terms_accepted_by uuid null;

-- create_shop plus the acceptance, in one transaction. The time is the server's. API roles have no UPDATE privilege on
-- shops, so these columns cannot be changed afterwards.
create function create_shop_accepting(p_name text, p_terms_version text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_id uuid;
begin
  -- create_shop first: it says who may not make a shop. A bad version then rolls the whole call back.
  v_id := create_shop(p_name);
  if p_terms_version is null or p_terms_version !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    raise exception 'rejected: terms not accepted';
  end if;
  update shops set terms_version = p_terms_version, terms_accepted_at = now(), terms_accepted_by = auth.uid() where id = v_id;
  return v_id;
end
$$;

revoke all on function create_shop_accepting(text, text) from public, anon, authenticated;
grant execute on function create_shop_accepting(text, text) to authenticated;
