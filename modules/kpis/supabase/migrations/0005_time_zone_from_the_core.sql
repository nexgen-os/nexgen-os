-- Nexgen OS — module `kpis`: the time zone of an object is said by the core.
--
-- kpis.time_zone_of() is now the core's time_zone_of(), which parameter_of()
-- reads the day of a value with: the days an indicator is cut in and the days
-- its parameters hold are the same, written once. It answers as before.

set search_path = nexgen, extensions;

create or replace function kpis.time_zone_of(p_kind text, p_id uuid)
returns text
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  select nexgen.time_zone_of(p_kind, p_id);
$$;

update nexgen.modules set version = '0.7.0' where code = 'kpis';
