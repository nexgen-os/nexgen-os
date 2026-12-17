-- Nexgen OS — module `flexibility` 0.37.0: the energy already asked of a
-- device, read by name (decision 0058).
--
-- `flexibility.device_asked_kwh()` (0.36.0) gave zero for a device the
-- person cannot read, for an id that is not a flexible device and for a
-- direction that is neither up nor down: three different answers that read
-- as « nothing asked ». It now refuses them by name, as `monthly()` and
-- `device_cost()` do: `device_not_flexible` (also for a device the person
-- cannot read) and `direction_invalid`. Zero stays the answer for a device
-- never asked. The split `least_asked` of `activate_offer()` reads it as the
-- module, for devices it has already read: nothing changes for it.
--
-- The MCP tool `flexibility_device_asked` reads it. No table, no column.
set search_path = nexgen, extensions;

create or replace function flexibility.device_asked_kwh(
  p_device_id  uuid,
  p_direction  text
)
returns numeric
language plpgsql
stable
set search_path = nexgen, extensions, pg_temp
as $$
begin
  if p_direction is null or p_direction not in ('up', 'down') then
    raise exception 'direction_invalid: %', p_direction using errcode = 'invalid_parameter_value';
  end if;
  if not exists (select 1 from flexibility.devices f where f.id = p_device_id) then
    raise exception 'device_not_flexible: % has no row in flexibility.devices', p_device_id using errcode = 'no_data_found';
  end if;
  return (select coalesce(sum(a.requested_kw * extract(epoch from (a.end_at - a.start_at)) / 3600), 0)
            from flexibility.activations a
            left join actions.actions c on c.id = a.command_id
           where a.device_id = p_device_id
             and a.direction = p_direction
             and coalesce(c.status, 'proposed') not in ('dismissed', 'failed'));
end;
$$;

comment on function flexibility.device_asked_kwh(uuid, text) is
  'The energy already asked of a device in a direction (up or down), kWh: the power of each of its activations whose command still holds (neither dismissed nor failed), under any offer or none, times its length, summed whatever their period. Read each time from the activations the person reads, stored nowhere; zero when nothing was asked. The order in which an order on an offer split least_asked takes its devices. Refuses direction_invalid, device_not_flexible (also for a device the person cannot read).';

update modules
   set version = '0.37.0'
 where code = 'flexibility';
