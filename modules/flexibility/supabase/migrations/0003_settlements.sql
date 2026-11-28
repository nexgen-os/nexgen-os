-- Nexgen OS — module `flexibility` 0.3.0: what an activation delivered
-- (decision 0058).
--
-- A settlement is a figure of the module: one row per activation and per
-- baseline method, with its provenance, its inputs and its results. What
-- the device delivered is read, never written: from a measured series of
-- the device or of a meter of its participant, against a baseline named by
-- the method the literature cites it by. The first method is Meter Before /
-- Meter After (NAESB, Business Practice Standards for the Measurement and
-- Verification of demand response): the mean power of the interval just
-- before the activation, held for its whole length. The penalty and the
-- remuneration read the rules of a product in a pack, and come with them.

set search_path = nexgen, extensions;

create table flexibility.settlements (
  id               uuid primary key default gen_random_uuid(),
  -- Copied from the activation by trigger, for row level security.
  organisation_id  uuid not null references organisations(id) on delete cascade,
  device_id        uuid not null references flexibility.devices(id) on delete cascade,
  activation_id    uuid not null references flexibility.activations(id) on delete cascade,
  -- The baseline method, by the name the literature cites it by.
  method           text not null,
  -- Where it comes from: the program and the version that computed it.
  provenance       text not null,
  -- What it read: the series, the step, the baseline window.
  inputs           jsonb not null,
  results          jsonb not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint settlements_method check (method in ('meter_before_meter_after')),
  constraint settlements_one_per_method unique (activation_id, method)
);

comment on table flexibility.settlements is
  'What an activation delivered, one row per activation and baseline method: its provenance (the program and version), its inputs (the series read, its sign as the grid sees it, the step, the baseline window) and its results (the baseline, the power delivered interval by interval, the energy asked and adjusted, the deviation from the power asked in kW and per cent, the realisation rate). A new computation of the same method replaces it.';

create index settlements_device_idx on flexibility.settlements (device_id);
create index settlements_organisation_idx on flexibility.settlements (organisation_id);

create or replace function flexibility.settlements_activation()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
begin
  select a.organisation_id, a.device_id into new.organisation_id, new.device_id
    from flexibility.activations a where a.id = new.activation_id;
  return new;
end;
$$;

comment on function flexibility.settlements_activation() is
  'BEFORE INSERT / UPDATE on settlements: copies the organisation and the device of the activation.';

create trigger settlements_activation before insert or update of activation_id on flexibility.settlements
  for each row execute function flexibility.settlements_activation();
create trigger settlements_set_updated_at before update on flexibility.settlements
  for each row execute function set_updated_at();
call secure_table('flexibility.settlements', null, 'participant_of(''device'', device_id)');

-- ---------------------------------------------------------------------------
-- settle — the energy an activation adjusted, against a named baseline.
-- ---------------------------------------------------------------------------

create or replace function flexibility.settle(
  p_activation_id  uuid,
  p_series_id      uuid,
  p_method         text default 'meter_before_meter_after',
  p_step           interval default interval '15 minutes'
)
returns uuid
language plpgsql
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  a           flexibility.activations%rowtype;
  s           series%rowtype;
  q           quantities%rowtype;
  v_hours     double precision := extract(epoch from p_step) / 3600.0;
  -- +1 when more of the quantity is more injection or less offtake, as the
  -- grid sees it; -1 otherwise.
  v_sign      double precision;
  v_dir       double precision;
  v_baseline  double precision;
  v_expected  int;
  v_intervals jsonb;
  v_count     int;
  v_delivered double precision;
  v_adjusted  double precision;
  v_asked     double precision;
  v_quality   smallint;
  v_id        uuid;
begin
  select * into a from flexibility.activations where id = p_activation_id;
  if not found then
    raise exception 'activation_not_found: %', p_activation_id using errcode = 'no_data_found';
  end if;
  if p_method is null or p_method not in ('meter_before_meter_after') then
    raise exception 'baseline_method_unknown: %', p_method using errcode = 'invalid_parameter_value';
  end if;
  select * into s from series where id = p_series_id;
  if not found then
    raise exception 'series_not_found: %', p_series_id using errcode = 'no_data_found';
  end if;
  v_sign := case
    when s.quantity_code in ('production_power', 'production_energy', 'injection_power', 'injection_energy') then 1
    when s.quantity_code in ('consumption_power', 'consumption_energy', 'offtake_power', 'offtake_energy') then -1
  end;
  if s.kind <> 'measured' or v_sign is null
     or not ((s.object_kind = 'device' and s.object_id = a.device_id)
             or (s.object_kind = 'meter' and participant_of('meter', s.object_id) = participant_of('device', a.device_id))) then
    raise exception 'delivery_series_required: % is a % % series of a %, not a measured power or energy of the device or of a meter of its participant',
      p_series_id, s.kind, s.quantity_code, s.object_kind using errcode = 'check_violation';
  end if;
  if p_step is null or p_step <= interval '0' or extract(year from p_step) <> 0 or extract(month from p_step) <> 0 or extract(day from p_step) <> 0
     or extract(epoch from a.start_at)::numeric % extract(epoch from p_step)::numeric <> 0
     or extract(epoch from a.end_at - a.start_at)::numeric % extract(epoch from p_step)::numeric <> 0 then
    raise exception 'step_unsupported: % does not divide the activation from % to %', p_step, a.start_at, a.end_at
      using errcode = 'invalid_parameter_value';
  end if;
  select * into q from quantities where code = s.quantity_code;
  v_dir := case a.direction when 'up' then 1 else -1 end;
  v_expected := (extract(epoch from a.end_at - a.start_at) / extract(epoch from p_step))::int;

  -- Meter Before / Meter After: the mean power of the bucket just before
  -- the activation. Each bucket is read as a mean power, kW: the energy of a
  -- bucket divided by its length in hours.
  select case when q.aggregation = 'sum' then x.value / v_hours else x.value end, x.quality
    into v_baseline, v_quality
    from resample(p_series_id, a.start_at - p_step, a.start_at, p_step) x
   where x.value is not null;
  if v_baseline is null then
    raise exception 'baseline_values_required: no value of % from % to %', p_series_id, a.start_at - p_step, a.start_at
      using errcode = 'no_data_found';
  end if;

  select count(*),
         jsonb_agg(jsonb_build_object('at', b.bucket, 'measured_kw', b.kw,
                                      'delivered_kw', v_dir * v_sign * (b.kw - v_baseline)) order by b.bucket),
         avg(v_dir * v_sign * (b.kw - v_baseline)),
         sum(v_dir * v_sign * (b.kw - v_baseline)) * v_hours,
         greatest(max(b.quality), v_quality)
    into v_count, v_intervals, v_delivered, v_adjusted, v_quality
    from (select x.bucket,
                 case when q.aggregation = 'sum' then x.value / v_hours else x.value end kw,
                 x.quality
            from resample(p_series_id, a.start_at, a.end_at, p_step) x
           where x.value is not null) b;
  if v_count < v_expected then
    raise exception 'delivery_values_required: % of % intervals of % have a value from % to %', v_count, v_expected, p_series_id, a.start_at, a.end_at
      using errcode = 'no_data_found';
  end if;
  v_asked := a.requested_kw::double precision * extract(epoch from a.end_at - a.start_at) / 3600.0;

  insert into flexibility.settlements (activation_id, method, provenance, inputs, results)
  values (p_activation_id, p_method, 'flexibility.settle 0.3.0',
          jsonb_build_object('series_id', p_series_id, 'quantity_code', s.quantity_code, 'object_kind', s.object_kind,
                             'object_id', s.object_id, 'sign', v_sign, 'step', p_step::text,
                             'baseline', jsonb_build_object('method', p_method, 'from', a.start_at - p_step, 'to', a.start_at),
                             'requested_kw', a.requested_kw, 'direction', a.direction, 'start_at', a.start_at, 'end_at', a.end_at),
          jsonb_build_object('baseline_kw', v_baseline,
                             'intervals', v_intervals,
                             'delivered_kw', v_delivered,
                             'requested_kwh', v_asked,
                             'adjusted_kwh', v_adjusted,
                             'deviation_kw', v_delivered - a.requested_kw::double precision,
                             'deviation_pct', 100 * (v_delivered - a.requested_kw::double precision) / a.requested_kw::double precision,
                             'realisation', v_adjusted / v_asked,
                             'quality', v_quality))
  on conflict (activation_id, method) do update
     set provenance = excluded.provenance, inputs = excluded.inputs, results = excluded.results
  returning id into v_id;
  return v_id;
end;
$$;

comment on function flexibility.settle(uuid, uuid, text, interval) is
  'What an activation delivered, kept in flexibility.settlements: read from a measured power or energy series of the device or of a meter of its participant (production and injection count as more injection, consumption and offtake as more offtake), each bucket of the step (15 minutes by default) as a mean power, against the baseline of the method — meter_before_meter_after (NAESB): the mean power of the bucket just before the activation, held for its whole length. Gives the power delivered bucket by bucket in the direction asked, its mean, the energy asked and adjusted (kWh), the deviation from the power asked (kW and per cent), the realisation rate (energy adjusted over energy asked) and the worst quality read. A new computation of the same method replaces the settlement. Refuses activation_not_found, baseline_method_unknown, series_not_found, delivery_series_required, step_unsupported, baseline_values_required, delivery_values_required, and what resample() refuses. Returns its id.';

grant execute on function flexibility.settle(uuid, uuid, text, interval) to authenticated, service_role;

update modules
   set version = '0.3.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the activations asked of it, each carried out as a command, and what each delivered against a named baseline.'
 where code = 'flexibility';
