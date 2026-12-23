-- Nexgen OS — core: what a country decides holds by the days of the place.
--
-- A value of a pack holds from a day to a day (`defaults.valid_from`,
-- `valid_to`): a price, an excise, a rate of tax changes at midnight where
-- it applies. parameter_of() read that day from the moment it is asked in
-- the time zone of the session, UTC on most installations: an indicator of
-- the year 2025, asked from 1 January 00:00 in Brussels, is asked at
-- 23:00 UTC the day before, and was given the prices of 2024 for the
-- whole year.
--
-- time_zone_of() says the time zone of an object, the one kpis cuts its
-- days in, now written once in the core; day_at() the day it is there at a
-- moment, day_start() the moment a day starts there, in UTC where no time
-- zone is known. parameter_of() and condition_facts() read the day of the
-- place; installed_power() too, for a device removed on a day.
-- Nothing stored changes.

set search_path = nexgen, extensions;

create or replace function time_zone_of(p_kind text, p_id uuid)
returns text
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  select case
    when p_kind = 'project' then
      (select case when count(distinct p.time_zone) = 1 then min(p.time_zone) end
         from participants p where p.project_id = p_id and p.time_zone is not null)
    else (select p.time_zone from participants p where p.id = participant_of(p_kind, p_id))
  end;
$$;

comment on function time_zone_of(text, uuid) is
  'The time zone of the participant of an object, or the one the participants of a project share; null when there is none or they differ.';

create or replace function day_at(p_kind text, p_id uuid, p_at timestamptz)
returns date
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  select (p_at at time zone coalesce(time_zone_of(p_kind, p_id), 'UTC'))::date;
$$;

comment on function day_at(text, uuid, timestamptz) is
  'The day it is at a moment where an object is (time_zone_of()), in UTC when no time zone is known: the day the values of a pack are read on.';

create or replace function day_start(p_kind text, p_id uuid, p_day date)
returns timestamptz
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  select p_day::timestamp at time zone coalesce(time_zone_of(p_kind, p_id), 'UTC');
$$;

comment on function day_start(text, uuid, date) is
  'The moment a day starts where an object is (time_zone_of()), in UTC when no time zone is known; day_at() of that moment is the day.';

create or replace function condition_facts(p_kind text, p_id uuid, p_at timestamptz default now())
returns jsonb
language plpgsql
stable
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_place    participants%rowtype;
  v_project  uuid;
  v_kind     text;
  v_device   text;
  v_density  text;
  v_region   text;
  v_climbed  text[] := '{}';
begin
  select * into v_place from participants where id = participant_of(p_kind, p_id);
  v_project := case when p_kind = 'project' then p_id else v_place.project_id end;
  select pr.kind into v_kind from projects pr where pr.id = v_project;
  v_device := case p_kind
                when 'device' then (select dv.device_type from devices dv where dv.id = p_id)
                when 'series' then (select dv.device_type from series se join devices dv on dv.id = se.device_id where se.id = p_id)
              end;
  if v_place.country is not null then
    v_region := coalesce(municipality_of(v_place.id), v_place.region);
    while v_region is not null and v_density is null and not v_region = any (v_climbed) loop
      v_climbed := v_climbed || v_region;
      v_density := (pack_value('density_class', v_place.country, v_region, (p_at at time zone coalesce(v_place.time_zone, 'UTC'))::date)).value #>> '{}';
      select r.parent_code into v_region from regions r where r.code = v_region;
    end loop;
  end if;
  return jsonb_strip_nulls(jsonb_build_object('object_kind', p_kind, 'object_id', p_id, 'at', p_at,
    'project_kind', v_kind, 'segment', v_place.segment, 'device_type', v_device, 'density_class', v_density));
end;
$$;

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
    if a.id is not null then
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
     and (d.removal_date is null or d.removal_date > (p_at at time zone coalesce(pa.time_zone, 'UTC'))::date)
     and device_type_is_a(d.device_type, 'generator');
$$;

grant execute on function time_zone_of(text, uuid), day_at(text, uuid, timestamptz), day_start(text, uuid, date) to authenticated, service_role;
