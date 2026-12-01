-- Nexgen OS — module `heat` 0.9.0: the heat a site recovered against the
-- heat its recoveries could have given.
--
-- A read, stored nowhere: `heat.recovered_heat(participant, from, to)` sets
-- the heat the participant's waste heat recovery devices handed over (their
-- measured `heat_energy` series, summed day by day) against the heat they
-- could hand over at their design thermal power for the whole period
-- (`thermal_power_kw` × the hours of the period), device by device and in
-- total. Their ratio is the capacity factor of the recovery, the share of
-- its design output it gave, and the heat over the power its full load
-- hours. The thermal power is the one already written on the device
-- (decision 0065): no column, no assumption. Nothing is decided in the
-- dark: a recovery without a thermal power, a series missing, or a day
-- without a value leaves the totals unknown and is named.
--
-- The waste heat recovery devices of a participant are one read,
-- `heat.recoveries()`, which `heat.energy_reuse_factor()` now reads: which
-- device counts as a recovery stays written once.

set search_path = nexgen, extensions;

create or replace function heat.recoveries(p_participant_id uuid)
returns table (device_id uuid, name text, thermal_power_kw numeric)
language sql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
  select dv.id, dv.name, h.thermal_power_kw
    from devices dv
    join heat.devices h on h.id = dv.id
   where dv.participant_id = p_participant_id
     and dv.device_type = 'waste_heat' and h.role = 'source'
     and dv.status <> 'removed'
   order by dv.name, dv.id;
$$;

comment on function heat.recoveries(uuid) is
  'The waste heat recovery devices of a participant: its devices of type waste_heat with the role source, removed devices left out, by name, with their design thermal power (kW thermal, null when not written). Read by heat.energy_reuse_factor() and heat.recovered_heat().';

grant execute on function heat.recoveries(uuid) to authenticated, service_role;

create or replace function heat.energy_reuse_factor(
  p_participant_id  uuid,
  p_from            timestamptz,
  p_to              timestamptz
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  d           record;
  v_total     jsonb;
  v_series    uuid;
  v_reused    numeric := 0;
  v_consumed  numeric := 0;
  v_heat      jsonb := '[]';
  v_energy    jsonb := '[]';
  v_missing   jsonb := '[]';
begin
  -- Read under the caller's row level security: a participant they cannot see is not found.
  if not exists (select 1 from participants where id = p_participant_id) then
    raise exception 'participant_not_found: %', p_participant_id using errcode = 'no_data_found';
  end if;
  if p_from is null or p_to is null or p_to <= p_from then
    raise exception 'period_invalid: [%, %)', p_from, p_to using errcode = 'invalid_parameter_value';
  end if;

  -- E_reuse: the heat handed over by the participant's waste heat recovery devices.
  for d in select * from heat.recoveries(p_participant_id) loop
    v_total := heat.measured_total(d.device_id, 'heat_energy', p_from, p_to);
    if v_total ? 'lacks' then
      v_missing := v_missing || (jsonb_build_object('quantity_code', 'heat_energy', 'device_id', d.device_id, 'name', d.name) || v_total);
    else
      v_reused := v_reused + (v_total->>'kwh')::numeric;
      v_heat := v_heat || jsonb_build_object('device_id', d.device_id, 'name', d.name, 'series_id', v_total->'series_id', 'kwh', v_total->'kwh');
    end if;
  end loop;
  if v_heat = '[]' and v_missing = '[]' then
    v_missing := v_missing || jsonb_build_object('quantity_code', 'heat_energy', 'lacks', 'waste_heat_device');
  end if;

  -- E_DC: what the participant consumed, along the one path of its series.
  for v_series in select * from participant_series(p_participant_id, 'consumption_energy', 'measured', p_from, p_to) loop
    v_total := heat.series_total(v_series, p_participant_id, p_from, p_to);
    if v_total ? 'lacks' then
      v_missing := v_missing || (jsonb_build_object('quantity_code', 'consumption_energy') || v_total);
    else
      v_consumed := v_consumed + (v_total->>'kwh')::numeric;
      v_energy := v_energy || jsonb_build_object('series_id', v_total->'series_id', 'kwh', v_total->'kwh');
    end if;
  end loop;
  if v_energy = '[]' and not exists (select 1 from jsonb_array_elements(v_missing) m where m->>'quantity_code' = 'consumption_energy') then
    v_missing := v_missing || jsonb_build_object('quantity_code', 'consumption_energy', 'lacks', 'consumption_energy_series');
  end if;

  return jsonb_build_object(
    'erf', case when v_missing = '[]' and v_consumed > 0 then round(v_reused / v_consumed, 2) end,
    'reused_kwh', case when not exists (select 1 from jsonb_array_elements(v_missing) m where m->>'quantity_code' = 'heat_energy') then v_reused end,
    'consumed_kwh', case when not exists (select 1 from jsonb_array_elements(v_missing) m where m->>'quantity_code' = 'consumption_energy') then v_consumed end,
    'heat', v_heat,
    'consumption', v_energy,
    'missing', v_missing,
    'method', 'energy reuse factor, EN 50600-4-6 (ISO/IEC 30134-6): ERF = E_reuse / E_DC, the measured heat the waste heat recovery devices handed over over the measured energy the participant consumed, summed day by day; the boundary of E_DC is what its consumption series measure');
end;
$$;

create or replace function heat.recovered_heat(
  p_participant_id  uuid,
  p_from            timestamptz,
  p_to              timestamptz
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  d              record;
  v_total        jsonb;
  v_hours        numeric;
  v_recovered    numeric := 0;
  v_recoverable  numeric := 0;
  v_kwh          numeric;
  v_devices      jsonb := '[]';
  v_missing      jsonb := '[]';
  v_count        int := 0;
begin
  -- Read under the caller's row level security: a participant they cannot see is not found.
  if not exists (select 1 from participants where id = p_participant_id) then
    raise exception 'participant_not_found: %', p_participant_id using errcode = 'no_data_found';
  end if;
  if p_from is null or p_to is null or p_to <= p_from then
    raise exception 'period_invalid: [%, %)', p_from, p_to using errcode = 'invalid_parameter_value';
  end if;
  -- The hours of the period as elapsed time: a day of a change of clock counts 23 or 25.
  v_hours := extract(epoch from (p_to - p_from)) / 3600;

  for d in select * from heat.recoveries(p_participant_id) loop
    v_count := v_count + 1;
    v_total := heat.measured_total(d.device_id, 'heat_energy', p_from, p_to);
    v_kwh := case when not v_total ? 'lacks' then (v_total->>'kwh')::numeric end;
    if v_total ? 'lacks' then
      v_missing := v_missing || (jsonb_build_object('device_id', d.device_id, 'name', d.name) || v_total);
    end if;
    if d.thermal_power_kw is null then
      v_missing := v_missing || jsonb_build_object('device_id', d.device_id, 'name', d.name, 'lacks', 'thermal_power_kw');
    end if;
    v_recovered := v_recovered + coalesce(v_kwh, 0);
    v_recoverable := v_recoverable + coalesce(d.thermal_power_kw * v_hours, 0);
    v_devices := v_devices || jsonb_build_object(
      'device_id', d.device_id, 'name', d.name,
      'series_id', v_total->'series_id',
      'thermal_power_kw', d.thermal_power_kw,
      'recovered_kwh', v_kwh,
      'recoverable_kwh', round(d.thermal_power_kw * v_hours, 3),
      'capacity_factor', case when d.thermal_power_kw > 0 then round(v_kwh / (d.thermal_power_kw * v_hours), 4) end,
      'full_load_hours', case when d.thermal_power_kw > 0 then round(v_kwh / d.thermal_power_kw, 1) end);
  end loop;
  if v_count = 0 then
    v_missing := v_missing || jsonb_build_object('lacks', 'waste_heat_device');
  end if;

  return jsonb_build_object(
    'recovered_kwh',   case when v_missing = '[]' then v_recovered end,
    'recoverable_kwh', case when v_missing = '[]' then round(v_recoverable, 3) end,
    'capacity_factor', case when v_missing = '[]' and v_recoverable > 0 then round(v_recovered / v_recoverable, 4) end,
    'hours',           round(v_hours, 3),
    'devices',         v_devices,
    'missing',         v_missing,
    'method',          'capacity factor of a heat recovery: the measured heat its waste heat recovery devices handed over, summed day by day, over the heat they could hand over at their design thermal power (thermal_power_kw) for the whole period; full load hours, the heat over the power');
end;
$$;

comment on function heat.recovered_heat(uuid, timestamptz, timestamptz) is
  'The heat a participant recovered over [from, to) against the heat it could recover: for each of its waste heat recovery devices (heat.recoveries()), its measured heat_energy summed day by day (heat.measured_total) and its design thermal_power_kw times the hours of the period; capacity_factor = recovered_kwh / recoverable_kwh, full_load_hours = recovered_kwh / thermal_power_kw. {recovered_kwh, recoverable_kwh, capacity_factor, hours, devices: [{device_id, name, series_id, thermal_power_kw, recovered_kwh, recoverable_kwh, capacity_factor, full_load_hours}], missing: [{lacks, ...}], method}. The totals are null when the participant has no waste heat device, a device has no thermal power, a series is missing, or a day lacks a value. Stored nowhere. Refuses participant_not_found, period_invalid, and what resample() refuses (time_zone_required).';

grant execute on function heat.recovered_heat(uuid, timestamptz, timestamptz) to authenticated, service_role;

update modules
   set version = '0.9.0',
       description = 'Heat as a flow between devices: a source, a sink or a tank of heat with the same id, its role, the carrier it works through, its design supply and return temperatures, its thermal power and its capacity; the heat it gives or takes as series of the device; the heat networks of a project and the participants they join; what a network supplied, delivered, stored and lost over a period, by a named method; the seasonal performance factor of a heat pump, the energy reuse factor of a data centre and the heat a site recovered against what its recoveries could give, measured; the coefficient of performance of a heat pump as a function of its temperatures, by the Carnot method; the heat shared on a network, settled by the key of its project.'
 where code = 'heat';
