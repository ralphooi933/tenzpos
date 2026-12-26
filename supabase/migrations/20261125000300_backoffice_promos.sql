-- Promotions and vouchers. The screens validate first; these checks are the
-- server's own guard so a bad row can never reach the tablet through sync.

alter table promotions
  add constraint promotions_days_of_week_nonempty check (days_of_week is null or cardinality(days_of_week) > 0),
  add constraint promotions_time_pair check ((start_time is null) = (end_time is null)),
  -- A scope is {kind: ...}, not {type: ...}. HH:MM text compares correctly as text; a null on either side passes (the pair check covers it).
  add constraint promotions_time_order check (start_time < end_time),
  add constraint promotions_rule_shape check (coalesce(jsonb_typeof(rule) = 'object' and rule ? 'type', false)),
  add constraint promotions_scope_shape check (coalesce(jsonb_typeof(scope) = 'object' and scope ? 'kind', false));

alter table vouchers
  add constraint vouchers_kind_type check (
    coalesce(jsonb_typeof(kind) = 'object' and kind ->> 'type' in ('amount', 'percent', 'free_item'), false)
  );
