-- Module `grid` — a device of unknown power is not a small one.
--
-- A support scheme obliges a device to stop at negative prices from a rated
-- power. support_of() read an unknown power as zero, answered that the device
-- need not stop, and injection_revenue() paid it the hours of negative price.
-- The answer is now null, unknown, and the revenue refused by name,
-- rated_power_required, until the power is given. A device whose power is
-- known, and a rule without a threshold, read as they did.

set search_path = nexgen, extensions;

create or replace function grid.support_of(p_device_id uuid, p_on date default null)
returns jsonb
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  c     grid.support_contracts%rowtype;
  s     grid.support_schemes%rowtype;
  k     grid.support_scheme_kinds%rowtype;
  r     jsonb;
  v_kw  numeric;
begin
  p_on := coalesce(p_on, day_at('device', p_device_id, now()));
  select * into c from grid.support_contracts x
   where x.device_id = p_device_id and x.valid_from <= p_on and (x.valid_to is null or x.valid_to > p_on);
  if c.id is null then
    return null;
  end if;
  select * into s from grid.support_schemes where code = c.scheme;
  select * into k from grid.support_scheme_kinds where code = s.kind;
  select rated_power_kw into v_kw from devices where id = p_device_id;
  select x into r from jsonb_array_elements(s.negative_price_rules) x
   where (x->>'valid_from')::date <= p_on and (x->>'valid_to' is null or (x->>'valid_to')::date > p_on)
   order by (x->>'valid_from')::date desc limit 1;
  return jsonb_build_object(
    'contract_id', c.id, 'scheme', s.code, 'kind', s.kind, 'formula', k.formula, 'allocation', s.allocation,
    'tariff', c.tariff, 'currency', currency_of('device', p_device_id), 'valid_from', c.valid_from, 'valid_to', c.valid_to,
    'reference', c.reference, 'source_code', s.source_code, 'scheme_reference', s.reference,
    'negative_price_stop', case when r is null then jsonb_build_object('required', false)
      else jsonb_build_object('required', case when (r->>'threshold_kw')::numeric <= 0 then true else v_kw >= (r->>'threshold_kw')::numeric end, 'threshold_kw', (r->>'threshold_kw')::numeric,
                              'valid_from', r->>'valid_from', 'reference', r->>'reference', 'source_code', coalesce(r->>'source_code', s.source_code)) end);
end;
$$;

comment on function grid.support_of(uuid, date) is
  'The support contract a device is under on a day, today where it is when none is given: scheme, kind and formula, tariff in the currency of its country, period, references; and negative_price_stop — whether the scheme''s rule holding that day obliges a device of its rated power to stop while the price is negative, with the threshold and its legal reference; null when the rated power is unknown and the rule has a threshold. Null when the device has no contract that day.';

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
  'The revenue of a device''s injection under its support contract over a period, hour by hour: kWh of each hour (resample of the injection series) at the tariff (feed-in tariff) or the strike (contract for difference: market revenue plus premium), none in an hour of negative price when the scheme obliges it to stop (read from the price series). {injected_kwh, paid_kwh, stopped_kwh, revenue, currency, provenance}. One contract holds over the period, its first and its last day the ones of the place. Refuses support_not_found, support_changes_in_period, support_formula_not_priced, rated_power_required when the scheme stops at negative prices from a power and the device''s is unknown, price_series_required, and series_incomplete when an hour of injection has no price and a negative one would stop it.';

update nexgen.modules set version = '0.9.0' where code = 'grid';
