-- Nexgen OS — module `kpis`: a price that changes within a period holds from
-- the day it changes.
--
-- measure() read each parameter once per bucket, at its start; without a
-- granularity the period is one bucket, so the cost of a year whose price
-- changes on 1 July was the whole year at the price of 1 January. That is how
-- portfolio(), the MCP tool `kpis_compute` and the command line ask, while the
-- same year asked month by month weighed each month at its own price.
--
-- An additive figure now cuts a bucket where a parameter it reads changes,
-- weighs each part at its own values and adds them up; the bucket lists its
-- `parts`. A figure over which no parameter changes is what it was, and a
-- rate stays the formula over the amounts of the period. A period that
-- reaches past the last day a pack decides a value is refused by
-- parameter_of(), as month by month.
--
-- A figure names the version of the module that computed it: compute() wrote
-- `kpis-0.3.0` whatever the version installed. Nothing stored changes; a
-- figure over a period in which a price changes is worth computing again.

set search_path = nexgen, extensions;

-- The levels are those parameter_of() climbs. A moment at which another
-- region's or another segment's value changes is among them: the value read
-- on both sides says whether anything changed for the object.
create function kpis.parameter_changes(p_object_kind text, p_object_id uuid, p_variables jsonb, p_from timestamptz, p_to timestamptz)
returns timestamptz[]
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  with types as (
    select v.value->>'parameter' code from jsonb_each(p_variables) v where v.value ? 'parameter'
    union
    select s.value from jsonb_each(p_variables) v cross join lateral jsonb_each_text(v.value->'by_segment') s where v.value ? 'by_segment'
  ), holders as (
    select p_object_id id
    union select object_id from parents_of(p_object_kind, p_object_id)
    union select object_organisation(p_object_kind, p_object_id)
  ), place as (
    select coalesce(country_of(p_object_kind, p_object_id),
                    case when p_object_kind = 'project' then (select pr.country from projects pr where pr.id = p_object_id) end) country
  ), days as (
    select distinct b.day
      from defaults d cross join place cross join lateral (values (d.valid_from), (d.valid_to)) b(day)
     where d.attribute_type in (select code from types) and (d.country is null or d.country = place.country) and b.day is not null
  ), moments as (
    select b.at
      from attributes a cross join lateral (values (a.valid_from), (a.valid_to)) b(at)
     where a.attribute_type in (select code from types) and a.object_id in (select id from holders)
    union
    select day_start(p_object_kind, p_object_id, day) from days
  )
  select coalesce(array_agg(at order by at), '{}') from moments where at > p_from and at < p_to;
$$;

comment on function kpis.parameter_changes(text, uuid, jsonb, timestamptz, timestamptz) is
  'The moments within a period at which a value the parameters of an indicator''s variables may read starts or ends for an object: the attributes of the object, its parents and its organisation, and what its country decides, by the days of the place. measure() cuts an additive figure there.';

grant execute on function kpis.parameter_changes(text, uuid, jsonb, timestamptz, timestamptz) to authenticated, service_role;

create or replace function kpis.measure(
  p_object_kind  text,
  p_object_id    uuid,
  p_indicator    text,
  p_from         timestamptz,
  p_to           timestamptz,
  p_granularity  interval default null
)
returns jsonb
language plpgsql
stable
set search_path = nexgen, extensions, pg_temp
as $$
declare
  ind       kpis.indicators%rowtype;
  q         quantities%rowtype;
  org       uuid;
  tz        text;
  origin    timestamptz;
  starts    timestamptz[];
  b         timestamptz;
  vname     text;
  spec      jsonb;
  ids       uuid[];
  pids      uuid[];
  skind     text;
  pkind     text;
  read_step interval;
  shift     interval;
  combine   text;
  agg       text;
  vals      jsonb := '{}';
  series    jsonb := '{}';
  params    jsonb := '{}';
  sources   jsonb := '{}';
  prices    jsonb := '{}';
  derived   jsonb := '{}';
  fallbacks jsonb := '{}';
  queue     text[];
  done      text[] := '{}';
  prog      text[];
  answer    jsonb;
  pcode     text;
  answers   jsonb;
  totals    jsonb := '{}';
  buckets   jsonb := '[]';
  bvars     jsonb;
  dvars     jsonb;
  total     double precision;
  additive  boolean;
  progress  boolean;
  cuts      timestamptz[] := '{}';
  points    timestamptz[];
  parts     timestamptz[] := '{}';
  keys      text[];
  pvars     jsonb;
  part_at   timestamptz;
  apart     jsonb;
begin
  select * into ind from kpis.indicators where code = p_indicator;
  if not found then
    raise exception 'indicator_unknown: %', p_indicator using errcode = 'foreign_key_violation';
  end if;
  if not p_object_kind = any (ind.applies_to) then
    raise exception 'indicator_not_applicable: % applies to %, not to a %', p_indicator, array_to_string(ind.applies_to, ', '), p_object_kind
      using errcode = 'invalid_parameter_value';
  end if;
  if p_from is null or p_to is null or p_to <= p_from then
    raise exception 'period_invalid: a period ends after it starts' using errcode = 'invalid_parameter_value';
  end if;
  org := object_organisation(p_object_kind, p_object_id);
  if not (caller_bypasses_rls() or has_capability(p_object_kind, p_object_id, 'data.read')) then
    raise exception 'object_not_found: % %', p_object_kind, p_object_id using errcode = 'no_data_found';
  end if;
  tz := kpis.time_zone_of(p_object_kind, p_object_id);
  if p_granularity is not null then
    if series_step_shape(p_granularity) <> 'time' and tz is null then
      raise exception 'time_zone_required: a granularity of a day or more needs the time zone of the object''s participants' using errcode = 'invalid_parameter_value';
    end if;
    origin := series_origin(p_from, tz);
    starts := array(select series_bucket_starts(p_from, p_to, p_granularity, tz));
  else
    starts := array[p_from];
  end if;
  select aggregation into agg from quantities where code = ind.quantity_code;
  additive := agg = 'sum';

  -- The buckets of an additive figure in which a parameter may change: each
  -- is cut in parts at those moments, a part named after its start.
  if additive then
    cuts := array(select c from unnest(kpis.parameter_changes(p_object_kind, p_object_id, ind.variables, p_from, p_to)) c
                   where not c = any (starts));
  end if;
  points := array(select x from unnest(starts || cuts) x order by x);
  if cardinality(cuts) > 0 then
    parts := array(select x from unnest(points) x
                    where starts[greatest(width_bucket(x, starts), 1)] in (select starts[greatest(width_bucket(c, starts), 1)] from unnest(cuts) c)
                    order by x);
  end if;
  keys := starts::text[] || array(select 'part ' || x from unnest(parts) x);

  -- The variables the formula reads, and those the formula of a variable
  -- without a series reads in its place: a variable nothing needs is not read.
  queue := kpis.program_variables(ind.program);
  while cardinality(queue) > 0 loop
    vname := queue[1];
    queue := queue[2:];
    continue when vname = any (done);
    done := done || vname;
    spec := ind.variables->vname;
    if spec ? 'quantity' then
      select * into q from quantities where code = spec->>'quantity';
      if not found then
        raise exception 'quantity_unknown: % (variable % of %)', spec->>'quantity', vname, p_indicator using errcode = 'foreign_key_violation';
      end if;
      -- The series are those holding values in the period read, shifted as the variable reads it.
      shift := coalesce((spec->>'shift')::interval, interval '0');
      select v.ids, v.kind into ids, skind
        from kpis.variable_series(p_object_kind, p_object_id, q.code, spec->>'kind',
                                  ((p_from at time zone coalesce(tz, 'UTC')) + shift) at time zone coalesce(tz, 'UTC'),
                                  ((p_to at time zone coalesce(tz, 'UTC')) + shift) at time zone coalesce(tz, 'UTC')) v;
      if cardinality(ids) = 0 then
        if spec ? 'otherwise' then
          prog := kpis.compile(spec->>'otherwise', ind.variables);
          derived := derived || jsonb_build_object(vname, to_jsonb(prog));
          sources := sources || jsonb_build_object(vname, 'computed');
          queue := queue || kpis.program_variables(prog);
          continue;
        end if;
        raise exception 'series_not_found: no % series of % on % % (variable % of %)',
          coalesce(spec->>'kind', 'measured or simulated'), q.code, p_object_kind, p_object_id, vname, p_indicator using errcode = 'no_data_found';
      end if;
      series := series || jsonb_build_object(vname, to_jsonb(ids));
      sources := sources || jsonb_build_object(vname, skind);
      read_step := coalesce((spec->>'step')::interval,
                            case when cardinality(cuts) > 0 and not spec ? 'times' then least(p_granularity, interval '1 hour') end,
                            p_granularity, interval '1 hour');
      combine := coalesce(spec->>'combine', case when q.aggregation = 'sum' or spec ? 'times' then 'sum' else 'mean' end);
      pids := '{}';
      if spec ? 'times' then
        select v.ids, v.kind into pids, pkind
          from kpis.price_series_of(p_object_kind, p_object_id, spec->'times'->>'quantity', spec->'times'->>'kind',
                                    coalesce((spec->'times'->>'zone')::boolean, false)) v;
        if cardinality(pids) = 0 and spec ? 'without_times' then
          -- No series to weight by: the variable from its formula, and the figure says so.
          series := series - vname;
          prog := kpis.compile(spec->>'without_times', ind.variables);
          derived := derived || jsonb_build_object(vname, to_jsonb(prog));
          sources := sources || jsonb_build_object(vname, 'computed');
          fallbacks := fallbacks || jsonb_build_object(vname, jsonb_build_object('without', spec->'times'->>'quantity', 'formula', spec->>'without_times'));
          queue := queue || kpis.program_variables(prog);
          continue;
        end if;
        if cardinality(pids) = 0 then
          raise exception 'prices_required: no % series of % %, its parents or its organisation (variable % of %)',
            spec->'times'->>'quantity', p_object_kind, p_object_id, vname, p_indicator using errcode = 'no_data_found';
        end if;
        prices := prices || jsonb_build_object(vname, jsonb_build_object('quantity', spec->'times'->>'quantity', 'kind', pkind, 'series', to_jsonb(pids)));
      end if;
      -- The amount of each read bucket over the series — weighted by the
      -- price of the bucket when the variable says so, a bucket without a
      -- price leaving its bucket without a value — combined into the
      -- buckets of the granularity.
      with e as (
        select * from kpis.read_amounts(ids, q.aggregation, p_from, p_to, read_step, tz, shift)
      ), pr as (
        select * from kpis.read_amounts(pids, 'mean', p_from, p_to, read_step, tz, shift)
      ), per_read as (
        select e.at, case when spec ? 'times' then e.v * pr.v else e.v end v
          from e left join pr on pr.at = e.at
      ), per_bucket as (
        select case when p_granularity is null then p_from else series_bucket(pr.at, p_granularity, origin, tz) end bucket,
               case when bool_or(pr.v is null) then null
                    else case combine when 'sum' then sum(pr.v) when 'mean' then avg(pr.v) when 'max' then max(pr.v) else min(pr.v) end end v
          from per_read pr group by 1
      ), per_part as (
        -- An amount a bucket has and one of its parts has not is zero there.
        select x.at, case when bool_or(pr.at is not null and pr.v is null) then null else coalesce(sum(pr.v), 0) end v
          from unnest(parts) x(at)
          left join per_read pr on points[greatest(width_bucket(pr.at, points), 1)] = x.at
         where exists (select 1 from per_bucket pb where pb.bucket = starts[greatest(width_bucket(x.at, starts), 1)])
         group by 1
      )
      select coalesce(jsonb_object_agg(k.key, k.v), '{}') into bvars
        from (select pb.bucket::text key, pb.v from per_bucket pb union all select 'part ' || pp.at, pp.v from per_part pp) k;
      vals := vals || jsonb_build_object(vname, bvars);
      -- The period: the values of the buckets combined the same way.
      totals := totals || jsonb_build_object(vname, (
        select case when bool_or(e.value = 'null') then null
                    else case combine when 'sum' then sum(e.value::text::float8) when 'mean' then avg(e.value::text::float8)
                                      when 'max' then max(e.value::text::float8) else min(e.value::text::float8) end end
          from jsonb_each(bvars) e
         where e.key = any (starts::text[])));
    else
      bvars := '{}';
      answers := '[]';
      -- A parameter chosen by the segment of the object's participants.
      pcode := spec->>'parameter';
      if spec ? 'by_segment' then
        pcode := kpis.parameter_by_segment(p_object_kind, p_object_id, spec);
        if pcode is null then
          pcode := spec->>'parameter';
          fallbacks := fallbacks || jsonb_build_object(vname, jsonb_build_object('segments', 'mixed', 'parameter', pcode));
        end if;
      end if;
      foreach b in array points loop
        answer := parameter_of(p_object_kind, p_object_id, pcode, greatest(b, p_from));
        if b = any (starts) then
          bvars := bvars || jsonb_build_object(b::text, answer->'value');
        end if;
        if b = any (parts) then
          bvars := bvars || jsonb_build_object('part ' || b, answer->'value');
        end if;
        if not answers @> jsonb_build_array(answer) then
          answers := answers || jsonb_build_array(answer);
        end if;
      end loop;
      vals := vals || jsonb_build_object(vname, bvars);
      params := params || jsonb_build_object(vname, answers);
      totals := totals || jsonb_build_object(vname, bvars->(p_from::text));
      if totals->vname is null or jsonb_typeof(totals->vname) = 'null' then
        totals := totals || jsonb_build_object(vname, bvars->(starts[1]::text));
      end if;
    end if;
  end loop;

  -- A variable without a series, from the formula it names, bucket by
  -- bucket and over the period, once the variables it reads are had.
  loop
    progress := false;
    for vname, spec in select * from jsonb_each(derived) loop
      continue when vals ? vname;
      prog := array(select jsonb_array_elements_text(spec));
      continue when exists (select 1 from unnest(kpis.program_variables(prog)) n where not vals ? n);
      dvars := '{}';
      foreach pcode in array keys loop
        bvars := (select coalesce(jsonb_object_agg(v.key, v.value->pcode), '{}') from jsonb_each(vals) v);
        dvars := dvars || jsonb_build_object(pcode, kpis.evaluate(prog, bvars));
      end loop;
      vals := vals || jsonb_build_object(vname, dvars);
      totals := totals || jsonb_build_object(vname, kpis.evaluate(prog, totals));
      progress := true;
    end loop;
    exit when not progress;
  end loop;

  -- Each bucket, then the period: the sum of the buckets for an additive
  -- figure, the formula over the period's amounts for a rate. A bucket in
  -- which a parameter changes is the sum of its parts, each at its own
  -- values, and lists them — unless the formula has a term no amount
  -- carries, which would count once per part.
  foreach b in array starts loop
    bvars := (select coalesce(jsonb_object_agg(v.key, v.value->(b::text)), '{}') from jsonb_each(vals) v);
    total := kpis.evaluate(ind.program, bvars);
    apart := '[]';
    if total is not null and b = any (parts) and kpis.evaluate(ind.program, (
         select jsonb_object_agg(v.key, case when params ? v.key then v.value else to_jsonb(0) end) from jsonb_each(bvars) v)) = 0 then
      for part_at in select x from unnest(parts) x where starts[greatest(width_bucket(x, starts), 1)] = b order by x loop
        pvars := (select coalesce(jsonb_object_agg(v.key, v.value->('part ' || part_at)), '{}') from jsonb_each(vals) v);
        apart := apart || jsonb_build_array(jsonb_build_object('at', part_at, 'value', kpis.evaluate(ind.program, pvars), 'variables', pvars));
      end loop;
    end if;
    if (select count(distinct (select jsonb_object_agg(k, e->'variables'->k) from jsonb_object_keys(params) k)) from jsonb_array_elements(apart) e) > 1 then
      select case when bool_or(e->>'value' is null) then null else sum((e->>'value')::float8) end into total from jsonb_array_elements(apart) e;
      buckets := buckets || jsonb_build_array(jsonb_build_object('at', b, 'value', total, 'variables', bvars, 'parts', apart));
    else
      buckets := buckets || jsonb_build_array(jsonb_build_object('at', b, 'value', total, 'variables', bvars));
    end if;
  end loop;
  if additive then
    select sum((e->>'value')::float8) into total from jsonb_array_elements(buckets) e;
  else
    total := kpis.evaluate(ind.program, totals);
  end if;

  return jsonb_build_object(
    'indicator', p_indicator,
    'object_kind', p_object_kind,
    'object_id', p_object_id,
    'from', p_from,
    'to', p_to,
    'granularity', p_granularity,
    'time_zone', tz,
    'quantity_code', ind.quantity_code,
    'buckets', buckets,
    'total', jsonb_build_object('value', total, 'variables', totals),
    'series', series,
    'read', sources,
    'prices', prices,
    'fallbacks', fallbacks,
    'parameters', params);
end;
$$;

comment on function kpis.measure(text, uuid, text, timestamptz, timestamptz, interval) is
  'An indicator for an object over a period, by buckets of a granularity (null: the period), computed and written nowhere: the value and variables of each bucket and of the period, the series, prices and parameters read, and how each quantity variable was had (measured, simulated, or computed from its otherwise formula when the object has no series of it; fallbacks: a variable weighted by a series computed from its without_times formula when there is none, the hourly emission factor of its zone giving way to the monthly default, a parameter chosen by segment read as the variable names it when the participants of a project differ in segment). A bucket of an additive figure in which a parameter changes is the sum of its parts, each at its own values, listed in parts. A parameter variable naming by_segment reads the attribute type parameter_by_segment() chooses. Refuses indicator_unknown, indicator_not_applicable, period_invalid, object_not_found, time_zone_required, quantity_unknown, series_not_found, prices_required, and what parameter_of() and resample() refuse.';

create or replace function kpis.compute(
  p_object_kind  text,
  p_object_id    uuid,
  p_indicator    text,
  p_from         timestamptz,
  p_to           timestamptz,
  p_granularity  interval default null
)
returns uuid
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  m     jsonb := kpis.measure(p_object_kind, p_object_id, p_indicator, p_from, p_to, p_granularity);
  ind   kpis.indicators%rowtype;
  fid   uuid;
  sid   uuid;
  ats   timestamptz[];
  vs    float8[];
  qs    smallint[];
begin
  select * into ind from kpis.indicators where code = p_indicator;
  insert into kpis.figures (object_kind, object_id, indicator_code, period_from, period_to, granularity, provenance, inputs, results)
  values (p_object_kind, p_object_id, p_indicator, p_from, p_to, p_granularity, 'kpis-' || (select version from nexgen.modules where code = 'kpis'),
          jsonb_build_object(
            'indicator', jsonb_build_object('code', ind.code, 'quantity_code', ind.quantity_code, 'formula', ind.formula,
                                            'variables', ind.variables, 'published_by', ind.published_by),
            'time_zone', m->'time_zone', 'series', m->'series', 'read', m->'read', 'prices', m->'prices',
            'fallbacks', m->'fallbacks', 'parameters', m->'parameters'),
          jsonb_build_object('buckets', m->'buckets', 'total', m->'total'))
  on conflict (object_kind, object_id, indicator_code, period_from, period_to, granularity)
  do update set provenance = excluded.provenance, inputs = excluded.inputs, results = excluded.results
  returning id into fid;

  select array_agg((e->>'at')::timestamptz order by (e->>'at')::timestamptz),
         array_agg((e->>'value')::float8 order by (e->>'at')::timestamptz),
         array_agg(case when e->>'value' is null then 3 else 0 end::smallint order by (e->>'at')::timestamptz)
    into ats, vs, qs
    from jsonb_array_elements(m->'buckets') e;
  select s.series_id into sid
    from store(null, ats, vs, qs, null, null, jsonb_build_object(
      'object_kind', p_object_kind, 'object_id', p_object_id, 'quantity_code', ind.quantity_code, 'kind', 'simulated',
      'value_kind', 'interval', 'step', p_granularity, 'name', p_indicator, 'source', 'kpis.figures:' || fid)) s;
  update kpis.figures set series_id = sid where id = fid;
  return fid;
end;
$$;

update nexgen.modules set version = '0.8.0' where code = 'kpis';
