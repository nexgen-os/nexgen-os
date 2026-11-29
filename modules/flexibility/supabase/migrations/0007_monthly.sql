-- Nexgen OS — module `flexibility` 0.7.0: what the activations of a device
-- gave, month by month (decision 0058).
--
-- A producer, an aggregator or a grid operator reads the activations of a
-- device by month: how many were asked, how many are settled, the energy
-- asked and adjusted, the realisation rate, the remuneration and the
-- remuneration per MW of the power the device can be asked. Every figure
-- is already written once — the activation, its settlement, the power the
-- device declares — so this is a read, computed each time it is asked for:
-- nothing new is stored. A month is cut in the time zone of the
-- participant of the device; an activation counts in the month it starts.

set search_path = nexgen, extensions;

create or replace function flexibility.monthly(
  p_device_id  uuid,
  p_from       timestamptz,
  p_to         timestamptz,
  p_method     text default 'meter_before_meter_after'
)
returns table (
  month                 date,
  direction             text,
  currency              text,
  activations           int,
  settled               int,
  requested_kwh         double precision,
  adjusted_kwh          double precision,
  realisation           double precision,
  realisation_at_ramp   double precision,
  remuneration          double precision,
  capacity_kw           double precision,
  remuneration_per_mw   double precision
)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  d     flexibility.devices%rowtype;
  v_tz  text;
begin
  select * into d from flexibility.devices f where f.id = p_device_id;
  if not found then
    raise exception 'device_not_flexible: % has no row in flexibility.devices', p_device_id using errcode = 'no_data_found';
  end if;
  if p_from is null or p_to is null or p_from >= p_to then
    raise exception 'period_invalid: from % to %', p_from, p_to using errcode = 'invalid_parameter_value';
  end if;
  if p_method is null or p_method not in ('meter_before_meter_after') then
    raise exception 'baseline_method_unknown: %', p_method using errcode = 'invalid_parameter_value';
  end if;
  select p.time_zone into v_tz from participants p where p.id = participant_of('device', p_device_id);
  if v_tz is null then
    raise exception 'time_zone_required: the months of % are cut in the time zone of its participant', p_device_id
      using errcode = 'invalid_parameter_value';
  end if;

  return query
  select (date_trunc('month', a.start_at at time zone v_tz))::date,
         a.direction,
         -- The currency of the country of the product of its offer, written
         -- once there; null outside an offer.
         c.currency::text,
         count(*)::int,
         count(s.id)::int,
         sum((s.results->>'requested_kwh')::double precision),
         sum((s.results->>'adjusted_kwh')::double precision),
         sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'requested_kwh')::double precision), 0),
         sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'ramped_kwh')::double precision), 0),
         sum((s.results->>'remuneration')::double precision),
         (case a.direction when 'up' then d.power_up_kw else d.power_down_kw end)::double precision,
         sum((s.results->>'remuneration')::double precision)
           / nullif((case a.direction when 'up' then d.power_up_kw else d.power_down_kw end)::double precision / 1000.0, 0)
    from flexibility.activations a
    left join flexibility.settlements s on s.activation_id = a.id and s.method = p_method
    left join flexibility.offers o on o.id = a.offer_id
    left join flexibility.products f on f.code = o.product_code
    left join countries c on c.code = f.country
   where a.device_id = p_device_id
     and a.start_at >= p_from and a.start_at < p_to
   group by 1, 2, 3, d.power_up_kw, d.power_down_kw
   order by 1, 2, 3;
end;
$$;

comment on function flexibility.monthly(uuid, timestamptz, timestamptz, text) is
  'What the activations of a flexible device gave, month by month, read each time from the activations and their settlements of one baseline method (meter_before_meter_after by default): per month (cut in the time zone of the participant of the device, an activation counting in the month it starts), direction and currency of its offer, the activations asked and settled, the energy asked and adjusted (kWh), the realisation rate (energy adjusted over energy asked, of the settled activations), the realisation against the ramp the device declares, the remuneration, the power the device can be asked in that direction (kW) and the remuneration per MW of it. Nothing is stored. Refuses device_not_flexible, period_invalid, baseline_method_unknown, time_zone_required.';

grant execute on function flexibility.monthly(uuid, timestamptz, timestamptz, text) to authenticated, service_role;

update modules
   set version = '0.7.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant for a product of its pack in a window, the activations asked of them, each carried out as a command, what each delivered against a named baseline and was paid, and what they gave month by month.'
 where code = 'flexibility';
