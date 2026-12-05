-- Nexgen OS — module `flexibility` 0.9.0: an activation under an offer is
-- asked of a participant that takes part on its days (decision 0058).
--
-- Who was in a pool, and when, is the basis of what a pool delivered. The
-- core already writes the period a participant takes part in its project:
-- `join_date` and `leave_date`, days in the time zone of its place, the
-- leave day included, as the `community` module reads them. A household that
-- left its supplier's group, or has not joined it yet, is not asked: an
-- activation under an offer is refused unless the participant of its device,
-- and each group between it and the participant that offers, takes part on
-- the day it starts and on the day it ends. Nothing is added: the period is
-- written once, on the participant.

set search_path = nexgen, extensions;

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
  -- The participant of the device, and each group up to the one that offers.
  for x in
    with recursive up as (
      select p.id, p.parent_id, p.name, p.join_date, p.leave_date, p.time_zone
        from participants p where p.id = participant_of('device', new.device_id)
      union all
      select p.id, p.parent_id, p.name, p.join_date, p.leave_date, p.time_zone
        from participants p join up on p.id = up.parent_id
       where up.id <> o.participant_id
    )
    select * from up where join_date is not null or leave_date is not null
  loop
    -- A group has no place: its days are those of the device's participant.
    x.time_zone := coalesce(x.time_zone, (select time_zone from participants where id = participant_of('device', new.device_id)));
    if x.time_zone is null then
      raise exception 'time_zone_required: % has a period and no time zone', x.id using errcode = 'check_violation';
    end if;
    if (x.join_date is not null and (new.start_at at time zone x.time_zone)::date < x.join_date)
       or (x.leave_date is not null and ((new.end_at - interval '1 microsecond') at time zone x.time_zone)::date > x.leave_date) then
      raise exception 'activation_outside_participation: % takes part from % to %, the activation runs from % to %',
        x.name, coalesce(x.join_date::text, 'always'), coalesce(x.leave_date::text, 'now'), new.start_at, new.end_at
        using errcode = 'check_violation';
    end if;
  end loop;
  return new;
end;
$$;

comment on function flexibility.activations_offer() is
  'BEFORE INSERT / UPDATE on activations: an activation that names an offer is refused offer_not_accepted unless the offer is accepted, activation_outside_offer unless it asks one of its devices, in its direction, inside its window, and activation_outside_participation unless the participant of the device, and each group up to the participant that offers, takes part (join_date to leave_date, in its time zone, the leave day included) on the day it starts and on the day it ends; time_zone_required for a period without a time zone.';

update modules
   set version = '0.9.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, for a product of its pack in a window, the activations asked of them while they take part, each carried out as a command, what each delivered against a named baseline and was paid, and what they gave month by month.'
 where code = 'flexibility';
