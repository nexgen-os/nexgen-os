-- Nexgen OS — module `flexibility` 0.31.0: the cost of flexibility, what a
-- household gives up when its device is asked, beside the forecast.
--
-- The party an offer is made to reads what the pool can give quarter hour
-- by quarter hour (`offer_forecast()`), never what it costs the households
-- to give it. A household that pays the same price at every hour loses
-- nothing when its battery charges now rather than later; a household on a
-- price that changes hour by hour loses the spread between the hour it is
-- asked and the cheapest hour it would have used. Without that figure an
-- order is asked whatever it costs.
--
-- One definition, `flexibility.device_cost(device, direction, from, to,
-- step)`: for each bucket of a period, per MWh, in the currency of the
-- place, what the household of a device loses by moving one MWh of its
-- energy into the bucket (`down`: more offtake, or less injection, now) or
-- out of it (`up`: less offtake now), against the cheapest other interval of
-- its price the same day in its time zone — `down` the price of the bucket less that
-- cheapest price, `up` that cheapest price less the price of the bucket,
-- never below zero. The price is the one the indicators read for the same
-- household, never a second one: the nearest `energy_price` series of the
-- device, its parents or its organisation (`kpis.price_series_of()`, the
-- weighting of `kpis.measure()`); without one, the energy price of its
-- segment the savings indicator reads (`self_consumption_savings`, through
-- `kpis.parameter_by_segment()` and `parameter_of()`), a price that does not
-- change in the day, hence a cost of zero; with neither, undecided (null).
--
-- `flexibility.offer_cost(offer, step)` puts it on the grid of the forecast,
-- the figure of a pool, never a household, for whoever offers it: per
-- bucket the devices that take part, and the lowest and the highest cost
-- among them — below the lowest, no device is worth asking; above the
-- highest, all of them are. A device whose cost is undecided leaves the
-- bucket undecided, as in the forecast. It reads the prices of the
-- households, series a key holding `flexibility.read` alone never reads:
-- such a key is refused `not_allowed`, the party the offer is made to reads
-- the cost when a later step gives it a reading of its own.
--
-- What it does not model: the peak a household would have shaved, the
-- solar production it would have consumed, the comfort of a heat pump, the
-- losses of a battery; a price series read as it is, its grid fees at a
-- flat rate. The module now requires `kpis`, which holds the one reading of
-- the price (`module_required` when it is not installed). Read each time,
-- stored nowhere: no table, no column (decision 0065).

set search_path = nexgen, extensions;

create or replace function flexibility.device_cost(
  p_device_id  uuid,
  p_direction  text,
  p_from       timestamptz,
  p_to         timestamptz,
  p_step       interval default '15 minutes'
)
returns table (bucket timestamptz, cost_per_mwh double precision)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_tz     text;
  v_ids    uuid[];
  v_spec   jsonb;
  v_code   text;
  v_fixed  boolean := false;
  v_read   interval;
begin
  if to_regprocedure('kpis.price_series_of(text, uuid, text, text, boolean)') is null then
    raise exception 'module_required: the cost of flexibility reads the price of the household as the kpis module does, which is not installed'
      using errcode = 'undefined_function';
  end if;
  if p_direction is null or p_direction not in ('up', 'down') then
    raise exception 'direction_invalid: %', p_direction using errcode = 'invalid_parameter_value';
  end if;
  if p_from is null or p_to is null or p_to <= p_from then
    raise exception 'period_invalid: from % to %', p_from, p_to using errcode = 'invalid_parameter_value';
  end if;
  if p_step is null or p_step <= interval '0' or p_step >= interval '1 day'
     or extract(year from p_step) <> 0 or extract(month from p_step) <> 0
     or extract(epoch from (p_to - p_from))::numeric % extract(epoch from p_step)::numeric <> 0 then
    raise exception 'step_unsupported: % does not divide the period from % to %', p_step, p_from, p_to
      using errcode = 'invalid_parameter_value';
  end if;
  if not exists (select 1 from devices d where d.id = p_device_id) then
    raise exception 'device_not_found: %', p_device_id using errcode = 'no_data_found';
  end if;
  v_tz := kpis.time_zone_of('device', p_device_id);
  if v_tz is null then
    raise exception 'time_zone_required: the day the cost of device % is read over is cut in the time zone of its participant', p_device_id
      using errcode = 'invalid_parameter_value';
  end if;

  select x.ids into v_ids from kpis.price_series_of('device', p_device_id, 'energy_price', null, false) x;

  if cardinality(v_ids) = 0 then
    -- No price series: the energy price of the segment, as the savings
    -- indicator reads it. The same price at every hour costs nothing to move.
    select i.variables->'energy_price' into v_spec from kpis.indicators i where i.code = 'self_consumption_savings';
    v_code := case when v_spec is not null then kpis.parameter_by_segment('device', p_device_id, v_spec) end;
    if v_code is not null then
      begin
        perform parameter_of('device', p_device_id, v_code, p_from);
        v_fixed := true;
      exception when no_data_found then
        v_fixed := false;
      end;
    end if;
    return query
    select g, case when v_fixed then 0::double precision end
      from generate_series(p_from, p_to - p_step, p_step) g
     order by g;
    return;
  end if;

  -- A price holds over its own interval: an hourly price is read by the
  -- hour, and each quarter hour of the hour takes it.
  v_read := greatest(p_step, coalesce((select max(se.step) from series se
                                        where se.id = any (v_ids) and se.step is not null
                                          and series_step_shape(se.step) = 'time' and se.step < interval '1 day'), p_step));

  return query
  with prices as (
    -- The price of each interval of every day the period touches, in the time zone of the household.
    select pr.at, pr.v, date_trunc('day', pr.at at time zone v_tz) d
      from kpis.read_amounts(v_ids, 'mean',
                             date_trunc('day', p_from at time zone v_tz) at time zone v_tz,
                             (date_trunc('day', (p_to - interval '1 microsecond') at time zone v_tz) + interval '1 day') at time zone v_tz,
                             v_read, v_tz, interval '0') pr
  ),
  costs as (
    select x.at,
           case when r.ref is null then null
                when p_direction = 'down' then greatest(x.v - r.ref, 0)
                else greatest(r.ref - x.v, 0) end c
      from prices x
      cross join lateral (select min(y.v) ref from prices y where y.d = x.d and y.at <> x.at) r
  )
  select g, c.c
    from generate_series(p_from, p_to - p_step, p_step) g
    left join costs c on c.at <= g and g < c.at + v_read
   order by g;
end;
$$;

comment on function flexibility.device_cost(uuid, text, timestamptz, timestamptz, interval) is
  'The cost of flexibility of a device, bucket by bucket of the step (15 minutes by default, dated at its start, UTC) over a period: what its household loses, per MWh in the currency of its place, by moving one MWh of its energy into the bucket (down: more offtake or less injection now; the price of the bucket less the cheapest price of the other intervals of its price the same day in its time zone; a price holds over its own interval, an hourly price over each quarter hour of the hour) or out of it (up: that cheapest price less the price of the bucket), never below zero. The price is the one the indicators read: the nearest energy_price series of the device, its parents or its organisation (kpis.price_series_of()); without one, the energy price of its segment the savings indicator self_consumption_savings reads (kpis.parameter_by_segment(), parameter_of()), the same at every hour, hence zero; with neither, or a bucket without a price, or a day with a single price, null. It does not model a peak shaved, a production consumed, comfort or losses. Read each time under the caller''s row level security, stored nowhere. Refuses module_required (kpis not installed), direction_invalid, period_invalid, step_unsupported (a step of a day or more, or one that does not divide the period), device_not_found, time_zone_required.';

grant execute on function flexibility.device_cost(uuid, text, timestamptz, timestamptz, interval) to authenticated, service_role;

create or replace function flexibility.offer_cost(
  p_offer_id  uuid,
  p_step      interval default '15 minutes'
)
returns table (bucket timestamptz, devices integer, min_cost_per_mwh double precision,
               max_cost_per_mwh double precision, currency text)
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o           flexibility.offers%rowtype;
  v_currency  text;
begin
  o := flexibility.offer_read(p_offer_id);
  -- The prices are series of the households, read by whoever reads them:
  -- a key that holds flexibility.read alone reads no series.
  if not (caller_bypasses_rls() or row_has_capability(o.organisation_id, null, o.participant_id, 'data.read')) then
    raise exception 'not_allowed: the cost of offer % reads the prices of its households, with data.read', o.id
      using errcode = 'insufficient_privilege';
  end if;
  if p_step is null or p_step <= interval '0' or p_step >= interval '1 day'
     or extract(year from p_step) <> 0 or extract(month from p_step) <> 0
     or extract(epoch from (o.window_end - o.window_start))::numeric % extract(epoch from p_step)::numeric <> 0 then
    raise exception 'step_unsupported: % does not divide the window of offer % from % to %', p_step, o.id, o.window_start, o.window_end
      using errcode = 'invalid_parameter_value';
  end if;
  -- The currency of the country of the product, written once there.
  select c.currency::text into v_currency
    from flexibility.products p join countries c on c.code = p.country
   where p.code = o.product_code;

  return query
  with buckets as (
    select b from generate_series(o.window_start, o.window_end - p_step, p_step) b
  ),
  cost as (
    select od.device_id, dc.bucket, dc.cost_per_mwh
      from flexibility.offer_devices od
      cross join lateral flexibility.device_cost(od.device_id, o.direction, o.window_start, o.window_end, p_step) dc
     where od.offer_id = o.id
  ),
  part as (
    -- The devices that take part in the bucket, as the forecast reads them.
    select bk.b, c.cost_per_mwh
      from buckets bk
      join cost c on c.bucket = bk.b
     where not exists (select 1 from flexibility.participation_gaps(c.device_id, o.participant_id, bk.b, bk.b + p_step))
  )
  select bk.b,
         count(p.b)::integer,
         case when bool_or(p.b is not null and p.cost_per_mwh is null) then null else min(p.cost_per_mwh) end,
         case when bool_or(p.b is not null and p.cost_per_mwh is null) then null else max(p.cost_per_mwh) end,
         v_currency
    from buckets bk
    left join part p on p.b = bk.b
   group by bk.b
   order by bk.b;
end;
$$;

comment on function flexibility.offer_cost(uuid, interval) is
  'The cost of flexibility of an offer over its window, on the grid of flexibility.offer_forecast() (15 minutes by default, dated at its start, UTC): the devices of the offer that take part in the bucket (flexibility.participation_gaps()), and the lowest and the highest cost among them (flexibility.device_cost() in the direction of the offer, per MWh, in the currency of the country of its product) — below the lowest no device is worth asking, above the highest all of them are. Null where a device that takes part has an undecided cost; null costs without a device. A figure of the pool, never a household, read by whoever reads the offer and the prices of its households (data.read), as its owner. Read each time, stored nowhere. Refuses offer_not_found (also for an offer the person cannot read), not_allowed (a key that holds flexibility.read alone, which reads no series), step_unsupported, and what flexibility.device_cost() refuses.';

grant execute on function flexibility.offer_cost(uuid, interval) to authenticated, service_role;

update modules
   set version = '0.31.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it and the power its household allows, with the notice it needs, never asked more at once than it can give, and the power they can give together, now and quarter hour by quarter hour over the window, with what giving it costs the households at the price the indicators read, for a product of its pack, never asked more at once than the volume offered, never offering more than the capacity the market prequalified when its product asks it, nor asked more than the capacity prequalified when the order runs, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and interval by interval, asked against delivered, and the share of each participant in it, and what they gave month by month, device by device, over all the offers of a participant and participant by participant.'
 where code = 'flexibility';
