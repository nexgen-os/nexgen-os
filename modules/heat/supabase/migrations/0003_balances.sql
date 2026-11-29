-- Nexgen OS — module `heat` 0.3.0: what a heat network gave, delivered and
-- lost over a period (decision 0060).
--
-- A balance is a figure of the module: one row per network, period and
-- method, with its provenance, its inputs and its results. What each device
-- gave or took is read, never written: from the measured `heat_energy`
-- series of the device, day by day through `resample()`. The first method,
-- `supply_minus_delivery`, is the energy balance of a network as the
-- distribution standards write it (EN 15316-4-5, the heat losses of a
-- district heating network): the heat its sources supplied minus the heat
-- its sinks took is what it lost on the way. A tank is not counted by this
-- method, and the result says so; nothing is decided in the dark: a source
-- or a sink without a measured series, with more than one, or with a day
-- without a value leaves the losses unknown and is named.

set search_path = nexgen, extensions;

create table heat.balances (
  id               uuid primary key default gen_random_uuid(),
  -- Copied from the network by trigger, for row level security.
  organisation_id  uuid not null references organisations(id) on delete cascade,
  network_id       uuid not null references heat.networks(id) on delete cascade,
  -- The period, [period_from, period_to).
  period_from      timestamptz not null,
  period_to        timestamptz not null,
  -- The method, by the name the literature cites it by.
  method           text not null,
  -- Where it comes from: the program and the version that computed it.
  provenance       text not null,
  -- What it read: the series of each device, the days.
  inputs           jsonb not null,
  results          jsonb not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint balances_period check (period_to > period_from),
  constraint balances_method check (method in ('supply_minus_delivery')),
  constraint balances_one_per_method unique (network_id, period_from, period_to, method)
);

comment on table heat.balances is
  'What a heat network gave, delivered and lost over a period, one row per network, period and method: its provenance (the program and version), its inputs (the measured heat_energy series of each source and sink, the days read) and its results (the heat of each device, supplied, delivered, lost in kWh and in per cent of the supply, the devices missing, what is not modelled). A new computation of the same period and method replaces it.';

create index balances_network_idx on heat.balances (network_id);
create index balances_organisation_idx on heat.balances (organisation_id);

create or replace function heat.balances_network()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
begin
  new.organisation_id := (select n.organisation_id from heat.networks n where n.id = new.network_id);
  if new.organisation_id is null then
    raise exception 'network_not_found: %', new.network_id using errcode = 'foreign_key_violation';
  end if;
  return new;
end;
$$;

comment on function heat.balances_network() is
  'BEFORE INSERT / UPDATE on heat.balances: copies the organisation of the network; refuses network_not_found.';

create trigger balances_network before insert or update of network_id on heat.balances
  for each row execute function heat.balances_network();
create trigger balances_set_updated_at before update on heat.balances
  for each row execute function set_updated_at();
call secure_table('heat.balances', '(select n.project_id from heat.networks n where n.id = network_id)');

-- ---------------------------------------------------------------------------
-- balance — the heat a network supplied, delivered and lost.
-- ---------------------------------------------------------------------------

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
  v_series    uuid[];
  v_kwh       double precision;
  v_days      int;
  v_expected  int;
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
    select array_agg(s.id order by s.id) into v_series
      from series s
     where s.object_kind = 'device' and s.object_id = d.device_id
       and s.quantity_code = 'heat_energy' and s.kind = 'measured';
    if v_series is null or array_length(v_series, 1) <> 1 then
      v_missing := v_missing || jsonb_build_object('device_id', d.device_id, 'name', d.name, 'role', d.role,
        'lacks', case when v_series is null then 'heat_energy_series' else 'one_heat_energy_series' end);
      continue;
    end if;
    -- Day by day, in the time zone of the device's participant: a day
    -- without a value is missing, never zero.
    select sum(r.value), count(r.value)::int into v_kwh, v_days
      from resample(v_series[1], p_from, p_to, interval '1 day') r;
    select count(*)::int into v_expected
      from participants p,
           generate_series((p_from at time zone p.time_zone)::date, ((p_to at time zone p.time_zone) - interval '1 microsecond')::date, interval '1 day')
     where p.id = d.participant_id;
    if v_days < v_expected or v_days = 0 then
      v_missing := v_missing || jsonb_build_object('device_id', d.device_id, 'name', d.name, 'role', d.role,
        'lacks', 'days', 'days', v_days, 'days_expected', v_expected);
      continue;
    end if;
    v_devices := v_devices || jsonb_build_object('device_id', d.device_id, 'name', d.name, 'role', d.role,
      'series_id', v_series[1], 'kwh', round(v_kwh::numeric, 3));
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
  values (p_network_id, p_from, p_to, p_method, 'heat.balance 0.3.0',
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

update modules
   set version = '0.3.0',
       description = 'Heat as a flow between devices: a source, a sink or a tank of heat with the same id, its role, the carrier it works through, its design supply and return temperatures, its thermal power and its capacity; the heat it gives or takes as series of the device; the heat networks of a project and the participants they join; what a network supplied, delivered and lost over a period, by a named method.'
 where code = 'heat';
