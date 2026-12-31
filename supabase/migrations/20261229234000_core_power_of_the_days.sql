-- Nexgen OS — core: the installed power of a day is that of the devices there.
--
-- installed_power() left out a device removed before the day it is asked
-- for, never one installed after it: panels added this year counted in the
-- power of last year, and a system replaced counted twice until the day it
-- was. A device now counts from its installation date, the day at its place,
-- as it counts until its removal date. One without a date counts as before,
-- and so does a planned one: a project under study describes what will be
-- installed. parameter_changes() names those days too.

set search_path = nexgen, extensions;

create or replace function installed_power(p_object_id uuid, p_at timestamptz default now())
returns numeric
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  select sum(d.rated_power_kw)
    from devices d
    join participants pa on pa.id = d.participant_id
   where (pa.id = p_object_id or pa.project_id = p_object_id)
     and d.rated_power_kw is not null
     and (d.status = 'planned' or d.installation_date is null
          or d.installation_date <= (p_at at time zone coalesce(pa.time_zone, 'UTC'))::date)
     and (d.removal_date is null or d.removal_date > (p_at at time zone coalesce(pa.time_zone, 'UTC'))::date)
     and device_type_is_a(d.device_type, 'generator');
$$;

comment on function installed_power(uuid, timestamptz) is
  'The installed power of a participant or of a project at a moment, in kW: the sum of the rated powers of the electricity-producing devices (type generator and its refinements) behind the participant, or behind the participants of the project, that are there at that moment: from the day of their installation to that of their removal, at their place; one without a date is. A planned device counts, whatever its date: a project under study describes what will be installed. Null when no such device carries a power.';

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
    select day_start('device', d.id, b.day)
      from devices d join participants pa on pa.id = d.participant_id
     cross join lateral (values (case when d.status <> 'planned' then d.installation_date end), (d.removal_date)) b(day)
     where 'installed_power' in (select code from types) and b.day is not null and d.rated_power_kw is not null
       and (pa.id in (p_object_id, participant_of(p_kind, p_object_id))
            or pa.project_id = coalesce((select x.project_id from participants x where x.id = participant_of(p_kind, p_object_id)), p_object_id))
  )
  select at from moments where at > p_from and at < p_to order by at;
$$;

comment on function parameter_changes(text, uuid, text[], timestamptz, timestamptz) is
  'The moments within a period, its bounds excluded, at which a value parameter_of() may read for an object starts or ends: the attributes of the object, its parents and its organisation, and what its country decides, by the days of the place. What a condition of the pack reads and the days devices are installed and removed count too: between two of them a parameter holds one value.';
