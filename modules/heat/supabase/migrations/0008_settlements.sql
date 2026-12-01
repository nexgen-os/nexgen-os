-- Nexgen OS — module `heat` 0.8.0: heat shared on a network, settled as
-- electricity shared is (decision 0060).
--
-- A settlement is a figure of the module: one row per computation of a
-- network over a period, with its provenance (the engine and its version),
-- its inputs (the key, the rules, the series read) and its results (what
-- each participant gave to the network and took from it, and what of it was
-- shared). The key a network applies is its engine (decision 0056): the
-- module reads, an engine of the `energy_sharing` kind shares
-- (`modules/heat/src/sharing.ts`), and its answer is checked against physics
-- before it is stored. What a participant gave is the measured `heat_energy`
-- of its sources on the network, what it took that of its sinks; nothing is
-- written twice (decision 0065).
--
-- The key is an attribute of the project, `heat_allocation_key`, with its
-- period and its source, beside the `allocation_key` its electricity is
-- shared by: a project may share its electricity and its heat by two keys.

set search_path = nexgen, extensions;

create table heat.settlements (
  id               uuid primary key default gen_random_uuid(),
  -- Copied from the network by trigger, for row level security.
  organisation_id  uuid not null references organisations(id) on delete cascade,
  network_id       uuid not null references heat.networks(id) on delete cascade,
  -- The period, [period_from, period_to).
  period_from      timestamptz not null,
  period_to        timestamptz not null,
  -- Where it comes from: the engine and the version that computed it.
  provenance       text not null,
  inputs           jsonb not null,
  results          jsonb not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint settlements_period check (period_to > period_from)
);

comment on table heat.settlements is
  'The heat shared on a network over a period, by the key its project holds (heat_allocation_key): its provenance (the energy_sharing engine and its version), its inputs (the key, the rules, the measured heat_energy series of the sources and sinks of each participant) and its results (per participant, the heat it gave and took, what of it was shared, and what was left; the totals). A new computation adds a settlement or replaces the one it names.';

create index settlements_network_idx on heat.settlements (network_id);
create index settlements_organisation_idx on heat.settlements (organisation_id);

-- The organisation of the network, copied as for a balance.
create trigger settlements_network before insert or update of network_id on heat.settlements
  for each row execute function heat.balances_network();
create trigger settlements_set_updated_at before update on heat.settlements
  for each row execute function set_updated_at();
call secure_table('heat.settlements', '(select n.project_id from heat.networks n where n.id = network_id)');

insert into attribute_types (code, name, description, datatype, quantity_code, minimum, maximum, applies_to, published_by) values
  ('heat_allocation_key', 'Heat allocation key',
   'How a project shares the heat of its networks among its participants: {"method": "<a method an engine knows>", "parameters": {...}}, as the engine reads it.',
   'json', null, null, null, '{project}', 'heat');

update modules
   set version = '0.8.0',
       description = 'Heat as a flow between devices: a source, a sink or a tank of heat with the same id, its role, the carrier it works through, its design supply and return temperatures, its thermal power and its capacity; the heat it gives or takes as series of the device; the heat networks of a project and the participants they join; what a network supplied, delivered, stored and lost over a period, by a named method; the seasonal performance factor of a heat pump and the energy reuse factor of a data centre, measured; the coefficient of performance of a heat pump as a function of its temperatures, by the Carnot method; the heat shared on a network, settled by the key of its project.'
 where code = 'heat';
