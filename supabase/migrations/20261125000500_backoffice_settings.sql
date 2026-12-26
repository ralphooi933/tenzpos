-- Settings guard rails and the daily report schedule.

-- A percentage above 100% is never a tax rate (basis points).
alter table settings
  add constraint settings_sst_rate_max check (sst_rate_bp <= 10000);

-- Who gets the daily report, and when (HH:MM, Malaysia time). One row, owner only. It is never
-- sent to the tablet, so there is no change_log trigger; the daily report sender reads it.
create table report_settings (
  id text primary key check (id = 'report'),
  emails text[] not null default '{}',
  send_time text not null default '21:30'
    constraint report_settings_send_time check (send_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  updated_at timestamptz not null default now(),
  -- Pure regex over the newline-joined list (an address cannot hold whitespace, so the join
  -- cannot be faked), so the check needs no helper function. array_to_string skips NULLs,
  -- hence the explicit null test.
  constraint report_settings_emails check (
    cardinality(emails) <= 10
    and array_position(emails, null) is null
    and (
      cardinality(emails) = 0
      or array_to_string(emails, chr(10)) ~ ('^[^@\s]+@[^@\s]+\.[^@\s]+(' || chr(10) || '[^@\s]+@[^@\s]+\.[^@\s]+)*$')
    )
  )
);

alter table report_settings enable row level security;
create policy owner_all on report_settings for all using (is_owner()) with check (is_owner());

-- Tables made after core get the platform's default grants, so take them back first.
revoke all on report_settings from public, anon, authenticated;
grant select, insert, update, delete on report_settings to authenticated;
