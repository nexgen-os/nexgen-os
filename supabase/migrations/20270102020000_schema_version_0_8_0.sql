-- Nexgen OS — the schema this release defines is 0.8.0.
--
-- `nexgen_schema_version()` is what a package reads to decide whether it can
-- work with this database (docs/releasing.md). Between 0.7.0 and here the
-- moments a parameter may change are read (`parameter_changes()`), a meter two
-- sources read counts once (`meter_series_once()`), an estimate is read
-- around the later ones and a meter given at several steps once
-- (`series_parts()`, `resample_once()`), the silences of a register are named
-- (`register_silences()`, `silent_buckets()`), what a
-- country decides and what is dated without a day hold by the days of the
-- place, a device counts in the installed power from the day it is installed
-- and a project's power is no longer given to a participant whose own is
-- unknown, the electricity of a participant is read on its electricity meters
-- only, and an invitation and the account of a participant are written only
-- by whoever holds the right their gestures ask for. This migration redefines
-- the function and does nothing else.

set search_path = nexgen, extensions;

create or replace function nexgen_schema_version()
returns text
language sql
immutable
set search_path = nexgen, extensions, pg_temp
as $$
  select '0.8.0'::text;
$$;
