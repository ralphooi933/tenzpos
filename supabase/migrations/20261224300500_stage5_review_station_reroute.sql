-- A tablet whose list of stations is out of date (moved outlet, station of another outlet) no longer loses its round: that
-- ticket is left out and the commit-time sweep routes the lines to this outlet's stations.
select app.patch_function_text('app.kitchen_accept(uuid,jsonb,uuid,text,text,text,boolean)'::regprocedure,
$f$    if v_station is null then
      if p_strict then raise exception 'rejected: unknown kitchen station'; end if;
      continue;$f$,
$f$    if v_station is null then
      continue;$f$);
