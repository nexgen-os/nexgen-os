-- Module `kpis` — the light of two places does not add up.
--
-- portfolio() put the amounts of the projects together the way a variable
-- puts together the hours of a period: the irradiation of `performance_ratio`
-- is summed over the hours, so it was summed over the projects too, beside
-- the sum of their powers. Two projects at 80 % gave a portfolio at 40 %, ten
-- gave 8 %.
--
-- A variable read from a mean quantity (an irradiance, a temperature) is now
-- the mean of the projects, each at its installed power when the formula
-- reads one, so that the powers times the light is the light every project
-- received. Energies, amounts and powers are added, a peak is the highest, as
-- before. The function is otherwise what it was; no signature changes.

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
  power    double precision;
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
    g := coalesce(groups->key, jsonb_build_object('projects', 0, 'value', null, 'variables', '{}'::jsonb, 'power', 0));
    -- The power a mean counts for: a formula that multiplies it by the
    -- installed power reads what each project received at its own.
    power := coalesce((select sum((m->'total'->'variables'->>v.key)::float8) from jsonb_each(ind.variables) v
                        where v.value->>'parameter' = 'installed_power'), 1);
    merged := g->'variables';
    for k, tv in select * from jsonb_each(m->'total'->'variables') loop
      spec := ind.variables->k;
      qagg := (select aggregation from quantities where code = spec->>'quantity');
      -- `combine` says how a variable adds up over time: the light of the hours
      -- of a period is summed, that of two places never is.
      how := case when spec ? 'parameter' or spec ? 'times' or qagg = 'sum' or spec->>'combine' in ('max', 'min') then coalesce(spec->>'combine', 'sum') else 'mean' end;
      merged := merged || jsonb_build_object(k, case
        when merged->k is null or jsonb_typeof(merged->k) = 'null' then tv
        when tv is null or jsonb_typeof(tv) = 'null' then merged->k
        when how = 'max' then to_jsonb(greatest((merged->>k)::float8, tv::text::float8))
        when how = 'min' then to_jsonb(least((merged->>k)::float8, tv::text::float8))
        -- a mean: the running mean over the projects added so far, each at its power
        when how = 'mean' then to_jsonb(case when (g->>'power')::float8 + power = 0 then (merged->>k)::float8
                                             else ((merged->>k)::float8 * (g->>'power')::float8 + tv::text::float8 * power) / ((g->>'power')::float8 + power) end)
        else to_jsonb((merged->>k)::float8 + tv::text::float8) end);
    end loop;
    g := jsonb_build_object(
      'projects', (g->>'projects')::int + 1,
      'value', case when agg = 'sum' then to_jsonb(coalesce((g->>'value')::float8, 0) + (m->'total'->>'value')::float8) else 'null'::jsonb end,
      'variables', merged,
      'power', (g->>'power')::float8 + power);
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
  'An indicator over the projects the caller may read, without a table: the projects'' figures added for an additive indicator, the formula over their added amounts for a rate, a mean quantity (an irradiation) being the mean of the projects at their installed power; amounts of money by currency. Lists the projects it could not measure with their refusal, and those whose figure has no value over the period (value_missing), which are neither counted nor added.';

update nexgen.modules set version = '0.19.0' where code = 'kpis';
