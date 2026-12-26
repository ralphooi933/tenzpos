-- Runs just before 20261224700000, which re-creates permission_catalogue without `einvoice` and then
-- updates the Manager roles: on a database that has shops, those roles hold `einvoice`, the role guard refuses them as
-- "unknown permission" and the upgrade stops there. The guard is off until 20261224800000 has put the catalogue back.

alter table shop_roles disable trigger ad_shop_roles_guard;
