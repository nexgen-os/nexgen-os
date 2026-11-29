-- Nexgen OS — module `heat`: a heat network is the place its devices share
-- (decision 0060).
--
-- A network belongs to a project and joins some of its participants
-- (`heat.networks`, `heat.network_participants`). It holds what it is
-- designed for — its carrier, its supply and return temperatures, its
-- length — and nothing it would compute: what it loses on the way is a
-- figure of a balance, never a column. Which participant gives heat and
-- which takes it is not written either: a participant gives the heat of its
-- source devices and takes the heat of its sinks (`heat.devices`), and
-- `heat.network_devices()` reads them, so a role is written once, on the
-- device.

set search_path = nexgen, extensions;

-- ---------------------------------------------------------------------------
-- networks — a heat network of a project.
-- ---------------------------------------------------------------------------

create table heat.networks (
  id                    uuid primary key default gen_random_uuid(),
  organisation_id       uuid not null references organisations(id) on delete cascade,
  project_id            uuid not null references projects(id) on delete cascade,
  name                  text not null,
  carrier               text references heat.carriers(code),
  -- The temperatures it is designed to supply and return at, °C.
  supply_temperature_c  numeric(6, 2),
  return_temperature_c  numeric(6, 2),
  -- The length of its pipes, m (the route, supply and return counted once).
  length_m              numeric(12, 2),
  metadata              jsonb not null default '{}',
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint networks_name_not_blank check (btrim(name) <> ''),
  constraint networks_temperatures check (
    (supply_temperature_c is null or supply_temperature_c > -273.15)
    and (return_temperature_c is null or return_temperature_c > -273.15)
  ),
  constraint networks_length_non_negative check (length_m is null or length_m >= 0)
);

comment on table heat.networks is
  'A heat network of a project: its carrier (heat.carriers), its design supply and return temperatures (°C) and the length of its pipes (m). The participants it joins are in heat.network_participants; what it loses is a figure, never a column.';

create index networks_project_idx on heat.networks (project_id);
create index networks_organisation_idx on heat.networks (organisation_id);
create trigger networks_project_id_check before insert or update of project_id, organisation_id on heat.networks
  for each row execute function parent_check('project_id', 'projects');
create trigger networks_set_updated_at before update on heat.networks
  for each row execute function set_updated_at();
call secure_table('heat.networks', 'project_id');

-- ---------------------------------------------------------------------------
-- network_participants — the participants of its project a network joins.
-- ---------------------------------------------------------------------------

create table heat.network_participants (
  network_id       uuid not null references heat.networks(id) on delete cascade,
  participant_id   uuid not null references participants(id) on delete cascade,
  -- Copied from the network by trigger, for row level security.
  organisation_id  uuid not null references organisations(id) on delete cascade,
  created_at       timestamptz not null default now(),
  primary key (network_id, participant_id)
);

comment on table heat.network_participants is
  'A participant a heat network joins, a participant of the network''s project. What it gives and takes is read from its heat devices (heat.network_devices()).';

create or replace function heat.network_participants_check()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_project uuid;
begin
  select n.organisation_id, n.project_id into new.organisation_id, v_project from heat.networks n where n.id = new.network_id;
  if new.organisation_id is null then
    raise exception 'network_not_found: %', new.network_id using errcode = 'foreign_key_violation';
  end if;
  if not exists (select 1 from participants p where p.id = new.participant_id and p.project_id = v_project) then
    raise exception 'participant_outside_project: % is not a participant of the project of network %', new.participant_id, new.network_id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

comment on function heat.network_participants_check() is
  'BEFORE INSERT / UPDATE on heat.network_participants: copies the organisation of the network; refuses network_not_found and participant_outside_project (a participant of another project).';

create trigger network_participants_check before insert or update on heat.network_participants
  for each row execute function heat.network_participants_check();
create index network_participants_participant_idx on heat.network_participants (participant_id);
call secure_table('heat.network_participants', 'project_of(''participant'', participant_id)', 'participant_id');

-- ---------------------------------------------------------------------------
-- network_devices — the sources, sinks and tanks a network joins.
-- ---------------------------------------------------------------------------

create or replace function heat.network_devices(p_network_id uuid)
returns table (
  device_id             uuid,
  participant_id        uuid,
  name                  text,
  device_type           text,
  role                  text,
  carrier               text,
  supply_temperature_c  numeric,
  return_temperature_c  numeric,
  thermal_power_kw      numeric,
  capacity_kwh          numeric
)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
begin
  -- Read under the caller's row level security: a network they cannot see is not found.
  if not exists (select 1 from heat.networks where id = p_network_id) then
    raise exception 'network_not_found: %', p_network_id using errcode = 'no_data_found';
  end if;
  return query
    select d.id, d.participant_id, d.name, d.device_type, h.role, h.carrier,
           h.supply_temperature_c, h.return_temperature_c, h.thermal_power_kw, h.capacity_kwh
      from heat.network_participants np
      join devices d on d.participant_id = np.participant_id
      join heat.devices h on h.id = d.id
     where np.network_id = p_network_id
       and d.status <> 'removed'
     order by h.role, d.name, d.id;
end;
$$;

comment on function heat.network_devices(uuid) is
  'The heat devices of the participants a network joins, removed devices left out: {device_id, participant_id, name, device_type, role, carrier, supply_temperature_c, return_temperature_c, thermal_power_kw, capacity_kwh}, by role then name. Stored nowhere: the role is the device''s. Refuses network_not_found.';

grant execute on function heat.network_devices(uuid) to authenticated, service_role;

update modules
   set version = '0.2.0',
       description = 'Heat as a flow between devices: a source, a sink or a tank of heat with the same id, its role, the carrier it works through, its design supply and return temperatures, its thermal power and its capacity; the heat it gives or takes as series of the device; the heat networks of a project and the participants they join.'
 where code = 'heat';
