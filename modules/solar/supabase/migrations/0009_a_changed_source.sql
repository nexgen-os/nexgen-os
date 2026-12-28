-- Module `solar` — the production of a system whose source changed is read whole.
--
-- `curve_series()` read one series of each PV system: a system whose
-- monitoring changed during the period (an inverter replaced, another
-- connector) was read from its latest source alone, and the months of the one
-- before were lost to the curve and to the sharing of `community`, while the
-- indicators added them. The measured series of a system are now read as those
-- of a meter are (meter_series_once(), core): sources that follow each other
-- add up, and so do the registers of one source; of two that measured the same
-- steps, the one that lacks nothing the other holds is read. Where each lacks
-- steps the other holds, refused by name, `series_sources_overlap`.
-- Without a measured one, each yield this module estimated is read where no
-- later one covers the time (resample_once(), core).

set search_path = nexgen, extensions;

create or replace function solar.curve_series(p_participant_id uuid, p_from timestamptz, p_to timestamptz)
returns table (device_id uuid, series_id uuid, kind text)
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  with candidate as (
    select d.id as system, se.id, se.kind
      from devices d
      join series se on se.object_kind = 'device' and se.object_id = d.id and se.quantity_code = 'production_energy'
      left join solar.estimates e on se.source = 'solar.estimates:' || e.id
     where d.participant_id = p_participant_id and device_type_is_a(d.device_type, 'solar')
       and (se.kind = 'measured' or (se.kind = 'simulated' and e.id is not null))
       and exists (select 1 from series_values v where v.series_id = se.id and v.at >= p_from and v.at < p_to and v.quality <> 3)
  ), measured as materialized (
    select c.system, meter_series_once(array_agg(c.id order by c.id), p_from, p_to) as read
      from candidate c where c.kind = 'measured' group by c.system
  )
  select m.system, s, 'measured' from measured m cross join unnest(m.read) s
  union all
  select distinct c.system, c.id, c.kind
    from series_parts(array(select x.id from candidate x where x.kind = 'simulated'), p_from, p_to) p
    join candidate c on c.id = p.series_id
   where not exists (select 1 from measured m where m.system = c.system);
$$;

comment on function solar.curve_series(uuid, timestamptz, timestamptz) is
  'For each PV system of a participant, the series its production is read from over a period: its measured ones, two sources of the same steps counted once (meter_series_once()); without any, the yields this module estimated for it, each where no later one covers the time. Production is a device''s, never a meter''s injection. Refuses series_sources_overlap when two sources each lack steps the other measured.';

create or replace function solar.curve(p_participant_id uuid, p_from timestamptz, p_to timestamptz, p_step interval)
returns table (bucket timestamptz, value double precision, series jsonb)
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  with chosen as materialized (select * from solar.curve_series(p_participant_id, p_from, p_to))
  select r.bucket, sum(r.value), jsonb_object_agg(c.series_id, c.kind)
    from resample_once(array(select series_id from chosen), p_from, p_to, p_step) r
    join chosen c on c.series_id = r.series_id
   group by r.bucket
   order by r.bucket;
$$;

update nexgen.modules set version = '0.8.0' where code = 'solar';
