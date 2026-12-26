-- Where the bookkeeping parts meet (B2 supplier bills, B3 customer accounts, B5 bank and cash). Their tables are made before
-- each other's, so the links between them are added here.

alter table ap_payments add foreign key (shop_id, bank_account_id) references bank_accounts (shop_id, id);
alter table ar_receipts add foreign key (shop_id, bank_account_id) references bank_accounts (shop_id, id);
alter table fixed_assets add foreign key (shop_id, bank_account_id) references bank_accounts (shop_id, id);
alter table fixed_assets add foreign key (shop_id, proceeds_bank_id) references bank_accounts (shop_id, id);
-- An expense's receipt photo is in the bill photos' table, so privacy, the yearly number, backup and moving are the same.
alter table expenses add foreign key (shop_id, photo_id) references ap_photos (shop_id, id);
create unique index expenses_photo_once on expenses (shop_id, photo_id) where photo_id is not null;

-- However an entry is taken back (a supplier payment undone, an expense cancelled, a journal reversed), a bank statement line
-- matched to it is waiting to be matched again. A cancelled customer payment is not a reversal but its own entry, and keeps
-- its match: a bounced cheque is on the statement both ways.
create function app.books_free_matches() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  -- Also runs while a shop is moved to a server: the matches arrive after the entries, so there is nothing to free.
  update bank_matches m set removed_at = now()
   where m.shop_id = new.shop_id and m.removed_at is null
     and m.journal_line_id in (select l.id from journal_lines l where l.shop_id = new.shop_id and l.entry_id = new.reverses);
  return null;
end
$$;
revoke all on function app.books_free_matches() from public, anon, authenticated;
create trigger zz_free_matches after insert on journal_entries for each row when (new.reverses is not null)
  execute function app.books_free_matches();

select app.apply_permission_gates();
