-- Nexgen OS — module `flexibility` 0.33.0: the quarter hours each device
-- type of an offer was a member and available.
--
-- The settlement data of a pool name, per period and per kind of device, the
-- quarter hours its devices were members of the pool and the quarter hours
-- they could be asked something: what the party an offer is made to and
-- whoever offers settle on, beside the energy delivered. The module gave the
-- capacity of an offer device type by device type now
-- (`offer_capacity_by_type()`) and the power the pool can give quarter hour
-- by quarter hour (`offer_forecast()`), never how long each kind of device
-- was there to be asked.
--
-- `flexibility.offer_intervals_by_type(offer, step)` gives one row per device
-- type of the devices the offer pools (`devices.device_type`), over the
-- window of the offer cut in buckets of the step (15 minutes by default):
--   - `devices`, the number of devices of the type the offer pools;
--   - `intervals`, the buckets of the window, the same on every row;
--   - `member_intervals`, the device-buckets in which a device of the type
--     takes part — its participant, and each group up to the one that
--     offers, takes part on the days of the bucket and is still held by it
--     (`participation_gaps()`, the rule `offer_forecast()` reads);
--   - `available_intervals`, those of them in which the offer may ask the
--     device something (`offer_device_kw()` over the bucket above zero: what
--     the offer allows of it, what it declares and what its household
--     allows); null when one device of the type says none of the three in a
--     bucket it is a member, rather than a count too small.
-- A figure of the pool, never a household, read by whoever reads the offer
-- (`offer_read()`: `data.read`, or `flexibility.read`, the key of the party
-- it is made to), as its owner.
--
-- One source: membership is `participation_gaps()` and availability is
-- `offer_device_kw()`, the two reads the forecast and the orders already
-- make; nothing is written twice. Read each time, stored nowhere: no table,
-- no column (decision 0065).

set search_path = nexgen, extensions;

create or replace function flexibility.offer_intervals_by_type(
  p_offer_id  uuid,
  p_step      interval default '15 minutes'
)
returns table (device_type text, devices integer, intervals integer,
               member_intervals integer, available_intervals integer)
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o  flexibility.offers%rowtype;
  n  integer;
begin
  o := flexibility.offer_read(p_offer_id);
  if p_step is null or p_step <= interval '0' or p_step >= interval '1 day'
     or extract(year from p_step) <> 0 or extract(month from p_step) <> 0
     or extract(epoch from (o.window_end - o.window_start))::numeric % extract(epoch from p_step)::numeric <> 0 then
    raise exception 'step_unsupported: % does not divide the window of offer % from % to %', p_step, o.id, o.window_start, o.window_end
      using errcode = 'invalid_parameter_value';
  end if;
  n := (extract(epoch from (o.window_end - o.window_start)) / extract(epoch from p_step))::integer;

  return query
  with buckets as (
    select b from generate_series(o.window_start, o.window_end - p_step, p_step) b
  ),
  part as (
    -- Each device of the offer in each bucket it takes part in, and what the offer may ask of it there.
    select od.device_id, flexibility.offer_device_kw(o.id, od.device_id, bk.b, bk.b + p_step) kw
      from buckets bk
      cross join flexibility.offer_devices od
     where od.offer_id = o.id
       and not exists (select 1 from flexibility.participation_gaps(od.device_id, o.participant_id, bk.b, bk.b + p_step))
  )
  select d.device_type::text,
         count(distinct od.device_id)::integer,
         n,
         count(p.device_id)::integer,
         case when bool_or(p.device_id is not null and p.kw is null) then null
              else count(p.device_id) filter (where p.kw > 0)::integer end
    from flexibility.offer_devices od
    join devices d on d.id = od.device_id
    left join part p on p.device_id = od.device_id
   where od.offer_id = o.id
   group by d.device_type
   order by d.device_type;
end;
$$;

comment on function flexibility.offer_intervals_by_type(uuid, interval) is
  'The quarter hours each device type of an offer was a member and available, over the window of the offer cut in buckets of the step (15 minutes by default): per device type (devices.device_type), the number of devices the offer pools, the buckets of the window, the device-buckets in which a device of the type takes part (its participant and each group up to the one that offers, flexibility.participation_gaps(), the rule offer_forecast() reads) and those of them in which the offer may ask it something (flexibility.offer_device_kw() over the bucket above zero: the lesser of offer_devices.max_kw, what the device declares and what its household allows); available null when one device of the type says none of the three in a bucket it is a member. No row without a device. A figure of the pool, never a household, read by whoever reads the offer (offer_read(): data.read or flexibility.read), as its owner. Read each time, stored nowhere. Refuses offer_not_found (also for an offer the person cannot read), step_unsupported (a step of a day or more, or one that does not divide the window), time_zone_required (a period without a time zone).';

grant execute on function flexibility.offer_intervals_by_type(uuid, interval) to authenticated, service_role;

update modules
   set version = '0.33.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it and the power its household allows, with the notice it needs, never asked more at once than it can give, and the power they can give together, now, as a whole and device type by device type, and quarter hour by quarter hour over the window, with the quarter hours each device type was a member and available, with what giving it costs the households at the price the indicators read, for a product of its pack, never asked more at once than the volume offered, never offering more than the capacity the market prequalified when its product asks it, nor asked more than the capacity prequalified when the order runs, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and interval by interval, asked against delivered, and the share of each participant in it, and what they gave month by month, device by device, over all the offers of a participant and participant by participant.'
 where code = 'flexibility';
