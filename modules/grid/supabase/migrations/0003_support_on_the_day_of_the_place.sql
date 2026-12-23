-- Nexgen OS — module `grid`: the support contract of a period is the one of its first day at the place.
--
-- injection_revenue() read the contract on the first day of the period in
-- the time zone of the session: a contract that starts on 1 July, asked from
-- midnight in Europe, was refused as support_not_found, or gave way to the
-- contract it follows. The day is now the device's (day_at()). And the price
-- series, needed only where the scheme stops at negative prices, was read
-- even when none was given, and refused as series_not_found. The function is
-- otherwise the one of 0001_grid.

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
  v_stop     boolean;
  v_energy   double precision := 0;
  v_paid     double precision := 0;
  v_stopped  double precision := 0;
  h          record;
begin
  if v_support is null then
    raise exception 'support_not_found: device % has no support contract on %', p_device_id, v_day using errcode = 'no_data_found';
  end if;
  if v_support->>'formula' not in ('fixed_price', 'sliding_premium') or v_support->'tariff' = 'null'::jsonb then
    raise exception 'support_formula_not_priced: % pays no price per MWh injected', v_support->>'scheme' using errcode = 'feature_not_supported';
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
    if v_stop and h.price < 0 then
      v_stopped := v_stopped + h.kwh;
    else
      v_paid := v_paid + h.kwh;
    end if;
  end loop;
  return jsonb_build_object(
    'scheme', v_support->>'scheme', 'formula', v_support->>'formula', 'tariff', v_support->'tariff', 'currency', v_support->>'currency',
    'injected_kwh', v_energy, 'paid_kwh', v_paid, 'stopped_kwh', v_stopped,
    'revenue', round((v_paid / 1000 * (v_support->>'tariff')::double precision)::numeric, 2),
    'negative_price_stop', v_support->'negative_price_stop',
    'provenance', jsonb_build_object('program', 'grid.injection_revenue', 'contract_id', v_support->'contract_id',
                                     'injection_series', p_injection_series, 'price_series', p_price_series, 'step', 'PT1H'));
end;
$$;

update nexgen.modules set version = '0.5.0' where code = 'grid';
