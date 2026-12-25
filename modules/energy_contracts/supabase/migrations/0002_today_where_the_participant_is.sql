-- Nexgen OS — module `energy_contracts` 0.6.0: the contracts in force today are
-- the ones of the day it is where the participant is (`day_at()` of the core),
-- not of the day of the session. A day given stays the day given.

set search_path = nexgen, extensions;

create or replace function energy_contracts.in_force(p_participant_id uuid, p_flow text, p_on date default null)
returns setof energy_contracts.contracts
language sql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
  select c.* from energy_contracts.contracts c,
         lateral (select coalesce(p_on, day_at('participant', p_participant_id, now())) as on_day) t
   where c.participant_id = p_participant_id and c.flow = p_flow
     and c.valid_from <= t.on_day and (c.valid_to is null or c.valid_to > t.on_day)
   order by c.priority, c.valid_from, c.created_at;
$$;

comment on function energy_contracts.in_force(uuid, text, date) is
  'The contracts of a participant that price a flow (offtake, injection) on a day, today where it is when none is given, in the order of the cascade: by ascending priority.';

update nexgen.modules set version = '0.6.0' where code = 'energy_contracts';
