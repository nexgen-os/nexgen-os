-- Nexgen OS — module `forecast` 0.6.0: a forecast reads its whole history.
--
-- `window()` gives at most 100 000 values unless told otherwise, the
-- earliest first. A series every ten seconds holds more than that in twelve
-- days: an issue took a value more than two weeks old for the last one
-- observed, and an accuracy compared the start of its period alone. Both
-- now read every value of the period they are asked for. The value one
-- season earlier is found once per phase of the season, no longer searched
-- in the whole history for each instant ahead.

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

  select w.at, w.value into last_at, last_value
    from nexgen.window(s.id, p_issued_at - f.history, p_issued_at, 2147483647) w
   where w.quality <> 3 and w.at + s.step <= p_issued_at
   order by w.at desc
   limit 1;
  if last_at is null then
    raise exception 'history_required: series % has no value observed in the % before %', s.id, f.history, p_issued_at using errcode = 'no_data_found';
  end if;

  -- The latest value of each phase of the season: every instant ahead is
  -- after the last value observed, so it repeats the latest of its phase.
  with latest as (
    select distinct on (phase) mod(extract(epoch from w.at)::numeric, extract(epoch from f.season)::numeric) phase, w.value
      from nexgen.window(s.id, p_issued_at - f.history, p_issued_at, 2147483647) w
     where seasonal and w.quality <> 3 and w.at <= last_at
     order by phase, w.at desc
  ), ahead as (
    select g.at from generate_series(last_at + s.step, p_issued_at + f.horizon, s.step) g(at)
     where g.at < p_issued_at + f.horizon
  ), ahead_values as (
    select a.at, case when seasonal then l.value else last_value end as value
      from ahead a
      left join latest l on l.phase = mod(extract(epoch from a.at)::numeric, extract(epoch from f.season)::numeric)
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
         provenance = 'forecast.issue 0.6.0',
         inputs = jsonb_build_object(
           'series_id', s.id, 'method', f.method, 'season', f.season, 'horizon', f.horizon, 'history', f.history,
           'issued_at', p_issued_at, 'read', jsonb_build_object('from', p_issued_at - f.history, 'to', p_issued_at),
           'last_observed', jsonb_build_object('at', last_at, 'value', last_value),
           'conventions', jsonb_build_object('time', 'interval start, UTC', 'season', 'elapsed time', 'unit', 'the unit of the quantity')),
         results = jsonb_build_object(
           'series_id', sid, 'issued_at', p_issued_at, 'from', ats[1], 'to', ats[cardinality(ats)] + s.step, 'values', cardinality(ats))
   where id = f.id;
  return sid;
end;
$$;

create or replace function forecast.accuracy(p_forecast_id uuid, p_from timestamptz, p_to timestamptz, p_horizon interval default null)
returns jsonb
language plpgsql
stable
set search_path = nexgen, extensions, pg_temp
as $$
declare
  f forecast.forecasts%rowtype;
  unit text;
  r jsonb;
begin
  select * into f from forecast.forecasts where id = p_forecast_id;
  if not found then
    raise exception 'forecast_not_found: %', p_forecast_id using errcode = 'no_data_found';
  end if;
  if f.forecast_series_id is null then
    raise exception 'forecast_not_issued: % has no issue yet', p_forecast_id using errcode = 'no_data_found';
  end if;
  select q.unit into unit from series se join quantities q on q.code = se.quantity_code where se.id = f.series_id;
  select jsonb_build_object(
           'pairs', count(*),
           'mae', avg(abs(p.forecast - p.measured)),
           'rmse', sqrt(avg((p.forecast - p.measured) ^ 2)),
           'bias', avg(p.forecast - p.measured))
    into r
    from (select fa.value forecast, w.value measured
            from forecast_at(f.forecast_series_id, p_from, p_to, null, p_horizon) fa
            join nexgen.window(f.series_id, p_from, p_to, 2147483647) w on w.at = fa.at and w.quality <> 3) p;
  return r || jsonb_build_object('from', p_from, 'to', p_to, 'horizon', p_horizon, 'unit', unit,
                                 'series_id', f.series_id, 'forecast_series_id', f.forecast_series_id, 'method', f.method);
end;
$$;

update nexgen.modules set version = '0.6.0' where code = 'forecast';
