-- The edition of a shop: 'full' (a shop or restaurant) or 'event' (a market stall or short event). It only chooses what the
-- tablets and the back office show; no permission, price, report or row depends on it. Tablets pull it with the settings row.
--
-- Only the shop's owner changes it (a manager may save every other setting). Two switches are refused because they would hide
-- work in progress: to 'full' while an event is running (its report is by date, so later sales would count as the event's),
-- and to 'event' while tables hold unpaid bills, a booking holds a deposit, or customers can still order from their phones.
alter table settings add column edition text not null default 'full'
  constraint settings_edition_check check (edition in ('full', 'event'));

create function app.settings_edition_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_was text := case when tg_op = 'UPDATE' then old.edition else 'full' end;
begin
  if new.edition is not distinct from v_was then
    return new;
  end if;
  -- No signed-in user: the server's own work (seeding, support).
  if auth.uid() is not null
     and not exists (select 1 from shop_members where shop_id = new.shop_id and user_id = auth.uid() and role = 'owner') then
    raise exception 'rejected: only the owner can change this';
  end if;
  if tg_op = 'UPDATE' then
    if new.edition = 'full' and exists (select 1 from events where shop_id = new.shop_id and status = 'running') then
      raise exception 'rejected: end the event first';
    end if;
    if new.edition = 'event' then
      if exists (select 1 from open_orders where shop_id = new.shop_id and status = 'open') then
        raise exception 'rejected: settle the open table bills first';
      end if;
      if exists (select 1 from deposits where shop_id = new.shop_id and status = 'held') then
        raise exception 'rejected: a booking still holds a deposit';
      end if;
      if exists (select 1 from qr_settings where shop_id = new.shop_id and enabled) then
        raise exception 'rejected: turn QR ordering off first';
      end if;
    end if;
  end if;
  return new;
end
$$;
revoke all on function app.settings_edition_guard() from public, anon, authenticated;
create trigger af_settings_edition_guard before insert or update on settings
  for each row execute function app.settings_edition_guard();

-- The audit log records the switch with its value, not only that "another field" changed.
drop trigger zz_audit on settings;
create trigger zz_audit after insert or update or delete on settings for each row execute function app.audit_generic(
  'settings', 'settings', 'id,business_name,sst_enabled,sst_rate_bp,sst_no,payment_methods,receipt_width,closed_weekdays,show_name_alt,receipt_logo_url,receipt_qr_text,edition');
