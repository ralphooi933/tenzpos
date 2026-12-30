-- Two areas of one outlet that are in use cannot have the same name (as for tables). Without this, an area saved again after
-- its answer was lost was added twice.
select app.patch_function_text('public.bo_save_floor_area(jsonb)'::regprocedure,
$f$  perform app.audit_write(v_shop, 'floor_area.save',$f$,
$f$  if v_new.active and (old.id is null or lower(old.name) <> lower(v_new.name) or not old.active)
     and exists (select 1 from floor_areas x where x.shop_id = v_shop and x.outlet_id = v_new.outlet_id and x.active
                    and lower(x.name) = lower(v_new.name) and x.id <> v_new.id) then
    raise exception 'rejected: that area name is already used';
  end if;
  perform app.audit_write(v_shop, 'floor_area.save',$f$);
