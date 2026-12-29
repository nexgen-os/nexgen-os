-- Nexgen OS — core: the buckets of a register that hold a silence, asked in SQL.
--
-- A cumulative register gives the energy between two readings, dated at the
-- first: a bucket it falls silent in holds the energy of the whole silence.
-- missedSteps() of @nexgen-os/core named those buckets with a query of its
-- own; an indicator that reads the heaviest hour of a register needs them
-- too, in SQL. The query is moved here, silent_buckets(), and both read it.
--
-- A register without a regular step, read when it is read, is silent when two
-- of its readings are further apart than the step asked. Nothing is stored.

set search_path = nexgen, extensions;

create function silent_buckets(
  p_series_id  uuid,
  p_from       timestamptz,
  p_to         timestamptz,
  p_step       interval,
  p_time_zone  text default null
)
returns setof timestamptz
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  with register as (
    select se.id, coalesce(se.step * 1.5, p_step) as longest, coalesce(p_time_zone, series_time_zone(se.id)) as tz
      from series se where se.id = p_series_id and se.value_kind = 'cumulative'
  ), readings as (
    -- The last reading before the period and the first after it included.
    (select v.at from register g join series_values v on v.series_id = g.id where v.quality <> 3 and v.at < p_from order by v.at desc limit 1)
    union all
    select v.at from register g join series_values v on v.series_id = g.id where v.quality <> 3 and v.at >= p_from and v.at < p_to
    union all
    (select v.at from register g join series_values v on v.series_id = g.id where v.quality <> 3 and v.at >= p_to order by v.at limit 1)
  ), silences as materialized (
    select r.at, r.next from (select x.at, lead(x.at) over (order by x.at) as next from readings x) r cross join register g
     where r.next > r.at + g.longest
  ), buckets as (
    select r.bucket, case when series_step_shape(p_step) = 'time' then r.bucket + p_step
                          else ((r.bucket at time zone g.tz) + p_step) at time zone g.tz end as ends
      from register g cross join lateral resample(g.id, p_from, p_to, p_step, g.tz) r
     where exists (select 1 from silences)
  )
  select b.bucket from buckets b
   where exists (select 1 from silences s where s.at < b.bucket and s.next > b.bucket or s.at < b.ends and s.next > b.ends)
   order by b.bucket;
$$;

comment on function silent_buckets(uuid, timestamptz, timestamptz, interval, text) is
  'The buckets of resample() of a cumulative register an edge of which falls within a silence: two readings that follow each other by more than one and a half of its steps, or by more than the step asked for a register without one. The increment of such a bucket holds the energy of a silence, or lacks a part of its own. None for a series of another kind, nor where series_retain() removed the readings. Read by missedSteps() of @nexgen-os/core and by the indicators that ask a register its heaviest hour. Under the caller''s row level security.';

grant execute on function silent_buckets(uuid, timestamptz, timestamptz, interval, text) to authenticated, service_role;
