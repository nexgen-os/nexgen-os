-- Nexgen OS — module `heat` 0.11.0: a day measured in part is not a whole day.
--
-- `heat.series_total()` sums a series over local days and counts the days it
-- lacks. It took a day for complete as soon as it held one value: an hourly
-- series silent from 1 a.m. gave one hour of heat for the day, and every
-- figure read from it — the balance of a network, a seasonal performance
-- factor, an energy reuse factor, the heat recovered — was given as measured.
--
-- A day counts now when it holds every value the step of its series expects
-- (`samples` and `expected` of `resample()`). A cumulative register, whose
-- increment spans a silence, and a series without a regular step, which says
-- nothing of what it expects, count a day with a value as before.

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
  v_register  boolean := (select s.value_kind = 'cumulative' from series s where s.id = p_series_id);
  v_kwh       double precision;
  v_days      int;
  v_expected  int;
begin
  -- Day by day, in the time zone of the participant: a day without a value,
  -- or with a part of its values, is missing, never zero.
  select sum(r.value),
         (count(r.value) filter (where v_register or r.expected is null or r.samples >= r.expected))::int
    into v_kwh, v_days
    from resample(p_series_id, p_from, p_to, interval '1 day') r;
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
  'The sum over [from, to) of one series, read day by day (resample) in the time zone of its participant: {series_id, kwh, days, days_expected}, or {lacks: days, ...} when a day has no value or, for a series of a regular step, a part of its values; days counts the whole ones. A cumulative register counts a day with a value. Read by heat.measured_total() and heat.energy_reuse_factor(); stored nowhere.';

update modules
   set version = '0.11.0'
 where code = 'heat';
