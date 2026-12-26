-- A member top-up may be paid by any active payment type of the shop (cash, card, e-wallet, bank transfer, a
-- custom one) except store credit itself.
create or replace function app.valid_payment_method(p_shop uuid, p_method text) returns boolean
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
    select 1 from payment_types t
    where t.shop_id = p_shop and t.id = p_method and t.active and t.kind <> 'store_credit'
  )
$$;
revoke all on function app.valid_payment_method(uuid, text) from public, anon, authenticated;

-- sales_summary_core lists the shop's payment types (plus store credit, always shown, and any id a sale used).
create or replace function pg_temp.patch_function(p_sig regprocedure, p_old text, p_new text) returns void
language plpgsql
as $$
declare
  v_def text := replace(pg_get_functiondef(p_sig), chr(13), '');
  v_hits integer := (length(v_def) - length(replace(v_def, p_old, ''))) / greatest(length(p_old), 1);
begin
  if v_hits <> 1 then
    raise exception 'patch_function(%): expected exactly one match for %, found %', p_sig, left(p_old, 60), v_hits;
  end if;
  execute replace(v_def, p_old, p_new);
end
$$;

select pg_temp.patch_function('sales_summary_core(uuid,date,date)'::regprocedure,
$old$            from (values ('cash'), ('duitnow'), ('tng'), ('card'), ('credit')) k(m)$old$,
$new$            from (select t.id as m from payment_types t where t.shop_id = p_shop and t.kind <> 'store_credit'
                  union select 'credit' union select m from sm union select m from rm) k(m)$new$);

-- Keep the permission gates in force.
select app.apply_permission_gates();
