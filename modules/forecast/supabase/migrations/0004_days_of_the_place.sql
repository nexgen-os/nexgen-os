-- Module `forecast` — a series kept by day is forecast day by day of its place.
--
-- A day is dated at the midnight of its place, 23:00 UTC in winter and 22:00
-- in summer where the clock changes. issue() counted days as 24 hours: past a
-- change of time it dated the days ahead an hour off, so that none met the day
-- then measured and an accuracy compared no pair, and in the weeks after it
-- the days before the change were of no season: a week ahead came out with the
-- days since the change alone. Such a series now walks the days of its place.
-- A step under a day, and a day dated otherwise than at the local midnight,
-- read as they did. No signature changes.

set search_path = nexgen, extensions;

create or replace function forecast.issue(p_forecast_id uuid, p_issued_at timestamptz default now())
returns uuid
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  f forecast.forecasts%rowtype;
  s series%rowtype;
  seasonal boolean;
  last_at timestamptz;
  last_value double precision;
  ats timestamptz[];
  vals double precision[];
  sid uuid;
  tz text := 'UTC';
begin
  select * into f from forecast.forecasts where id = p_forecast_id;
  if not found then
    raise exception 'forecast_not_found: %', p_forecast_id using errcode = 'no_data_found';
  end if;
  select * into s from series where id = f.series_id;
  if not found then
    raise exception 'series_not_found: %', f.series_id using errcode = 'no_data_found';
  end if;
  if s.kind not in ('measured', 'simulated') then
    raise exception 'series_kind_unsupported: series % is %; a forecast continues a measured or simulated series', s.id, s.kind using errcode = 'invalid_parameter_value';
  end if;
  if s.value_kind = 'cumulative' then
    raise exception 'value_kind_unsupported: series % is a cumulative register; forecast its amount per interval', s.id using errcode = 'invalid_parameter_value';
  end if;
  if s.step is null or extract(year from s.step) <> 0 or extract(month from s.step) <> 0 then
    raise exception 'step_required: series % has no step of fixed length; a forecast continues a regular series', s.id using errcode = 'invalid_parameter_value';
  end if;
  select m.seasonal into seasonal from forecast.methods m where m.code = f.method;

  -- A day of the place is not always 24 hours: a series kept by whole days
  -- dated at its local midnight is counted in local days, any other in
  -- elapsed time.
  if extract(day from s.step) > 0 and s.step = date_trunc('day', s.step) then
    select z.tz into tz
      from (select series_time_zone(s.id) tz) z
      cross join lateral (select w.at from nexgen.window(s.id, p_issued_at - f.history, p_issued_at, 2147483647) w
                           where w.quality <> 3 order by w.at desc limit 1) l
     where l.at = date_trunc('day', l.at, z.tz);
    tz := coalesce(tz, 'UTC');
  end if;

  select w.at, w.value into last_at, last_value
    from nexgen.window(s.id, p_issued_at - f.history, p_issued_at, 2147483647) w
   where w.quality <> 3 and ((w.at at time zone tz) + s.step) at time zone tz <= p_issued_at
   order by w.at desc
   limit 1;
  if last_at is null then
    raise exception 'history_required: series % has no value observed in the % before %', s.id, f.history, p_issued_at using errcode = 'no_data_found';
  end if;

  -- The latest value of each phase of the season: every instant ahead is
  -- after the last value observed, so it repeats the latest of its phase.
  with latest as (
    select distinct on (phase) mod(extract(epoch from w.at at time zone tz)::numeric, extract(epoch from f.season)::numeric) phase, w.value
      from nexgen.window(s.id, p_issued_at - f.history, p_issued_at, 2147483647) w
     where seasonal and w.quality <> 3 and w.at <= last_at
     order by phase, w.at desc
  ), ahead as (
    select g.wall, g.wall at time zone tz at
      from generate_series((last_at at time zone tz) + s.step, (p_issued_at + f.horizon) at time zone tz, s.step) g(wall)
     where g.wall at time zone tz < p_issued_at + f.horizon
  ), ahead_values as (
    select a.at, case when seasonal then l.value else last_value end as value
      from ahead a
      left join latest l on l.phase = mod(extract(epoch from a.wall)::numeric, extract(epoch from f.season)::numeric)
  )
  select array_agg(x.at order by x.at), array_agg(x.value order by x.at) into ats, vals
    from ahead_values x where x.value is not null;
  if ats is null then
    raise exception 'history_required: series % has no value one season before the instants ahead of %', s.id, p_issued_at using errcode = 'no_data_found';
  end if;

  select r.series_id into sid
    from store(null, ats, vals, null, null, p_issued_at,
               jsonb_build_object('object_kind', s.object_kind, 'object_id', s.object_id, 'quantity_code', s.quantity_code,
                                  'kind', 'forecast', 'value_kind', s.value_kind, 'step', s.step::text, 'device_id', s.device_id,
                                  'name', f.method, 'source', 'forecast.forecasts:' || f.id)) r;

  update forecast.forecasts
     set forecast_series_id = sid,
         provenance = 'forecast.issue 0.8.0',
         inputs = jsonb_build_object(
           'series_id', s.id, 'method', f.method, 'season', f.season, 'horizon', f.horizon, 'history', f.history,
           'issued_at', p_issued_at, 'read', jsonb_build_object('from', p_issued_at - f.history, 'to', p_issued_at),
           'last_observed', jsonb_build_object('at', last_at, 'value', last_value),
           'conventions', jsonb_build_object('time', 'interval start, UTC', 'season', case when tz = 'UTC' then 'elapsed time' else 'days of ' || tz end, 'unit', 'the unit of the quantity')),
         results = jsonb_build_object(
           'series_id', sid, 'issued_at', p_issued_at, 'from', ats[1], 'to', ((ats[cardinality(ats)] at time zone tz) + s.step) at time zone tz, 'values', cardinality(ats))
   where id = f.id;
  return sid;
end;
$$;

comment on function forecast.issue(uuid, timestamptz) is
  'Issues a forecast as known at p_issued_at (now by default): every step after the last value observed until the horizon, by its method, written into its forecast series with that issue time; the same time gives the same values (a backtest). A series kept by whole days dated at the midnight of its place is counted in the days of that place, any other in elapsed time. Returns the forecast series. Refuses forecast_not_found, series_kind_unsupported, value_kind_unsupported, step_required, history_required.';

update nexgen.modules set version = '0.8.0' where code = 'forecast';
