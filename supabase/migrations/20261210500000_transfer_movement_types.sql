-- The stock movement types that transfers and stock-takes write.
--
--  transfer_out     goods leave the source outlet when a transfer is sent (negative, at the source)
--  transfer_in      goods arrive at the destination when it is received (positive, at the destination, the quantity that was sent)
--  transfer_return  a sent transfer is cancelled: the goods go back to the source (positive, at the source)
--  transfer_loss    the shortage found on receiving (negative, at the destination): sent minus received. It is the only
--                   transfer movement that is a cost; the other three move stock between outlets and net to zero for the shop.
--  A stock-take writes ordinary `adjustment` movements, linked to the count sheet by ref_id.
--
-- Between "sent" and "received" the goods are in transit: they are in no outlet's on-hand (the transfer_out already took them out
-- of the source) and show in the view stock_in_transit (next migration), so shop on-hand plus in-transit stays whole.
--
-- All four types, and a stock-take's adjustments, reach the tablet of the outlet they belong to like the owner's adjustments do
-- (change log, pulled by outlet), so the tablet shows the right stock once it syncs. Tablets can never push them.

do $$
declare
  c record;
begin
  for c in select conname from pg_constraint
            where conrelid = 'public.stock_movements'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%supplier_in%'
  loop
    execute format('alter table stock_movements drop constraint %I', c.conname);
  end loop;
end
$$;
alter table stock_movements add constraint stock_movements_type_check check (type in (
  'supplier_in', 'baked_in', 'sale', 'refund_return', 'disposal', 'markdown_out', 'markdown_in', 'preorder_collect', 'adjustment',
  'transfer_out', 'transfer_in', 'transfer_return', 'transfer_loss'));

-- The change log: besides owner adjustments, a tablet pulls the transfer movements.
drop trigger stock_movements_log_ins on stock_movements;
drop trigger stock_movements_log_del on stock_movements;
create trigger stock_movements_log_ins after insert on stock_movements
  for each row when (new.type in ('adjustment', 'transfer_out', 'transfer_in', 'transfer_return', 'transfer_loss')) execute function log_change();
create trigger stock_movements_log_del after delete on stock_movements
  for each row when (old.type in ('adjustment', 'transfer_out', 'transfer_in', 'transfer_return', 'transfer_loss')) execute function log_change();

-- A tablet that was moved to another outlet is told the outlet's opening stock from movements it will never be sent as rows.
-- The movements it is sent as rows (adjustments and transfers) must stay out of that figure, or they would count twice.
select app.patch_function_text('public.sync_pull(bigint,integer)'::regprocedure,
  $f$m.type <> 'adjustment'$f$,
  $f$m.type not in ('adjustment', 'transfer_out', 'transfer_in', 'transfer_return', 'transfer_loss')$f$);

-- The daily report: wastage is what was thrown away plus what went missing between outlets. Transfers themselves are neutral:
-- the sales, stock-in and mark-down sections read their own types only, so they never see a transfer.
select app.patch_function_text('public.report_snapshot(uuid,date,timestamptz)'::regprocedure,
  $f$where m.shop_id = p_shop and m.type = 'disposal' and m.created_at >= v_start and m.created_at < v_end$f$,
  $f$where m.shop_id = p_shop and m.type in ('disposal', 'transfer_loss') and m.created_at >= v_start and m.created_at < v_end$f$);

select app.apply_permission_gates();
