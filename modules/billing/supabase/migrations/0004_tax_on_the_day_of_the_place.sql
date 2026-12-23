-- Nexgen OS — module `billing`: the tax of a day is the one of that day at the place.
--
-- tax_of() gave parameter_of() the day as midnight of the session; the core
-- now reads the day where the participant is, and midnight in UTC is still
-- the day before west of it. The day is given as it starts there
-- (day_start()). The function is otherwise the one of 0001_billing.

set search_path = nexgen, extensions;

create or replace function billing.tax_of(
  p_participant_id uuid,
  p_on             date,
  p_code_type      text default 'vat_code_electricity',
  p_rate_type      text default 'vat_rate_electricity'
)
returns table (tax_code text, rate numeric, ekwo_tax_id uuid, held_by text)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_org     uuid;
  v_company uuid;
  v_code    text;
  v_tax     uuid;
  v_percent numeric;
begin
  select p.organisation_id into v_org from participants p where p.id = p_participant_id;
  if v_org is null then
    raise exception 'participant_not_found: %', p_participant_id using errcode = 'no_data_found';
  end if;
  v_code := parameter_of('participant', p_participant_id, p_code_type, day_start('participant', p_participant_id, p_on))->>'value';
  if v_code is null then
    raise exception 'tax_code_missing: no % for participant %', p_code_type, p_participant_id using errcode = 'no_data_found';
  end if;
  select b.ekwo_company_id into v_company from billing.organisations b where b.organisation_id = v_org;
  if v_company is not null and billing.ekwo_present() then
    select t.id, t.percent into v_tax, v_percent from billing.ekwo_tax(v_company, v_code, p_on) t;
    if v_tax is null then
      raise exception 'ekwo_tax_not_found: Ekwo company % holds no tax %', v_company, v_code using errcode = 'no_data_found';
    end if;
    if v_percent is null then
      raise exception 'ekwo_tax_not_in_force: tax % of Ekwo company % on %', v_code, v_company, p_on using errcode = 'no_data_found';
    end if;
    return query select v_code, v_percent / 100, v_tax, 'ekwo'::text;
  else
    return query select v_code, (parameter_of('participant', p_participant_id, p_rate_type, day_start('participant', p_participant_id, p_on))->>'value')::numeric, null::uuid, 'nexgen'::text;
  end if;
end;
$$;

update nexgen.modules set version = '0.6.0' where code = 'billing';
