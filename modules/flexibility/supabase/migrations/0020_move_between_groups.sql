-- Nexgen OS — module `flexibility` 0.20.0: a household that moves to
-- another group is no longer asked by the offers of the group it left
-- (decision 0058).
--
-- A pool is a group of the core (`participants.parent_id`), and an offer of
-- a group pools the devices of the participants it holds, checked when the
-- device is pooled (0.8.0). A household that later moved to another group
-- stayed pooled: an order on the offer of the group it left was still split
-- over its device, and its commands still waiting stayed asked.
--
-- Now `participation_gaps()`, the one check of every activation under an
-- offer, also names the participant of the device when the walk up from it
-- no longer meets the participant that offers (`held` false). So, with no
-- other change: an activation of that device under the offer is refused
-- `activation_outside_participation`, an order on the offer is split over
-- the devices it still holds, the forecast of the offer leaves the device
-- out, and, when a participant moves (`parent_id`), the commands still
-- waiting under an offer it, or a group it holds, is no longer held by are
-- dismissed as for a household that leaves (0.19.0), each saying why. The
-- device stays a row of `offer_devices`: the offer pooled it, and what it
-- was asked and delivered stays its history. Nothing is added: who holds
-- whom stays written once, on the participant (decision 0065).

set search_path = nexgen, extensions;

-- The function gains a column: dropped and created again, then the three
-- functions and the trigger that read it, all plpgsql, read it by name.
drop function flexibility.participation_gaps(uuid, uuid, timestamptz, timestamptz);

create function flexibility.participation_gaps(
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
  'The participants that do not take part when a device is asked from a start to an end under an offer of a participant: the participant of the device, and each group between it and the one that offers, whose join_date is after the day it starts or whose leave_date is before the day it ends, in its time zone (a group has no place: that of the participant of the device), the leave day included (held true); and the participant of the device when the one that offers no longer holds it, moved to another group (held false). Empty when all take part. Refuses time_zone_required for a period without a time zone.';

grant execute on function flexibility.participation_gaps(uuid, uuid, timestamptz, timestamptz) to authenticated, service_role;

create or replace function flexibility.activations_offer()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o  flexibility.offers%rowtype;
  x  record;
begin
  if new.offer_id is null then
    return new;
  end if;
  select * into o from flexibility.offers where id = new.offer_id;
  if not found or o.status <> 'accepted' then
    raise exception 'offer_not_accepted: % is %', new.offer_id, coalesce(o.status, 'not found') using errcode = 'check_violation';
  end if;
  if not exists (select 1 from flexibility.offer_devices where offer_id = o.id and device_id = new.device_id)
     or new.direction <> o.direction
     or new.start_at < o.window_start or new.end_at > o.window_end then
    raise exception 'activation_outside_offer: % % from % to % on %, the offer is % from % to %',
      new.requested_kw, new.direction, new.start_at, new.end_at, new.device_id, o.direction, o.window_start, o.window_end
      using errcode = 'check_violation';
  end if;
  -- The power the offer may ask of this device, when it says one.
  if (select max_kw from flexibility.offer_devices where offer_id = o.id and device_id = new.device_id) < new.requested_kw then
    raise exception 'activation_power_invalid: % kW asked, the offer % allows % kW of %', new.requested_kw, o.id,
      (select max_kw from flexibility.offer_devices where offer_id = o.id and device_id = new.device_id), new.device_id
      using errcode = 'check_violation';
  end if;
  -- The participant of the device, and each group up to the one that offers.
  select * into x from flexibility.participation_gaps(new.device_id, o.participant_id, new.start_at, new.end_at) limit 1;
  if found and not x.held then
    raise exception 'activation_outside_participation: % is no longer held by the participant that offers %, the activation runs from % to %',
      x.name, o.participant_id, new.start_at, new.end_at
      using errcode = 'check_violation';
  elsif found then
    raise exception 'activation_outside_participation: % takes part from % to %, the activation runs from % to %',
      x.name, coalesce(x.join_date::text, 'always'), coalesce(x.leave_date::text, 'now'), new.start_at, new.end_at
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

comment on function flexibility.activations_offer() is
  'BEFORE INSERT / UPDATE on activations: an activation that names an offer is refused offer_not_accepted unless the offer is accepted, activation_outside_offer unless it asks one of its devices, in its direction, inside its window, activation_power_invalid when it asks more of the device than the offer allows (offer_devices.max_kw), and activation_outside_participation unless the participant of the device, and each group up to the participant that offers, takes part and is still held by it (flexibility.participation_gaps()); time_zone_required for a period without a time zone.';

-- A participant that moves (parent_id) is read as one whose period changes.
drop trigger flexibility_participants_left on participants;

create trigger flexibility_participants_left
  after update of join_date, leave_date, parent_id on participants
  for each row
  when (old.join_date is distinct from new.join_date or old.leave_date is distinct from new.leave_date
        or old.parent_id is distinct from new.parent_id)
  execute function flexibility.participants_left();

comment on function flexibility.participants_left() is
  'AFTER UPDATE OF join_date, leave_date, parent_id on participants: the commands still waiting (proposed or validated) of the activations under an offer that have not ended, asked of a device of the participant or of one it groups, are dismissed when the participant of the device, or a group between it and the one that offers, no longer takes part on their days, or when the one that offers no longer holds it (participation_gaps()); the device returns to its own control, the activation and its command are kept, the note of the command says why. Refuses time_zone_required for a period without a time zone.';

update modules
   set version = '0.20.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and the share of each participant in it, and what they gave month by month.'
 where code = 'flexibility';
