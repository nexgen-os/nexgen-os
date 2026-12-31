-- Module `energy_contracts` — a price ends with the contract that sets it.
--
-- energy_contracts.price_at() read the signal that holds at an instant and
-- never the period of its contract: a price without a duration, which holds
-- while the contract runs, was still given after the contract ended, and
-- before it began when the signal is written from an earlier day. in_force()
-- had already left that contract out. The price is now null outside the days
-- of the contract, those of its participant's place, its valid_to excluded.

set search_path = nexgen, extensions;

create or replace function energy_contracts.price_at(p_contract_id uuid, p_component text, p_at timestamptz)
returns jsonb
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  c      energy_contracts.contracts%rowtype;
  s      energy_contracts.price_signals%rowtype;
  idx    series%rowtype;
  v_idx  double precision;
  tz     text;
  v      numeric;
begin
  select * into c from energy_contracts.contracts where id = p_contract_id;
  if c.id is null then
    raise exception 'contract_not_found: %', p_contract_id using errcode = 'no_data_found';
  end if;
  -- A contract sets a price on its own days, those of its participant's place.
  if not exists (select 1 from day_at('participant', c.participant_id, p_at) d(on_day)
                  where c.valid_from <= d.on_day and (c.valid_to is null or c.valid_to > d.on_day)) then
    return null;
  end if;
  tz := time_zone_of('participant', c.participant_id);
  select * into s from energy_contracts.price_signals x
   where x.contract_id = c.id and x.component = p_component
     and x.valid_from <= p_at and (x.duration is null or energy_contracts.price_ends(x.valid_from, x.duration, tz) > p_at);
  if s.id is null then
    return null;
  end if;
  if s.form = 'fixed' then
    v := s.value;
  else
    idx := series_for_read(s.index_series_id);
    -- A reading marked missing (quality 3, NaN) is no price: comparing NaN
    -- with the cap would give the cap.
    select case when l.quality = 3 or l.value = 'NaN'::float8 then null else l.value end into v_idx
      from (select sv.at, sv.quality, sv.value from series_values sv
             where sv.series_id = idx.id and sv.at <= p_at order by sv.at desc limit 1) l
     where idx.step is null or energy_contracts.price_ends(l.at, idx.step, coalesce(series_time_zone(idx.id), tz)) > p_at;
    if v_idx is null then
      raise exception 'index_value_missing: series % has no value at %', idx.id, p_at using errcode = 'no_data_found';
    end if;
    v := s.factor * v_idx::numeric + s.value;
    v := greatest(v, coalesce(s.floor, v));
    v := least(v, coalesce(s.cap, v));
  end if;
  return jsonb_build_object(
    'price', v, 'unit', quantity_unit(p_component, c.currency), 'currency', c.currency,
    'signal_id', s.id, 'form', s.form, 'index', v_idx,
    'valid_from', s.valid_from, 'duration', s.duration);
end;
$$;

comment on function energy_contracts.price_at(uuid, text, timestamptz) is
  'The price a contract sets for a component at an instant: the fixed value, or factor × the index series'' value at that instant + value within floor and cap, with its unit and currency, the signal and the index read. Null when no signal holds then, and outside the days of the contract (valid_from to the day before valid_to, where its participant is); contract_not_found, series_not_found, index_value_missing by name, the last one too when the index is marked missing at that instant.';

update nexgen.modules set version = '0.9.0' where code = 'energy_contracts';
