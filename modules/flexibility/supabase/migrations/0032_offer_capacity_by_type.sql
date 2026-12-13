-- Nexgen OS — module `flexibility` 0.32.0: the capacity of an offer, device
-- type by device type.
--
-- The party an offer is made to reads the power a pool can give now as one
-- figure (`offer_capacity()`): so many devices, so many kW. What it plans
-- on, and what the settlement data of a pool name, is that figure by kind of
-- device — so many charging points, so many batteries, so many heat pumps,
-- and what each kind can give — since a charging point is reachable only
-- while a vehicle is plugged in and a heat pump only within the comfort of
-- its household.
--
-- `flexibility.offer_capacity_by_type(offer)` gives one row per device type
-- of the devices the offer pools (`devices.device_type`, the vocabulary of
-- the core): the number of devices and the power they can give in the
-- direction of the offer now, kW, the sum of what the offer may ask of each
-- (`offer_device_kw()`), null when one of them says none of the three. A
-- figure of the pool, never a household, read by whoever reads the offer
-- (`offer_read()`: `data.read`, or `flexibility.read`, the key of the party
-- it is made to), as its owner.
--
-- One source: `offer_capacity()` now sums these rows, so the figure by type
-- and the figure of the pool cannot part. Read each time, stored nowhere: no
-- table, no column (decision 0065).

set search_path = nexgen, extensions;

create or replace function flexibility.offer_capacity_by_type(p_offer_id uuid)
returns table (device_type text, devices integer, capacity_kw numeric)
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o  flexibility.offers%rowtype;
begin
  o := flexibility.offer_read(p_offer_id);
  return query
  select d.device_type::text, count(*)::integer,
         case when bool_and(t.kw is not null) then sum(t.kw) end
    from flexibility.offer_devices od
    join devices d on d.id = od.device_id
    cross join lateral (select flexibility.offer_device_kw(o.id, od.device_id, now()) kw) t
   where od.offer_id = o.id
   group by d.device_type
   order by d.device_type;
end;
$$;

comment on function flexibility.offer_capacity_by_type(uuid) is
  'The power an offer can give in its direction now, device type by device type (devices.device_type): per type, the number of devices it pools and the sum of what the offer may ask of each (flexibility.offer_device_kw(): the lesser of offer_devices.max_kw, what the device declares in that direction and what its household allows now), kW; null when one device of the type says none of the three. No row without a device. A figure of the pool, never a household, read by whoever reads the offer (offer_read(): data.read or flexibility.read), as its owner; offer_capacity() sums its rows. Read each time, stored nowhere. Refuses offer_not_found (also for an offer the person cannot read).';

grant execute on function flexibility.offer_capacity_by_type(uuid) to authenticated, service_role;

create or replace function flexibility.offer_capacity(p_offer_id uuid)
returns table (offer_id uuid, direction text, devices integer, capacity_kw numeric, volume_kw numeric)
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o  flexibility.offers%rowtype;
begin
  o := flexibility.offer_read(p_offer_id);
  -- The sum of the rows by type: one reading of the capacity of the pool.
  return query
  select o.id, o.direction, coalesce(sum(t.devices), 0)::integer,
         case when bool_and(t.capacity_kw is not null) is false then null else coalesce(sum(t.capacity_kw), 0) end,
         o.volume_kw
    from flexibility.offer_capacity_by_type(o.id) t;
end;
$$;

comment on function flexibility.offer_capacity(uuid) is
  'The power an offer can give in its direction now, kW: the sum over the devices it pools of what the offer may ask of each (flexibility.offer_device_kw(): the lesser of offer_devices.max_kw, what the device declares in that direction and what its household allows now); null when one device says none of the three; zero without a device. With the number of devices and the volume offered. The sum of the rows of flexibility.offer_capacity_by_type(). Read each time, stored nowhere. Refuses offer_not_found (also for an offer the person cannot read).';

update modules
   set version = '0.32.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it and the power its household allows, with the notice it needs, never asked more at once than it can give, and the power they can give together, now, as a whole and device type by device type, and quarter hour by quarter hour over the window, with what giving it costs the households at the price the indicators read, for a product of its pack, never asked more at once than the volume offered, never offering more than the capacity the market prequalified when its product asks it, nor asked more than the capacity prequalified when the order runs, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and interval by interval, asked against delivered, and the share of each participant in it, and what they gave month by month, device by device, over all the offers of a participant and participant by participant.'
 where code = 'flexibility';
