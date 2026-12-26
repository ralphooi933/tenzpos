-- The deposit tables are not read directly (that would go round the permission checks). The one direct reader,
-- the back office's shift review, gets one shift's drawer movements from a function behind the screen's permission.

revoke select on deposits, deposit_events from public, anon, authenticated;

create function bo_shift_deposits(p_shift text) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_shop uuid := app.active_shop_id();
begin
  perform require_owner();
  perform app.assert_bo_permission('reports');
  return coalesce((
    select jsonb_agg(jsonb_build_object('kind', e.kind, 'sen', e.sen, 'method', e.method, 'created_at', e.created_at)
                     order by e.created_at, e.id)
    from deposit_events e where e.shop_id = v_shop and e.shift_id = p_shift), '[]'::jsonb);
end
$$;
revoke all on function bo_shift_deposits(text) from public, anon, authenticated;
grant execute on function bo_shift_deposits(text) to authenticated;
