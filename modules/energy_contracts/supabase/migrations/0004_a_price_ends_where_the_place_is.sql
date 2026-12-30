-- Nexgen OS — module `energy_contracts` 0.8.0: a price ends on the clock of the place.
--
-- A price holds from an instant for a duration: a month, a quarter, a year.
-- Its end was computed in the time zone of the session, UTC on most
-- installations. The price of March in Brussels starts on 28 February at
-- 23:00 UTC; a month later is 28 March, so the contract had no price for the
-- last three days of March. The price of a first quarter ran an hour into
-- April, and the next one was refused, overlapping_value.
--
-- price_ends() counts the months and the days on the clock of the participant
-- (time_zone_of(); UTC when it has none), the hours in elapsed time. price_at() and the
-- check of the overlaps read it, and price_at() reads it for the value of an
-- index kept by day or by month, which holds over its own local day: the
-- last hour of the day of 25 hours had none. Nothing stored changes.

set search_path = nexgen, extensions;

create function energy_contracts.price_ends(p_starts timestamptz, p_duration interval, p_time_zone text)
returns timestamptz
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  select (((p_starts at time zone z.tz) + date_trunc('day', p_duration)) at time zone z.tz) + (p_duration - date_trunc('day', p_duration))
    from (select coalesce(p_time_zone, 'UTC') as tz) z;
$$;

comment on function energy_contracts.price_ends(timestamptz, interval, text) is
  'The instant a price that starts at p_starts and lasts p_duration ends: its months and days counted on the clock of the time zone (UTC when null), its hours in elapsed time. Null without a duration, for a price that runs. Read by price_at() and by the check that two prices never overlap.';

grant execute on function energy_contracts.price_ends(timestamptz, interval, text) to authenticated, service_role;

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
  'The price a contract sets for a component at an instant: the fixed value, or factor × the index series'' value at that instant + value within floor and cap, with its unit and currency, the signal and the index read. A price and a value of the index hold until price_ends(), by the days of the place. Null when no signal holds then; contract_not_found, series_not_found, index_value_missing by name, the last one too when the index is marked missing at that instant.';

create or replace function energy_contracts.price_signals_check()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  c  energy_contracts.contracts%rowtype;
  s  series%rowtype;
  tz text;
begin
  select * into c from energy_contracts.contracts where id = new.contract_id;
  if c.id is null then
    raise exception 'contract_not_found: %', new.contract_id using errcode = 'foreign_key_violation';
  end if;
  new.organisation_id := c.organisation_id;
  if not quantity_priced(new.component) then
    raise exception 'component_not_priced: % is not a price', new.component using errcode = 'check_violation';
  end if;
  if new.index_series_id is not null then
    select * into s from series where id = new.index_series_id;
    if s.organisation_id is distinct from c.organisation_id then
      raise exception 'series_of_other_organisation: series % is not of the organisation of contract %', new.index_series_id, c.id
        using errcode = 'check_violation';
    end if;
    if s.quantity_code <> new.component then
      raise exception 'index_of_other_quantity: series % is a %, the signal a %', s.id, s.quantity_code, new.component
        using errcode = 'check_violation';
    end if;
    if s.currency is distinct from c.currency then
      raise exception 'currency_mismatch: series % counts in %, contract % in %', s.id, coalesce(s.currency, 'no currency'), c.id, c.currency
        using errcode = 'check_violation';
    end if;
  end if;
  if new.form = 'indexed' then
    new.factor := coalesce(new.factor, 1);
    new.value := coalesce(new.value, 0);
  end if;
  tz := time_zone_of('participant', c.participant_id);
  if exists (select 1 from energy_contracts.price_signals x
              where x.contract_id = new.contract_id and x.component = new.component and x.id <> new.id
                and tstzrange(x.valid_from, energy_contracts.price_ends(x.valid_from, x.duration, tz))
                    && tstzrange(new.valid_from, energy_contracts.price_ends(new.valid_from, new.duration, tz))) then
    raise exception 'overlapping_value: contract % already has a % over that period', new.contract_id, new.component
      using errcode = 'exclusion_violation';
  end if;
  return new;
end;
$$;

comment on function energy_contracts.price_signals_check() is
  'BEFORE INSERT / UPDATE on energy_contracts.price_signals: copies the organisation of the contract (contract_not_found); the component is a price (component_not_priced); an index series is of the contract''s organisation, of the same quantity and of its currency (series_of_other_organisation, index_of_other_quantity, currency_mismatch); an indexed price defaults to 1 × index + 0; two signals of one component of a contract never overlap, each until price_ends() (overlapping_value).';

update nexgen.modules set version = '0.8.0' where code = 'energy_contracts';
