-- Retire the legacy iterate-cloud origin column on keys.
alter table keys drop column origin;
