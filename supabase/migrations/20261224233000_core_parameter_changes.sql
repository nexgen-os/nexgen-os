-- Nexgen OS — core: when the value of a parameter may change.
--
-- parameter_of() says the value a parameter has for an object at a moment. A
-- figure over a period in which a price, a tax or a factor changes needs the
-- moments it changes at, to weigh each part of the period at its own value:
-- read once at the start, a year is costed at the prices of its first day.
-- parameter_changes() gives them, from the levels parameter_of() climbs; the
-- module `kpis` cuts its figures there. Nothing stored changes.

set search_path = nexgen, extensions;

-- A moment at which another region's or another segment's value changes is
-- among them: the value read on both sides says whether anything changed for
-- the object. A value a pack decides under a condition also changes with the
-- attribute or the density class the condition reads; the installed power,
-- with the days devices are removed (installed_power()).
create or replace function parameter_changes(
  p_kind            text,
  p_object_id       uuid,
  p_attribute_types text[],
  p_from            timestamptz,
  p_to              timestamptz
)
returns setof timestamptz
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  with place as (
    select coalesce(country_of(p_kind, p_object_id),
                    case when p_kind = 'project' then (select pr.country from projects pr where pr.id = p_object_id) end) country
  ), decided as (
    select d.attribute_type, d.condition, d.valid_from, d.valid_to
      from defaults d, place
     where d.country is null or d.country = place.country
  ), types as (
    select unnest(p_attribute_types) code
    union select d.condition #>> '{attribute,attribute_type}' from decided d where d.attribute_type = any (p_attribute_types)
    union select 'density_class' from decided d where d.attribute_type = any (p_attribute_types) and d.condition ? 'density_class'
  ), days as (
    select distinct b.day
      from decided d cross join lateral (values (d.valid_from), (d.valid_to)) b(day)
     where d.attribute_type in (select code from types) and b.day is not null
  ), moments as (
    select b.at
      from attributes a cross join lateral (values (a.valid_from), (a.valid_to)) b(at)
     where a.attribute_type in (select code from types)
       and a.object_id in (select p_object_id
                           union select r.object_id from parents_of(p_kind, p_object_id) r
                           union select object_organisation(p_kind, p_object_id))
    union
    select day_start(p_kind, p_object_id, day) from days
    union
    select day_start('device', d.id, d.removal_date)
      from devices d join participants pa on pa.id = d.participant_id
     where 'installed_power' in (select code from types) and d.removal_date is not null and d.rated_power_kw is not null
       and (pa.id in (p_object_id, participant_of(p_kind, p_object_id))
            or pa.project_id = coalesce((select x.project_id from participants x where x.id = participant_of(p_kind, p_object_id)), p_object_id))
  )
  select at from moments where at > p_from and at < p_to order by at;
$$;

comment on function parameter_changes(text, uuid, text[], timestamptz, timestamptz) is
  'The moments within a period, its bounds excluded, at which a value parameter_of() may read for an object starts or ends: the attributes of the object, its parents and its organisation, and what its country decides, by the days of the place. What a condition of the pack reads and the days devices are removed count too: between two of them a parameter holds one value.';

grant execute on function parameter_changes(text, uuid, text[], timestamptz, timestamptz) to authenticated, service_role;
