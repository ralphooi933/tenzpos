-- Single-column indexes that another index or key already covers (the same leading column), so each only slowed writes.
-- Most are the (shop_id) indexes made when the tables got their shop, before the wider shop keys existed.
drop index
  public.app_users_shop_id_idx,
  public.campaigns_shop_id_idx,
  public.cash_movements_shop_id_idx,
  public.categories_shop_id_idx,
  public.change_log_shop_id_idx,
  public.device_receipt_seq_shop_id_idx,
  public.device_status_shop_id_idx,
  public.history_purges_shop_id_idx,
  public.items_shop_id_idx,
  public.preorders_shop_id_idx,
  public.promotions_campaign_id_idx,
  public.refunds_shop_id_idx,
  public.report_device_runs_shop_id_idx,
  public.report_runs_shop_id_idx,
  public.report_settings_shop_id_idx,
  public.sale_lines_shop_id_idx,
  public.sales_shop_id_idx,
  public.settings_shop_id_idx,
  public.shifts_shop_id_idx,
  public.shop_roles_shop_id_idx,
  public.staff_shop_id_idx,
  public.stock_movements_shop_id_idx,
  public.variants_shop_id_idx,
  public.vouchers_shop_id_idx;

-- A shift's money is summed by shift_id (closing a shift, the daily report's list of shifts, which names no shop, and the
-- check behind the shop_id + shift_id foreign keys), and nothing else covered it: each lookup read the whole table.
create index cash_movements_shift_id_idx on cash_movements (shift_id);
create index sales_shift_id_idx on sales (shift_id);
create index refunds_shift_id_idx on refunds (shift_id);
