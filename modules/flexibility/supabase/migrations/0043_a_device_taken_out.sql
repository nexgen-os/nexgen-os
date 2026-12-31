-- Module `flexibility` — a device taken out is asked nothing.
--
-- A device removed or replaced stayed in the offers that pool it: its power
-- counted in their capacity, their forecast and their quarter hours, an
-- order on the offer was split over it, and the commands waiting for it
-- stayed asked. participation_gaps(), the one reading of who takes part,
-- now names a device from the day it is removed, as it names a household
-- that left; everything that reads it follows. activate() refuses it
-- outside an offer, and the commands still waiting are dismissed when it is
-- taken out, as when a household leaves.
--
-- offer_capacity_by_type(), and offer_capacity() that sums it, never read
-- who takes part: a household that left still counted in the power a pool
-- can give now. They read it as the forecast does. No signature changes.

set search_path = nexgen, extensions;

create or replace function flexibility.participation_gaps(
  p_device_id       uuid,
  p_participant_id  uuid,
  p_start_at        timestamptz,
  p_end_at          timestamptz
)
returns table (participant_id uuid, name text, join_date date, leave_date date, held boolean)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  x         record;
  v_self    uuid := participant_of('device', p_device_id);
  v_tz      text := (select p.time_zone from participants p where p.id = participant_of('device', p_device_id));
  v_held    boolean := false;
begin
  for x in
    with recursive up as (
      select p.id, p.parent_id, p.name, p.join_date, p.leave_date, p.time_zone
        from participants p where p.id = v_self
      union all
      select p.id, p.parent_id, p.name, p.join_date, p.leave_date, p.time_zone
        from participants p join up on p.id = up.parent_id
       where up.id <> p_participant_id
    )
    select * from up
  loop
    if x.id = p_participant_id then
      v_held := true;
    end if;
    continue when x.join_date is null and x.leave_date is null;
    -- A group has no place: its days are those of the device's participant.
    x.time_zone := coalesce(x.time_zone, v_tz);
    if x.time_zone is null then
      raise exception 'time_zone_required: % has a period and no time zone', x.id using errcode = 'check_violation';
    end if;
    if (x.join_date is not null and (p_start_at at time zone x.time_zone)::date < x.join_date)
       or (x.leave_date is not null and ((p_end_at - interval '1 microsecond') at time zone x.time_zone)::date > x.leave_date) then
      participant_id := x.id;
      name := x.name;
      join_date := x.join_date;
      leave_date := x.leave_date;
      held := true;
      return next;
    end if;
  end loop;
  -- Taken out: the device itself is no longer there, from the day of its
  -- removal at its place; its last day is the one before.
  select d.name, d.removal_date - 1 as last_day into x
    from devices d
   where d.id = p_device_id and d.removal_date is not null and day_start('device', d.id, d.removal_date) < p_end_at;
  if found then
    participant_id := v_self;
    name := x.name;
    join_date := null;
    leave_date := x.last_day;
    held := true;
    return next;
  end if;
  -- Moved to another group: the participant that offers no longer holds it.
  if v_self is not null and not v_held then
    select p.id, p.name, p.join_date, p.leave_date, false
      into participant_id, name, join_date, leave_date, held
      from participants p where p.id = v_self;
    return next;
  end if;
end;
$$;

comment on function flexibility.participation_gaps(uuid, uuid, timestamptz, timestamptz) is
  'The participants that do not take part when a device is asked from a start to an end under an offer of a participant: the participant of the device, and each group between it and the one that offers, whose join_date is after the day it starts or whose leave_date is before the day it ends, in its time zone (a group has no place: that of the participant of the device), the leave day included (held true); and the participant of the device when the one that offers no longer holds it, moved to another group (held false). And the device itself, by its name, from the day it is taken out (devices.removal_date), its last day as leave_date (held true). Empty when all take part. Refuses time_zone_required for a period without a time zone.';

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
     and not exists (select 1 from flexibility.participation_gaps(od.device_id, o.participant_id, now(), now()))
   group by d.device_type
   order by d.device_type;
end;
$$;

comment on function flexibility.offer_capacity_by_type(uuid) is
  'The power an offer can give in its direction now, device type by device type (devices.device_type): per type, the number of devices it pools that take part now (flexibility.participation_gaps()) and the sum of what the offer may ask of each (flexibility.offer_device_kw(): the lesser of offer_devices.max_kw, what the device declares in that direction and what its household allows now), kW; null when one device of the type says none of the three. No row without a device. A figure of the pool, never a household, read by whoever reads the offer (offer_read(): data.read or flexibility.read), as its owner; offer_capacity() sums its rows. Read each time, stored nowhere. Refuses offer_not_found (also for an offer the person cannot read), time_zone_required (a period without a time zone).';

comment on function flexibility.offer_capacity(uuid) is
  'The power an offer can give in its direction now, kW: the sum over the devices it pools that take part now (flexibility.participation_gaps()) of what the offer may ask of each (flexibility.offer_device_kw(): the lesser of offer_devices.max_kw, what the device declares in that direction and what its household allows now); null when one device says none of the three; zero without a device. With the number of these devices and the volume offered. The sum of the rows of flexibility.offer_capacity_by_type(). Read each time, stored nowhere. Refuses offer_not_found (also for an offer the person cannot read), time_zone_required (a period without a time zone).';

create or replace function flexibility.activate(
  p_device_id       uuid,
  p_direction       text,
  p_start_at        timestamptz,
  p_end_at          timestamptz,
  p_requested_kw    numeric,
  p_requested_by    uuid default null,
  p_requested_role  text default null,
  p_external_ref    text default null,
  p_source          text default 'person',
  p_offer_id        uuid default null
)
returns uuid
language plpgsql
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  d         flexibility.devices%rowtype;
  v_cap     numeric;
  v_length  interval := p_end_at - p_start_at;
  v_id      uuid := gen_random_uuid();
  v_series  uuid;
  v_action  uuid;
begin
  select * into d from flexibility.devices where id = p_device_id;
  if not found then
    raise exception 'device_not_flexible: % has no row in flexibility.devices', p_device_id using errcode = 'no_data_found';
  end if;
  if to_regprocedure('actions.command(uuid, double precision, timestamptz, text, text, text, uuid)') is null then
    raise exception 'module_required: an activation is a command of the actions module, which is not installed' using errcode = 'undefined_function';
  end if;
  if p_direction is null or p_direction not in ('up', 'down') then
    raise exception 'direction_invalid: %', p_direction using errcode = 'invalid_parameter_value';
  end if;
  if p_start_at is null or p_end_at is null or p_end_at <= p_start_at then
    raise exception 'activation_period_invalid: from % to %', p_start_at, p_end_at using errcode = 'invalid_parameter_value';
  end if;
  if (d.min_duration is not null and v_length < d.min_duration) or (d.max_duration is not null and v_length > d.max_duration) then
    raise exception 'activation_duration_invalid: % outside % to %', v_length, d.min_duration, d.max_duration using errcode = 'check_violation';
  end if;
  -- A device taken out is asked nothing from the day of its removal.
  if p_offer_id is null and exists (select 1 from devices x where x.id = p_device_id and x.removal_date is not null
                                       and day_start('device', x.id, x.removal_date) < p_end_at) then
    raise exception 'device_retired: % was removed on %', p_device_id, (select x.removal_date from devices x where x.id = p_device_id)
      using errcode = 'check_violation';
  end if;
  -- The notice the device needs, from the moment it is asked to its start.
  if d.notice is not null and p_start_at < now() + d.notice then
    raise exception 'activation_notice_short: % asked at % to start at %, it needs % notice', p_device_id, now(), p_start_at, d.notice
      using errcode = 'check_violation';
  end if;
  v_cap := case p_direction when 'up' then d.power_up_kw else d.power_down_kw end;
  if p_requested_kw is null or p_requested_kw <= 0 or (v_cap is not null and p_requested_kw > v_cap) then
    raise exception 'activation_power_invalid: % kW asked, % kW % at most', p_requested_kw, v_cap, p_direction using errcode = 'check_violation';
  end if;
  if d.min_step_kw is not null and mod(p_requested_kw, d.min_step_kw) <> 0 then
    raise exception 'activation_step_invalid: % kW is not a multiple of % kW', p_requested_kw, d.min_step_kw using errcode = 'check_violation';
  end if;

  insert into flexibility.activations (id, device_id, direction, start_at, end_at, requested_kw, requested_by, requested_role, external_ref, offer_id)
  values (v_id, p_device_id, p_direction, p_start_at, p_end_at, p_requested_kw, p_requested_by, p_requested_role, p_external_ref, p_offer_id);

  v_series := series_ensure('device', p_device_id, 'power', 'setpoint', 'instant',
                            null, p_device_id, null, null, 'flexibility setpoint');
  v_action := actions.command(v_series, p_requested_kw::double precision, p_start_at,
                              format('Flexibility activation: %s kW %s from %s to %s', p_requested_kw, p_direction, p_start_at, p_end_at),
                              p_source, 'flexibility.activations:' || v_id);
  update flexibility.activations set command_id = v_action where id = v_id;
  return v_id;
end;
$$;

comment on function flexibility.activate(uuid, text, timestamptz, timestamptz, numeric, uuid, text, text, text, uuid) is
  'An activation of a flexible device: its direction (up or down), its start and end, the power asked (kW), who asked, in which role, with which reference, and the offer it is asked under, if any. Checked against what the device declares (power up or down, minimum step, shortest and longest activation, the notice it needs from the moment it is asked to its start) and against its offer (accepted, one of its devices, its direction, inside its window), kept in flexibility.activations, and carried out as a command of the actions module on the setpoint series of power of the device at its start (actions.command(), source ref flexibility.activations:<id>). Refuses device_not_flexible, device_retired (a device taken out before it ends), module_required, direction_invalid, activation_period_invalid, activation_duration_invalid, activation_notice_short, activation_power_invalid, activation_step_invalid, offer_not_accepted, activation_outside_offer, and what actions.command() refuses. Returns its id.';

create function flexibility.devices_removed()
returns trigger
language plpgsql
security definer
set search_path = nexgen, extensions, pg_temp
as $$
begin
  update actions.actions c
     set status = 'dismissed',
         notes = concat_ws(E'\n', c.notes, format('Dismissed: %s is taken out on %s.', new.name, new.removal_date))
    from flexibility.activations a
   where a.device_id = new.id
     and c.id = a.command_id
     and c.status in ('proposed', 'validated')
     and a.end_at > greatest(now(), day_start('device', new.id, new.removal_date));
  return null;
end;
$$;

comment on function flexibility.devices_removed() is
  'AFTER UPDATE OF removal_date on devices: the commands still waiting (proposed or validated) of the activations of a device, under an offer or none, that have not ended and end after the day it is taken out starts, are dismissed; the activation and its command are kept, the note of the command says why.';

create trigger flexibility_devices_removed
  after update of removal_date on devices
  for each row
  when (new.removal_date is not null and old.removal_date is distinct from new.removal_date)
  execute function flexibility.devices_removed();

update nexgen.modules set version = '0.43.0' where code = 'flexibility';
