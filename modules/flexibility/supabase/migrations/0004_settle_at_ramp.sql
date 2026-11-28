-- Nexgen OS — module `flexibility` 0.4.0: the ramp of a device in what an
-- activation delivered (decision 0058).
--
-- A device that declares a ramp (`flexibility.devices.ramp_kw_per_min`)
-- cannot reach the power asked at the start of an activation: from its
-- operating point it changes by at most its ramp each minute. settle() now
-- reads that ramp, already a column of the device, and gives beside the
-- power asked the power the device could reach at its ramp in each interval
-- (the mean, over the interval, of the lesser of the power asked and the
-- ramp times the minutes since the start), the energy it could adjust at its
-- ramp, and the realisation against it. Nothing new is stored: the ramp is
-- written once, on the device, and read at each computation. A device
-- without a ramp reaches the power asked at once, and both realisations are
-- the same.

set search_path = nexgen, extensions;

-- ---------------------------------------------------------------------------
-- ramped_kw — the power a device could reach at its ramp, over an interval.
-- ---------------------------------------------------------------------------

create or replace function flexibility.ramped_kw(
  p_asked_kw  double precision,
  p_ramp      double precision,
  p_from_min  double precision,
  p_to_min    double precision
)
returns double precision
language sql
immutable
set search_path = nexgen, extensions, pg_temp
as $$
  select case
    when p_ramp is null or p_ramp <= 0 then p_asked_kw
    -- The whole interval before the device reaches the power asked.
    when p_to_min <= p_asked_kw / p_ramp then p_ramp * (p_to_min + p_from_min) / 2
    -- The whole interval after it.
    when p_from_min >= p_asked_kw / p_ramp then p_asked_kw
    -- It reaches the power asked during the interval.
    else (p_ramp * (power(p_asked_kw / p_ramp, 2) - power(p_from_min, 2)) / 2
          + p_asked_kw * (p_to_min - p_asked_kw / p_ramp)) / (p_to_min - p_from_min)
  end
$$;

comment on function flexibility.ramped_kw(double precision, double precision, double precision, double precision) is
  'The mean power a device could reach at its ramp from p_from_min to p_to_min minutes after the start of an activation: the mean of min(asked, ramp x t) over the interval, kW. A ramp null reaches the power asked at once.';

grant execute on function flexibility.ramped_kw(double precision, double precision, double precision, double precision) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- settle — the energy an activation adjusted, against a named baseline and
-- against what the device could reach at its ramp.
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
  -- The ramp the device declares, kW per minute; null when it declares none.
  v_ramp      double precision;
  v_ramped    double precision;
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
  select d.ramp_kw_per_min into v_ramp from flexibility.devices d where d.id = a.device_id;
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

  -- Each bucket also gives the power the device could reach at its ramp:
  -- the mean over the bucket, from t0 to t1 minutes after the start, of
  -- min(asked, ramp x t), which reaches the power asked at tr = asked / ramp.
  select count(*),
         jsonb_agg(jsonb_build_object('at', b.bucket, 'measured_kw', b.kw,
                                      'delivered_kw', v_dir * v_sign * (b.kw - v_baseline),
                                      'ramped_kw', b.ramped_kw) order by b.bucket),
         avg(v_dir * v_sign * (b.kw - v_baseline)),
         sum(v_dir * v_sign * (b.kw - v_baseline)) * v_hours,
         sum(b.ramped_kw) * v_hours,
         greatest(max(b.quality), v_quality)
    into v_count, v_intervals, v_delivered, v_adjusted, v_ramped, v_quality
    from (select x.bucket,
                 case when q.aggregation = 'sum' then x.value / v_hours else x.value end kw,
                 x.quality,
                 flexibility.ramped_kw(a.requested_kw::double precision, v_ramp,
                                       extract(epoch from x.bucket - a.start_at) / 60.0,
                                       extract(epoch from x.bucket + p_step - a.start_at) / 60.0) ramped_kw
            from resample(p_series_id, a.start_at, a.end_at, p_step) x
           where x.value is not null) b;
  if v_count < v_expected then
    raise exception 'delivery_values_required: % of % intervals of % have a value from % to %', v_count, v_expected, p_series_id, a.start_at, a.end_at
      using errcode = 'no_data_found';
  end if;
  v_asked := a.requested_kw::double precision * extract(epoch from a.end_at - a.start_at) / 3600.0;

  insert into flexibility.settlements (activation_id, method, provenance, inputs, results)
  values (p_activation_id, p_method, 'flexibility.settle 0.4.0',
          jsonb_build_object('series_id', p_series_id, 'quantity_code', s.quantity_code, 'object_kind', s.object_kind,
                             'object_id', s.object_id, 'sign', v_sign, 'step', p_step::text,
                             'baseline', jsonb_build_object('method', p_method, 'from', a.start_at - p_step, 'to', a.start_at),
                             'requested_kw', a.requested_kw, 'ramp_kw_per_min', v_ramp, 'direction', a.direction, 'start_at', a.start_at, 'end_at', a.end_at),
          jsonb_build_object('baseline_kw', v_baseline,
                             'intervals', v_intervals,
                             'delivered_kw', v_delivered,
                             'requested_kwh', v_asked,
                             'adjusted_kwh', v_adjusted,
                             'deviation_kw', v_delivered - a.requested_kw::double precision,
                             'deviation_pct', 100 * (v_delivered - a.requested_kw::double precision) / a.requested_kw::double precision,
                             'realisation', v_adjusted / v_asked,
                             'ramped_kwh', v_ramped,
                             'realisation_at_ramp', v_adjusted / v_ramped,
                             'quality', v_quality))
  on conflict (activation_id, method) do update
     set provenance = excluded.provenance, inputs = excluded.inputs, results = excluded.results
  returning id into v_id;
  return v_id;
end;
$$;

comment on function flexibility.settle(uuid, uuid, text, interval) is
  'What an activation delivered, kept in flexibility.settlements: read from a measured power or energy series of the device or of a meter of its participant (production and injection count as more injection, consumption and offtake as more offtake), each bucket of the step (15 minutes by default) as a mean power, against the baseline of the method — meter_before_meter_after (NAESB): the mean power of the bucket just before the activation, held for its whole length. Gives the power delivered bucket by bucket in the direction asked, its mean, the energy asked and adjusted (kWh), the deviation from the power asked (kW and per cent), the realisation rate (energy adjusted over energy asked), the power and the energy the device could reach at the ramp it declares and the realisation against them, and the worst quality read. A new computation of the same method replaces the settlement. Refuses activation_not_found, baseline_method_unknown, series_not_found, delivery_series_required, step_unsupported, baseline_values_required, delivery_values_required, and what resample() refuses. Returns its id.';

grant execute on function flexibility.settle(uuid, uuid, text, interval) to authenticated, service_role;

update modules
   set version = '0.4.0'
 where code = 'flexibility';
