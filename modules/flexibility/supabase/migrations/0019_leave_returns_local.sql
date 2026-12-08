-- Nexgen OS — module `flexibility` 0.19.0: a household that leaves a pool
-- returns to its own control, its history kept (decision 0058).
--
-- Who takes part in a pool is written once, on the participant: `join_date`
-- and `leave_date`, days in the time zone of its place, the leave day
-- included (0.9.0). An activation under an offer is refused for a
-- participant that does not take part on its days, but an order asked
-- before the household left stayed asked: its commands, proposed or
-- validated, waited to be carried out on a device that is no longer the
-- pool's.
--
-- Now, when the period of a participant changes, the commands still waiting
-- (proposed or validated) of the activations under an offer that have not
-- ended, asked of a device of the participant or of one it groups, are
-- dismissed when the participant of the device, or a group between it and
-- the one that offers, no longer takes part on their days — as
-- `participation_gaps()` reads it, the same check as every activation under
-- an offer. The device is then driven as before, by its own optimisation.
-- Nothing is deleted: the activation, its command and its settlement stay,
-- and an activation that has ended, or a command launched, done or failed,
-- is history and is not touched. A command dismissed this way says why in
-- its notes. Nothing is added: the period stays written once, on the
-- participant, and the status once, on the command (decision 0065).

set search_path = nexgen, extensions;

create or replace function flexibility.participants_left()
returns trigger
language plpgsql
security definer
set search_path = nexgen, extensions, pg_temp
as $$
begin
  update actions.actions c
     set status = 'dismissed',
         notes = concat_ws(E'\n', c.notes,
                   format('Dismissed: %s no longer takes part in the pool of offer %s from %s to %s.',
                          new.name, a.offer_id, a.start_at, a.end_at))
    from flexibility.activations a
    join flexibility.offers o on o.id = a.offer_id
   where c.id = a.command_id
     and c.status in ('proposed', 'validated')
     and a.end_at > now()
     and participant_of('device', a.device_id) in (
           with recursive down as (
             select new.id as id
             union
             select p.id from participants p join down on p.parent_id = down.id
           )
           select id from down)
     and exists (select 1 from flexibility.participation_gaps(a.device_id, o.participant_id, a.start_at, a.end_at));
  return null;
end;
$$;

comment on function flexibility.participants_left() is
  'AFTER UPDATE OF join_date, leave_date on participants: the commands still waiting (proposed or validated) of the activations under an offer that have not ended, asked of a device of the participant or of one it groups, are dismissed when the participant of the device, or a group between it and the one that offers, no longer takes part on their days (participation_gaps()); the device returns to its own control, the activation and its command are kept, the note of the command says why. Refuses time_zone_required for a period without a time zone.';

create trigger flexibility_participants_left
  after update of join_date, leave_date on participants
  for each row
  when (old.join_date is distinct from new.join_date or old.leave_date is distinct from new.leave_date)
  execute function flexibility.participants_left();

update modules
   set version = '0.19.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves, what each delivered against a named baseline and was paid, what an offer delivered over its activations and the share of each participant in it, and what they gave month by month.'
 where code = 'flexibility';
