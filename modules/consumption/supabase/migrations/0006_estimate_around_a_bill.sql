-- Module `consumption` — the curve of a participant reads an estimate around the bill that replaces a part of it.
--
-- A year estimated, then the bill of one month: participant_series() (core)
-- now gives both, and the curve reads each over its part of the period
-- (resample_once()), so the bill gives its month and the estimate the others.
-- The function is otherwise what it was.

set search_path = nexgen, extensions;

create or replace function consumption.curve(p_participant_id uuid, p_from timestamptz, p_to timestamptz, p_step interval)
returns table (bucket timestamptz, value double precision, series jsonb)
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  with chosen as materialized (select * from consumption.curve_series(p_participant_id, p_from, p_to))
  select r.bucket, sum(r.value), jsonb_object_agg(c.series_id, c.kind)
    from resample_once(array(select series_id from chosen), p_from, p_to, p_step) r
    join chosen c on c.series_id = r.series_id
   group by r.bucket
   order by r.bucket;
$$;

comment on function consumption.curve_series(uuid, timestamptz, timestamptz) is
  'The series the consumption of a participant is read from over a period, with their kind: measured first (its own, else its meters'', added up; never a device''s alone), otherwise the latest estimate, the earlier ones that cover another part of the period and the simulated consumption of its planned devices; participant_series() chooses them, resample_once() reads them.';

update nexgen.modules set version = '0.9.0' where code = 'consumption';
