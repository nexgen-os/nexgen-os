-- Nexgen OS — core: what two sources measured is refused with the object it is of.
--
-- `meter_series_once()` chooses the series of a meter to add up so that it
-- counts once. The `solar` module now asks it of a PV system whose monitoring
-- changed, and the refusal called every object a meter: it names the kind of
-- the object it is about. The function is otherwise what it was.

set search_path = nexgen, extensions;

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
  'Of the measured series of one quantity of a meter, or of a PV system, those to add up over a period so that it counts once: all of them when no two sources measured the same step, else those of the source that lacks nothing another holds, the latest described of two equal ones. Refuses series_sources_overlap when each lacks steps another holds. What participant_series() reads the meters of a participant through, kpis.series_of() a meter, and solar.curve_series() a system.';
