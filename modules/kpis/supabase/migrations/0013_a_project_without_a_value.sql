-- Module `kpis` — a portfolio leaves out a project whose figure is unknown, and says so.
--
-- A project whose indicator has no value over the period (an hour of energy
-- without its price) was counted among the projects of `portfolio()` and
-- added as zero: the total was too low and nothing said why. For a rate, the
-- amounts it did have were added without those it lacked, which bent the
-- rate of all. Such a project is now in `skipped`, `value_missing` with what
-- it lacks, beside the projects the indicator refuses. The function is
-- otherwise what it was.

set search_path = nexgen, extensions;

create or replace function kpis.portfolio(p_indicator text, p_from timestamptz, p_to timestamptz)
returns table (currency char(3), projects integer, value double precision, variables jsonb, skipped jsonb)
language plpgsql
stable
set search_path = nexgen, extensions, pg_temp
as $$
declare
  ind      kpis.indicators%rowtype;
  agg      text;
  p        record;
  m        jsonb;
  cur      char(3);
  groups   jsonb := '{}';
  missed   jsonb := '[]';
  g        jsonb;
  k        text;
  tv       jsonb;
  key      text;
  spec     jsonb;
  how      text;
  merged   jsonb;
  qagg     text;
  absent   text[];
begin
  select * into ind from kpis.indicators where code = p_indicator;
  if not found then
    raise exception 'indicator_unknown: %', p_indicator using errcode = 'foreign_key_violation';
  end if;
  if not 'project' = any (ind.applies_to) then
    raise exception 'indicator_not_applicable: % is not computed for a project', p_indicator using errcode = 'invalid_parameter_value';
  end if;
  select aggregation into agg from quantities where code = ind.quantity_code;
  for p in select pr.id, pr.country from projects pr order by pr.id loop
    begin
      m := kpis.measure('project', p.id, p_indicator, p_from, p_to, null);
    exception when others then
      missed := missed || jsonb_build_array(jsonb_build_object('project_id', p.id, 'refusal', sqlerrm));
      continue;
    end;
    -- A project whose figure is unknown is left out and said, never added as zero.
    absent := array(select v.key from jsonb_each(m->'total'->'variables') v where jsonb_typeof(v.value) = 'null' order by 1);
    if cardinality(absent) > 0 or (agg = 'sum' and m->'total'->>'value' is null) then
      missed := missed || jsonb_build_array(jsonb_build_object('project_id', p.id, 'refusal',
        'value_missing: ' || p_indicator || ' has no value over the period' || case when cardinality(absent) > 0 then ', which lacks ' || array_to_string(absent, ', ') else '' end));
      continue;
    end if;
    cur := case when quantity_priced(ind.quantity_code) then (select c.currency from countries c where c.code = p.country) end;
    key := coalesce(cur::text, '');
    g := coalesce(groups->key, jsonb_build_object('projects', 0, 'value', null, 'variables', '{}'::jsonb));
    merged := g->'variables';
    for k, tv in select * from jsonb_each(m->'total'->'variables') loop
      spec := ind.variables->k;
      qagg := (select aggregation from quantities where code = spec->>'quantity');
      how := coalesce(spec->>'combine', case when spec ? 'parameter' or qagg = 'sum' then 'sum' else 'mean' end);
      merged := merged || jsonb_build_object(k, case
        when merged->k is null or jsonb_typeof(merged->k) = 'null' then tv
        when tv is null or jsonb_typeof(tv) = 'null' then merged->k
        when how = 'max' then to_jsonb(greatest((merged->>k)::float8, tv::text::float8))
        when how = 'min' then to_jsonb(least((merged->>k)::float8, tv::text::float8))
        -- a mean: the running mean over the projects added so far
        when how = 'mean' then to_jsonb(((merged->>k)::float8 * (g->>'projects')::int + tv::text::float8) / ((g->>'projects')::int + 1))
        else to_jsonb((merged->>k)::float8 + tv::text::float8) end);
    end loop;
    g := jsonb_build_object(
      'projects', (g->>'projects')::int + 1,
      'value', case when agg = 'sum' then to_jsonb(coalesce((g->>'value')::float8, 0) + (m->'total'->>'value')::float8) else 'null'::jsonb end,
      'variables', merged);
    groups := groups || jsonb_build_object(key, g);
  end loop;
  if groups = '{}' then
    currency := null; projects := 0; value := null; variables := '{}'; skipped := missed;
    return next;
    return;
  end if;
  for key, g in select * from jsonb_each(groups) order by 1 loop
    currency := nullif(key, '');
    projects := (g->>'projects')::int;
    variables := g->'variables';
    value := case when agg = 'sum' then (g->>'value')::float8 else kpis.evaluate(ind.program, g->'variables') end;
    skipped := missed;
    return next;
  end loop;
end;
$$;

comment on function kpis.portfolio(text, timestamptz, timestamptz) is
  'An indicator over the projects the caller may read, without a table: the projects'' figures added for an additive indicator, the formula over their added amounts for a rate; amounts of money by currency. Lists the projects it could not measure with their refusal, and those whose figure has no value over the period (value_missing), which are neither counted nor added.';

update nexgen.modules set version = '0.15.0' where code = 'kpis';
