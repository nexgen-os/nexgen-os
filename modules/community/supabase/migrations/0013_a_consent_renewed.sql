-- A consent renewed without a day between the two covers the days of both.
--
-- community.consents_missing() asked for one consent over all the days a
-- participant takes part in. A participant that signs a new text closes its
-- consent and gives another from the same instant: it consented at every
-- moment, and was named as missing over any period across that instant, which
-- settleSharing() refuses (consent_missing). The consents of a participant
-- are now read together; a gap between two still counts as missing.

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
     and not coalesce((select range_agg(tstzrange(c.valid_from, c.valid_to)) @> tstzrange(t.starts, t.ends)
                         from community.consents c
                        where c.participant_id = p.id and c.purpose = p_purpose), false)
   order by p.name, p.id;
$$;

comment on function community.consents_missing(uuid, text, timestamptz, timestamptz) is
  'The participants of a project taking part in a period whose consents to a purpose, taken together, do not cover all the days of it they take part in: from their join_date to their leave_date included, days in their time zone (UTC when they have none). A consent renewed the instant the former closes leaves no gap.';

update nexgen.modules set version = '0.14.0' where code = 'community';
