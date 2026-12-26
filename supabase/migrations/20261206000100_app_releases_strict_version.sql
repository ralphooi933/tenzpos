-- Versions are strict semver-style numbers: no leading zeros ("1.0.01" would sort the same as
-- "1.0.1" on the tablet but be a different primary key).
alter table app_releases drop constraint app_releases_version_check;
alter table app_releases add constraint app_releases_version_check
  check (version ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$');
