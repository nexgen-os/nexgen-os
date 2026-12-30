-- Module `kpis` — the light of several roofs is read at the power under each.
--
-- read_amounts() gave a project the plain mean of the irradiance of its
-- participants, or a participant that of its devices: 10 kWp in the shade
-- weighed as much as 90 kWp in full sun, beside the sum of their powers. Two
-- roofs at 80 % gave their project a performance ratio of 93 %.
--
-- An irradiance is now averaged at the installed power of the object of each
-- series, as portfolio() averages that of the projects; several series of
-- one object share its power. Where the power of one is not known, and for
-- every other mean quantity, the mean is the plain one, as before. No
-- signature changes.

set search_path = nexgen, extensions;

create or replace function kpis.read_amounts(
  p_ids         uuid[],
  p_aggregation text,
  p_from        timestamptz,
  p_to          timestamptz,
  p_step        interval,
  p_tz          text,
  p_shift       interval,
  p_no_silence  boolean default false
)
returns table (at timestamptz, v double precision)
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  with period as (
    select ((p_from at time zone coalesce(p_tz, 'UTC')) + p_shift) at time zone coalesce(p_tz, 'UTC') as starts,
           ((p_to at time zone coalesce(p_tz, 'UTC')) + p_shift) at time zone coalesce(p_tz, 'UTC') as ends
  ), silent as materialized (
    select sid, b as bucket
      from period cross join unnest(p_ids) sid cross join lateral silent_buckets(sid, starts, ends, p_step, p_tz) b
     where p_no_silence
  ), x as (
    select o.series_id as sid, o.bucket, o.value
      from period cross join lateral resample_once(p_ids, starts, ends, p_step, p_tz) o
     where p_aggregation <> 'latest'
       and not exists (select 1 from silent s where s.sid = o.series_id and s.bucket = o.bucket)
    union all
    select sid, o.bucket, o.value
      from period cross join unnest(p_ids) sid cross join lateral resample(sid, starts, ends, p_step, p_tz) o
     where p_aggregation = 'latest'
  ), r as (
    select ((x.bucket at time zone coalesce(p_tz, 'UTC')) - p_shift) at time zone coalesce(p_tz, 'UTC') at, x.value, x.sid
      from x where x.value is not null and x.value <> 'NaN'::float8
  ), described as materialized (
    -- The power the light of a series falls on: that of its device, or of its participant.
    select se.id, se.created_at, se.object_id,
           case when q.qudt_quantity_kind = 'Irradiance' then
             case se.object_kind when 'device' then (select d.rated_power_kw from devices d where d.id = se.object_id)
                                 when 'participant' then ((attribute_at(se.object_id, 'installed_power', p_from)).value #>> '{}')::numeric end
           end::float8 as power
      from series se join quantities q on q.code = se.quantity_code
     where se.id = any (p_ids)
  ), weighted as (
    -- Several series of one object share its power.
    select r.at, r.value, d.id, d.created_at, d.power / count(*) over (partition by r.at, d.object_id) as weight
      from r join described d on d.id = r.sid
  )
  select w.at, case p_aggregation
                 when 'sum' then sum(w.value)
                 when 'latest' then (array_agg(w.value order by w.created_at desc, w.id))[1]
                 else case when bool_and(w.weight is not null) and sum(w.weight) > 0 then sum(w.value * w.weight) / sum(w.weight)
                           else avg(w.value) end end
    from weighted w group by w.at;
$$;

comment on function kpis.read_amounts(uuid[], text, timestamptz, timestamptz, interval, text, interval, boolean) is
  'The amount of a set of series in each read bucket of a period, summed, averaged for a mean quantity — an irradiance at the installed power of the device or the participant each series is of, when every one has one —, each estimate over the time no later one of the same object covers (resample_once()), or of the latest described series holding a value there (latest: a price an energy is weighted by), read shifted and dated back; with p_no_silence, without the buckets a cumulative register falls silent in, whose energy is that of the whole silence (silent_buckets()); buckets without a value are absent.';

update nexgen.modules set version = '0.20.0' where code = 'kpis';
