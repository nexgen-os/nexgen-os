-- Nexgen OS — core: an energy one source gives at two steps counts once.
--
-- An operator gives the energy of a meter by quarter hour, by day and by
-- month: one source, one energy, a series per step. The series of one source
-- were taken for the registers of a tariff and added up, so a year held by day
-- and by month counted twice.
--
-- Registers share their step; two steps of one source are one energy. Of the
-- measured intervals of a meter, the shortest step is now read wherever it
-- holds a value and a longer one only where it holds none: a history kept by
-- month before the days began still counts. A longer value that runs into the
-- shorter ones is left out, never split, as an estimate that runs into a bill.
--
-- `series_parts()` says it, so whatever reads through `resample_once()` or
-- `seriesParts()` follows; `meter_series_once()` leaves out the series that
-- have no part before it compares the sources. Two sources are chosen as they
-- were, and so are estimates. Nothing is stored; no signature changes.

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
           se.object_kind = 'meter' and se.kind = 'measured' and se.value_kind = 'interval' and se.step is not null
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
  -- The measured series of a meter its source also gives at a shorter step.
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
  'The part of a period each series of a set is read for, so that no time of an object counts twice: an estimate that is not alone from its first value to the end of its last, wherever no later estimate of the same object, quantity and kind covers the time; a measured energy of a meter that its source also gives at a shorter step, wherever the shorter one holds no value; any other series the whole period. A series others cover whole has no part, one cut in two has two; a value whose step runs into what replaces it is left out, never split. Under the caller''s row level security.';

create or replace function meter_series_once(p_series_ids uuid[], p_from timestamptz, p_to timestamptz)
returns uuid[]
language plpgsql
stable
set search_path = nexgen, extensions, pg_temp
as $$
declare
  tz      text := coalesce((select series_time_zone(i) from unnest(p_series_ids) i limit 1), 'UTC');
  own     interval;
  grid    interval;
  twice   integer;
  best    text;
  lacking integer;
begin
  -- One source gives a meter one energy at several steps: a series the shorter
  -- ones cover whole is not read.
  if (select count(distinct se.step) from series se where se.id = any (p_series_ids)) > 1 then
    p_series_ids := array(select distinct p.series_id from series_parts(p_series_ids, p_from, p_to) p order by 1);
  end if;

  -- One source, or a quantity that does not add up: nothing to choose.
  if (select count(distinct coalesce(se.source_code, '')) from series se where se.id = any (p_series_ids)) < 2
     or exists (select 1 from series se join quantities q on q.code = se.quantity_code where se.id = any (p_series_ids) and q.aggregation <> 'sum') then
    return p_series_ids;
  end if;

  -- Compared hour by hour first, which the rollups answer, then on the longest
  -- step among the series where an hour held in part leaves the answer open.
  select coalesce(max(se.step), interval '15 minutes') into own from series se where se.id = any (p_series_ids);

  foreach grid in array array[greatest(own, interval '1 hour'), own] loop
    -- What each source holds of each step: 2 whole, 1 in part. A source is as
    -- whole as the least whole of its registers; it lacks a step another holds
    -- unless it has the whole of it.
    with held as (
      select r.bucket, coalesce(se.source_code, '') source,
             min(case when se.value_kind = 'cumulative' or r.expected is null or r.samples >= r.expected then 2 else 1 end) rank
        from series se
        cross join lateral resample(se.id, p_from, p_to, grid, tz) r
       where se.id = any (p_series_ids) and r.value is not null
       group by 1, 2
    ), steps as (
      select h.bucket, count(*) sources from held h group by 1
    ), described as (
      select coalesce(se.source_code, '') source, max(se.created_at) at from series se where se.id = any (p_series_ids) group by 1
    ), missed as (
      select d.source, d.at, count(*) filter (where h.rank is null or (h.rank < 2 and s.sources > 1)) steps
        from described d
        cross join steps s
        left join held h on h.bucket = s.bucket and h.source = d.source
       group by 1, 2
    )
    select (select count(*) from steps s where s.sources > 1), m.source, m.steps into twice, best, lacking
      from missed m order by m.steps, m.at desc, m.source limit 1;
    exit when coalesce(twice, 0) = 0 or lacking = 0;
  end loop;

  if coalesce(twice, 0) = 0 then
    return p_series_ids;
  end if;
  if lacking > 0 then
    raise exception 'series_sources_overlap: % of % % is measured on % steps from % to % by more than one of %, and each lacks steps another holds; keep one of them for these steps',
      (select se.quantity_code from series se where se.id = p_series_ids[1]), (select se.object_kind from series se where se.id = p_series_ids[1]), (select se.object_id from series se where se.id = p_series_ids[1]),
      twice, p_from, p_to, (select string_agg(distinct coalesce(se.source_code, 'no source'), ', ') from series se where se.id = any (p_series_ids))
      using errcode = 'invalid_parameter_value';
  end if;
  return array(select se.id from series se where se.id = any (p_series_ids) and coalesce(se.source_code, '') = best order by se.id);
end;
$$;

comment on function meter_series_once(uuid[], timestamptz, timestamptz) is
  'Of the measured series of one quantity of a meter, or of a PV system, those to add up over a period so that it counts once, each over its part of it (series_parts()): of a source that gives a meter several steps, never one its shorter steps cover whole; all of them when no two sources measured the same step, else those of the source that lacks nothing another holds, the latest described of two equal ones. Refuses series_sources_overlap when each lacks steps another holds. What participant_series() reads the meters of a participant through, kpis.series_of() a meter, and solar.curve_series() a system.';
