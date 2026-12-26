-- Pairing limits: no one caller can stop pairing for everybody else.
--   * guesses are limited per address (an IPv6 line by its /64), and only when the proxy says what the address is;
--   * past the server-wide limit a wrong code is answered slowly, and a right code still works;
--   * a code is given back when the tablet's login could not be finished.

create function app.caller_key(p_ip text) returns text
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
declare
  v inet;
begin
  v := btrim(p_ip)::inet;
  if family(v) = 6 then
    if v <<= '::ffff:0:0/96'::inet then
      return left(btrim(p_ip), 64); -- an IPv4 caller written the IPv6 way
    end if;
    return host(network(set_masklen(v, 64))) || '/64';
  end if;
  return host(v);
exception when others then
  return left(btrim(p_ip), 64);
end
$$;
revoke all on function app.caller_key(text) from public, anon, authenticated, service_role;

create or replace function public.device_pair_redeem(p_code_hash text, p_ip text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  d app.device_pairings;
begin
  if btrim(coalesce(p_ip, '')) <> '' then
    if not app.rate_hit('pair:ip:' || app.caller_key(p_ip), 10, 600) then
      return jsonb_build_object('status', 'limited');
    end if;
  end if;
  update app.device_pairings p set used_at = now()
   where p.code_hash = p_code_hash and p.used_at is null and p.expires_at > now()
     and exists (select 1 from app_users a where a.user_id = p.user_id and a.shop_id = p.shop_id and a.device_id = p.device_id
                    and a.revoked_at is null)
  returning * into d;
  if not found then
    -- Wrong codes only are counted for the whole server: a flood of them never stops a real tablet.
    if not app.rate_hit('pair:all', 300, 60) then
      return jsonb_build_object('status', 'slow');
    end if;
    return jsonb_build_object('status', 'bad');
  end if;
  perform app.audit_write(d.shop_id, 'device.paired', 'device', d.device_id, null, jsonb_build_object('kind', d.kind));
  return jsonb_build_object('status', 'ok', 'userId', d.user_id, 'deviceId', d.device_id,
    'shopName', (select name from shops where id = d.shop_id));
end
$$;

-- Only for the function itself, straight after a redeem whose second step failed.
create function public.device_pair_release(p_code_hash text) returns void
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$
  update app.device_pairings set used_at = null
   where code_hash = p_code_hash and used_at > now() - interval '2 minutes' and expires_at > now()
$$;
revoke all on function public.device_pair_release(text) from public, anon, authenticated;
grant execute on function public.device_pair_release(text) to service_role;
