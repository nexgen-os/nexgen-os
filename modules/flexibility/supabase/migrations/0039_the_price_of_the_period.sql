-- Module `flexibility` — the cost of flexibility reads a price of its days.
--
-- device_cost() took the nearest price series of the device whatever it held:
-- one that stops before the day asked, or whose values are all marked
-- missing, hid the price of the organisation and the energy price of the
-- segment, and the cost was undecided. It asks kpis.price_series_of() for the
-- series holding values in the days it reads. It is otherwise what it was.
-- Needs the module `kpis` 0.11.0.

set search_path = nexgen, extensions;

create or replace function flexibility.device_cost(
  p_device_id  uuid,
  p_direction  text,
  p_from       timestamptz,
  p_to         timestamptz,
  p_step       interval default '15 minutes'
)
returns table (bucket timestamptz, cost_per_mwh double precision)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_tz     text;
  v_ids    uuid[];
  v_spec   jsonb;
  v_code   text;
  v_fixed  boolean := false;
  v_read   interval;
  v_from   timestamptz;
  v_to     timestamptz;
begin
  if to_regprocedure('kpis.price_series_of(text, uuid, text, text, boolean, timestamptz, timestamptz)') is null then
    raise exception 'module_required: the cost of flexibility reads the price of the household as the kpis module does, which is not installed'
      using errcode = 'undefined_function';
  end if;
  if p_direction is null or p_direction not in ('up', 'down') then
    raise exception 'direction_invalid: %', p_direction using errcode = 'invalid_parameter_value';
  end if;
  if p_from is null or p_to is null or p_to <= p_from then
    raise exception 'period_invalid: from % to %', p_from, p_to using errcode = 'invalid_parameter_value';
  end if;
  if p_step is null or p_step <= interval '0' or p_step >= interval '1 day'
     or extract(year from p_step) <> 0 or extract(month from p_step) <> 0
     or extract(epoch from (p_to - p_from))::numeric % extract(epoch from p_step)::numeric <> 0 then
    raise exception 'step_unsupported: % does not divide the period from % to %', p_step, p_from, p_to
      using errcode = 'invalid_parameter_value';
  end if;
  if not exists (select 1 from devices d where d.id = p_device_id) then
    raise exception 'device_not_found: %', p_device_id using errcode = 'no_data_found';
  end if;
  v_tz := kpis.time_zone_of('device', p_device_id);
  if v_tz is null then
    raise exception 'time_zone_required: the day the cost of device % is read over is cut in the time zone of its participant', p_device_id
      using errcode = 'invalid_parameter_value';
  end if;

  -- The price is read over every day the period touches, in the time zone of the household.
  v_from := date_trunc('day', p_from at time zone v_tz) at time zone v_tz;
  v_to := (date_trunc('day', (p_to - interval '1 microsecond') at time zone v_tz) + interval '1 day') at time zone v_tz;
  select x.ids into v_ids from kpis.price_series_of('device', p_device_id, 'energy_price', null, false, v_from, v_to) x;

  if cardinality(v_ids) = 0 then
    -- No price series over these days: the energy price of the segment, as the savings
    -- indicator reads it. The same price at every hour costs nothing to move.
    select i.variables->'energy_price' into v_spec from kpis.indicators i where i.code = 'self_consumption_savings';
    v_code := case when v_spec is not null then kpis.parameter_by_segment('device', p_device_id, v_spec) end;
    if v_code is not null then
      begin
        perform parameter_of('device', p_device_id, v_code, p_from);
        v_fixed := true;
      exception when no_data_found then
        v_fixed := false;
      end;
    end if;
    return query
    select g, case when v_fixed then 0::double precision end
      from generate_series(p_from, p_to - p_step, p_step) g
     order by g;
    return;
  end if;

  -- A price holds over its own interval: an hourly price is read by the
  -- hour, and each quarter hour of the hour takes it.
  v_read := greatest(p_step, coalesce((select max(se.step) from series se
                                        where se.id = any (v_ids) and se.step is not null
                                          and series_step_shape(se.step) = 'time' and se.step < interval '1 day'), p_step));

  return query
  with prices as (
    select pr.at, pr.v, date_trunc('day', pr.at at time zone v_tz) d
      from kpis.read_amounts(v_ids, 'mean', v_from, v_to, v_read, v_tz, interval '0') pr
  ),
  costs as (
    select x.at,
           case when r.ref is null then null
                when p_direction = 'down' then greatest(x.v - r.ref, 0)
                else greatest(r.ref - x.v, 0) end c
      from prices x
      cross join lateral (select min(y.v) ref from prices y where y.d = x.d and y.at <> x.at) r
  )
  select g, c.c
    from generate_series(p_from, p_to - p_step, p_step) g
    left join costs c on c.at <= g and g < c.at + v_read
   order by g;
end;
$$;

comment on function flexibility.device_cost(uuid, text, timestamptz, timestamptz, interval) is
  'The cost of flexibility of a device, bucket by bucket of the step (15 minutes by default, dated at its start, UTC) over a period: what its household loses, per MWh in the currency of its place, by moving one MWh of its energy into the bucket (down: more offtake or less injection now; the price of the bucket less the cheapest price of the other intervals of its price the same day in its time zone; a price holds over its own interval, an hourly price over each quarter hour of the hour) or out of it (up: that cheapest price less the price of the bucket), never below zero. The price is the one the indicators read: the nearest energy_price series of the device, its parents or its organisation holding values in the days read (kpis.price_series_of()); without one, the energy price of its segment the savings indicator self_consumption_savings reads (kpis.parameter_by_segment(), parameter_of()), the same at every hour, hence zero; with neither, or a bucket without a price, or a day with a single price, null. It does not model a peak shaved, a production consumed, comfort or losses. Read each time under the caller''s row level security, stored nowhere. Refuses module_required (kpis not installed), direction_invalid, period_invalid, step_unsupported (a step of a day or more, or one that does not divide the period), device_not_found, time_zone_required.';

update nexgen.modules set version = '0.39.0' where code = 'flexibility';
