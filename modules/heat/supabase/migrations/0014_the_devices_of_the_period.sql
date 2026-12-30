-- Module `heat` — a figure of a period reads the devices that were there.
--
-- heat.network_devices() and heat.recoveries() left out every device removed
-- by today, whatever the period asked. The balance of last winter lost the
-- heat a substation took as soon as it was taken out, and gave it as lost on
-- the way; a boiler replaced in June left the winter before it unknown, its
-- successor having measured nothing then.
--
-- Both now take the period of the figure, `[from, to)`, and give the devices
-- that were there for a part of it, by `heat.device_there()`: installed before
-- its end, not removed by its start. The day of its removal a device is gone,
-- as in `installed_power()`. One that measured heat, or a level, in the period
-- before the day it was said installed, or on the day of its removal, counts:
-- no measured heat is left out without a word. Without a period they give today's devices, as before.
--
-- A device there for a part of the period only has no value for each of its
-- days: it is named in `missing` and the figure is unknown. The periods before
-- and after the change are read apart. The two functions gain two arguments
-- with a default; no table, no column.

set search_path = nexgen, extensions;

create or replace function heat.device_there(
  p_device_id  uuid,
  p_from       timestamptz,
  p_to         timestamptz
)
returns boolean
language sql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
  select case when p_from is null or p_to is null then d.status <> 'removed'
              else ((d.installation_date is null or day_start('device', d.id, d.installation_date) < p_to)
                    and (d.removal_date is null or day_start('device', d.id, d.removal_date) > p_from))
                   -- The last reading of a register and the last level of a tank,
                   -- stamped at the start of the period, close what came before it.
                   or ((d.removal_date is null or day_start('device', d.id, d.removal_date + 1) > p_from)
                       and exists (select 1 from series s join series_values v on v.series_id = s.id
                                    where s.object_kind = 'device' and s.object_id = d.id and s.kind = 'measured'
                                      and s.quantity_code in ('heat_energy', 'charge_level')
                                      and v.at >= p_from and v.at < p_to and v.quality <> 3
                                      and (v.at > p_from or s.value_kind = 'interval'))) end
    from devices d where d.id = p_device_id;
$$;

comment on function heat.device_there(uuid, timestamptz, timestamptz) is
  'Whether a device was there for a part of [from, to): installed before its end and not removed by its start, on the days of its place, gone on the day of its removal; or whether it measured heat_energy or charge_level in the period, before the day it was said installed or on the day of its removal. Without a period, whether it is there today (not removed). Read by heat.network_devices() and heat.recoveries().';

grant execute on function heat.device_there(uuid, timestamptz, timestamptz) to authenticated, service_role;

drop function heat.network_devices(uuid);

create or replace function heat.network_devices(
  p_network_id  uuid,
  p_from        timestamptz default null,
  p_to          timestamptz default null
)
returns table (
  device_id             uuid,
  participant_id        uuid,
  name                  text,
  device_type           text,
  role                  text,
  carrier               text,
  supply_temperature_c  numeric,
  return_temperature_c  numeric,
  thermal_power_kw      numeric,
  capacity_kwh          numeric
)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
begin
  -- Read under the caller's row level security: a network they cannot see is not found.
  if not exists (select 1 from heat.networks where id = p_network_id) then
    raise exception 'network_not_found: %', p_network_id using errcode = 'no_data_found';
  end if;
  return query
    select d.id, d.participant_id, d.name, d.device_type, h.role, h.carrier,
           h.supply_temperature_c, h.return_temperature_c, h.thermal_power_kw, h.capacity_kwh
      from heat.network_participants np
      join devices d on d.participant_id = np.participant_id
      join heat.devices h on h.id = d.id
     where np.network_id = p_network_id
       and heat.device_there(d.id, p_from, p_to)
     order by h.role, d.name, d.id;
end;
$$;

comment on function heat.network_devices(uuid, timestamptz, timestamptz) is
  'The heat devices of the participants a network joins that were there for a part of [from, to) (heat.device_there()), or today''s without a period, removed devices left out: {device_id, participant_id, name, device_type, role, carrier, supply_temperature_c, return_temperature_c, thermal_power_kw, capacity_kwh}, by role then name. Stored nowhere: the role is the device''s. Refuses network_not_found.';

grant execute on function heat.network_devices(uuid, timestamptz, timestamptz) to authenticated, service_role;

drop function heat.recoveries(uuid);

create or replace function heat.recoveries(
  p_participant_id  uuid,
  p_from            timestamptz default null,
  p_to              timestamptz default null
)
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
     and heat.device_there(dv.id, p_from, p_to)
   order by dv.name, dv.id;
$$;

comment on function heat.recoveries(uuid, timestamptz, timestamptz) is
  'The waste heat recovery devices of a participant that were there for a part of [from, to) (heat.device_there()), or today''s without a period, removed devices left out: its devices of type waste_heat with the role source, by name, with their design thermal power (kW thermal, null when not written). Read by heat.energy_reuse_factor() and heat.recovered_heat().';

grant execute on function heat.recoveries(uuid, timestamptz, timestamptz) to authenticated, service_role;

create or replace function heat.balance(
  p_network_id  uuid,
  p_from        timestamptz,
  p_to          timestamptz,
  p_method      text default 'supply_minus_delivery'
)
returns uuid
language plpgsql
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  d           record;
  v_total     jsonb;
  v_kwh       double precision;
  v_devices   jsonb := '[]';
  v_missing   jsonb := '[]';
  v_supplied  double precision := 0;
  v_delivered double precision := 0;
  v_stored    double precision := 0;
  v_lost      double precision;
  v_id        uuid;
begin
  if not exists (select 1 from heat.networks where id = p_network_id) then
    raise exception 'network_not_found: %', p_network_id using errcode = 'no_data_found';
  end if;
  if p_method is distinct from 'supply_minus_delivery' then
    raise exception 'method_unknown: %', p_method using errcode = 'invalid_parameter_value';
  end if;
  if p_from is null or p_to is null or p_to <= p_from then
    raise exception 'period_invalid: [%, %)', p_from, p_to using errcode = 'invalid_parameter_value';
  end if;

  for d in select * from heat.network_devices(p_network_id, p_from, p_to) loop
    if d.role = 'storage' then
      v_total := heat.storage_change(d.device_id, p_from, p_to);
    else
      v_total := heat.measured_total(d.device_id, 'heat_energy', p_from, p_to);
    end if;
    if v_total ? 'lacks' then
      v_missing := v_missing || (jsonb_build_object('device_id', d.device_id, 'name', d.name, 'role', d.role) || v_total);
      continue;
    end if;
    v_kwh := (v_total->>'kwh')::double precision;
    v_devices := v_devices || jsonb_build_object('device_id', d.device_id, 'name', d.name, 'role', d.role,
      'series_id', v_total->'series_id', 'kwh', round(v_kwh::numeric, 3));
    if d.role = 'source' then
      v_supplied := v_supplied + v_kwh;
    elsif d.role = 'sink' then
      v_delivered := v_delivered + v_kwh;
    else
      v_stored := v_stored + v_kwh;
    end if;
  end loop;

  if jsonb_array_length(v_missing) = 0 and v_supplied > 0 then
    v_lost := v_supplied - v_delivered - v_stored;
  end if;

  insert into heat.balances (network_id, period_from, period_to, method, provenance, inputs, results)
  values (p_network_id, p_from, p_to, p_method, 'heat.balance 0.14.0',
          jsonb_build_object('series', coalesce((select jsonb_agg(x->'series_id') from jsonb_array_elements(v_devices) x), '[]'),
                             'quantity_code', 'heat_energy', 'kind', 'measured', 'step', '1 day',
                             'storage', jsonb_build_object('quantity_code', 'charge_level', 'read', 'the value stamped at from and at to')),
          jsonb_build_object(
            'supplied_kwh',  case when jsonb_array_length(v_missing) = 0 then round(v_supplied::numeric, 3) end,
            'delivered_kwh', case when jsonb_array_length(v_missing) = 0 then round(v_delivered::numeric, 3) end,
            'stored_kwh',    case when jsonb_array_length(v_missing) = 0 then round(v_stored::numeric, 3) end,
            'lost_kwh',      round(v_lost::numeric, 3),
            'lost_pct',      case when v_lost is not null then round((100 * v_lost / v_supplied)::numeric, 2) end,
            'devices',       v_devices,
            'missing',       v_missing,
            'method',        'EN 15316-4-5, energy balance of a distribution network with its storage: the heat its sources supplied minus the heat its sinks took minus the heat its tanks stored',
            'not_modelled',  '[]'::jsonb))
  on conflict (network_id, period_from, period_to, method) do update
     set provenance = excluded.provenance, inputs = excluded.inputs, results = excluded.results
  returning id into v_id;
  return v_id;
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
  for d in select * from heat.recoveries(p_participant_id, p_from, p_to) loop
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

  for d in select * from heat.recoveries(p_participant_id, p_from, p_to) loop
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

update nexgen.modules set version = '0.14.0' where code = 'heat';
