-- Nexgen OS — module `flexibility` 0.11.0: the power an offer can give, the
-- sum over the devices it pools (decision 0058).
--
-- The party an offer is made to reads one figure of a pool, never a
-- household: the power its devices can give together in its direction. A
-- total is computed by a function, never typed (decision 0065): each device
-- gives the lesser of what the offer allows of it (`offer_devices.max_kw`)
-- and what it declares in that direction (`power_down_kw`, `power_up_kw` of
-- `flexibility.devices`). One device that says neither leaves the capacity
-- undecided, null, rather than a figure too small.

set search_path = nexgen, extensions;

create or replace function flexibility.offer_capacity(p_offer_id uuid)
returns table (offer_id uuid, direction text, devices integer, capacity_kw numeric, volume_kw numeric)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
begin
  if not exists (select 1 from flexibility.offers o where o.id = p_offer_id) then
    raise exception 'offer_not_found: %', p_offer_id using errcode = 'no_data_found';
  end if;
  return query
  select o.id, o.direction, count(od.device_id)::integer,
         case when bool_and(coalesce(od.max_kw, case o.direction when 'up' then d.power_up_kw else d.power_down_kw end) is not null)
              then coalesce(sum(least(od.max_kw, case o.direction when 'up' then d.power_up_kw else d.power_down_kw end)), 0)
         end,
         o.volume_kw
    from flexibility.offers o
    left join flexibility.offer_devices od on od.offer_id = o.id
    left join flexibility.devices d on d.id = od.device_id
   where o.id = p_offer_id
   group by o.id, o.direction, o.volume_kw;
end;
$$;

comment on function flexibility.offer_capacity(uuid) is
  'The power an offer can give in its direction, kW: the sum over the devices it pools of the lesser of what the offer allows of each (offer_devices.max_kw) and what the device declares in that direction (power_down_kw or power_up_kw); null when one device says neither; zero without a device. With the number of devices and the volume offered. Read each time, stored nowhere. Refuses offer_not_found (also for an offer the person cannot read).';

grant execute on function flexibility.offer_capacity(uuid) to authenticated, service_role;

update modules
   set version = '0.11.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it, and the power they can give together, for a product of its pack in a window, the activations asked of them while they take part, each carried out as a command, what each delivered against a named baseline and was paid, and what they gave month by month.'
 where code = 'flexibility';
