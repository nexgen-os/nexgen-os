-- Module `heat` — a heat meter that was replaced is read over its own days.
--
-- A figure of a device rests on its one measured series of a quantity. When
-- its meter is replaced the device carries two, one after the other, and
-- every period was then without a figure (`one_heat_energy_series`), those
-- the old meter covers alone and those the new one does. The series counted
-- are now those holding values in the period; two that both hold some leave
-- the figure unknown as before, and a device none of whose series does says
-- what it lacks as before. The balance of a network, the seasonal performance
-- factor, the energy reuse factor and the heat recovered read the same way.

set search_path = nexgen, extensions;

create or replace function heat.measured_total(
  p_device_id  uuid,
  p_quantity   text,
  p_from       timestamptz,
  p_to         timestamptz
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_series  uuid[];
begin
  select coalesce(array_agg(s.id order by s.id) filter (where exists (
           select 1 from series_values v where v.series_id = s.id and v.at >= p_from and v.at < p_to and v.quality <> 3)),
         array_agg(s.id order by s.id)) into v_series
    from series s
   where s.object_kind = 'device' and s.object_id = p_device_id
     and s.quantity_code = p_quantity and s.kind = 'measured';
  if v_series is null or array_length(v_series, 1) <> 1 then
    return jsonb_build_object('lacks', case when v_series is null then p_quantity || '_series' else 'one_' || p_quantity || '_series' end);
  end if;
  return heat.series_total(v_series[1], (select participant_id from devices where id = p_device_id), p_from, p_to);
end;
$$;

comment on function heat.measured_total(uuid, text, timestamptz, timestamptz) is
  'The sum over [from, to) of the one measured series of a quantity of a device, read day by day (resample) in the time zone of its participant: {series_id, kwh, days, days_expected}, or {lacks: <quantity>_series | one_<quantity>_series | days, ...} when the device has no such series, more than one, or a day without a value. Read by heat.balance() and heat.seasonal_performance(); stored nowhere.';

create or replace function heat.storage_change(
  p_device_id  uuid,
  p_from       timestamptz,
  p_to         timestamptz
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_capacity  double precision;
  v_series    uuid[];
  v_levels    double precision[] := '{}';
  v_at        timestamptz;
  v_level     double precision;
begin
  select h.capacity_kwh into v_capacity from heat.devices h where h.id = p_device_id;
  if v_capacity is null then
    return jsonb_build_object('lacks', 'capacity_kwh');
  end if;
  select coalesce(array_agg(s.id order by s.id) filter (where exists (
           select 1 from series_values v where v.series_id = s.id and v.at >= p_from and v.at <= p_to and v.quality <> 3)),
         array_agg(s.id order by s.id)) into v_series
    from series s
   where s.object_kind = 'device' and s.object_id = p_device_id
     and s.quantity_code = 'charge_level' and s.kind = 'measured';
  if v_series is null or array_length(v_series, 1) <> 1 then
    return jsonb_build_object('lacks', case when v_series is null then 'charge_level_series' else 'one_charge_level_series' end);
  end if;
  foreach v_at in array array[p_from, p_to] loop
    v_level := null;
    select w.value into v_level
      from nexgen.window(v_series[1], v_at, v_at + interval '1 microsecond') w
     where w.quality <> 3 and w.value <> 'NaN'::double precision;
    if v_level is null then
      return jsonb_build_object('lacks', 'charge_level_at', 'series_id', v_series[1], 'at', v_at);
    end if;
    v_levels := v_levels || v_level;
  end loop;
  return jsonb_build_object('series_id', v_series[1], 'capacity_kwh', v_capacity,
    'level_from_pct', v_levels[1], 'level_to_pct', v_levels[2],
    'kwh', round(((v_levels[2] - v_levels[1]) / 100 * v_capacity)::numeric, 3));
end;
$$;

comment on function heat.storage_change(uuid, timestamptz, timestamptz) is
  'The heat a tank stored over [from, to): its measured charge_level (percent of its capacity) read at to minus read at from, each the value stamped at the instant itself, times heat.devices.capacity_kwh, kWh thermal, negative when it released heat. {series_id, capacity_kwh, level_from_pct, level_to_pct, kwh}, or {lacks: capacity_kwh | charge_level_series | one_charge_level_series | charge_level_at, ...}. Read by heat.balance(); stored nowhere.';

update nexgen.modules set version = '0.12.0' where code = 'heat';
