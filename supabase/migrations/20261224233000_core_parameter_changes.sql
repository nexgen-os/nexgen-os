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
-- the object.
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
  with days as (
    select distinct b.day
      from defaults d cross join lateral (values (d.valid_from), (d.valid_to)) b(day)
     where d.attribute_type = any (p_attribute_types) and b.day is not null
       and (d.country is null
            or d.country = coalesce(country_of(p_kind, p_object_id),
                                    case when p_kind = 'project' then (select pr.country from projects pr where pr.id = p_object_id) end))
  ), moments as (
    select b.at
      from attributes a cross join lateral (values (a.valid_from), (a.valid_to)) b(at)
     where a.attribute_type = any (p_attribute_types)
       and a.object_id in (select p_object_id
                           union select r.object_id from parents_of(p_kind, p_object_id) r
                           union select object_organisation(p_kind, p_object_id))
    union
    select day_start(p_kind, p_object_id, day) from days
  )
  select at from moments where at > p_from and at < p_to order by at;
$$;

comment on function parameter_changes(text, uuid, text[], timestamptz, timestamptz) is
  'The moments within a period, its bounds excluded, at which a value parameter_of() may read for an object starts or ends: the attributes of the object, its parents and its organisation, and what its country decides, by the days of the place. Between two of them a parameter holds one value; the installed power summed from devices is not among them.';

grant execute on function parameter_changes(text, uuid, text[], timestamptz, timestamptz) to authenticated, service_role;
