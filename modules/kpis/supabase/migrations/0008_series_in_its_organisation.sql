-- Module `kpis` — the series a figure is kept in is of its organisation.
--
-- A figure names the series it wrote its buckets in.
-- Each could be of another organisation: nothing of it was shown, but what
-- happened to it there reached the row here. parent_check() compares the two
-- now, as for every object a row hangs from. Refuses
-- parent_in_other_organisation, and parent_not_found to whoever does not see
-- what is named. Rows already written are left as they are.

set search_path = nexgen, extensions;

create trigger figures_series_id_check before insert or update of series_id, organisation_id on kpis.figures
  for each row execute function parent_check('series_id', 'series');

update nexgen.modules set version = '0.10.0' where code = 'kpis';
