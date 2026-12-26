-- The audit log also records manual member adjustments: store-credit top-ups and adjustments, and
-- manual points adjustments. (Points earned and redeemed by sales are part of the sale itself and are not logged here.)
create function app.audit_member_ledger() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_table_name = 'points_ledger' then
    if new.kind = 'adjust' then
      perform app.audit_write(new.shop_id, 'member.points_adjust', 'member', new.member_id, null,
        jsonb_build_object('points', new.points, 'note', new.note));
    end if;
  elsif new.kind in ('topup', 'adjust') then
    perform app.audit_write(new.shop_id, 'member.credit_' || new.kind, 'member', new.member_id, null,
      jsonb_build_object('amount_sen', new.amount_sen, 'method', new.method, 'note', new.note));
  end if;
  return null;
end
$$;
revoke all on function app.audit_member_ledger() from public, anon, authenticated;
create trigger zz_audit after insert on points_ledger for each row execute function app.audit_member_ledger();
create trigger zz_audit after insert on credit_ledger for each row execute function app.audit_member_ledger();
