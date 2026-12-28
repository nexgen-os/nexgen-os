-- Nexgen OS — core: an estimate keeps the months a later one does not cover.
--
-- Of two estimates of an object that cover some of the same time,
-- `participant_series()` read the latest and dropped the other whole. A year
-- estimated from the annual consumption, then the bill of one month: over the
-- year, that month was read alone. It answers with series, and a series is
-- read whole, so it could only keep an estimate or drop it.
--
-- `series_parts()` says which part of the period each series of a set is read
-- for: an estimate that is not alone, from its first value to the end of its
-- last, wherever no later estimate of the same object, quantity and kind
-- covers the time; any other series, the whole period. A value whose step runs into
-- a later estimate is left out, never split: one value for a whole year says
-- nothing of its months. `resample_once()` reads the set over those parts, on
-- the buckets `resample()` cuts. `participant_series()` now gives every
-- estimate that holds a part, so estimates that overlap are read through
-- these two and no time counts twice. The measured series are chosen as they
-- were. Nothing is stored; no signature changes.

set search_path = nexgen, extensions;

create function series_parts(p_series_ids uuid[], p_from timestamptz, p_to timestamptz)
returns table (series_id uuid, starts timestamptz, ends timestamptz)
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  with given as (
    select se.id, se.object_kind, se.object_id, se.quantity_code, se.kind, se.created_at, se.step
      from series se where se.id = any (p_series_ids)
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
  -- Less what the later estimates of the same cover.
  cut as (
    select a.id, a.step, a.tz,
           tstzmultirange(tstzrange(a.first_at, a.last_end)) - coalesce(range_agg(tstzrange(n.first_at, n.last_end)) filter (where n.id is not null), '{}') as keeps
      from covered a
      left join covered n on n.object_kind = a.object_kind and n.object_id = a.object_id and n.quantity_code = a.quantity_code and n.kind = a.kind
                    and (n.created_at, n.id) > (a.created_at, a.id)
                    and n.first_at < a.last_end and a.first_at < n.last_end
     group by a.id, a.step, a.tz, a.first_at, a.last_end
  )
  select g.id, p_from, p_to from given g where not exists (select 1 from covered c where c.id = g.id)
  union all
  select c.id, lower(k.part), e.ends
    from cut c
    cross join lateral unnest(c.keeps) k(part)
    cross join lateral (select v.at from series_values v where v.series_id = c.id and v.quality <> 3
                           and v.at >= lower(k.part) and v.at < upper(k.part) order by v.at desc limit 1) l
    cross join lateral (select case when ((l.at at time zone c.tz) + c.step) at time zone c.tz > upper(k.part) then l.at else upper(k.part) end as ends) e
   where e.ends > lower(k.part);
$$;

comment on function series_parts(uuid[], timestamptz, timestamptz) is
  'The part of a period each series of a set is read for, so that no time of an object counts twice: an estimate that is not alone from its first value to the end of its last, wherever no later estimate of the same object, quantity and kind covers the time, any other series the whole period. An estimate later ones cover whole has no part, one cut in two has two; a value whose step runs into a later estimate is left out, never split. Under the caller''s row level security.';

create function resample_once(
  p_series_ids uuid[],
  p_from       timestamptz,
  p_to         timestamptz,
  p_step       interval,
  p_time_zone  text default null
)
returns table (series_id uuid, bucket timestamptz, value double precision)
language plpgsql
stable
set search_path = nexgen, extensions, pg_temp
as $$
declare
  calendar boolean := series_step_shape(p_step) <> 'time';
  seconds  numeric := extract(epoch from p_step);
begin
  -- Refuses series_not_found for a series the caller may not read.
  perform series_for_read(u) from unnest(p_series_ids) u;

  return query
    with parts as materialized (
      select p.series_id as id, p.starts, p.ends, p.starts = p_from and p.ends = p_to as whole, z.tz, series_origin(p_from, z.tz) as origin,
             se.value_kind, q.aggregation
        from series_parts(p_series_ids, p_from, p_to) p
        join series se on se.id = p.series_id
        join quantities q on q.code = se.quantity_code
        cross join lateral (select coalesce(p_time_zone, series_time_zone(p.series_id)) as tz) z
    ), read as (
      -- A part is read on a step none of whose buckets falls across two of the
      -- period's: the day, the hour where midnight falls on one, which the
      -- rollups answer; else the step itself, or the second.
      select p.*, r.bucket as at, r.value as v, r.samples as n
        from parts p
        cross join lateral resample(p.id, p.starts, p.ends,
          case when calendar then interval '1 day'
               when seconds % 3600 = 0 and extract(epoch from p.origin)::numeric % 3600 = 0
                    and extract(epoch from series_origin(p.starts, p.tz))::numeric % 3600 = 0 then interval '1 hour'
               when 1800 % seconds = 0 then p_step
               else interval '1 second' end, p.tz) r
       where not p.whole
    )
    select p.id, r.bucket, r.value
      from parts p cross join lateral resample(p.id, p_from, p_to, p_step, p.tz) r
     where p.whole
    union all
    select r.id, series_bucket(r.at, p_step, r.origin, r.tz),
           case when r.value_kind = 'cumulative' or r.aggregation = 'sum' then sum(r.v)
                when r.aggregation = 'mean' then sum(r.v * r.n) / sum(r.n)
                else (array_agg(r.v order by r.at desc, r.starts desc))[1] end
      from read r
     group by 1, 2, r.value_kind, r.aggregation;
end;
$$;

comment on function resample_once(uuid[], timestamptz, timestamptz, interval, text) is
  'The amount of each bucket of each series of a set, as resample() reads it, each over its part of the period (series_parts()): what participant_series() gives is added up from here, an estimate and the later ones that replace some of its time included, no time of an object counted twice. Under the caller''s row level security. Refuses series_not_found, time_zone_required, step_unsupported.';

grant execute on function series_parts(uuid[], timestamptz, timestamptz),
  resample_once(uuid[], timestamptz, timestamptz, interval, text) to authenticated, service_role;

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
  -- The meters several sources measured, when the meters are what is read.
  shared as materialized (
    select c.object_id, meter_series_once(array_agg(c.id order by c.id), p_from, p_to) as read
      from candidate c
     where p_kind = 'measured' and p_from is not null and p_to is not null and c.level = 2
       and not exists (select 1 from candidate o where o.level = 1)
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
  'The series an amount of a participant is read from, for a quantity and a kind, holding values in the period when one is given: its own, else its meters'', else its devices'' — every measured series of that level, of the simulated ones of each object the latest, with the earlier ones that cover another part of the period (an estimate a bill, a year estimated around a bill), read through resample_once() so that no time counts twice; over a period, an energy several sources measured on one meter is read from one of them (meter_series_once()); a device''s consumption is never its participant''s whole; a planned device''s simulated energy adds to an estimate of the participant or its meters; a figure an indicator wrote back is never read. The one path of consumption.curve() and kpis.series_of(). Under the caller''s row level security. Refuses series_sources_overlap.';
