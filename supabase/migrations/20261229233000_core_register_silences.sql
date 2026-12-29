-- Nexgen OS — core: the silences of a register, and what passed in each.
--
-- silent_buckets() names the buckets a silence of a cumulative register
-- spoils. What pays an energy needs the silence itself: from when to when,
-- and how much the register counted over it. The part of the query that finds
-- the silences becomes register_silences(), and silent_buckets() reads it; it
-- names the buckets it named.

set search_path = nexgen, extensions;

create function register_silences(
  p_series_id  uuid,
  p_from       timestamptz,
  p_to         timestamptz,
  p_longest    interval
)
returns table (starts timestamptz, ends timestamptz, value double precision)
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  with register as (
    select se.id, coalesce(se.step * 1.5, p_longest) as longest
      from series se where se.id = p_series_id and se.value_kind = 'cumulative'
  ), readings as (
    -- The last reading before the period and the first after it included.
    (select v.at, v.value from register g join series_values v on v.series_id = g.id where v.quality <> 3 and v.at < p_from order by v.at desc limit 1)
    union all
    select v.at, v.value from register g join series_values v on v.series_id = g.id where v.quality <> 3 and v.at >= p_from and v.at < p_to
    union all
    (select v.at, v.value from register g join series_values v on v.series_id = g.id where v.quality <> 3 and v.at >= p_to order by v.at limit 1)
  )
  -- A register that went back to zero counted from there, as resample() reads it.
  select r.at, r.next, case when r.next_value >= r.value then r.next_value - r.value else r.next_value end
    from (select x.at, x.value, lead(x.at) over w as next, lead(x.value) over w as next_value from readings x window w as (order by x.at)) r
    cross join register g
   where r.next > r.at + g.longest
   order by r.at;
$$;

comment on function register_silences(uuid, timestamptz, timestamptz, interval) is
  'The silences of a cumulative register over [from, to), those that run past an edge included: two readings that follow each other by more than one and a half of its steps, or by more than p_longest for a register without one, and what the register counted between them. None for a series of another kind, before the first reading, after the last, nor where series_retain() removed the readings. Read by silent_buckets() and by grid.injection_revenue(). Under the caller''s row level security.';

grant execute on function register_silences(uuid, timestamptz, timestamptz, interval) to authenticated, service_role;

create or replace function silent_buckets(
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
  with silences as materialized (
    select g.starts, g.ends from register_silences(p_series_id, p_from, p_to, p_step) g
  ), buckets as (
    select r.bucket, case when series_step_shape(p_step) = 'time' then r.bucket + p_step
                          else ((r.bucket at time zone z.tz) + p_step) at time zone z.tz end as ends
      from (select coalesce(p_time_zone, series_time_zone(p_series_id)) as tz) z
      cross join lateral resample(p_series_id, p_from, p_to, p_step, z.tz) r
     where exists (select 1 from silences)
  )
  select b.bucket from buckets b
   where exists (select 1 from silences s where s.starts < b.bucket and s.ends > b.bucket or s.starts < b.ends and s.ends > b.ends)
   order by b.bucket;
$$;
