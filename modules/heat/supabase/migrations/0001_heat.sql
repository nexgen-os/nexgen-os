-- Nexgen OS — module `heat`: a source, a sink or a tank of heat is a
-- device, with the same id (decision 0060).
--
-- Heat is an energy of the place as electricity is. A heat pump, a boiler,
-- a solar thermal collector, a borehole or the heat recovered from a data
-- centre or a process gives it; a building or a process takes it; a tank
-- holds it. Each is a device of the core, and this module says, with the
-- same id (`heat.devices`), what a heat network or a community needs of it:
-- its role (source, sink or storage), the carrier it gives or takes heat
-- through, the temperatures it supplies and returns at as designed, its
-- thermal power and, for a tank, its capacity. Any device type can give or
-- take heat (a cogeneration unit, a server room, a process line), so the
-- table names the device by foreign key and no type is checked; the origin
-- of the heat is the device's type, never a column of text.
--
-- What changes with time is a series of the device: the heat it gave or
-- took (`heat_energy`, kWh thermal, dated at the start of its interval), its
-- supply and return temperatures measured (`temperature`, °C). The
-- electricity a heat pump draws stays on the meter it sits behind.
-- Networks, balances and settlements, the other objects of decision 0060,
-- come with their own migrations.

set search_path = nexgen, extensions;

create schema heat;
grant usage on schema heat to authenticated, service_role;

insert into modules (code, name, version, schema_name, requires_core_min, description)
values ('heat', 'Heat', '0.1.0', 'heat', '0.3.0',
        'Heat as a flow between devices: a source, a sink or a tank of heat with the same id, its role, the carrier it works through, its design supply and return temperatures, its thermal power and its capacity; the heat it gives or takes as series of the device.');

-- ---------------------------------------------------------------------------
-- Vocabularies: the device types a source or a tank of heat can be, besides
-- the heat pump, the boiler, the geothermal system and the cogeneration unit
-- of the core, and the quantity of the heat itself.
-- ---------------------------------------------------------------------------

insert into device_types (code, name, parent_code, module_code, brick_class, ifc_class, description, published_by) values
  ('solar_thermal',   'Solar thermal collector', null, 'heat', 'Solar_Thermal_Collector', 'IfcSolarDevice',
   'Collectors that turn sunlight into heat in a fluid.', 'heat'),
  ('waste_heat',      'Waste heat recovery',     null, 'heat', 'Heat_Exchanger',          'IfcHeatExchanger',
   'The exchanger that recovers the heat a process rejects: the cooling of a data centre, an industrial process, a cold store.', 'heat'),
  ('thermal_storage', 'Thermal storage',         null, 'heat', null,                      'IfcTank',
   'A tank or a store that holds heat: hot water, a buffer, a seasonal store.', 'heat');

insert into quantities (code, name, unit, aggregation, qudt_quantity_kind, description, published_by) values
  ('heat_energy', 'Heat energy', 'KiloW-HR', 'sum', 'Energy',
   'The heat a device gave or took over an interval, kWh thermal, positive.', 'heat');

create table heat.carriers (
  code          text primary key,
  name          text not null,
  description   text,
  published_by  text not null default 'heat',
  constraint carriers_code_format check (code ~ '^[a-z][a-z0-9_]*$')
);

comment on table heat.carriers is
  'What a heat device gives or takes heat through: water, steam, air. A module or a pack adds its own rows.';

alter table heat.carriers enable row level security;
create policy carriers_read on heat.carriers for select to authenticated using (true);
grant select on heat.carriers to authenticated;
grant select, insert, update, delete on heat.carriers to service_role;

insert into heat.carriers (code, name, description) values
  ('water', 'Water', 'Hot or chilled water, the carrier of most heat networks and of the heating of a building.'),
  ('steam', 'Steam', 'Steam, the carrier of industrial heat and of older networks.'),
  ('air',   'Air',   'Air, as a ventilation unit or an air-to-air heat pump moves heat.');

-- ---------------------------------------------------------------------------
-- devices — a source, a sink or a tank of heat, same id.
-- ---------------------------------------------------------------------------

create table heat.devices (
  id                    uuid primary key references devices(id) on delete cascade,
  -- Copied from the device by trigger, for row level security.
  organisation_id       uuid not null references organisations(id) on delete cascade,
  -- source: gives heat (a heat pump, a boiler, waste heat); sink: takes it
  -- (a building, a process, a substation); storage: holds it (a tank).
  role                  text not null,
  carrier               text references heat.carriers(code),
  -- The temperatures it supplies and returns at, as designed, °C; what it
  -- measures is a temperature series of the device.
  supply_temperature_c  numeric(6, 2),
  return_temperature_c  numeric(6, 2),
  -- The heat it can give or take, kW thermal. The rated power of the device
  -- is what its nameplate rates, the electricity of a heat pump: a
  -- different figure, never copied here.
  thermal_power_kw      numeric(12, 3),
  -- What a tank holds, kWh thermal.
  capacity_kwh          numeric(12, 3),
  metadata              jsonb not null default '{}',
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint devices_role check (role in ('source', 'sink', 'storage')),
  constraint devices_temperatures check (
    (supply_temperature_c is null or supply_temperature_c > -273.15)
    and (return_temperature_c is null or return_temperature_c > -273.15)
  ),
  constraint devices_thermal_power_non_negative check (thermal_power_kw is null or thermal_power_kw >= 0),
  constraint devices_capacity_of_storage check (capacity_kwh is null or (role = 'storage' and capacity_kwh >= 0))
);

comment on table heat.devices is
  'A source, a sink or a tank of heat, a device of any type with the same id: its role (source, sink, storage), its carrier (heat.carriers), its design supply and return temperatures (°C), its thermal power (kW thermal) and, for a tank, its capacity (kWh thermal). The heat it gives or takes is a heat_energy series of the device. Read with `from devices join heat.devices using (id)`.';

create or replace function heat.devices_organisation()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
begin
  new.organisation_id := (select organisation_id from devices where id = new.id);
  if new.organisation_id is null then
    raise exception 'device_not_found: %', new.id using errcode = 'foreign_key_violation';
  end if;
  return new;
end;
$$;

comment on function heat.devices_organisation() is
  'BEFORE INSERT / UPDATE on heat.devices: copies the organisation of the device; refuses device_not_found.';

create trigger devices_organisation before insert or update of id on heat.devices
  for each row execute function heat.devices_organisation();
create trigger devices_set_updated_at before update on heat.devices
  for each row execute function set_updated_at();
create index devices_organisation_idx on heat.devices (organisation_id);
call secure_table('heat.devices', null, 'participant_of(''device'', id)');
