-- A small request must not become a huge one inside the database.
--
-- In JSON, 1e131071 is eight characters; turned back into text (p::text, ->>, md5(p::text)) it is 131,072 digits, and
-- 0e-16000 is 16,002. jsonb itself keeps them small, so they are looked for in the jsonb, before anything turns a value
-- into text. A real sale, import or setting has no number of twenty digits or thirty decimals.
--
-- THIS FILE MUST STAY THE LAST THAT TOUCHES THESE FUNCTIONS. A later migration that re-creates a function which takes JSON
-- must put the check back as its first declaration (tests/server/bounded-json.test.ts fails until it does).
create function app.json_ok(p jsonb, p_max_bytes integer default 8388608) returns boolean
language plpgsql immutable set search_path = pg_catalog
as $$
begin
  if p is null then
    return true;
  end if;
  if pg_column_size(p) > p_max_bytes then
    return false;
  end if;
  return not exists (
    select 1 from jsonb_path_query(p, 'strict $.** ? (@.type() == "number")') as t(v)
     where abs(t.v::numeric) >= 1e39::numeric or scale(t.v::numeric) > 30);
end
$$;

create function app.check_json(p jsonb, p_max_bytes integer default 8388608) returns boolean
language plpgsql immutable set search_path = pg_catalog
as $$
begin
  if not app.json_ok(p, p_max_bytes) then
    raise exception 'rejected: bad payload (too large, or a number out of range)';
  end if;
  return true;
end
$$;
revoke all on function app.json_ok(jsonb, integer), app.check_json(jsonb, integer) from public, anon, authenticated, service_role;

-- Every function an anonymous or signed-in caller (tablets included) can run that takes JSON: the check becomes its first
-- declaration, so it runs before any other line of the function. qr_place_order answers instead of raising.
do $$
declare
  f record;
  v_checks text;
begin
  for f in
    select p.oid, p.proname, p.proargnames, p.proargtypes::oid[] as types, l.lanname
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_language l on l.oid = p.prolang
     where n.nspname in ('public', 'app') and p.proname <> 'qr_place_order'
       and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
       and exists (select 1 from unnest(p.proargtypes::oid[]) t where t in ('jsonb'::regtype, 'json'::regtype))
  loop
    if f.lanname <> 'plpgsql' then
      raise exception 'bounded json: % is not plpgsql; add its check by hand', f.proname;
    end if;
    select string_agg(format(E'\n  v_json_checked_%s boolean := app.check_json(%I::jsonb%s);', i, f.proargnames[i],
                             case when f.proname in ('bo_import_chunk', 'bo_import_commit') then ', 16777216' else '' end), '' order by i)
      into v_checks
      from generate_subscripts(f.proargnames, 1) i
     where f.types[i - 1 + array_lower(f.types, 1)] in ('jsonb'::regtype, 'json'::regtype);
    perform app.patch_function_text(f.oid::regprocedure, 'AS $function$', 'AS $function$' || E'\ndeclare' || v_checks);
  end loop;
end
$$;

-- The public one: before its own size check (which needs the text), and in its own words.
select app.patch_function_text('public.qr_place_order(jsonb)'::regprocedure,
  $find$if p is null or jsonb_typeof(p) <> 'object' or$find$,
  $new$if not app.json_ok(p, 131072) then
    return c_bad;
  end if;
  if p is null or jsonb_typeof(p) <> 'object' or$new$);

-- The same for JSON written straight into a table (the back office does), where the audit and report code reads it as text.
create function app.bounded_json() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  c text;
  r jsonb := to_jsonb(new);
begin
  foreach c in array tg_argv loop
    if jsonb_typeof(r -> c) <> 'null' then
      perform app.check_json(r -> c);
    end if;
  end loop;
  return new;
end
$$;
revoke all on function app.bounded_json() from public, anon, authenticated, service_role;

do $$
declare
  t record;
begin
  for t in
    select c.relname, string_agg(quote_literal(a.attname), ', ' order by a.attnum) as cols
      from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
     where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and a.atttypid in ('jsonb'::regtype, 'json'::regtype)
     group by c.relname
  loop
    execute format('create trigger aa_bounded_json before insert or update on public.%I for each row execute function app.bounded_json(%s)', t.relname, t.cols);
  end loop;
end
$$;

select app.apply_permission_gates();
