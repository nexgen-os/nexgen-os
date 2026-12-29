-- Module `grid` — a day of injection is not paid at the price of midnight.
--
-- Where a device must stop at negative prices, injection_revenue() reads its
-- injection and the market price hour by hour. An injection kept by day stands
-- whole in its first hour: the day was paid, or left unpaid, on the price of
-- midnight alone, whatever the price was while the sun shone.
--
-- Such a reading is now refused, `series_step_too_long`, as an indicator
-- refuses it. A price that holds as long as the injection decides for all of
-- it, and a contract that never obliges the device to stop pays an energy
-- whichever hour it is dated at: both read as they did. No signature changes.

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

update nexgen.modules set version = '0.10.0' where code = 'grid';
