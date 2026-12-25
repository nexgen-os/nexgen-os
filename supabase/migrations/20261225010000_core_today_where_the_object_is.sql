-- Nexgen OS — core: today is the day it is where the object is.
--
-- A gesture that dates what it does — a device retired, replaced or moved, a
-- participant that leaves, a meter closed — took `current_date` when no day
-- was given: the day of the session, UTC on an installation. In Brussels,
-- between midnight and one or two in the morning, that is yesterday; in
-- Auckland, every morning. A device moved on the day it is there was then
-- refused `device_day_invalid`, a day to come.
--
-- No day given is now today where the object is, `day_at()` of the core, and
-- a day to come is one that has not started there. A day given stays the
-- day given. replace_device() refuses a product that does not exist by its
-- name (`product_not_found`), as install_device() does.

set search_path = nexgen, extensions;

create or replace function install_device(
  p_participant_id  uuid,
  p_device_type     text,
  p_name            text,
  p_product_id      uuid default null,
  p_rated_power_kw  numeric default null,
  p_installed_on    date default null,
  p_source_code     text default null,
  p_unit_count      integer default 1,
  p_nameplate       jsonb default '{}',
  p_status          text default null
)
returns uuid
language plpgsql
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_id uuid := gen_random_uuid();
  s    participants%rowtype;
  p    products%rowtype;
begin
  select * into s from participants where id = p_participant_id;
  if not found then
    raise exception 'participant_not_found: %', p_participant_id using errcode = 'no_data_found';
  end if;
  if not exists (select 1 from device_types where code = p_device_type) then
    raise exception 'device_type_unknown: %', p_device_type using errcode = 'foreign_key_violation';
  end if;
  if p_product_id is not null then
    select * into p from products where id = p_product_id;
    if not found then
      raise exception 'product_not_found: %', p_product_id using errcode = 'no_data_found';
    end if;
  end if;
  insert into devices (id, organisation_id, participant_id, name, device_type,
                       product_id, manufacturer, model, serial_number, rated_power_kw, unit_count, installation_date, source_code,
                       status)
  values (v_id, s.organisation_id, p_participant_id,
          p_name, p_device_type, p_product_id,
          coalesce(p.manufacturer, p_nameplate->>'manufacturer'), coalesce(p.model, p_nameplate->>'model'), p_nameplate->>'serial_number',
          coalesce(p_rated_power_kw, p.unit_power_kw * p_unit_count), p_unit_count, p_installed_on, p_source_code,
          coalesce(p_status, case when p_installed_on is null or p_installed_on > day_at('participant', p_participant_id, now()) then 'planned' else 'in_service' end));
  return v_id;
end;
$$;

create or replace function retire_device(p_device_id uuid, p_on date default null)
returns void
language plpgsql
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  d devices%rowtype;
begin
  p_on := coalesce(p_on, day_at('device', p_device_id, now()));
  select * into d from devices where id = p_device_id;
  if not found then
    raise exception 'device_not_found: %', p_device_id using errcode = 'no_data_found';
  end if;
  if d.status = 'removed' then
    raise exception 'device_retired: % was removed on %', d.name, d.removal_date using errcode = 'check_violation';
  end if;
  update devices set status = 'removed', removal_date = p_on where id = p_device_id;
end;
$$;

create or replace function replace_device(
  p_device_id      uuid,
  p_on             date default null,
  p_product_id     uuid default null,
  p_name           text default null,
  p_serial_number  text default null
)
returns uuid
language plpgsql
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  d     devices%rowtype;
  p     products%rowtype;
  v_id  uuid := gen_random_uuid();
begin
  p_on := coalesce(p_on, day_at('device', p_device_id, now()));
  select * into d from devices where id = p_device_id;
  if not found then
    raise exception 'device_not_found: %', p_device_id using errcode = 'no_data_found';
  end if;
  if d.status = 'removed' then
    raise exception 'device_retired: % was removed on %', d.name, d.removal_date using errcode = 'check_violation';
  end if;
  if p_product_id is not null then
    select * into p from products where id = p_product_id;
    if not found then
      raise exception 'product_not_found: %', p_product_id using errcode = 'no_data_found';
    end if;
  end if;
  insert into devices (id, organisation_id, participant_id, name, device_type,
                       product_id, manufacturer, model, serial_number, rated_power_kw, unit_count, installation_date,
                       status, source_code)
  values (v_id, d.organisation_id, d.participant_id, coalesce(p_name, d.name),
          d.device_type, coalesce(p_product_id, d.product_id), coalesce(p.manufacturer, d.manufacturer),
          coalesce(p.model, d.model), p_serial_number,
          coalesce(p.unit_power_kw * d.unit_count, d.rated_power_kw), d.unit_count, p_on,
          case when p_on > day_at('device', p_device_id, now()) then 'planned' else 'in_service' end, d.source_code);
  update devices set status = 'removed', removal_date = p_on where id = p_device_id;
  return v_id;
end;
$$;

create or replace function set_device_status(p_device_id uuid, p_status text, p_on date default null)
returns void
language plpgsql
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  d devices%rowtype;
begin
  p_on := coalesce(p_on, day_at('device', p_device_id, now()));
  select * into d from devices where id = p_device_id;
  if not found then
    raise exception 'device_not_found: %', p_device_id using errcode = 'no_data_found';
  end if;
  if d.status = 'removed' then
    raise exception 'device_retired: % was removed on %', d.name, d.removal_date using errcode = 'check_violation';
  end if;
  if p_status = 'removed' then
    raise exception 'device_status_invalid: a device is removed by retire_device(), which dates its removal' using errcode = 'check_violation';
  end if;
  if p_status is null or p_status not in ('planned', 'installed', 'in_service', 'out_of_service') then
    raise exception 'device_status_invalid: % is not a status of a device (planned, installed, in_service, out_of_service, removed)', p_status
      using errcode = 'check_violation';
  end if;
  if p_on > day_at('device', p_device_id, now()) then
    raise exception 'device_day_invalid: a device moves on a day that has come, not on %', p_on
      using errcode = 'check_violation';
  end if;
  if not (d.status, p_status) in (
    ('planned', 'installed'), ('planned', 'in_service'),
    ('installed', 'in_service'), ('installed', 'out_of_service'),
    ('in_service', 'out_of_service'),
    ('out_of_service', 'in_service')
  ) then
    raise exception 'device_status_invalid: % is %, and does not move to %', d.name, d.status, p_status using errcode = 'check_violation';
  end if;
  if d.installation_date is not null and p_on < d.installation_date and d.status <> 'planned' then
    raise exception 'device_day_invalid: % was installed on %, before %', d.name, d.installation_date, p_on using errcode = 'check_violation';
  end if;
  update devices
     set status = p_status,
         installation_date = case when d.status = 'planned' then p_on else installation_date end
   where id = p_device_id;
  if not found then
    raise exception 'not_allowed: % is read, not changed, by this person: a device moves under the rights that change it', d.name
      using errcode = 'insufficient_privilege';
  end if;
end;
$$;

create or replace function leave_project(p_participant_id uuid, p_on date default null)
returns void
language plpgsql
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
begin
  p_on := coalesce(p_on, day_at('participant', p_participant_id, now()));
  update participants set leave_date = p_on, status = 'inactive'
   where id = p_participant_id and leave_date is null;
  if not found then
    raise exception 'participant_not_in_project: %', p_participant_id using errcode = 'no_data_found';
  end if;
end;
$$;

create or replace function close_meter(p_meter_id uuid, p_on date default null)
returns void
language plpgsql
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
begin
  p_on := coalesce(p_on, day_at('meter', p_meter_id, now()));
  update meters set valid_to = p_on where id = p_meter_id and valid_to is null;
  if not found then
    raise exception 'meter_not_open: %', p_meter_id using errcode = 'no_data_found';
  end if;
end;
$$;

comment on function install_device(uuid, text, text, uuid, numeric, date, text, integer, jsonb, text) is
  'Installs a device behind the meters of a participant, as an instance of a product when one is named (its manufacturer, model and power by default), else with the manufacturer, model and serial number of its nameplate. In the status given, else planned until its installation date starts where the participant is. Refuses participant_not_found, device_type_unknown, product_not_found, participant_group_carries. Returns its id.';
comment on function retire_device(uuid, date) is
  'Takes a device out on a day, today where it is when none is given: status removed, removal date set; its series take no value after it. Refuses device_not_found, device_retired.';
comment on function replace_device(uuid, date, uuid, text, text) is
  'Replaces a device on a day, today where it is when none is given: a new device of the same participant (of another product when one is named), installed the day the old one is retired. Refuses device_not_found, device_retired, product_not_found. Returns the new id.';
comment on function leave_project(uuid, date) is
  'A participant leaves its project on a day, today where it is when none is given; it may join again later. Refuses participant_not_in_project.';
comment on function close_meter(uuid, date) is
  'Ends the period an identifier names a connection point, today where it is when no day is given: the register retired it. Refuses meter_not_open.';
comment on function set_device_status(uuid, text, date) is
  'Moves a device on a day, today where it is when none is given, by a named transition: planned to installed or in_service (the day becomes its installation date), installed to in_service or out_of_service, in_service to out_of_service and back. Refuses device_not_found, device_retired, device_status_invalid (another move, or removed, which is retire_device()''s), device_day_invalid (a day that has not started where the device is, or before its installation), not_allowed (a person who reads the device without the right to change it).';
