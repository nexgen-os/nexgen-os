-- Nexgen OS — core: estimates that follow each other add up.
--
-- An estimate replaces the one before it, so `participant_series()` read of
-- the simulated series of an object only the latest described. A participant
-- known by its bills has one estimate a bill, each over its own months: over
-- the year, only the last bill was read, and the consumption curve and the
-- indicators took one month for the whole year.
--
-- An estimate now replaces the ones before it that cover some of the same
-- time, from the first value to the end of the last in the period; those
-- that cover another part of the period add to it, as two sources that
-- follow each other on a meter do. Two estimates of the same time never add
-- up: of those that overlap, the latest is read, as before. The measured
-- series are chosen as they were. Nothing is stored; no signature changes.

set search_path = nexgen, extensions;

create or replace function participant_series(
  p_participant_id uuid,
  p_quantity       text,
  p_kind           text default 'measured',
  p_from           timestamptz default null,
  p_to             timestamptz default null
)
returns setof uuid
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  with candidate as (
    select se.id, se.object_id, se.created_at, se.step, d.status,
           case se.object_kind when 'participant' then 1 when 'meter' then 2 else 3 end as level
      from series se
      left join meters m on se.object_kind = 'meter' and m.id = se.object_id
      left join devices d on se.object_kind = 'device' and d.id = se.object_id
     where se.quantity_code = p_quantity
       and se.kind = p_kind
       and ((se.object_kind = 'participant' and se.object_id = p_participant_id)
            or m.participant_id = p_participant_id
            or d.participant_id = p_participant_id)
       and coalesce(se.source, '') not like '%.figures:%'
       and (p_from is null or exists (
             select 1 from series_values v
              where v.series_id = se.id and v.at >= p_from and (p_to is null or v.at < p_to) and v.quality <> 3))
  ),
  -- The meters several sources measured, when the meters are what is read.
  shared as materialized (
    select c.object_id, meter_series_once(array_agg(c.id order by c.id), p_from, p_to) as read
      from candidate c
     where p_kind = 'measured' and p_from is not null and p_to is not null and c.level = 2
       and not exists (select 1 from candidate o where o.level = 1)
     group by c.object_id
    having count(*) > 1
  ),
  -- What each estimate of an object that has several covers of the period:
  -- from its first value to the end of its last, a step of a day or more cut
  -- in the time zone of the object.
  covered as materialized (
    select c.id, c.object_id, c.created_at, f.at as starts,
           coalesce(((l.at at time zone z.tz) + c.step) at time zone z.tz, l.at + interval '1 microsecond') as ends
      from candidate c
      cross join lateral (select coalesce(series_time_zone(c.id), 'UTC') as tz) z
      cross join lateral (select v.at from series_values v where v.series_id = c.id and v.quality <> 3
                             and (p_from is null or v.at >= p_from) and (p_to is null or v.at < p_to) order by v.at limit 1) f
      cross join lateral (select v.at from series_values v where v.series_id = c.id and v.quality <> 3
                             and (p_from is null or v.at >= p_from) and (p_to is null or v.at < p_to) order by v.at desc limit 1) l
     where p_kind <> 'measured' and exists (select 1 from candidate o where o.object_id = c.object_id and o.id <> c.id)
  ),
  kept as (
    select c.* from candidate c
     where case when p_kind = 'measured'
                then not exists (select 1 from shared s where s.object_id = c.object_id and c.id <> all (s.read))
                else not exists (select 1 from covered a join covered n on n.object_id = a.object_id and (n.created_at, n.id) > (a.created_at, a.id)
                                       and n.starts < a.ends and a.starts < n.ends
                                  where a.id = c.id) end
  ),
  whole as (
    select k.* from kept k where k.level < 3 or p_quantity <> 'consumption_energy'
  ),
  chosen as (
    select min(level) as level from whole
  )
  select w.id from whole w, chosen where w.level = chosen.level
  union
  select k.id from kept k, chosen
   where p_kind <> 'measured' and k.level = 3 and k.status = 'planned' and chosen.level < 3
     and exists (select 1 from quantities q where q.code = p_quantity and q.aggregation = 'sum');
$$;

comment on function participant_series(uuid, text, text, timestamptz, timestamptz) is
  'The series an amount of a participant is read from, for a quantity and a kind, holding values in the period when one is given: its own, else its meters'', else its devices'' — every measured series of that level, of the simulated ones of each object the latest, with the earlier ones that cover another part of the period (an estimate a bill); over a period, an energy several sources measured on one meter is read from one of them (meter_series_once()); a device''s consumption is never its participant''s whole; a planned device''s simulated energy adds to an estimate of the participant or its meters; a figure an indicator wrote back is never read. The one path of consumption.curve() and kpis.series_of(). Under the caller''s row level security. Refuses series_sources_overlap.';
