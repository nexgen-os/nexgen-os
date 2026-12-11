-- Nexgen OS — module `flexibility` 0.27.0: what the offers of a participant
-- delivered, month by month (decision 0058).
--
-- A pool is settled by period: the party its offers are made to settles
-- with whoever offers — a supplier for the households it groups — month by
-- month, over every offer of the month, and the supplier rewards its
-- households from it. The module gave what one offer delivered
-- (`offer_delivery()`) and what one device gave month by month
-- (`monthly()`), not the month of a pool over its offers.
--
-- Now `flexibility.offers_monthly(participant, from, to, method)` gives,
-- for the offers of a participant — a household, or a group for the
-- households it holds — per month, direction and currency: the offers that
-- were asked, the activations asked under them and their devices, the
-- activations settled with the baseline `method`, the energy asked and
-- adjusted of the settled ones, the realisation against the power asked and
-- against the ramp, and the remuneration at the price of each offer. An
-- activation counts in the month it starts, cut in the time zone of the
-- participant of its device, as `monthly()` cuts it. Its months sum to what
-- `offer_delivery()` gives of each offer.
--
-- It is read by whoever reads the participant's offers: with `data.read`,
-- or with `flexibility.read`, the key of the party the offers are made to,
-- which reads a figure of the pool and never a household. Read each time
-- from the activations and their settlements, stored nowhere (decision
-- 0065). No table, no column.

set search_path = nexgen, extensions;

create or replace function flexibility.offers_monthly(
  p_participant_id  uuid,
  p_from            timestamptz,
  p_to              timestamptz,
  p_method          text default 'meter_before_meter_after'
)
returns table (
  month                date,
  direction            text,
  currency             text,
  offers               integer,
  activations          integer,
  devices              integer,
  settled              integer,
  requested_kwh        double precision,
  adjusted_kwh         double precision,
  realisation          double precision,
  realisation_at_ramp  double precision,
  remuneration         double precision
)
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_organisation_id  uuid;
  v_device_id        uuid;
begin
  select p.organisation_id into v_organisation_id from participants p where p.id = p_participant_id;
  if v_organisation_id is null
     or not (caller_bypasses_rls()
             or row_has_capability(v_organisation_id, null, p_participant_id, 'data.read')
             or row_has_capability(v_organisation_id, null, p_participant_id, 'flexibility.read')) then
    raise exception 'participant_not_found: %', p_participant_id using errcode = 'no_data_found';
  end if;
  if p_from is null or p_to is null or p_from >= p_to then
    raise exception 'period_invalid: from % to %', p_from, p_to using errcode = 'invalid_parameter_value';
  end if;
  if p_method is null or p_method not in ('meter_before_meter_after') then
    raise exception 'baseline_method_unknown: %', p_method using errcode = 'invalid_parameter_value';
  end if;

  -- A month is cut in the time zone of the participant of each device.
  select a.device_id into v_device_id
    from flexibility.activations a
    join flexibility.offers o on o.id = a.offer_id
    left join participants dp on dp.id = participant_of('device', a.device_id)
   where o.participant_id = p_participant_id
     and a.start_at >= p_from and a.start_at < p_to
     and dp.time_zone is null
   limit 1;
  if v_device_id is not null then
    raise exception 'time_zone_required: the months of % are cut in the time zone of its participant', v_device_id
      using errcode = 'invalid_parameter_value';
  end if;

  return query
  select (date_trunc('month', a.start_at at time zone dp.time_zone))::date,
         o.direction,
         -- The currency of the country of the product, written once there.
         c.currency::text,
         count(distinct o.id)::integer,
         count(a.id)::integer,
         count(distinct a.device_id)::integer,
         count(s.id)::integer,
         sum((s.results->>'requested_kwh')::double precision),
         sum((s.results->>'adjusted_kwh')::double precision),
         sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'requested_kwh')::double precision), 0),
         sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'ramped_kwh')::double precision), 0),
         sum((s.results->>'remuneration')::double precision)
    from flexibility.offers o
    join flexibility.activations a on a.offer_id = o.id
    join participants dp on dp.id = participant_of('device', a.device_id)
    left join flexibility.settlements s on s.activation_id = a.id and s.method = p_method
    left join flexibility.products f on f.code = o.product_code
    left join countries c on c.code = f.country
   where o.participant_id = p_participant_id
     and a.start_at >= p_from and a.start_at < p_to
   group by 1, 2, 3
   order by 1, 2, 3;
end;
$$;

comment on function flexibility.offers_monthly(uuid, timestamptz, timestamptz, text) is
  'What the offers of a participant — a household, or a group for the households it holds — delivered, month by month, read each time from the activations asked under them and their settlements of one baseline method (meter_before_meter_after by default): per month (cut in the time zone of the participant of each device, an activation counting in the month it starts), direction and currency of the country of the product, the offers asked, the activations and their devices, the activations settled, the energy asked and adjusted (kWh), the realisation (energy adjusted over energy asked, of the settled activations) and against the ramp, and the remuneration at the price of each offer. Its months sum to what offer_delivery() gives of each offer. A figure of the pool, never a household, read by whoever reads the offers of the participant (data.read or flexibility.read). Nothing is stored. Refuses participant_not_found (also for a participant the person cannot read), period_invalid, baseline_method_unknown, time_zone_required.';

grant execute on function flexibility.offers_monthly(uuid, timestamptz, timestamptz, text) to authenticated, service_role;

update modules
   set version = '0.27.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it and the power its household allows, never asked more at once than it can give, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, never asked more at once than the volume offered, never offering more than the capacity the market prequalified when its product asks it, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and interval by interval, asked against delivered, and the share of each participant in it, and what they gave month by month, device by device and over all the offers of a participant.'
 where code = 'flexibility';
