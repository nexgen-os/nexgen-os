-- Nexgen OS — core: what a participant takes, injects and consumes is its electricity.
--
-- A meter carries its resource: electricity, gas, heat or water. The energy a
-- gas meter measures is stored like any other, kWh of `offtake_energy` on the
-- meter, and `participant_series()` added the meters of a participant up
-- whatever they measure: the gas counted as electricity in its offtake, its
-- consumption, its cost and its emissions. The energies and the powers taken,
-- injected and consumed are now read on the electricity meters. The other
-- quantities are as they were, and a meter asked for itself gives its own.
-- Nothing is stored; no signature changes.

set search_path = nexgen, extensions;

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
    select se.id, se.object_id, d.status,
           case se.object_kind when 'participant' then 1 when 'meter' then 2 else 3 end as level
      from series se
      left join meters m on se.object_kind = 'meter' and m.id = se.object_id
      left join devices d on se.object_kind = 'device' and d.id = se.object_id
     where se.quantity_code = p_quantity
       and se.kind = p_kind
       and ((se.object_kind = 'participant' and se.object_id = p_participant_id)
            or (m.participant_id = p_participant_id
                and (m.resource = 'electricity'
                     or p_quantity not in ('offtake_energy', 'injection_energy', 'consumption_energy',
                                           'offtake_power', 'injection_power', 'consumption_power')))
            or d.participant_id = p_participant_id)
       and coalesce(se.source, '') not like '%.figures:%'
       and (p_from is null or exists (
             select 1 from series_values v
              where v.series_id = se.id and v.at >= p_from and (p_to is null or v.at < p_to) and v.quality <> 3))
  ),
  -- The meters, or the devices, several series measured, when they are what is read.
  shared as materialized (
    select c.object_id, meter_series_once(array_agg(c.id order by c.id), p_from, p_to) as read
      from candidate c
     where p_kind = 'measured' and p_from is not null and p_to is not null and (c.level = 2 or c.level = 3 and p_quantity <> 'consumption_energy')
       and not exists (select 1 from candidate o where o.level < c.level)
     group by c.object_id
    having count(*) > 1
  ),
  -- The estimates that hold a part of the period.
  parted as materialized (
    select distinct p.series_id
      from series_parts(case when p_kind <> 'measured' then array(select c.id from candidate c) end, p_from, p_to) p
  ),
  kept as (
    select c.* from candidate c
     where case when p_kind = 'measured'
                then not exists (select 1 from shared s where s.object_id = c.object_id and c.id <> all (s.read))
                else exists (select 1 from parted p where p.series_id = c.id) end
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
  'The series an amount of a participant is read from, for a quantity and a kind, holding values in the period when one is given: its own, else its meters'', else its devices'' — every measured series of that level, of the simulated ones of each object the latest, with the earlier ones that cover another part of the period (an estimate a bill, a year estimated around a bill), read through resample_once() so that no time counts twice; over a period, an energy several sources measured on one meter or one device is read from one of them (meter_series_once()); a device''s consumption is never its participant''s whole; a planned device''s simulated energy adds to an estimate of the participant or its meters; a figure an indicator wrote back is never read. What a participant takes, injects and consumes is its electricity: those quantities of a gas, heat or water meter are read on that meter, never added to the participant''s. The one path of consumption.curve() and kpis.series_of(). Under the caller''s row level security. Refuses series_sources_overlap.';
