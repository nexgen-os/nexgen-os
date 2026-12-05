-- Nexgen OS — module `flexibility` 0.10.0: what an offer may ask of each
-- device it pools (decision 0058).
--
-- A supplier decides how much each household of its pool may give: a
-- household gives up to 3 kW of its battery, another 1 kW of its heat pump,
-- one that withdrew its consent nothing. That is a fact of the device within
-- the offer, written once on the row that pools it: `max_kw` of
-- `flexibility.offer_devices`, kW, in the direction of the offer. Empty is
-- not decided, and the device gives what it declares; zero is nothing. An
-- activation under the offer that asks more is refused, by the name an
-- activation asking more than its device declares already carries. What the
-- device can be asked at all stays on `flexibility.devices`.

set search_path = nexgen, extensions;

alter table flexibility.offer_devices
  add column max_kw numeric(12, 3),
  add constraint offer_devices_max_kw check (max_kw is null or max_kw >= 0);

comment on column flexibility.offer_devices.max_kw is
  'The power the offer may ask of the device, kW, in the direction of the offer, as the participant that offers decides it; zero gives nothing, empty leaves what the device declares.';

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
  'BEFORE INSERT / UPDATE on activations: an activation that names an offer is refused offer_not_accepted unless the offer is accepted, activation_outside_offer unless it asks one of its devices, in its direction, inside its window, activation_power_invalid when it asks more of the device than the offer allows (offer_devices.max_kw), and activation_outside_participation unless the participant of the device, and each group up to the participant that offers, takes part (join_date to leave_date, in its time zone, the leave day included) on the day it starts and on the day it ends; time_zone_required for a period without a time zone.';

-- The power asked is checked as well when it changes.
drop trigger activations_offer on flexibility.activations;
create trigger activations_offer before insert or update of offer_id, device_id, direction, start_at, end_at, requested_kw on flexibility.activations
  for each row execute function flexibility.activations_offer();

update modules
   set version = '0.10.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it, for a product of its pack in a window, the activations asked of them while they take part, each carried out as a command, what each delivered against a named baseline and was paid, and what they gave month by month.'
 where code = 'flexibility';
