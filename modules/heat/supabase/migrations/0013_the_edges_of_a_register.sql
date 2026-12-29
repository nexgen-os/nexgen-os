-- Module `heat` — a register read at neither edge of a period gives no total of it.
--
-- A cumulative register gives the energy between two readings, dated at the
-- first. heat.series_total() counted a day of it as soon as it held a value:
-- a register silent from 22:00 on the last day of a period to 10:00 the next
-- put twelve hours of energy in that day, ten of them outside the period, and
-- the period that follows lost them without a word.
--
-- A silence within the period changes nothing, a register forgets no energy.
-- One that runs past an edge leaves a day out of the count, and the total is
-- unknown, `days`, as for a day measured in part. The edges are looked for in
-- the hourly rollups, which outlive the readings series_retain() removes. No
-- signature changes.

set search_path = nexgen, extensions;

create or replace function heat.series_total(
  p_series_id       uuid,
  p_participant_id  uuid,
  p_from            timestamptz,
  p_to              timestamptz
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  s           series%rowtype;
  v_kwh       double precision;
  v_days      int;
  v_expected  int;
begin
  select * into s from series where id = p_series_id;
  -- Day by day, in the time zone of the participant: a day without a value,
  -- or with a part of its values, is missing, never zero.
  select sum(r.value),
         (count(r.value) filter (where s.value_kind = 'cumulative' or r.expected is null or r.samples >= r.expected))::int
    into v_kwh, v_days
    from resample(p_series_id, p_from, p_to, interval '1 day') r;
  -- A register is read at an edge when a reading follows it within its step,
  -- an hour at least, or within a day for one without a step. Unread there,
  -- the day the edge bounds holds a part of a silence, or lacks it.
  if s.value_kind = 'cumulative' then
    select greatest(v_days - count(*), 0)::int into v_days
      from unnest(array[p_from, p_to]) edge
     where not exists (select 1 from series_rollups r
                        where r.series_id = s.id and r.step = 'hour'
                          and r.bucket >= edge and r.bucket < edge + greatest(coalesce(s.step, interval '1 day'), interval '1 hour'));
  end if;
  select count(*)::int into v_expected
    from participants p,
         generate_series((p_from at time zone p.time_zone)::date, ((p_to at time zone p.time_zone) - interval '1 microsecond')::date, interval '1 day')
   where p.id = p_participant_id;
  if v_days < v_expected or v_days = 0 then
    return jsonb_build_object('lacks', 'days', 'series_id', p_series_id, 'days', v_days, 'days_expected', v_expected);
  end if;
  return jsonb_build_object('series_id', p_series_id, 'kwh', round(v_kwh::numeric, 3), 'days', v_days, 'days_expected', v_expected);
end;
$$;

comment on function heat.series_total(uuid, uuid, timestamptz, timestamptz) is
  'The sum over [from, to) of one series, read day by day (resample) in the time zone of its participant: {series_id, kwh, days, days_expected}, or {lacks: days, ...} when a day has no value or, for a series of a regular step, a part of its values; days counts the whole ones. A cumulative register counts a day with a value, less one for each edge of the period no reading follows within its step (an hour at least, a day without a step): the energy of a silence that runs past an edge is not that of the period. Read by heat.measured_total() and heat.energy_reuse_factor(); stored nowhere.';

update nexgen.modules set version = '0.13.0' where code = 'heat';
