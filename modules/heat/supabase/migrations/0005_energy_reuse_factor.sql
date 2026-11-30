-- Nexgen OS — module `heat` 0.5.0: the share of what a data centre drew
-- that it gave back as heat, its energy reuse factor.
--
-- A read, stored nowhere: `heat.energy_reuse_factor(participant, from, to)`
-- divides the heat the participant's waste heat recovery devices handed over
-- (their measured `heat_energy` series) by the energy the participant
-- consumed (its measured `consumption_energy`, read along the one path of
-- `participant_series()`), both summed day by day. It is the energy reuse
-- factor of EN 50600-4-6 (ISO/IEC 30134-6), ERF = E_reuse / E_DC, between 0
-- and 1: the boundary of E_DC is what the participant's consumption series
-- measure, and the result names every series it read. Nothing is decided in
-- the dark: a participant without a waste heat device, a series missing, or
-- a day without a value leaves the factor unknown and is named.
--
-- The sum of one series over the local days of its participant is one read,
-- `heat.series_total()`, which `heat.measured_total()` now reads: the
-- counting of the days a series lacks stays written once.

set search_path = nexgen, extensions;

create or replace function heat.series_total(
  p_series_id       uuid,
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
  v_kwh       double precision;
  v_days      int;
  v_expected  int;
begin
  -- Day by day, in the time zone of the participant: a day without a value
  -- is missing, never zero.
  select sum(r.value), count(r.value)::int into v_kwh, v_days
    from resample(p_series_id, p_from, p_to, interval '1 day') r;
  select count(*)::int into v_expected
    from participants p,
         generate_series((p_from at time zone p.time_zone)::date, ((p_to at time zone p.time_zone) - interval '1 microsecond')::date, interval '1 day')
   where p.id = p_participant_id;
  if v_days < v_expected or v_days = 0 then
    return jsonb_build_object('lacks', 'days', 'series_id', p_series_id, 'days', v_days, 'days_expected', v_expected);
  end if;
  return jsonb_build_object('series_id', p_series_id, 'kwh', round(v_kwh::numeric, 3), 'days', v_days, 'days_expected', v_expected);
end;
$$;

comment on function heat.series_total(uuid, uuid, timestamptz, timestamptz) is
  'The sum over [from, to) of one series, read day by day (resample) in the time zone of its participant: {series_id, kwh, days, days_expected}, or {lacks: days, ...} when a day has no value. Read by heat.measured_total() and heat.energy_reuse_factor(); stored nowhere.';

grant execute on function heat.series_total(uuid, uuid, timestamptz, timestamptz) to authenticated, service_role;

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
  select array_agg(s.id order by s.id) into v_series
    from series s
   where s.object_kind = 'device' and s.object_id = p_device_id
     and s.quantity_code = p_quantity and s.kind = 'measured';
  if v_series is null or array_length(v_series, 1) <> 1 then
    return jsonb_build_object('lacks', case when v_series is null then p_quantity || '_series' else 'one_' || p_quantity || '_series' end);
  end if;
  return heat.series_total(v_series[1], (select participant_id from devices where id = p_device_id), p_from, p_to);
end;
$$;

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
  for d in
    select dv.id, dv.name
      from devices dv
      join heat.devices h on h.id = dv.id
     where dv.participant_id = p_participant_id
       and dv.device_type = 'waste_heat' and h.role = 'source'
       and dv.status <> 'removed'
     order by dv.name, dv.id
  loop
    v_total := heat.measured_total(d.id, 'heat_energy', p_from, p_to);
    if v_total ? 'lacks' then
      v_missing := v_missing || (jsonb_build_object('quantity_code', 'heat_energy', 'device_id', d.id, 'name', d.name) || v_total);
    else
      v_reused := v_reused + (v_total->>'kwh')::numeric;
      v_heat := v_heat || jsonb_build_object('device_id', d.id, 'name', d.name, 'series_id', v_total->'series_id', 'kwh', v_total->'kwh');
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

comment on function heat.energy_reuse_factor(uuid, timestamptz, timestamptz) is
  'The energy reuse factor of a participant over [from, to), EN 50600-4-6 (ISO/IEC 30134-6): the measured heat_energy of its waste heat recovery devices (device type waste_heat, role source, removed devices left out) over its measured consumption_energy (participant_series()), each summed day by day (heat.series_total). {erf, reused_kwh, consumed_kwh, heat: [{device_id, name, series_id, kwh}], consumption: [{series_id, kwh}], missing: [{quantity_code, lacks, ...}], method}. erf is null when the participant has no waste heat device, a series is missing, a day lacks a value, or nothing was consumed. Stored nowhere. Refuses participant_not_found, period_invalid, and what resample() refuses (time_zone_required).';

grant execute on function heat.energy_reuse_factor(uuid, timestamptz, timestamptz) to authenticated, service_role;

update modules
   set version = '0.5.0',
       description = 'Heat as a flow between devices: a source, a sink or a tank of heat with the same id, its role, the carrier it works through, its design supply and return temperatures, its thermal power and its capacity; the heat it gives or takes as series of the device; the heat networks of a project and the participants they join; what a network supplied, delivered and lost over a period, by a named method; the seasonal performance factor of a heat pump and the energy reuse factor of a data centre, measured.'
 where code = 'heat';
