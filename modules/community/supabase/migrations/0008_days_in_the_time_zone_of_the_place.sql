-- Module `community` — the days a participant takes part are days of its place.
--
-- `join_date` and `leave_date` are days in the time zone of the participant,
-- the leave day included, as the `flexibility` module reads them.
-- consents_missing() compared them with the instants of a period as they
-- are, so in the time zone of the session: a consent could be asked of a
-- participant that joins the day after the period, or not asked for the
-- hours of a leave day. The days are now read where the participant is, in
-- UTC when it has no time zone. The settlement reads its participants the
-- same way (`src/sharing.ts`).

set search_path = nexgen, extensions;

create or replace function community.consents_missing(p_project_id uuid, p_purpose text, p_from timestamptz, p_to timestamptz)
returns table (participant_id uuid, name text)
language sql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
  select p.id, p.name
    from participants p
   where p.project_id = p_project_id and p.country is not null
     and (p.join_date is null or p.join_date::timestamp at time zone coalesce(p.time_zone, 'UTC') < p_to)
     and (p.leave_date is null or (p.leave_date + 1)::timestamp at time zone coalesce(p.time_zone, 'UTC') > p_from)
     and not exists (select 1 from community.consents c
                      where c.participant_id = p.id and c.purpose = p_purpose
                        and c.valid_from <= p_from and (c.valid_to is null or c.valid_to >= p_to))
   order by p.name, p.id;
$$;

comment on function community.consents_missing(uuid, text, timestamptz, timestamptz) is
  'The participants of a project taking part over a period that hold no consent to a purpose covering all of it. A participant takes part from its join_date to its leave_date included, days in its time zone (UTC when it has none).';

update nexgen.modules set version = '0.9.0' where code = 'community';
