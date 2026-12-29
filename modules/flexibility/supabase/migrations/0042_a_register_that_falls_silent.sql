-- Module `flexibility` — a register that falls silent gives no power.
--
-- A cumulative register gives the energy between two of its readings, and
-- resample() dates it at the first. A register that fell silent put the
-- energy of its whole silence in the bucket it fell silent in, and
-- power_down_available() and settle() divided it by the length of that
-- bucket: 5 kW held over an hour and a quarter without a reading were 25 kW
-- in the last quarter hour of an activation. 0041 left the registers out.
--
-- A bucket of a register is whole when the register was read at both its
-- edges, flexibility.register_whole(); what it did in between changes
-- nothing, since a register forgets no energy. Any other is a bucket without
-- a value, as an energy measured in part is. No signature changes.

set search_path = nexgen, extensions;

create function flexibility.register_whole(p_series_id uuid, p_from timestamptz, p_to timestamptz)
returns boolean
language sql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
  -- A reading is at an edge when it comes less than a step of the register
  -- after it; a register without a step, read when it is read, within a
  -- tenth of the bucket.
  select coalesce(bool_and(exists (
           select 1 from series_values v
            where v.series_id = s.id and v.quality <> 3
              and v.at >= edge and v.at < edge + coalesce(s.step, (p_to - p_from) / 10))), false)
    from series s cross join unnest(array[p_from, p_to]) edge
   where s.id = p_series_id;
$$;

comment on function flexibility.register_whole(uuid, timestamptz, timestamptz) is
  'Whether a cumulative register was read at both edges of [from, to): a reading that is not missing less than one step of the series after each, or within a tenth of the period for a series without a step. Otherwise the increment resample() gives of the period holds the energy of a silence, or lacks a part of its own. Read by power_down_available() and settle() under the caller''s row level security; false for a series the caller cannot read, and for readings series_retain() removed.';

grant execute on function flexibility.register_whole(uuid, timestamptz, timestamptz) to authenticated, service_role;

create or replace function flexibility.power_down_available(
  p_series_id  uuid,
  p_from       timestamptz,
  p_to         timestamptz,
  p_step       interval default interval '15 minutes'
)
returns table (bucket timestamptz, operating_kw double precision, available_kw double precision, quality smallint)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  s     series%rowtype;
  q     quantities%rowtype;
  v_cap double precision;
  -- The zone the buckets of a day or more are cut in; null under a day.
  v_tz  text;
begin
  select * into s from series where id = p_series_id;
  if not found then
    raise exception 'series_not_found: %', p_series_id using errcode = 'no_data_found';
  end if;
  if s.object_kind <> 'device' or s.quantity_code not in ('production_power', 'production_energy') then
    raise exception 'production_series_required: % is % of a %', p_series_id, s.quantity_code, s.object_kind
      using errcode = 'check_violation';
  end if;
  if s.kind not in ('measured', 'simulated', 'forecast') then
    raise exception 'production_series_required: % is a % series', p_series_id, s.kind
      using errcode = 'check_violation';
  end if;
  if p_step is null or p_step <= interval '0' or extract(year from p_step) <> 0 or extract(month from p_step) <> 0 then
    raise exception 'step_unsupported: %', p_step using errcode = 'invalid_parameter_value';
  end if;
  select * into q from quantities where code = s.quantity_code;
  -- An energy kept by a longer step stands whole in the first bucket of it.
  if q.aggregation = 'sum' and s.step > p_step then
    raise exception 'series_step_too_long: series % is kept by %, which says nothing of the power within; ask a step of % or more', s.id, s.step, s.step
      using errcode = 'invalid_parameter_value';
  end if;
  if extract(day from p_step) <> 0 then
    v_tz := series_time_zone(p_series_id);
  end if;
  select d.power_down_kw into v_cap from flexibility.devices d where d.id = s.object_id;

  return query
    select r.bucket,
           r.op,
           greatest(0, least(r.op, coalesce(v_cap, r.op))),
           r.quality
    from (
      select x.bucket,
             -- An energy per bucket is turned into its mean power.
             case when q.aggregation = 'sum'
                  then x.value / (extract(epoch from p_step) / 3600.0)
                  else x.value end as op,
             x.quality
      from resample(p_series_id, p_from, p_to, p_step) x
      where x.value is not null
        -- An energy measured in part, or a register silent at an edge of the
        -- bucket, does not give the power of it.
        and (q.aggregation <> 'sum'
             or case when s.value_kind = 'cumulative' then flexibility.register_whole(p_series_id, x.bucket, case when v_tz is null then x.bucket + p_step else ((x.bucket at time zone v_tz) + p_step) at time zone v_tz end)
                     else x.expected is null or x.samples >= x.expected end)
    ) r
    order by r.bucket;
end;
$$;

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
  -- The price of the offer the activation is asked under, per MWh, and the
  -- currency of the country of its product; null outside an offer.
  v_price     double precision;
  v_currency  text;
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
  -- An energy kept by a longer step stands whole in the first bucket of it.
  if q.aggregation = 'sum' and s.step > p_step then
    raise exception 'series_step_too_long: series % is kept by %, which says nothing of the power within; settle by a step of % or more', s.id, s.step, s.step
      using errcode = 'invalid_parameter_value';
  end if;
  v_dir := case a.direction when 'up' then 1 else -1 end;
  select d.ramp_kw_per_min into v_ramp from flexibility.devices d where d.id = a.device_id;
  select o.price_per_mwh, c.currency into v_price, v_currency
    from flexibility.offers o
    join flexibility.products p on p.code = o.product_code
    join countries c on c.code = p.country
   where o.id = a.offer_id;
  v_expected := (extract(epoch from a.end_at - a.start_at) / extract(epoch from p_step))::int;

  -- Meter Before / Meter After: the mean power of the bucket just before
  -- the activation. Each bucket is read as a mean power, kW: the energy of a
  -- bucket divided by its length in hours. An energy measured in part, or a
  -- register silent at an edge of the bucket, is taken for a missing one.
  select case when q.aggregation = 'sum' then x.value / v_hours else x.value end, x.quality
    into v_baseline, v_quality
    from resample(p_series_id, a.start_at - p_step, a.start_at, p_step) x
   where x.value is not null
     and (q.aggregation <> 'sum'
          or case when s.value_kind = 'cumulative' then flexibility.register_whole(p_series_id, a.start_at - p_step, a.start_at)
                  else x.expected is null or x.samples >= x.expected end);
  if v_baseline is null then
    raise exception 'baseline_values_required: no whole value of % from % to %', p_series_id, a.start_at - p_step, a.start_at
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
           where x.value is not null
             and (q.aggregation <> 'sum'
                  or case when s.value_kind = 'cumulative' then flexibility.register_whole(p_series_id, x.bucket, x.bucket + p_step)
                          else x.expected is null or x.samples >= x.expected end)) b;
  if v_count < v_expected then
    raise exception 'delivery_values_required: % of % intervals of % have a whole value from % to %', v_count, v_expected, p_series_id, a.start_at, a.end_at
      using errcode = 'no_data_found';
  end if;
  v_asked := a.requested_kw::double precision * extract(epoch from a.end_at - a.start_at) / 3600.0;

  insert into flexibility.settlements (activation_id, method, provenance, inputs, results)
  values (p_activation_id, p_method, 'flexibility.settle 0.6.0',
          jsonb_build_object('series_id', p_series_id, 'quantity_code', s.quantity_code, 'object_kind', s.object_kind,
                             'object_id', s.object_id, 'sign', v_sign, 'step', p_step::text,
                             'baseline', jsonb_build_object('method', p_method, 'from', a.start_at - p_step, 'to', a.start_at),
                             'requested_kw', a.requested_kw, 'ramp_kw_per_min', v_ramp, 'offer_id', a.offer_id,
                             'price_per_mwh', v_price, 'currency', v_currency, 'direction', a.direction, 'start_at', a.start_at, 'end_at', a.end_at),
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
                             'remuneration', greatest(v_adjusted, 0) / 1000.0 * v_price,
                             'quality', v_quality))
  on conflict (activation_id, method) do update
     set provenance = excluded.provenance, inputs = excluded.inputs, results = excluded.results
  returning id into v_id;
  return v_id;
end;
$$;

update nexgen.modules set version = '0.42.0' where code = 'flexibility';
