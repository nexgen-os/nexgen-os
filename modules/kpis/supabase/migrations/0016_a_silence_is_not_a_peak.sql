-- Module `kpis` — the silence of a register is not a peak.
--
-- A cumulative register gives the energy between two readings, dated at the
-- first: one silent from 02:00 to 10:00 put eight hours of energy in the
-- hour of 02:00, and `peak_offtake_power` gave it as the heaviest of the
-- month.
--
-- A variable that reads the heaviest or the lightest bucket leaves out, of
-- each register, those that hold a silence (`silent_buckets()`, core), as the
-- hours a series says nothing of already are. An energy added up reads them
-- as before: a register forgets nothing. `kpis.read_amounts()` takes it as a
-- last argument; `kpis.measure()` keeps its signature.

set search_path = nexgen, extensions;

drop function kpis.read_amounts(uuid[], text, timestamptz, timestamptz, interval, text, interval);

create function kpis.read_amounts(
  p_ids         uuid[],
  p_aggregation text,
  p_from        timestamptz,
  p_to          timestamptz,
  p_step        interval,
  p_tz          text,
  p_shift       interval,
  p_no_silence  boolean default false
)
returns table (at timestamptz, v double precision)
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  with period as (
    select ((p_from at time zone coalesce(p_tz, 'UTC')) + p_shift) at time zone coalesce(p_tz, 'UTC') as starts,
           ((p_to at time zone coalesce(p_tz, 'UTC')) + p_shift) at time zone coalesce(p_tz, 'UTC') as ends
  ), silent as materialized (
    select sid, b as bucket
      from period cross join unnest(p_ids) sid cross join lateral silent_buckets(sid, starts, ends, p_step, p_tz) b
     where p_no_silence
  ), x as (
    select o.series_id as sid, o.bucket, o.value
      from period cross join lateral resample_once(p_ids, starts, ends, p_step, p_tz) o
     where p_aggregation <> 'latest'
       and not exists (select 1 from silent s where s.sid = o.series_id and s.bucket = o.bucket)
    union all
    select sid, o.bucket, o.value
      from period cross join unnest(p_ids) sid cross join lateral resample(sid, starts, ends, p_step, p_tz) o
     where p_aggregation = 'latest'
  ), r as (
    select ((x.bucket at time zone coalesce(p_tz, 'UTC')) - p_shift) at time zone coalesce(p_tz, 'UTC') at, x.value, x.sid
      from x where x.value is not null and x.value <> 'NaN'::float8
  )
  select r.at, case p_aggregation
                 when 'sum' then sum(r.value)
                 when 'latest' then (array_agg(r.value order by se.created_at desc, se.id))[1]
                 else avg(r.value) end
    from r join series se on se.id = r.sid group by r.at;
$$;

comment on function kpis.read_amounts(uuid[], text, timestamptz, timestamptz, interval, text, interval, boolean) is
  'The amount of a set of series in each read bucket of a period, summed, averaged for a mean quantity, each estimate over the time no later one of the same object covers (resample_once()), or of the latest described series holding a value there (latest: a price an energy is weighted by), read shifted and dated back; with p_no_silence, without the buckets a cumulative register falls silent in, whose energy is that of the whole silence (silent_buckets()); buckets without a value are absent.';

grant execute on function kpis.read_amounts(uuid[], text, timestamptz, timestamptz, interval, text, interval, boolean) to authenticated, service_role;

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
  own_step  interval;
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
  changes   timestamptz[];
  cuts      timestamptz[] := '{}';
  points    timestamptz[];
  pkeys     timestamptz[];
  parts     timestamptz[] := '{}';
  keys      text[];
  idx       integer;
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

  -- The moments a parameter may change at: it is read once between two of
  -- them. The buckets of an additive figure they fall in are cut in parts
  -- there, a part named after its start.
  changes := array(select parameter_changes(p_object_kind, p_object_id, array(
               select v.value->>'parameter' from jsonb_each(ind.variables) v where v.value ? 'parameter'
               union select s.value from jsonb_each(ind.variables) v cross join lateral jsonb_each_text(v.value->'by_segment') s),
             p_from, p_to));
  if additive then
    cuts := array(select unnest(changes) except select unnest(starts));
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
                                    coalesce((spec->'times'->>'zone')::boolean, false),
                                    ((p_from at time zone coalesce(tz, 'UTC')) + shift) at time zone coalesce(tz, 'UTC'),
                                    ((p_to at time zone coalesce(tz, 'UTC')) + shift) at time zone coalesce(tz, 'UTC')) v;
      end if;
      -- A series kept by day says nothing of the hours it is read by: its
      -- day would stand whole in the first of them. An energy added up over
      -- the bucket is the same whichever hour it is in, unless a price of a
      -- shorter step weights it.
      own_step := (select max(se.step) from series se where spec ? 'step' and se.id = any (ids) and se.step > read_step);
      if (case when spec ? 'times' then not exists (select 1 from series se where se.id = any (pids) and se.step < own_step)
              else (q.aggregation = 'sum' and combine = 'sum') or (q.aggregation <> 'sum' and combine = 'mean') end) then
        own_step := null;
      end if;
      if own_step is not null and not spec ? 'without_times' then
        raise exception 'series_step_too_long: % is read by % and a series of % % is kept by %, which says nothing of what is within (variable % of %)',
          q.code, read_step, p_object_kind, p_object_id, own_step, vname, p_indicator using errcode = 'invalid_parameter_value';
      end if;
      if spec ? 'times' then
        if (cardinality(pids) = 0 or own_step is not null) and spec ? 'without_times' then
          -- No series to weight by, or none it can be weighted by: the variable from its formula, and the figure says so.
          series := series - vname;
          prog := kpis.compile(spec->>'without_times', ind.variables);
          derived := derived || jsonb_build_object(vname, to_jsonb(prog));
          sources := sources || jsonb_build_object(vname, 'computed');
          fallbacks := fallbacks || jsonb_build_object(vname, jsonb_strip_nulls(jsonb_build_object('without', spec->'times'->>'quantity', 'formula', spec->>'without_times', 'kept_by', own_step::text)));
          queue := queue || kpis.program_variables(prog);
          continue;
        end if;
        if cardinality(pids) = 0 then
          raise exception 'prices_required: no % series of % %, its parents or its organisation holds a value in the period (variable % of %)',
            spec->'times'->>'quantity', p_object_kind, p_object_id, vname, p_indicator using errcode = 'no_data_found';
        end if;
        prices := prices || jsonb_build_object(vname, jsonb_build_object('quantity', spec->'times'->>'quantity', 'kind', pkind, 'series', to_jsonb(pids)));
      end if;
      -- The amount of each read bucket over the series — weighted by the
      -- price of the bucket when the variable says so, a bucket without a
      -- price leaving its bucket without a value — combined into the
      -- buckets of the granularity.
      with e as (
        -- The heaviest or the lightest bucket is never that of a silence.
        select * from kpis.read_amounts(ids, q.aggregation, p_from, p_to, read_step, tz, shift, combine in ('max', 'min'))
      ), pr as (
        select * from kpis.read_amounts(pids, 'latest', p_from, p_to, read_step, tz, shift)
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
                    else case combine when 'sum' then sum((e.value #>> '{}')::float8) when 'mean' then avg((e.value #>> '{}')::float8)
                                      when 'max' then max((e.value #>> '{}')::float8) else min((e.value #>> '{}')::float8) end end
          from jsonb_each(bvars) e
          join unnest(starts::text[]) k(key) on k.key = e.key));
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
      for b, pkeys in
        select min(x.at), array_agg(x.at) from (select unnest(points) at) x
         group by width_bucket(x.at, changes) order by 1
      loop
        answer := parameter_of(p_object_kind, p_object_id, pcode, greatest(b, p_from));
        bvars := bvars || (select jsonb_object_agg(k.key, answer->'value')
                             from (select y::text key from unnest(pkeys) y where cardinality(cuts) = 0 or y = any (starts)
                                   union all select 'part ' || y from unnest(pkeys) y where y = any (parts)) k);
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
      select coalesce(jsonb_object_agg(x.bucket, kpis.evaluate(prog, x.variables)), '{}') into dvars from kpis.by_bucket(vals, keys) x;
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
  select jsonb_agg(jsonb_build_object('at', x.at, 'value', kpis.evaluate(ind.program, v.variables), 'variables', v.variables) order by x.n)
    into buckets
    from unnest(starts) with ordinality x(at, n)
    join kpis.by_bucket(vals, starts::text[]) v on v.bucket = x.at::text;
  for idx, b in select x.n - 1, x.at from unnest(starts) with ordinality x(at, n) where x.at = any (parts) loop
    bvars := buckets->idx->'variables';
    -- With no amount at all, a formula proportional to its amounts gives zero.
    continue when buckets->idx->>'value' is null or kpis.evaluate(ind.program, (
      select jsonb_object_agg(v.key, case when params ? v.key then v.value else to_jsonb(0) end) from jsonb_each(bvars) v)) is distinct from 0;
    select jsonb_agg(jsonb_build_object('at', x.at, 'value', kpis.evaluate(ind.program, v.variables), 'variables', v.variables) order by x.at)
      into apart
      from unnest(parts) x(at)
      join kpis.by_bucket(vals, array(select 'part ' || y from unnest(parts) y)) v on v.bucket = 'part ' || x.at
     where starts[greatest(width_bucket(x.at, starts), 1)] = b;
    continue when (select count(distinct (select jsonb_object_agg(k, e->'variables'->k) from jsonb_object_keys(params) k)) from jsonb_array_elements(apart) e) < 2;
    select case when bool_or(e->>'value' is null) then null else sum((e->>'value')::float8) end into total from jsonb_array_elements(apart) e;
    buckets := jsonb_set(buckets, array[idx::text], jsonb_build_object('at', b, 'value', total, 'variables', bvars, 'parts', apart));
  end loop;
  if additive then
    select sum((e->>'value')::float8) into total from jsonb_array_elements(buckets) e;
    -- An energy without its price in one bucket leaves the period without a value too.
    if exists (select 1 from jsonb_each(prices) v where jsonb_typeof(totals->v.key) = 'null') then
      total := null;
    end if;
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

update nexgen.modules set version = '0.18.0' where code = 'kpis';
