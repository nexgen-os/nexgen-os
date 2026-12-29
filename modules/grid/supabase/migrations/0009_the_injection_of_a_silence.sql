-- Module `grid` — the injection of a silence is not paid at the price of its first hour.
--
-- A register gives the energy between two readings, dated at the first. One
-- silent from 10:00 to 14:00 put four hours of injection in the hour of 10:00:
-- under a support that stops at negative prices, all of it was paid or none,
-- on the sign of the price at 10:00. Silent across the end of a period, it
-- was paid in it for what the device injected after.
--
-- injection_revenue() now refuses both, `series_incomplete`. A silence whose
-- hours all have a price of the same sign, or that a contract without a stop
-- pays the same, changes nothing, nor does one nothing was injected over. No
-- signature changes.

set search_path = nexgen, extensions;

create or replace function grid.injection_revenue(
  p_device_id        uuid,
  p_injection_series uuid,
  p_from             timestamptz,
  p_to               timestamptz,
  p_price_series     uuid default null
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_day      date := day_at('device', p_device_id, p_from);
  v_support  jsonb := grid.support_of(p_device_id, v_day);
  v_last_day date := day_at('device', p_device_id, p_to - interval '1 microsecond');
  v_last     jsonb := grid.support_of(p_device_id, v_last_day);
  v_stop     boolean;
  v_energy   double precision := 0;
  v_paid     double precision := 0;
  v_stopped  double precision := 0;
  v_unpriced int := 0;
  v_kept     interval;
  h          record;
begin
  if v_support is null then
    raise exception 'support_not_found: device % has no support contract on %', p_device_id, v_day using errcode = 'no_data_found';
  end if;
  if v_last->'contract_id' is distinct from v_support->'contract_id'
     or v_last #> '{negative_price_stop,required}' is distinct from v_support #> '{negative_price_stop,required}' then
    raise exception 'support_changes_in_period: the support of device % is not the same on % and on %; price each period apart', p_device_id, v_day, v_last_day
      using errcode = 'invalid_parameter_value';
  end if;
  if v_support->>'formula' not in ('fixed_price', 'sliding_premium') or v_support->'tariff' = 'null'::jsonb then
    raise exception 'support_formula_not_priced: % pays no price per MWh injected', v_support->>'scheme' using errcode = 'feature_not_supported';
  end if;
  if v_support #> '{negative_price_stop,required}' = 'null'::jsonb then
    raise exception 'rated_power_required: % stops at negative prices from % kW, and the rated power of device % is not known', v_support->>'scheme',
      v_support #>> '{negative_price_stop,threshold_kw}', p_device_id using errcode = 'invalid_parameter_value';
  end if;
  v_stop := coalesce((v_support #>> '{negative_price_stop,required}')::boolean, false);
  if v_stop and p_price_series is null then
    raise exception 'price_series_required: % stops at negative prices; give the market price series of its zone', v_support->>'scheme'
      using errcode = 'invalid_parameter_value';
  end if;
  -- An injection kept by a longer step than an hour says nothing of the hours
  -- the price is negative in, unless the price holds as long.
  select s.step into v_kept from series s
   where v_stop and s.id = p_injection_series and s.step > interval '1 hour'
     and exists (select 1 from series p where p.id = p_price_series and coalesce(p.step, interval '0') < s.step);
  if v_kept is not null then
    raise exception 'series_step_too_long: injection series % is kept by %, which says nothing of its hours; whether device % injects at a negative price is not known', p_injection_series, v_kept, p_device_id
      using errcode = 'invalid_parameter_value';
  end if;
  -- A register gives the energy of a silence at the reading before it. Within
  -- the period it is the same energy, and the same revenue unless the device
  -- must stop in a part of the hours it lasts; past an edge, a part of it is
  -- not of the period.
  for h in
    select g.starts, g.ends, g.starts < p_from or g.ends > p_to as past,
           (select count(*) filter (where p.value >= 0) = count(*) or count(*) filter (where p.value < 0) = count(*)
              from generate_series(date_bin('1 hour', g.starts, p_from), g.ends - interval '1 microsecond', interval '1 hour') x(bucket)
              left join (select r.bucket, r.value
                           from (select p_price_series id where v_stop offset 0) s
                          cross join lateral resample(s.id, p_from, p_to, interval '1 hour') r) p on p.bucket = x.bucket) as one_sign
      from register_silences(p_injection_series, p_from, p_to, interval '1 hour') g
     where g.value <> 0
  loop
    if h.past then
      raise exception 'series_incomplete: injection register % was not read from % to %, past an edge of the period; what device % injected within it is not known', p_injection_series, h.starts, h.ends, p_device_id
        using errcode = 'invalid_parameter_value';
    elsif v_stop and not h.one_sign then
      raise exception 'series_incomplete: injection register % was not read from % to %, and the price is negative, or unknown, in a part of it; whether device % injected then is not known', p_injection_series, h.starts, h.ends, p_device_id
        using errcode = 'invalid_parameter_value';
    end if;
  end loop;
  for h in
    select i.bucket, i.value kwh, p.value price
      from resample(p_injection_series, p_from, p_to, interval '1 hour') i
      left join (select r.bucket, r.value
                   from (select p_price_series id where p_price_series is not null offset 0) s
                  cross join lateral resample(s.id, p_from, p_to, interval '1 hour') r) p on p.bucket = i.bucket
     where i.value is not null and i.value = i.value
  loop
    v_energy := v_energy + h.kwh;
    if v_stop and h.price is null and h.kwh <> 0 then
      v_unpriced := v_unpriced + 1;
    elsif v_stop and h.price < 0 then
      v_stopped := v_stopped + h.kwh;
    else
      v_paid := v_paid + h.kwh;
    end if;
  end loop;
  if v_unpriced > 0 then
    raise exception 'series_incomplete: price series % has no value in % of the hours device % injects in; whether it must stop then is not known', p_price_series, v_unpriced, p_device_id
      using errcode = 'invalid_parameter_value';
  end if;
  return jsonb_build_object(
    'scheme', v_support->>'scheme', 'formula', v_support->>'formula', 'tariff', v_support->'tariff', 'currency', v_support->>'currency',
    'injected_kwh', v_energy, 'paid_kwh', v_paid, 'stopped_kwh', v_stopped,
    'revenue', round((v_paid / 1000 * (v_support->>'tariff')::double precision)::numeric, 2),
    'negative_price_stop', v_support->'negative_price_stop',
    'provenance', jsonb_build_object('program', 'grid.injection_revenue', 'contract_id', v_support->'contract_id',
                                     'injection_series', p_injection_series, 'price_series', p_price_series, 'step', 'PT1H'));
end;
$$;

comment on function grid.injection_revenue(uuid, uuid, timestamptz, timestamptz, uuid) is
  'The revenue of a device''s injection under its support contract over a period, hour by hour: kWh of each hour (resample of the injection series) at the tariff (feed-in tariff) or the strike (contract for difference: market revenue plus premium), none in an hour of negative price when the scheme obliges it to stop (read from the price series). {injected_kwh, paid_kwh, stopped_kwh, revenue, currency, provenance}. One contract holds over the period, its first and its last day the ones of the place. Refuses support_not_found, support_changes_in_period, support_formula_not_priced, rated_power_required when the scheme stops at negative prices from a power and the device''s is unknown, price_series_required, and series_incomplete when an hour of injection has no price and a negative one would stop it, or when the injection is a register that was silent past an edge of the period, or over hours a negative price stops a part of.';

update nexgen.modules set version = '0.11.0' where code = 'grid';
