-- Module `forecast` — the series a forecast wrote is of its organisation.
--
-- A forecast compares the series it reads with its organisation, and did not the
-- one it wrote.
-- Each could be of another organisation: nothing of it was shown, but what
-- happened to it there reached the row here. parent_check() compares the two
-- now, as for every object a row hangs from. Refuses
-- parent_in_other_organisation, and parent_not_found to whoever does not see
-- what is named. Rows already written are left as they are.

set search_path = nexgen, extensions;

create trigger forecasts_forecast_series_id_check before insert or update of forecast_series_id, organisation_id on forecast.forecasts
  for each row execute function parent_check('forecast_series_id', 'series');

update nexgen.modules set version = '0.7.0' where code = 'forecast';
