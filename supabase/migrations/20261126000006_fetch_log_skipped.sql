-- Записи от Netfleet, прескочени при теглене (без регистрационен номер) — целият суров запис
alter table public.fetch_log add column if not exists skipped jsonb;

grant select, insert on public.fetch_log to authenticated;
grant select, insert on public.fetch_log to service_role;
grant usage, select on all sequences in schema public to authenticated, service_role;
