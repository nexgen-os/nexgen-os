-- Nexgen OS — module `grid` 0.7.0: a mandate is in force by the days of the
-- meter it reads.
--
-- authorise_reading() took the day of the session when none was given, UTC on
-- an installation: east of Greenwich a mandate that ended at midnight still
-- allowed a reading for the hours UTC is behind, and one that started was
-- refused as long; west of it, the other way round. No day given is now today
-- where the meter is, `day_at()` of the core. support_of() reads the
-- contract of a device the same way. A day given stays the day given.

set search_path = nexgen, extensions;

create or replace function grid.authorise_reading(
  p_connector_id  uuid,
  p_meter_id      uuid,
  p_from          date,
  p_to            date,
  p_on            date default null,
  p_scope         text default 'load_curve',
  p_granularity   text default null
)
returns uuid
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  c      connectors%rowtype;
  v_auth text;
  v_org  uuid;
  v_id   uuid;
  v_step interval;
begin
  p_on := coalesce(p_on, day_at('meter', p_meter_id, now()));
  select * into c from connectors where id = p_connector_id;
  if c.id is null then
    raise exception 'connector_not_found: %', p_connector_id using errcode = 'no_data_found';
  end if;
  select organisation_id into v_org from meters where id = p_meter_id;
  if v_org is null then
    raise exception 'meter_not_found: %', p_meter_id using errcode = 'no_data_found';
  end if;
  if v_org <> c.organisation_id then
    raise exception 'object_in_other_organisation: meter %', p_meter_id using errcode = 'check_violation';
  end if;
  select s.auth into v_auth from sources s where s.code = c.source_code;
  if v_auth is distinct from 'mandate' then
    return null;
  end if;
  if p_granularity is not null then
    begin
      v_step := p_granularity::interval;
    exception when others then
      raise exception 'invalid_duration: % is not an ISO 8601 duration', p_granularity using errcode = 'invalid_parameter_value';
    end;
  end if;

  select m.id into v_id
    from grid.mandates m
   where m.meter_id = p_meter_id and m.organisation_id = c.organisation_id and m.status = 'approved'
     and m.valid_from <= p_on and (m.valid_to is null or m.valid_to > p_on)
     and (m.data_from is null or m.data_from <= p_from) and (m.data_to is null or m.data_to >= p_to)
     and p_scope = any (m.scope)
     and (v_step is null or m.granularity::interval <= v_step)
   order by m.decided_at desc
   limit 1;
  if v_id is not null then
    return v_id;
  end if;

  -- Why not, from the most telling reason to the plainest.
  if exists (select 1 from grid.mandates m
              where m.meter_id = p_meter_id and m.organisation_id = c.organisation_id and m.status = 'approved'
                and m.valid_from <= p_on and (m.valid_to is null or m.valid_to > p_on)) then
    raise exception 'mandate_scope: the mandates of meter % in force on % do not cover % from % to % at a step of %',
      p_meter_id, p_on, p_scope, p_from, p_to, coalesce(p_granularity, 'any') using errcode = 'insufficient_privilege';
  end if;
  if exists (select 1 from grid.mandates m
              where m.meter_id = p_meter_id and m.organisation_id = c.organisation_id
                and (m.status in ('expired', 'revoked') or (m.status = 'approved' and m.valid_to is not null and m.valid_to <= p_on))) then
    raise exception 'mandate_expired: % reads under mandate and the mandates of meter % ended, expired or were revoked by %',
      c.source_code, p_meter_id, p_on using errcode = 'insufficient_privilege';
  end if;
  raise exception 'mandate_missing: % reads under mandate and meter % has no approved mandate in force on %',
    c.source_code, p_meter_id, p_on using errcode = 'insufficient_privilege';
end;
$$;

comment on function grid.authorise_reading(uuid, uuid, date, date, date, text, text) is
  'The one mandate check: what a connector asks before reading a meter. When its source reads under mandate (sources.auth = mandate), the approved mandate its organisation holds on the meter, valid on the day (today where the meter is when none is given), whose data period covers the readings asked for, whose scope holds what is read (load_curve by default) and whose granularity is as fine as the step asked (an ISO 8601 duration) — its id; null when the source needs none. Refuses connector_not_found, meter_not_found, object_in_other_organisation, invalid_duration, mandate_missing, mandate_expired, mandate_scope.';

create or replace function grid.support_of(p_device_id uuid, p_on date default null)
returns jsonb
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  c     grid.support_contracts%rowtype;
  s     grid.support_schemes%rowtype;
  k     grid.support_scheme_kinds%rowtype;
  r     jsonb;
  v_kw  numeric;
begin
  p_on := coalesce(p_on, day_at('device', p_device_id, now()));
  select * into c from grid.support_contracts x
   where x.device_id = p_device_id and x.valid_from <= p_on and (x.valid_to is null or x.valid_to > p_on);
  if c.id is null then
    return null;
  end if;
  select * into s from grid.support_schemes where code = c.scheme;
  select * into k from grid.support_scheme_kinds where code = s.kind;
  select rated_power_kw into v_kw from devices where id = p_device_id;
  select x into r from jsonb_array_elements(s.negative_price_rules) x
   where (x->>'valid_from')::date <= p_on and (x->>'valid_to' is null or (x->>'valid_to')::date > p_on)
   order by (x->>'valid_from')::date desc limit 1;
  return jsonb_build_object(
    'contract_id', c.id, 'scheme', s.code, 'kind', s.kind, 'formula', k.formula, 'allocation', s.allocation,
    'tariff', c.tariff, 'currency', currency_of('device', p_device_id), 'valid_from', c.valid_from, 'valid_to', c.valid_to,
    'reference', c.reference, 'source_code', s.source_code, 'scheme_reference', s.reference,
    'negative_price_stop', case when r is null then jsonb_build_object('required', false)
      else jsonb_build_object('required', coalesce(v_kw, 0) >= (r->>'threshold_kw')::numeric, 'threshold_kw', (r->>'threshold_kw')::numeric,
                              'valid_from', r->>'valid_from', 'reference', r->>'reference', 'source_code', coalesce(r->>'source_code', s.source_code)) end);
end;
$$;

comment on function grid.support_of(uuid, date) is
  'The support contract a device is under on a day, today where it is when none is given: scheme, kind and formula, tariff in the currency of its country, period, references; and negative_price_stop — whether the scheme''s rule holding that day obliges a device of its rated power to stop while the price is negative, with the threshold and its legal reference. Null when the device has no contract that day.';

update nexgen.modules set version = '0.7.0' where code = 'grid';
