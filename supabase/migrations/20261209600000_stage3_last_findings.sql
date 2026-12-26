-- Server-only phone secrets, verified refund approvals, audit purge keys.
--
--  1. loyalty_settings.phone_salt and members.phone_hash are server-only: the API roles get column grants without them
--     (the server functions that need them are security definer and keep working).
--  2. A refund approved with a valid proof is audited as verified: begin_action's own proof check leaves a transaction-local
--     marker that the audit trigger reads. Nothing in a payload can set it.
--  3. audit_purge_runs gets its foreign key to shops and a (shop_id, id) key.
--  4. The points, store credit, expiry and members-summary functions are owner-only: say so in their comments.

-- ---------------------------------------------------------------------------
-- 1. Server-only phone secrets
-- ---------------------------------------------------------------------------
revoke all on loyalty_settings from authenticated;
grant select (id, shop_id, enabled, earn_points_per_rm, redeem_points_per_rm, min_redeem_points, expiry_months, updated_at)
  on loyalty_settings to authenticated;
grant insert (id, shop_id, enabled, earn_points_per_rm, redeem_points_per_rm, min_redeem_points, expiry_months, updated_at)
  on loyalty_settings to authenticated;
grant update (id, shop_id, enabled, earn_points_per_rm, redeem_points_per_rm, min_redeem_points, expiry_months, updated_at)
  on loyalty_settings to authenticated;
grant delete on loyalty_settings to authenticated;

revoke select on members from authenticated;
grant select (id, shop_id, phone, phone_mask, name, email, birthday, notes, tier_id, points_balance, credit_balance_sen,
              lifetime_spend_sen, joined_on, marketing_consent, active, device_id, created_at, updated_at)
  on members to authenticated;

-- ---------------------------------------------------------------------------
-- 2. A verified refund approval reaches the audit row
-- ---------------------------------------------------------------------------
-- begin_action runs app.check_action_permission before the refund is written. When the approver's proof checks out, it names
-- (shop, refund id, approver) in a setting that lives only until the end of the transaction. The audit trigger compares the
-- refund row with it, so the flag is the server's own result: a payload field cannot set it, and another refund in the same
-- transaction does not inherit it.
select app.patch_function_text('app.check_action_permission(jsonb,text)'::regprocedure,
$find$    if v_by is not null and app.staff_can(v_by, 'refund') and not app.verify_approval(p, 'refund', v_by) then
      raise exception 'rejected: approval proof invalid';
    end if;$find$,
$repl$    if v_by is not null and app.staff_can(v_by, 'refund') then
      if not app.verify_approval(p, 'refund', v_by) then
        raise exception 'rejected: approval proof invalid';
      end if;
      perform set_config('app.refund_verified', v_shop::text || '|' || coalesce(p -> 'refund' ->> 'id', '') || '|' || v_by, true);
    end if;$repl$);

create or replace function app.audit_refund() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform app.audit_write(new.shop_id, case when new.is_void then 'sale.void' else 'refund.create' end, 'refund', new.id, null,
    jsonb_build_object('sale_id', new.sale_id, 'total_sen', new.total_sen, 'method', new.method, 'reason', new.reason),
    new.staff_id, new.approved_by,
    coalesce(current_setting('app.refund_verified', true), '') = new.shop_id::text || '|' || new.id || '|' || coalesce(new.approved_by, ''));
  return null;
end
$$;

-- ---------------------------------------------------------------------------
-- 3. audit_purge_runs keys
-- ---------------------------------------------------------------------------
delete from audit_purge_runs r where not exists (select 1 from shops s where s.id = r.shop_id);
alter table audit_purge_runs add constraint audit_purge_runs_shop_id_fkey foreign key (shop_id) references shops (id) on delete cascade;
alter table audit_purge_runs add constraint audit_purge_runs_shop_id_id_key unique (shop_id, id);
create index audit_purge_runs_shop_run_idx on audit_purge_runs (shop_id, run_at desc);

-- ---------------------------------------------------------------------------
-- 4. Owner-only, said plainly
-- ---------------------------------------------------------------------------
comment on function bo_member_points_adjust(jsonb) is 'Owner only (is_owner()): a manager cannot adjust points. Audited.';
comment on function bo_member_credit(jsonb) is 'Owner only (is_owner()): a manager cannot adjust or top up store credit from the back office. Audited.';
comment on function bo_expire_points() is 'Owner only (is_owner()): manual points expiry, the idempotent repair of the daily job.';
comment on function bo_members_summary(timestamptz) is 'Owner only (is_owner()): the members summary figures.';

select app.apply_permission_gates();
