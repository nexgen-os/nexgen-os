-- Nexgen OS — the schema this release defines is 0.7.0.
--
-- `nexgen_schema_version()` is what a package reads to decide whether it can
-- work with this database (docs/releasing.md). Between 0.6.0 and here an API
-- key is replaced without a gap (`rotate_api_key()`), used from the networks
-- its owner names and delegated to one participant, a file of lines is
-- written as an import job, one line at a time, and a webhook pushes a signed
-- event when a job is done: a package of 0.7.0 reads them. This migration
-- redefines the function and does nothing else.

set search_path = nexgen, extensions;

create or replace function nexgen_schema_version()
returns text
language sql
immutable
set search_path = nexgen, extensions, pg_temp
as $$
  select '0.7.0'::text;
$$;
