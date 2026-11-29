-- Nexgen OS — module `heat` 0.4.0: what a heat pump gave for the
-- electricity it drew over a period, its seasonal performance factor.
--
-- A read, stored nowhere: `heat.seasonal_performance(device, from, to)`
-- divides the heat the device gave (its measured `heat_energy` series) by
-- the electricity it drew (its measured `consumption_energy` series), both
-- summed day by day. It is the seasonal performance factor as field
-- measurements report it (SPF, the SEPEMO-Build boundaries of a monitoring
-- campaign): the boundary is what the two series measure, and the result
-- carries the series it read. Nothing is decided in the dark: a series
-- missing, more than one, or a day without a value leaves the factor
-- unknown and is named.
--
-- The sum of a measured series of a device over local days is one read,
-- `heat.measured_total()`, which `heat.balance()` now reads too: the
-- counting of the days a series lacks is written once.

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
  v_series    uuid[];
  v_kwh       double precision;
  v_days      int;
  v_expected  int;
begin
  select array_agg(s.id order by s.id) into v_series
    from series s
   where s.object_kind = 'device' and s.object_id = p_device_id
     and s.quantity_code = p_quantity and s.kind = 'measured';
  if v_series is null or array_length(v_series, 1) <> 1 then
    return jsonb_build_object('lacks', case when v_series is null then p_quantity || '_series' else 'one_' || p_quantity || '_series' end);
  end if;
  -- Day by day, in the time zone of the device's participant: a day
  -- without a value is missing, never zero.
  select sum(r.value), count(r.value)::int into v_kwh, v_days
    from resample(v_series[1], p_from, p_to, interval '1 day') r;
  select count(*)::int into v_expected
    from devices d
    join participants p on p.id = d.participant_id,
         generate_series((p_from at time zone p.time_zone)::date, ((p_to at time zone p.time_zone) - interval '1 microsecond')::date, interval '1 day')
   where d.id = p_device_id;
  if v_days < v_expected or v_days = 0 then
    return jsonb_build_object('lacks', 'days', 'series_id', v_series[1], 'days', v_days, 'days_expected', v_expected);
  end if;
  return jsonb_build_object('series_id', v_series[1], 'kwh', round(v_kwh::numeric, 3), 'days', v_days, 'days_expected', v_expected);
end;
$$;

comment on function heat.measured_total(uuid, text, timestamptz, timestamptz) is
  'The sum over [from, to) of the one measured series of a quantity of a device, read day by day (resample) in the time zone of its participant: {series_id, kwh, days, days_expected}, or {lacks: <quantity>_series | one_<quantity>_series | days, ...} when the device has no such series, more than one, or a day without a value. Read by heat.balance() and heat.seasonal_performance(); stored nowhere.';

grant execute on function heat.measured_total(uuid, text, timestamptz, timestamptz) to authenticated, service_role;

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
  v_storage   int := 0;
  v_supplied  double precision := 0;
  v_delivered double precision := 0;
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

  for d in select * from heat.network_devices(p_network_id) loop
    if d.role = 'storage' then
      v_storage := v_storage + 1;
      continue;
    end if;
    v_total := heat.measured_total(d.device_id, 'heat_energy', p_from, p_to);
    if v_total ? 'lacks' then
      v_missing := v_missing || (jsonb_build_object('device_id', d.device_id, 'name', d.name, 'role', d.role) || v_total);
      continue;
    end if;
    v_kwh := (v_total->>'kwh')::double precision;
    v_devices := v_devices || jsonb_build_object('device_id', d.device_id, 'name', d.name, 'role', d.role,
      'series_id', v_total->'series_id', 'kwh', round(v_kwh::numeric, 3));
    if d.role = 'source' then
      v_supplied := v_supplied + v_kwh;
    else
      v_delivered := v_delivered + v_kwh;
    end if;
  end loop;

  if jsonb_array_length(v_missing) = 0 and v_supplied > 0 then
    v_lost := v_supplied - v_delivered;
  end if;

  insert into heat.balances (network_id, period_from, period_to, method, provenance, inputs, results)
  values (p_network_id, p_from, p_to, p_method, 'heat.balance 0.4.0',
          jsonb_build_object('series', coalesce((select jsonb_agg(x->'series_id') from jsonb_array_elements(v_devices) x), '[]'),
                             'quantity_code', 'heat_energy', 'kind', 'measured', 'step', '1 day'),
          jsonb_build_object(
            'supplied_kwh',  case when jsonb_array_length(v_missing) = 0 then round(v_supplied::numeric, 3) end,
            'delivered_kwh', case when jsonb_array_length(v_missing) = 0 then round(v_delivered::numeric, 3) end,
            'lost_kwh',      round(v_lost::numeric, 3),
            'lost_pct',      case when v_lost is not null then round((100 * v_lost / v_supplied)::numeric, 2) end,
            'devices',       v_devices,
            'missing',       v_missing,
            'method',        'EN 15316-4-5, energy balance of a distribution network: the heat its sources supplied minus the heat its sinks took',
            'not_modelled',  case when v_storage > 0 then jsonb_build_array('storage') else '[]'::jsonb end))
  on conflict (network_id, period_from, period_to, method) do update
     set provenance = excluded.provenance, inputs = excluded.inputs, results = excluded.results
  returning id into v_id;
  return v_id;
end;
$$;

comment on function heat.balance(uuid, timestamptz, timestamptz, text) is
  'Computes and keeps in heat.balances what a heat network supplied, delivered and lost over [from, to) by the method supply_minus_delivery (EN 15316-4-5): the measured heat_energy series of each source and sink of the participants it joins, read day by day (resample), summed by role; lost_kwh = supplied_kwh - delivered_kwh, lost_pct of the supply. A source or a sink without one measured heat_energy series, or with a day without a value, is named in missing and leaves the figures unknown (null); a tank is not counted, and not_modelled says so. Replaces the balance of the same period and method. Returns its id. Refuses network_not_found, method_unknown, period_invalid, and what resample() refuses (time_zone_required).';

grant execute on function heat.balance(uuid, timestamptz, timestamptz, text) to authenticated, service_role;

create or replace function heat.seasonal_performance(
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
  v_heat        jsonb;
  v_electricity jsonb;
  v_missing     jsonb := '[]';
begin
  -- Read under the caller's row level security: a device they cannot see is not found.
  if not exists (select 1 from heat.devices where id = p_device_id) then
    raise exception 'device_not_found: %', p_device_id using errcode = 'no_data_found';
  end if;
  if p_from is null or p_to is null or p_to <= p_from then
    raise exception 'period_invalid: [%, %)', p_from, p_to using errcode = 'invalid_parameter_value';
  end if;
  v_heat := heat.measured_total(p_device_id, 'heat_energy', p_from, p_to);
  v_electricity := heat.measured_total(p_device_id, 'consumption_energy', p_from, p_to);
  if v_heat ? 'lacks' then
    v_missing := v_missing || (jsonb_build_object('quantity_code', 'heat_energy') || v_heat);
  end if;
  if v_electricity ? 'lacks' then
    v_missing := v_missing || (jsonb_build_object('quantity_code', 'consumption_energy') || v_electricity);
  end if;
  return jsonb_build_object(
    'spf', case when jsonb_array_length(v_missing) = 0 and (v_electricity->>'kwh')::numeric > 0
                then round((v_heat->>'kwh')::numeric / (v_electricity->>'kwh')::numeric, 2) end,
    'heat_kwh', case when not v_heat ? 'lacks' then (v_heat->>'kwh')::numeric end,
    'electricity_kwh', case when not v_electricity ? 'lacks' then (v_electricity->>'kwh')::numeric end,
    'heat_series_id', v_heat->'series_id',
    'electricity_series_id', v_electricity->'series_id',
    'missing', v_missing,
    'method', 'seasonal performance factor as field measurements report it: the measured heat given over the measured electricity drawn, summed day by day; the system boundary is what the two series measure');
end;
$$;

comment on function heat.seasonal_performance(uuid, timestamptz, timestamptz) is
  'The seasonal performance factor of a heat device over [from, to): its measured heat_energy over its measured consumption_energy, each summed day by day (heat.measured_total). {spf, heat_kwh, electricity_kwh, heat_series_id, electricity_series_id, missing: [{quantity_code, lacks, ...}], method}. spf is null when a series is missing, more than one, a day lacks a value, or no electricity was drawn. Stored nowhere. Refuses device_not_found, period_invalid, and what resample() refuses (time_zone_required).';

grant execute on function heat.seasonal_performance(uuid, timestamptz, timestamptz) to authenticated, service_role;

update modules
   set version = '0.4.0',
       description = 'Heat as a flow between devices: a source, a sink or a tank of heat with the same id, its role, the carrier it works through, its design supply and return temperatures, its thermal power and its capacity; the heat it gives or takes as series of the device; the heat networks of a project and the participants they join; what a network supplied, delivered and lost over a period, by a named method; the seasonal performance factor of a heat pump, measured.'
 where code = 'heat';
