-- Nexgen OS — module `heat` 0.6.0: a tank in the balance of a network.
--
-- What a tank of the network held more at the end of a period than at its
-- start is heat the sources supplied and nobody took, never a loss; what it
-- held less is heat the sinks took that no source supplied in the period.
-- The balance now counts it: lost = supplied - delivered - stored, the
-- energy balance of a distribution network with its storage (EN 15316-4-5).
--
-- A value is written once (decision 0065): what a tank holds is its state of
-- charge, the core's quantity `charge_level` (percent of its capacity), a
-- measured series of the device, and its capacity is the one already
-- written, `heat.devices.capacity_kwh`. The heat stored over a period is
-- read, `heat.storage_change()`: the level read at the end minus the level
-- read at the start, times the capacity. A level is the value stamped at the
-- instant itself, never one before or after it. Nothing is decided in the
-- dark: a tank without a capacity, without one measured level series, or
-- without a level at either instant is named, and the losses are then
-- unknown.

set search_path = nexgen, extensions;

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
  select array_agg(s.id order by s.id) into v_series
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

grant execute on function heat.storage_change(uuid, timestamptz, timestamptz) to authenticated, service_role;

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

  for d in select * from heat.network_devices(p_network_id) loop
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
  values (p_network_id, p_from, p_to, p_method, 'heat.balance 0.6.0',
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

comment on function heat.balance(uuid, timestamptz, timestamptz, text) is
  'Computes and keeps in heat.balances what a heat network supplied, delivered, stored and lost over [from, to) by the method supply_minus_delivery (EN 15316-4-5): the measured heat_energy series of each source and sink of the participants it joins, read day by day (heat.measured_total), summed by role, and what each tank stored (heat.storage_change: its measured charge_level at to minus at from, times its capacity); lost_kwh = supplied_kwh - delivered_kwh - stored_kwh, lost_pct of the supply. A source or a sink without one measured heat_energy series or with a day without a value, a tank without a capacity, one measured charge_level series or a level at either instant, is named in missing and leaves the figures unknown (null). Replaces the balance of the same period and method. Returns its id. Refuses network_not_found, method_unknown, period_invalid, and what resample() refuses (time_zone_required).';

grant execute on function heat.balance(uuid, timestamptz, timestamptz, text) to authenticated, service_role;

update modules
   set version = '0.6.0',
       description = 'Heat as a flow between devices: a source, a sink or a tank of heat with the same id, its role, the carrier it works through, its design supply and return temperatures, its thermal power and its capacity; the heat it gives or takes as series of the device; the heat networks of a project and the participants they join; what a network supplied, delivered, stored and lost over a period, by a named method; the seasonal performance factor of a heat pump and the energy reuse factor of a data centre, measured.'
 where code = 'heat';
