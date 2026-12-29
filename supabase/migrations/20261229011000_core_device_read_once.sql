-- Nexgen OS — core: a device read by two sources counts once.
--
-- A meter two sources read, or one source gives at two steps, counts once in
-- whatever adds up the series of a participant. A device did not: a PV system
-- its inverter's portal and a gateway both read had its production added up
-- twice in the indicators and in a battery, while its production curve
-- (solar.curve_series()) read it once. The devices of a participant are now
-- read as its meters are, through meter_series_once(), and a source that gives
-- a device one energy at two steps is read at the shorter one wherever it
-- holds a value (series_parts()). Two devices still add up, and so do the
-- series one source keeps of a device at one step. Nothing is stored; no
-- signature changes.

set search_path = nexgen, extensions;

create or replace function series_parts(p_series_ids uuid[], p_from timestamptz, p_to timestamptz)
returns table (series_id uuid, starts timestamptz, ends timestamptz)
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  with given as (
    select se.id, se.object_kind, se.object_id, se.quantity_code, se.kind, se.created_at, se.step,
           coalesce(se.source_code, '') as source,
           se.object_kind in ('meter', 'device') and se.kind = 'measured' and se.value_kind = 'interval' and se.step is not null
             and p_from is not null and p_to is not null and q.aggregation = 'sum' as stepped
      from series se join quantities q on q.code = se.quantity_code where se.id = any (p_series_ids)
  ),
  -- What each estimate of an object that has several covers of the period:
  -- from its first value to the end of its last, a step of a day or more cut
  -- in the time zone of the object.
  covered as materialized (
    select g.*, z.tz, f.at as first_at,
           coalesce(((l.at at time zone z.tz) + g.step) at time zone z.tz, l.at + interval '1 microsecond') as last_end
      from given g
      cross join lateral (select coalesce(series_time_zone(g.id), 'UTC') as tz) z
      cross join lateral (select v.at from series_values v where v.series_id = g.id and v.quality <> 3
                             and (p_from is null or v.at >= p_from) and (p_to is null or v.at < p_to) order by v.at limit 1) f
      cross join lateral (select v.at from series_values v where v.series_id = g.id and v.quality <> 3
                             and (p_from is null or v.at >= p_from) and (p_to is null or v.at < p_to) order by v.at desc limit 1) l
     where g.kind <> 'measured'
       and exists (select 1 from given o where o.id <> g.id and o.object_kind = g.object_kind and o.object_id = g.object_id
                                           and o.quantity_code = g.quantity_code and o.kind = g.kind)
  ),
  -- The measured series of a meter or a device its source also gives at a shorter step.
  longer as materialized (
    select g.*, coalesce(series_time_zone(g.id), 'UTC') as tz
      from given g
     where g.stepped
       and exists (select 1 from given o where o.stepped and o.object_id = g.object_id and o.quantity_code = g.quantity_code
                                           and o.source = g.source and o.step < g.step)
  ),
  -- Where the shorter steps hold a value: by day for a step of days or
  -- months, else by the longer step itself.
  shorter as (
    select g.id, range_agg(tstzrange(r.bucket, case when c.step = interval '1 day' then ((r.bucket at time zone g.tz) + c.step) at time zone g.tz
                                                    else r.bucket + c.step end)) as holds
      from longer g
      cross join lateral (select case when series_step_shape(g.step) = 'time' then g.step else interval '1 day' end as step) c
      join given o on o.stepped and o.object_id = g.object_id and o.quantity_code = g.quantity_code and o.source = g.source and o.step < g.step
      cross join lateral resample(o.id, p_from, p_to, c.step, g.tz) r
     where r.value is not null
     group by g.id
  ),
  -- Less what the later estimates, or the shorter steps, of the same cover.
  cut as (
    select a.id, a.step, a.tz,
           tstzmultirange(tstzrange(a.first_at, a.last_end)) - coalesce(range_agg(tstzrange(n.first_at, n.last_end)) filter (where n.id is not null), '{}') as keeps
      from covered a
      left join covered n on n.object_kind = a.object_kind and n.object_id = a.object_id and n.quantity_code = a.quantity_code and n.kind = a.kind
                    and (n.created_at, n.id) > (a.created_at, a.id)
                    and n.first_at < a.last_end and a.first_at < n.last_end
     group by a.id, a.step, a.tz, a.first_at, a.last_end
    union all
    select g.id, g.step, g.tz, tstzmultirange(tstzrange(p_from, p_to)) - coalesce(s.holds, '{}')
      from longer g left join shorter s on s.id = g.id
  )
  select g.id, p_from, p_to from given g
   where not exists (select 1 from covered c where c.id = g.id) and not exists (select 1 from longer l where l.id = g.id)
  union all
  select c.id, lower(k.part), e.ends
    from cut c
    cross join lateral unnest(c.keeps) k(part)
    cross join lateral (select v.at from series_values v where v.series_id = c.id and v.quality <> 3
                           and v.at >= lower(k.part) and v.at < upper(k.part) order by v.at desc limit 1) l
    -- A value that runs past the end of the period is read, as resample() does.
    cross join lateral (select case when upper(k.part) is distinct from p_to and ((l.at at time zone c.tz) + c.step) at time zone c.tz > upper(k.part)
                                    then l.at else upper(k.part) end as ends) e
   where e.ends > lower(k.part);
$$;

comment on function series_parts(uuid[], timestamptz, timestamptz) is
  'The part of a period each series of a set is read for, so that no time of an object counts twice: an estimate that is not alone from its first value to the end of its last, wherever no later estimate of the same object, quantity and kind covers the time; a measured energy of a meter or a device that its source also gives at a shorter step, wherever the shorter one holds no value; any other series the whole period. A series others cover whole has no part, one cut in two has two; a value whose step runs into what replaces it is left out, never split. Under the caller''s row level security.';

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
    select se.id, se.object_id, d.status,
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
  -- The meters, or the devices, several series measured, when they are what is read.
  shared as materialized (
    select c.object_id, meter_series_once(array_agg(c.id order by c.id), p_from, p_to) as read
      from candidate c
     where p_kind = 'measured' and p_from is not null and p_to is not null and (c.level = 2 or c.level = 3 and p_quantity <> 'consumption_energy')
       and not exists (select 1 from candidate o where o.level < c.level)
     group by c.object_id
    having count(*) > 1
  ),
  -- The estimates that hold a part of the period.
  parted as materialized (
    select distinct p.series_id
      from series_parts(case when p_kind <> 'measured' then array(select c.id from candidate c) end, p_from, p_to) p
  ),
  kept as (
    select c.* from candidate c
     where case when p_kind = 'measured'
                then not exists (select 1 from shared s where s.object_id = c.object_id and c.id <> all (s.read))
                else exists (select 1 from parted p where p.series_id = c.id) end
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
  'The series an amount of a participant is read from, for a quantity and a kind, holding values in the period when one is given: its own, else its meters'', else its devices'' — every measured series of that level, of the simulated ones of each object the latest, with the earlier ones that cover another part of the period (an estimate a bill, a year estimated around a bill), read through resample_once() so that no time counts twice; over a period, an energy several sources measured on one meter or one device is read from one of them (meter_series_once()); a device''s consumption is never its participant''s whole; a planned device''s simulated energy adds to an estimate of the participant or its meters; a figure an indicator wrote back is never read. The one path of consumption.curve() and kpis.series_of(). Under the caller''s row level security. Refuses series_sources_overlap.';

comment on function meter_series_once(uuid[], timestamptz, timestamptz) is
  'Of the measured series of one quantity of a meter or of a device, those to add up over a period so that it counts once, each over its part of it (series_parts()): of a source that gives it several steps, never one its shorter steps cover whole; all of them when no two sources measured the same step, else those of the source that lacks nothing another holds, the latest described of two equal ones. Refuses series_sources_overlap when each lacks steps another holds. What participant_series() reads the meters and the devices of a participant through, kpis.series_of() a meter or a device, and solar.curve_series() a system.';
