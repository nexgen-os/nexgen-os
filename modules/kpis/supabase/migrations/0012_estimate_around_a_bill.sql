-- Module `kpis` — an indicator reads an estimate around the bill that replaces a part of it.
--
-- A year estimated, then the bill of one month: participant_series() (core)
-- now gives both, and read_amounts() reads each over its part of the period
-- (resample_once()), so the bill gives its month and the estimate the others.
-- An indicator asked of a device or of a meter reads two estimates of it the
-- same way, where it added up the time both cover. The prices an energy is
-- weighted by (`latest`) are read as they were.

set search_path = nexgen, extensions;

create or replace function kpis.read_amounts(
  p_ids        uuid[],
  p_aggregation text,
  p_from       timestamptz,
  p_to         timestamptz,
  p_step       interval,
  p_tz         text,
  p_shift      interval
)
returns table (at timestamptz, v double precision)
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  with period as (
    select ((p_from at time zone coalesce(p_tz, 'UTC')) + p_shift) at time zone coalesce(p_tz, 'UTC') as starts,
           ((p_to at time zone coalesce(p_tz, 'UTC')) + p_shift) at time zone coalesce(p_tz, 'UTC') as ends
  ), x as (
    select o.series_id as sid, o.bucket, o.value
      from period cross join lateral resample_once(p_ids, starts, ends, p_step, p_tz) o
     where p_aggregation <> 'latest'
    union all
    select sid, o.bucket, o.value
      from period cross join unnest(p_ids) sid cross join lateral resample(sid, starts, ends, p_step, p_tz) o
     where p_aggregation = 'latest'
  ), r as (
    select ((x.bucket at time zone coalesce(p_tz, 'UTC')) - p_shift) at time zone coalesce(p_tz, 'UTC') at, x.value, x.sid
      from x where x.value is not null and x.value <> 'NaN'::float8
  )
  select r.at, case p_aggregation
                 when 'sum' then sum(r.value)
                 when 'latest' then (array_agg(r.value order by se.created_at desc, se.id))[1]
                 else avg(r.value) end
    from r join series se on se.id = r.sid group by r.at;
$$;

comment on function kpis.read_amounts(uuid[], text, timestamptz, timestamptz, interval, text, interval) is
  'The amount of a set of series in each read bucket of a period, summed, averaged for a mean quantity, each estimate over the time no later one of the same object covers (resample_once()), or of the latest described series holding a value there (latest: a price an energy is weighted by), read shifted and dated back; buckets without a value are absent.';

update nexgen.modules set version = '0.14.0' where code = 'kpis';
