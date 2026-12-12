-- Nexgen OS — module `flexibility` 0.29.0: the share of each participant in
-- what the offers of a pool delivered, month by month (decision 0058).
--
-- A pool is settled by month: the party its offers are made to settles with
-- whoever offers over every offer of the month (`offers_monthly()`, 0.27.0),
-- and a supplier rewards each household of the pool for what its devices
-- gave that month. The module gave the share of each participant in one
-- offer (`offer_shares()`) and the month of the pool as a whole, not the
-- month of each household.
--
-- Now `flexibility.offers_monthly_shares(participant, from, to, method)`
-- gives, for the offers of a participant — a household, or a group for the
-- households it holds — per month, participant whose devices were asked,
-- direction and currency: the offers it was asked under, the activations
-- and their devices, the activations settled with the baseline `method`,
-- the energy asked and adjusted of the settled ones, the realisation
-- against the power asked and against the ramp, and the remuneration at the
-- price of each offer. A month is cut as `offers_monthly()` cuts it, in the
-- time zone of the participant of each device, an activation counting in
-- the month it starts; the rows of a month sum to the month of
-- `offers_monthly()`, and over an offer to `offer_shares()`.
--
-- The figures of each household: read under row level security, as
-- `offer_shares()` is, by whoever reads the devices of the pool — the
-- organisation that offers, never the party its offers are made to, whose
-- key reads no participant and is refused `participant_not_found`. Read
-- each time from the activations and their settlements, stored nowhere
-- (decision 0065). No table, no column.

set search_path = nexgen, extensions;

create or replace function flexibility.offers_monthly_shares(
  p_participant_id  uuid,
  p_from            timestamptz,
  p_to              timestamptz,
  p_method          text default 'meter_before_meter_after'
)
returns table (
  month                date,
  participant_id       uuid,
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
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_device_id  uuid;
begin
  if not exists (select 1 from participants p where p.id = p_participant_id) then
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
         dp.id,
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
   group by 1, 2, 3, 4
   order by 1, 2, 3, 4;
end;
$$;

comment on function flexibility.offers_monthly_shares(uuid, timestamptz, timestamptz, text) is
  'The share of each participant in what the offers of a participant — a household, or a group for the households it holds — delivered, month by month, read each time from the activations asked under them and their settlements of one baseline method (meter_before_meter_after by default): per month (cut in the time zone of the participant of each device, an activation counting in the month it starts), participant whose devices were asked, direction and currency of the country of the product, the offers it was asked under, the activations and their devices, the activations settled, the energy asked and adjusted (kWh), the realisation (energy adjusted over energy asked, of the settled activations) and against the ramp, and the remuneration at the price of each offer. The rows of a month sum to flexibility.offers_monthly(), and over an offer to flexibility.offer_shares(). The figures of each household, read under row level security by whoever reads the devices of the pool, never by the party the offers are made to. Nothing is stored. Refuses participant_not_found (also for a participant the person cannot read), period_invalid, baseline_method_unknown, time_zone_required.';

grant execute on function flexibility.offers_monthly_shares(uuid, timestamptz, timestamptz, text) to authenticated, service_role;

update modules
   set version = '0.29.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it and the power its household allows, never asked more at once than it can give, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, never asked more at once than the volume offered, never offering more than the capacity the market prequalified when its product asks it, nor asked more than the capacity prequalified when the order runs, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and interval by interval, asked against delivered, and the share of each participant in it, and what they gave month by month, device by device, over all the offers of a participant and participant by participant.'
 where code = 'flexibility';
