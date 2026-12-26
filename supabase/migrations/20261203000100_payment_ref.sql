-- Optional payment reference on a sale (card approval code, transaction id, a note). Nullable, at
-- most 60 characters. sync_push_sale inserts `jsonb_populate_record(null::sales, ...)`, so the new
-- column is read from the pushed sale's `payment_ref` key with no change to that function, and
-- bo_search_sales returns `to_jsonb(row)`, so the column reaches the back office too. A sale
-- pushed without the key stores null.
alter table sales
  add column payment_ref text null check (payment_ref is null or char_length(payment_ref) <= 60);
