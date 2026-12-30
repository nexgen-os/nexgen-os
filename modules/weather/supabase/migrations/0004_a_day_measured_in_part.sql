-- Module `weather` — a day measured in part has no degree-days.
--
-- degree_days() took the mean of the values a day holds for the mean of the
-- day. A sensor silent from 06:00 left the six coldest hours, and the day had
-- the degree-days of a night; a period given from midnight UTC for a place
-- elsewhere began and ended within a day, the last one counted whole on an
-- hour or two of its night.
--
-- Such a day now has none, as a day without values. Its mean temperature,
-- `samples` and `expected` say what was measured, as before. A series without
-- a regular step expects nothing and reads as before. building.heating_need()
-- counts the day in `days_missing`. No signature changes.

set search_path = nexgen, extensions;

create or replace function weather.degree_days(
  p_series_id uuid,
  p_from      timestamptz,
  p_to        timestamptz,
  p_base      double precision,
  p_kind      text default 'heating'
)
returns table (day timestamptz, mean_temperature double precision, degree_days double precision, samples int, expected int)
language plpgsql
stable
set search_path = nexgen, extensions, pg_temp
as $$
declare
  q text;
begin
  if p_base is null then
    raise exception 'base_required: a degree-day is counted against a base temperature' using errcode = 'invalid_parameter_value';
  end if;
  if p_kind is null or p_kind not in ('heating', 'cooling') then
    raise exception 'degree_day_kind_unknown: % (heating or cooling)', p_kind using errcode = 'invalid_parameter_value';
  end if;

  -- Read under the caller's row level security: a series they cannot see
  -- is not found.
  select se.quantity_code into q from series se where se.id = p_series_id;
  if not found then
    raise exception 'series_not_found: %', p_series_id using errcode = 'no_data_found';
  end if;
  if q <> 'temperature' then
    raise exception 'temperature_required: series % holds %', p_series_id, q using errcode = 'invalid_parameter_value';
  end if;

  -- The mean of each local day (temperature aggregates by its mean), the
  -- day cut in the time zone of the series or of its weather point. The mean
  -- of a day measured in part is that of its hours measured, not of the day,
  -- and `expected` counts the hours of the period alone: a day it cuts is
  -- told by its ends.
  return query
    select r.bucket,
           r.value,
           case when r.value is null or r.samples < r.expected or r.bucket < p_from
                     or ((r.bucket at time zone z.tz) + interval '1 day') at time zone z.tz > p_to then null
                when p_kind = 'heating' then greatest(p_base - r.value, 0)
                else greatest(r.value - p_base, 0) end,
           r.samples,
           r.expected
      from (select weather.time_zone_of(p_series_id) as tz) z
      cross join lateral resample(p_series_id, p_from, p_to, '1 day', z.tz) r
     order by r.bucket;
end;
$$;

comment on function weather.degree_days(uuid, timestamptz, timestamptz, double precision, text) is
  'Degree-days of each local day of a temperature series, by the mean daily temperature method: heating, max(base - mean, 0); cooling, max(mean - base, 0), in kelvin days. The base is given by the caller, never a default. Days are cut in the time zone of the series (weather.time_zone_of()); a day without values, or measured in part, has no degree-days, nor has one the period starts or ends within. Returns the mean temperature, samples and expected as resample() does. Refuses base_required, degree_day_kind_unknown, series_not_found, temperature_required, and time_zone_required from resample().';

update nexgen.modules set version = '0.6.0' where code = 'weather';
