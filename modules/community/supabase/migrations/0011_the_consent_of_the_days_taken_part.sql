-- Module `community` — a consent covers the days its participant takes part.
--
-- A settlement shares nothing with a participant before it joins and after it
-- leaves (`src/sharing.ts`). consents_missing() asked for a consent over the
-- whole period all the same: one that joined on the 15th and consented that
-- day kept the month from being settled. The consent is now asked over the
-- part of the period the participant takes part in. No signature changes.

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
    -- greatest() and least() leave out a bound the participant has not.
    cross join lateral (select greatest(p_from, day_start('participant', p.id, p.join_date)) as starts,
                               least(p_to, day_start('participant', p.id, p.leave_date + 1)) as ends) t
   where p.project_id = p_project_id and p.country is not null
     and t.starts < t.ends
     and not exists (select 1 from community.consents c
                      where c.participant_id = p.id and c.purpose = p_purpose
                        and c.valid_from <= t.starts and (c.valid_to is null or c.valid_to >= t.ends))
   order by p.name, p.id;
$$;

comment on function community.consents_missing(uuid, text, timestamptz, timestamptz) is
  'The participants of a project taking part in a period that hold no consent to a purpose covering all the days of it they take part in: from their join_date to their leave_date included, days in their time zone (UTC when they have none).';

update nexgen.modules set version = '0.12.0' where code = 'community';
