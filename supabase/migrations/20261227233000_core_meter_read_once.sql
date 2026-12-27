-- Nexgen OS — core: a meter read by two sources counts once.
--
-- A meter read by a dongle and by its operator carries one energy under two
-- sources. `participant_series()` gave the series of both, and whatever adds
-- them up — the consumption curve, the indicators, a battery, the energy
-- reuse factor — counted that energy twice. Given a period, it now reads the
-- meter through one source where two measured the same steps:
--
-- - The registers of one source (tariffs) add up, as before; so do two
--   sources that follow each other, each giving its own steps.
-- - Where two sources measured the same steps, the one that lacks nothing
--   another holds is read alone; of two that are equal, the latest described,
--   as an estimate replaces the one before it.
-- - Where each holds steps the other lacks, no choice keeps the whole energy:
--   refused by name, `series_sources_overlap`, the name the settlement of a
--   sharing gives it.
--
-- The rule is a meter's, which measures one energy at its point. The series a
-- participant or a device holds itself may be parts of a whole (two inverters
-- of two brands) and add up as before. Nothing is stored; no signature
-- changes.

set search_path = nexgen, extensions;

create function meter_series_once(p_series_ids uuid[], p_from timestamptz, p_to timestamptz)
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
    raise exception 'series_sources_overlap: % of meter % is measured on % steps from % to % by more than one of %, and each lacks steps another holds; keep one of them for these steps',
      (select se.quantity_code from series se where se.id = p_series_ids[1]), (select se.object_id from series se where se.id = p_series_ids[1]),
      twice, p_from, p_to, (select string_agg(distinct coalesce(se.source_code, 'no source'), ', ') from series se where se.id = any (p_series_ids))
      using errcode = 'invalid_parameter_value';
  end if;
  return array(select se.id from series se where se.id = any (p_series_ids) and coalesce(se.source_code, '') = best order by se.id);
end;
$$;

comment on function meter_series_once(uuid[], timestamptz, timestamptz) is
  'Of the measured series of one quantity of a meter, those to add up over a period so that it counts once: all of them when no two sources measured the same step, else those of the source that lacks nothing another holds, the latest described of two equal ones. Refuses series_sources_overlap when each lacks steps another holds. What participant_series() reads the meters of a participant through, and kpis.series_of() a meter.';

grant execute on function meter_series_once(uuid[], timestamptz, timestamptz) to authenticated, service_role;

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
    select se.id, se.object_id, se.created_at, d.status,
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
  kept as (
    select c.* from candidate c
     where case when p_kind = 'measured'
                then not exists (select 1 from shared s where s.object_id = c.object_id and c.id <> all (s.read))
                else c.id = (select c2.id from candidate c2 where c2.object_id = c.object_id order by c2.created_at desc, c2.id desc limit 1) end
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
  'The series an amount of a participant is read from, for a quantity and a kind, holding values in the period when one is given: its own, else its meters'', else its devices'' — every measured series of that level, the latest simulated one of each object; over a period, an energy several sources measured on one meter is read from one of them (meter_series_once()); a device''s consumption is never its participant''s whole; a planned device''s simulated energy adds to an estimate of the participant or its meters; a figure an indicator wrote back is never read. The one path of consumption.curve() and kpis.series_of(). Under the caller''s row level security. Refuses series_sources_overlap.';
