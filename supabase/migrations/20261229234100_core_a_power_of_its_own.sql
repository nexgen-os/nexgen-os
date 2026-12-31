-- Nexgen OS — core: the power of a project is not that of each participant.
--
-- parameter_of() climbs to the parents of an object when it says nothing
-- itself. The installed power of a project is computed from its devices, and
-- came down with the values a project declares: panels whose power nobody
-- described, in a project of 500 kW, were given 500 kW, and their specific
-- yield with it. A total computed for a parent is no longer read for what
-- stands below it; a value declared on a parent still is.

set search_path = nexgen, extensions;

create or replace function parameter_of(
  p_kind          text,
  p_object_id     uuid,
  p_attribute_type text,
  p_at            timestamptz default now()
)
returns jsonb
language plpgsql
stable
set search_path = nexgen, extensions, pg_temp
as $$
declare
  a          attributes%rowtype;
  d          defaults%rowtype;
  v_org      uuid;
  anc        record;
  v_place    participants%rowtype;
  v_start    text;
  v_region   text;
  v_climbed  text[] := '{}';
  v_day      date;
  reached    text := 'object';
  v_facts    jsonb;
  v_level    text;
  v_country  text;
begin
  if not exists (select 1 from attribute_types where code = p_attribute_type) then
    raise exception 'attribute_type_unknown: %', p_attribute_type using errcode = 'foreign_key_violation';
  end if;
  v_org := object_organisation(p_kind, p_object_id);

  -- 1. The object itself.
  a := attribute_at(p_object_id, p_attribute_type, p_at);
  if a.id is not null then
    return jsonb_build_object('value', a.value, 'level', 'object', 'object_id', p_object_id,
                              'source_code', a.source_code, 'reference', a.source, 'quality', a.quality, 'valid_from', a.valid_from);
  end if;

  -- 2. Its parents, nearest first.
  for anc in select * from parents_of(p_kind, p_object_id) loop
    reached := anc.kind;
    a := attribute_at(anc.object_id, p_attribute_type, p_at);
    -- A total computed from the devices of a parent (attribute_at() answers it
    -- with the object's own id) is the parent's, not a value for each below it.
    if a.id is not null and a.id <> anc.object_id then
      return jsonb_build_object('value', a.value, 'level', anc.kind, 'object_id', anc.object_id,
                                'source_code', a.source_code, 'reference', a.source, 'quality', a.quality, 'valid_from', a.valid_from);
    end if;
  end loop;

  -- 3. Its organisation: an object like any other, whose defaults are its attributes.
  reached := 'organisation';
  if p_kind <> 'organisation' then
    a := attribute_at(v_org, p_attribute_type, p_at);
    if a.id is not null then
      return jsonb_build_object('value', a.value, 'level', 'organisation', 'object_id', v_org,
                                'source_code', a.source_code, 'reference', a.source, 'quality', a.quality, 'valid_from', a.valid_from);
    end if;
  end if;

  -- 4. The municipality, the region, then the country of its participant's
  -- place: the pack's on the day it is there, for the condition the object meets. A project has
  -- no place of its own: its country, the one whose rules apply to it.
  v_day := day_at(p_kind, p_object_id, p_at);
  select * into v_place from participants where id = participant_of(p_kind, p_object_id) and country is not null;
  v_country := coalesce(v_place.country, case when p_kind = 'project' then (select pr.country from projects pr where pr.id = p_object_id) end);
  if v_country is not null then
    v_facts := condition_facts(p_kind, p_object_id, p_at);
  end if;
  if v_place.id is not null then
    v_start := coalesce(municipality_of(v_place.id), v_place.region);

    -- The municipality, the region, then the regions it is part of, up to
    -- the top of the levels its pack lists: a value decided above holds below it.
    v_region := v_start;
    while v_region is not null and not v_region = any (v_climbed) loop
      select case r.kind when 'municipality' then 'municipality' else 'region' end into v_level from regions r where r.code = v_region;
      reached := coalesce(v_level, 'region');
      v_climbed := v_climbed || v_region;
      d := pack_value(p_attribute_type, v_place.country, v_region, v_day, v_facts);
      if d.id is not null then
        if d.value is null then
          raise exception 'parameter_not_decided: % in %: %', p_attribute_type, v_region, coalesce(d.reference, 'no single value')
            using errcode = 'no_data_found';
        end if;
        return jsonb_build_object('value', d.value, 'level', reached, 'region', v_region, 'conditions', d.condition,
                                  'source_code', d.source_code, 'reference', d.reference, 'quality', d.quality, 'valid_from', d.valid_from);
      end if;
      select r.parent_code into v_region from regions r where r.code = v_region;
    end loop;
  end if;
  if v_country is not null then
    reached := 'country';
    d := pack_value(p_attribute_type, v_country, null, v_day, v_facts);
    if d.id is not null then
      if d.value is null then
        raise exception 'parameter_not_decided: % in %: %', p_attribute_type, v_country, coalesce(d.reference, 'no single value')
          using errcode = 'no_data_found';
      end if;
      return jsonb_build_object('value', d.value, 'level', 'country', 'country', v_country, 'conditions', d.condition,
                                'source_code', d.source_code, 'reference', d.reference, 'quality', d.quality, 'valid_from', d.valid_from);
    end if;
  end if;

  -- 5. A technology figure a module publishes for every country, with its
  -- cited source: below every place, so that any level above wins.
  if v_facts is null then
    v_facts := condition_facts(p_kind, p_object_id, p_at);
  end if;
  d := pack_value(p_attribute_type, null, null, v_day, v_facts);
  if d.id is not null and d.value is not null then
    return jsonb_build_object('value', d.value, 'level', 'generic', 'conditions', d.condition, 'published_by', d.published_by,
                              'source_code', d.source_code, 'reference', d.reference, 'quality', d.quality, 'valid_from', d.valid_from);
  end if;

  raise exception 'parameter_missing: % for %, reached %', p_attribute_type, p_object_id,
    case reached when 'country' then 'country ' || v_country when 'region' then 'region ' || v_place.region
                 when 'municipality' then 'municipality ' || v_start else reached end
    using errcode = 'no_data_found';
end;
$$;

comment on function parameter_of(text, uuid, text, timestamptz) is
  'The value of a parameter for an object (its kind and id) at a moment: its own attribute, its parents'' nearest first along the foreign keys (parents_of), a value they declare and never a total computed from their devices, its organisation''s, then the pack''s for the municipality of its participant''s place (municipality_of), its region, its parent regions nearest first, and the country (a project''s own country when it has no participant''s place), then the generic level a module publishes for a technology figure (a null country, decision 0053) — at each level of the pack the most specific row whose condition the object meets (the kind of its project, the segment of its participant, its device''s type, the density class of its municipality, an attribute: condition_facts, condition_matches, pack_value). {value, level, region or country, conditions, source_code, reference, quality (value_quality), valid_from}. No value chosen by the core for every country: parameter_missing names the attribute type and the level reached; parameter_not_decided gives the reference of a place that decides no single value; parameter_ambiguous names two rows as specific as each other.';
