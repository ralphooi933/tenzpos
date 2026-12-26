-- Moving a Solo shop to a server (part 2 of 3): exactly which tables and columns travel. The tablet's copy of this list
-- (the same migration runs in Solo mode) says what to send; the server's copy says what it will take. Nothing else is read
-- from a file: no billing, members of the shop, invitations, tablet logins, rate limits, QR tokens, report emails or
-- operator settings, and shop_id is always the server's.
--
--   cols    the columns copied, in this order
--   mapped  ids: every UUID inside the value gets a new one (app.import_text), the same everywhere for one shop
--   users   sign-in accounts: always emptied (the tablet's users do not exist on a server)
--   images  a picture: must be in the new shop's own folder, or embedded
-- tests/server/import.test.ts fails when a table or column is added to the database and is neither here nor left out on
-- purpose.
create table app.import_tables (
  ord integer primary key,
  tbl text not null unique,
  cols text[] not null,
  mapped text[] not null,
  users text[] not null,
  images text[] not null
);
revoke all on app.import_tables from public, anon, authenticated, service_role;

insert into app.import_tables (ord, tbl, cols, mapped, users, images) values
  (1, 'outlets', '{id,name,code,address,phone,active,is_default,sort_order,created_at,updated_at}', '{id}', '{}', '{}'),
  (2, 'shop_roles', '{id,name,permissions,max_discount_pct,preset,created_at,updated_at}', '{id}', '{}', '{}'),
  (3, 'staff', '{id,name,role,pin,active,updated_at,role_id}', '{id,role_id}', '{}', '{}'),
  (4, 'payment_types', '{id,name,kind,opens_drawer,needs_reference,active,sort_order,updated_at,qr_image_url}', '{id}', '{}', '{qr_image_url}'),
  (5, 'settings', '{id,business_name,ssm_no,address,phone,footer_message,sst_enabled,sst_rate_bp,sst_no,payment_methods,receipt_width,closed_weekdays,holidays,updated_at,show_name_alt,receipt_logo_url,receipt_qr_text,order_types,service_charge_bp,service_charge_order_types,sst_on_service_charge,edition}', '{id,payment_methods}', '{}', '{receipt_logo_url}'),
  (6, 'loyalty_settings', '{id,enabled,earn_points_per_rm,redeem_points_per_rm,min_redeem_points,expiry_months,updated_at}', '{id}', '{}', '{}'),
  (7, 'member_tiers', '{id,name,min_spend_sen,multiplier_bp,updated_at}', '{id}', '{}', '{}'),
  (8, 'members', '{id,phone,name,email,birthday,notes,tier_id,points_balance,credit_balance_sen,lifetime_spend_sen,joined_on,marketing_consent,active,device_id,created_at,updated_at}', '{id,tier_id}', '{}', '{}'),
  (9, 'categories', '{id,name,sort_order,active,updated_at}', '{id}', '{}', '{}'),
  (10, 'items', '{id,name,category_id,photo_url,sort_order,active,updated_at,ingredients,sst_applicable,description,internal_name,name_alt,min_qty,max_qty}', '{id,category_id}', '{}', '{photo_url}'),
  (11, 'variants', '{id,sku,item_id,category_id,name,price_sen,cost_sen,low_stock_threshold,is_clearance,clearance_of_variant_id,active,updated_at,sold_by,open_price,open_price_min_sen,open_price_max_sen,made_to_order}', '{id,item_id,category_id,clearance_of_variant_id,sold_by}', '{}', '{}'),
  (12, 'item_addons', '{id,item_id,name,price_sen,sort_order,active,updated_at}', '{id,item_id}', '{}', '{}'),
  (13, 'campaigns', '{id,name,starts_at,ends_at,days_of_week,start_time,end_time,active,updated_at,description,trigger_type,is_draft,time_limitation_type,target_audience_type,target_audience_config,location_scope,location_ids,promotion_image,created_at}', '{id,target_audience_config,location_ids}', '{}', '{promotion_image}'),
  (14, 'promotions', '{id,name,rule,scope,updated_at,campaign_id,discount_type,display_order,optional_settings}', '{id,rule,scope,campaign_id,optional_settings}', '{}', '{}'),
  (15, 'vouchers', '{id,code,kind,min_spend_sen,expires_at,max_uses,used_count,active,updated_at}', '{id}', '{}', '{}'),
  (16, 'suppliers', '{id,name,contact_person,phone,email,address,notes,active,created_at,updated_at}', '{id}', '{}', '{}'),
  (17, 'ingredients', '{id,name,code,base_unit,low_stock_threshold,purchase_unit_name,purchase_unit_size,cost_per_purchase_unit_sen,active,created_at,updated_at}', '{id}', '{}', '{}'),
  (18, 'recipes', '{id,variant_id,yield_qty,use_mode,note,version,created_at,updated_at}', '{id,variant_id}', '{}', '{}'),
  (19, 'recipe_lines', '{id,recipe_id,ingredient_id,qty}', '{id,recipe_id,ingredient_id}', '{}', '{}'),
  (20, 'floor_areas', '{id,outlet_id,name,sort_order,active}', '{id,outlet_id}', '{}', '{}'),
  (21, 'dining_tables', '{id,outlet_id,area_id,name,seats,pos_x,pos_y,active}', '{id,outlet_id,area_id}', '{}', '{}'),
  (22, 'kitchen_stations', '{id,outlet_id,name,sort_order,printer_device_id,amber_min,red_min,active}', '{id,outlet_id}', '{}', '{}'),
  (23, 'kitchen_category_routes', '{outlet_id,category_id,station_id}', '{outlet_id,category_id,station_id}', '{}', '{}'),
  (24, 'kitchen_item_routes', '{outlet_id,item_id,station_id}', '{outlet_id,item_id,station_id}', '{}', '{}'),
  (25, 'events', '{id,name,starts_on,ends_on,float_sen,status,device_id,opened_by,closed_by,started_at,ended_at,version,updated_at}', '{id,opened_by,closed_by}', '{}', '{}'),
  (26, 'event_items', '{id,event_id,variant_id,price_sen,brought,updated_at}', '{id,event_id,variant_id}', '{}', '{}'),
  (27, 'shifts', '{id,device_id,opened_at,opened_by,opening_float_sen,closed_at,closed_by,counted_cash_sen,expected_cash_sen,edited_by,version,outlet_id}', '{id,opened_by,closed_by,edited_by,outlet_id}', '{}', '{}'),
  (28, 'shift_edits', '{shift_id,at,by_user,source,edited_by,reason,old_float_sen,new_float_sen,old_counted_sen,new_counted_sen,old_expected_sen,new_expected_sen}', '{shift_id,edited_by}', '{by_user}', '{}'),
  (29, 'cash_movements', '{id,device_id,request_id,shift_id,kind,sen,reason,staff_id,created_at,outlet_id}', '{id,request_id,shift_id,staff_id,outlet_id}', '{}', '{}'),
  (30, 'reservation_settings', '{id,sitting_minutes,deposit_party_size,default_deposit_sen}', '{id}', '{}', '{}'),
  (31, 'reservations', '{id,outlet_id,table_id,name,phone,phone_mask,party_size,at,note,status,device_id,created_at,created_by,seated_at,seated_by,no_show_at,no_show_by,cancelled_at,cancelled_by,updated_at}', '{id,outlet_id,table_id,created_by,seated_by,no_show_by,cancelled_by}', '{}', '{}'),
  (32, 'deposits', '{id,reservation_id,outlet_id,sen,method,payment_ref,receipt_no,shift_id,device_id,status,taken_at,taken_by,settled_at,settled_by,sale_id}', '{id,reservation_id,outlet_id,method,shift_id,taken_by,settled_by,sale_id}', '{}', '{}'),
  (33, 'preorders', '{id,device_id,customer_name,phone,pickup_at,notes,status,lines,sale_id,version,created_at,updated_at,staff_id,frozen_lines,due_sen,cancel_reason,cancelled_by,cancelled_at,outlet_id}', '{id,lines,sale_id,staff_id,frozen_lines,cancelled_by,outlet_id}', '{}', '{}'),
  (34, 'open_orders', '{id,outlet_id,table_id,device_id,opened_by,status,version,merged_into,created_at,updated_at}', '{id,outlet_id,table_id,opened_by,merged_into}', '{}', '{}'),
  (35, 'open_order_lines', '{id,order_id,variant_id,item_name,variant_name,qty,unit_price_sen,addons,open_price_sen,weight_g,note,staff_id,device_id,added_at}', '{id,order_id,variant_id,addons,staff_id}', '{}', '{}'),
  (36, 'sales', '{id,device_id,request_id,receipt_no,shift_id,staff_id,created_at,business_date,source,preorder_id,payment_method,tendered_sen,change_sen,subtotal_sen,promotion_discount_sen,voucher_discount_sen,manual_discount_sen,sst_sen,total_before_rounding_sen,rounding_adjustment_sen,total_sen,voucher_code,voucher_status,applied_promotion_ids,cart_promotion_id,manual_discount_reasons,status,payment_ref,member_id,points_discount_sen,points_redeemed,points_earned,credit_used_sen,review_flags,outlet_id,order_type,service_charge_sen,service_charge_sst_sen,queue_no,open_order_id,open_order_items,deposit_id,deposit_sen}', '{id,request_id,shift_id,staff_id,preorder_id,payment_method,applied_promotion_ids,cart_promotion_id,member_id,outlet_id,open_order_id,open_order_items,deposit_id}', '{}', '{}'),
  (37, 'sale_lines', '{id,device_id,sale_id,line_index,item_name,variant_name,manual_discount_reason,line_id,variant_id,qty,unit_price_sen,unit_cost_sen,gross_sen,promotion_id,promotion_discount_sen,manual_discount_sen,cart_discount_sen,net_sen,sst_rate_bp,sst_sen,addons,weight_g,sold_by,rate_sen,open_price,item_name_alt}', '{id,sale_id,line_id,variant_id,promotion_id,addons,sold_by}', '{}', '{}'),
  (38, 'open_order_payments', '{sale_id,line_id,qty}', '{sale_id,line_id}', '{}', '{}'),
  (39, 'open_order_voids', '{id,order_id,line_id,qty,reason,staff_id,approved_by,device_id,created_at}', '{id,order_id,line_id,staff_id,approved_by}', '{}', '{}'),
  (40, 'deposit_events', '{id,deposit_id,outlet_id,kind,sen,method,shift_id,sale_id,staff_id,approved_by,device_id,conflict,created_at}', '{id,deposit_id,outlet_id,method,shift_id,sale_id,staff_id,approved_by}', '{}', '{}'),
  (41, 'refunds', '{id,device_id,request_id,sale_id,shift_id,staff_id,approved_by,reason,method,is_void,total_before_rounding_sen,rounding_adjustment_sen,total_sen,created_at,outlet_id,service_charge_sen,service_charge_sst_sen}', '{id,request_id,sale_id,shift_id,staff_id,approved_by,method,outlet_id}', '{}', '{}'),
  (42, 'refund_lines', '{refund_id,device_id,sale_line_id,qty,net_sen,sst_sen,cost_sen,restock}', '{refund_id,sale_line_id}', '{}', '{}'),
  (43, 'sale_buyers', '{sale_id,name,tin,id_type,id_no,email,phone,address1,address2,city,postcode,state_code,country_code,source,created_at,updated_at}', '{sale_id}', '{}', '{}'),
  (44, 'points_ledger', '{id,member_id,request_id,kind,points,sale_id,refund_id,expires_at,note,device_id,by_user,created_at,payload_hash}', '{id,member_id,request_id,sale_id,refund_id}', '{by_user}', '{}'),
  (45, 'credit_ledger', '{id,member_id,request_id,kind,amount_sen,method,sale_id,refund_id,note,device_id,by_user,created_at,payload_hash}', '{id,member_id,request_id,method,sale_id,refund_id}', '{by_user}', '{}'),
  (46, 'stock_movements', '{id,device_id,variant_id,type,qty,unit_cost_sen,created_at,request_id,staff_id,ref_id,supplier_name,reason,outlet_id}', '{id,variant_id,request_id,staff_id,ref_id,outlet_id}', '{}', '{}'),
  (47, 'stock_takes', '{id,take_no,request_id,outlet_id,scope,scope_label,blind,remark,status,version,created_by,created_by_label,created_at,updated_at,posted_at,posted_by_label,post_request_id,posted_counted,posted_uncounted,posted_adjusted,posted_variance_sen,posted_gain_sen,posted_loss_sen,cancelled_at,cancelled_by_label,cancel_reason,request_hash}', '{id,request_id,outlet_id,scope,post_request_id}', '{created_by}', '{}'),
  (48, 'stock_take_lines', '{id,stocktake_id,line_no,line_kind,variant_id,description,category_name,sold_by,unit_cost_sen,counted_qty,expected_qty,counted_at,counted_by_label,note,variance_qty,adjustment_movement}', '{id,stocktake_id,variant_id,sold_by,adjustment_movement}', '{}', '{}'),
  (49, 'stock_transfers', '{id,transfer_no,request_id,from_outlet_id,to_outlet_id,remark,status,version,created_by,created_by_label,created_at,updated_at,sent_at,sent_by_label,send_request_id,send_over_confirmed,received_at,received_by_label,receive_request_id,receive_hash,receive_note,loss_sen,cancelled_at,cancelled_by_label,cancel_request_id,cancel_reason,cancelled_after_send,request_hash}', '{id,request_id,from_outlet_id,to_outlet_id,send_request_id,receive_request_id,cancel_request_id}', '{created_by}', '{}'),
  (50, 'stock_transfer_lines', '{id,transfer_id,line_no,line_kind,variant_id,description,sold_by,qty,unit_cost_sen,over_qty,qty_received,qty_short,out_movement,in_movement,return_movement,loss_movement}', '{id,transfer_id,variant_id,sold_by,out_movement,in_movement,return_movement,loss_movement}', '{}', '{}'),
  (51, 'purchase_orders', '{id,po_no,request_id,supplier_id,reference,remark,expected_date,status,total_sen,version,closed_short,close_reason,cancel_reason,created_by,created_by_label,created_at,updated_at,sent_at,closed_at,cancelled_at,outlet_id,request_hash}', '{id,request_id,supplier_id,outlet_id}', '{created_by}', '{}'),
  (52, 'purchase_order_lines', '{id,po_id,line_no,line_kind,variant_id,description,sold_by,qty_ordered,unit_cost_sen,line_total_sen,qty_received,ingredient_id,pack_size}', '{id,po_id,variant_id,sold_by,ingredient_id}', '{}', '{}'),
  (53, 'purchase_receipts', '{id,po_id,receipt_no,request_id,payload_hash,received_at,received_by,received_by_label,note,total_sen,over_confirmed,outlet_id}', '{id,po_id,request_id,outlet_id}', '{received_by}', '{}'),
  (54, 'purchase_receipt_lines', '{id,receipt_id,po_line_id,line_kind,variant_id,qty,unit_cost_sen,line_total_sen,over_qty,cost_updated,movement_ref,ingredient_id,pack_size}', '{id,receipt_id,po_line_id,variant_id,movement_ref,ingredient_id}', '{}', '{}'),
  (55, 'ingredient_movements', '{id,outlet_id,ingredient_id,type,qty,variant_id,purchase_qty,purchase_unit_cost_sen,pack_size,source_ref,ref,reason,supplier_name,request_id,created_by,created_by_label,created_at,request_hash}', '{id,outlet_id,ingredient_id,variant_id,source_ref,ref,request_id}', '{created_by}', '{}'),
  (56, 'ingredient_use_log', '{id,source_ref,outlet_id,variant_id,ingredient_id,recipe_version,yield_qty,recipe_qty,units,used}', '{id,source_ref,outlet_id,variant_id,ingredient_id}', '{}', '{}'),
  (57, 'ingredient_use_carry', '{id,outlet_id,variant_id,ingredient_id,recipe_version,carry}', '{id,outlet_id,variant_id,ingredient_id}', '{}', '{}'),
  (58, 'kitchen_tickets', '{id,outlet_id,station_id,order_id,sale_id,kind,number,order_type,table_name,from_table_name,queue_no,staff_id,staff_name,device_id,sent_at,received_at,printed_at,done_at,by_server}', '{id,outlet_id,station_id,order_id,sale_id,staff_id}', '{}', '{}'),
  (59, 'kitchen_ticket_lines', '{id,ticket_id,src,line_id,void_id,kind,position,name,qty,addons,note,done_at}', '{id,ticket_id,src,line_id,void_id,addons}', '{}', '{}'),
  (60, 'history_purges', '{id,before_date,requested_at,counts}', '{id,counts}', '{}', '{}'),
  (61, 'purged_sales', '{sale_id,purge_id,purged_at}', '{sale_id,purge_id}', '{}', '{}'),
  (62, 'owner_flags', '{kind,device_id,record_id,detail,created_at,resolved_at}', '{record_id,detail}', '{}', '{}'),
  (63, 'device_receipt_seq', '{device_id,max_seq}', '{}', '{}', '{}'),
  (64, 'po_counters', '{last_no}', '{}', '{}', '{}'),
  (65, 'transfer_counters', '{last_no}', '{}', '{}', '{}'),
  (66, 'stocktake_counters', '{last_no}', '{}', '{}', '{}'),
  (67, 'einvoice_settings', '{supplier_name,tin,reg_type,reg_no,sst_no,ttx_no,msic_code,business_activity,tax_type,address1,address2,city,postcode,state_code,email,phone,updated_at}', '{}', '{}', '{}'),
  (68, 'einvoice_outlets', '{outlet_id,address1,address2,city,postcode,state_code,phone,updated_at}', '{outlet_id}', '{}', '{}'),
  (69, 'einvoice_exports', '{id,month,outlet_id,created_at,created_by,created_by_label,doc_count,payable_sen}', '{id,outlet_id}', '{created_by}', '{}'),
  (70, 'einvoice_export_docs', '{id,export_id,doc_key,doc_no,kind,outlet_id,payable_sen,content_hash}', '{id,export_id,doc_key,outlet_id}', '{}', '{}'),
  (71, 'einvoice_export_items', '{doc_id,sale_id,refund_id}', '{doc_id,sale_id,refund_id}', '{}', '{}'),
  (72, 'audit_log', '{id,at,actor_user,actor_label,actor_staff,actor_device,action,entity,entity_id,before,after,approved_by,actor_claimed,approver_verified,claimed_actor,claimed_approver}', '{id,actor_staff,entity_id,before,after,approved_by,claimed_actor,claimed_approver}', '{actor_user}', '{}');
