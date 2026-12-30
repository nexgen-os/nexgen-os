# `heat` — a source, a sink or a tank of heat is a device

Heat is an energy of the place as electricity is
([0060](../../docs/decisions/0060-heat-is-a-flow-between-devices-a-network-is-a-place.md)):
a heat pump, a boiler, a solar thermal collector, a borehole or the heat
recovered from a data centre or a process gives it; a building or a process
takes it; a tank holds it. Each is a device of the core, and this module
says, with the same id, what a heat network or a community needs of it,
joins them in the heat networks of a project, keeps what a network
supplied, delivered, stored and lost, and settles the heat shared on it by
the key of its project.

## What it holds

| Table | What a row is |
|---|---|
| `heat.devices` | a device of any type, same id: its `role` (`source`, `sink`, `storage`), its `carrier` (`heat.carriers`), the temperatures it supplies and returns at as designed (`supply_temperature_c`, `return_temperature_c`, °C), the heat it can give or take (`thermal_power_kw`, kW thermal) and, for a tank only, what it holds (`capacity_kwh`, kWh thermal) |
| `heat.carriers` | what heat goes through: `water`, `steam`, `air`; a module or a pack adds its own |
| `heat.networks` | a heat network of a project: its `carrier`, the temperatures it is designed to supply and return at (`supply_temperature_c`, `return_temperature_c`, °C), the length of its pipes (`length_m`, m) |
| `heat.network_participants` | a participant of the network's project it joins |
| `heat.balances` | a figure of the module: what a network supplied, delivered, stored and lost over a period, one row per network, period and method, with its `provenance`, its `inputs` and its `results` |
| `heat.settlements` | a figure of the module: the heat shared on a network over a period, what each participant gave, took and shared, by the key of its project, with its `provenance` (the engine), its `inputs` and its `results` |

A column left empty is not decided. The table carries the organisation of
its device and is read by whoever reads the device, its participant's
account included.

The origin of the heat is the type of the device, never a column of text.
The core already knows `heat_pump`, `boiler`, `geothermal` and
`cogeneration`; the module adds `solar_thermal`, `waste_heat` (the
exchanger that recovers what a data centre, a process or a cold store
rejects) and `thermal_storage`. Any other device can be a source or a sink
as well.

The rated power of a device (`devices.rated_power_kw`) is what its
nameplate rates, the electricity a heat pump draws; `thermal_power_kw` is
the heat. They are two figures, each written once.

## What changes with time

A series of the device: the heat it gave or took, `heat_energy` (kWh
thermal, positive, dated at the start of its interval), the supply and
return temperatures it measures, `temperature` (°C), and for a tank its
state of charge, `charge_level` (percent of its `capacity_kwh`, a value at
an instant). The electricity a heat
pump draws stays on the meter it sits behind, which measures offtake and
injection.

```sql
insert into heat.devices (id, role, carrier, supply_temperature_c, return_temperature_c, thermal_power_kw)
values ('<heat pump>', 'source', 'water', 70, 40, 200);

select value from resample('<heat_energy series>', '2026-01-15', '2026-01-16', '1 day');
```

Refusals: `device_not_found`, and the constraints of the table by name
(`devices_role`, `devices_capacity_of_storage`,
`devices_thermal_power_non_negative`, `devices_temperatures`).

## A network and what it joins

A network joins participants of its own project only
(`participant_outside_project` otherwise). Which of them gives heat and
which takes it is not written on the network: it is the role of their heat
devices, read by `heat.network_devices(network, from, to)` — each source,
sink and tank of the participants it joins that was there for a part of
`[from, to)`, by role then name; without a period, those of today. A total is a sum over that read:

```sql
select role, sum(thermal_power_kw) as thermal_power_kw, sum(capacity_kwh) as capacity_kwh
from heat.network_devices('<network>')
group by role;
```

What a network loses on the way is not a column: it is a figure of a
balance. Refusals: `network_not_found` (also for a network the person
cannot read), `participant_outside_project`, `parent_in_other_organisation`,
and the constraints of the table by name (`networks_temperatures`,
`networks_length_non_negative`).

## What a network lost

`heat.balance(network, from, to, method)` computes and keeps the balance
of a network over `[from, to)`. Its one method, `supply_minus_delivery`, is
the energy balance of a distribution network as EN 15316-4-5 writes it:
the heat its sources supplied minus the heat its sinks took minus the heat
its tanks stored is what it lost on the way. Each source and sink is read
from its measured `heat_energy` series, day by day in the time zone of its
participant (`resample()`). What a tank stored is
`heat.storage_change(device, from, to)`: its measured `charge_level`
stamped at `to` minus stamped at `from`, times its `capacity_kwh`, negative
when it released heat — never a level read before or after the instant.

```sql
select results->>'supplied_kwh', results->>'delivered_kwh', results->>'stored_kwh', results->>'lost_kwh', results->>'lost_pct'
from heat.balances
where id = heat.balance('<network>', '2026-01-12', '2026-01-15');
-- 9000, 8100, 300, 600, 6.67: a 2 000 kWh tank went from 60 % to 75 %
```

Nothing is decided in the dark: a source or a sink without a measured
series, with more than one, or with a day without a value, and a tank
without a capacity, without one measured level series or without a level
at either instant, is named in `missing`, and the figures are then unknown
(null), never a partial sum. A new computation of the same period and
method replaces the balance.

A balance reads the devices that were there in its period
(`heat.device_there(device, from, to)`): installed before its end and not
removed by its start, on the days of their place; or having measured heat
or a level in it, be it before the day it was said installed or on the day
of its removal. A boiler taken out in June
still counts in the winter before. One installed or taken out within the
period lacks the days it was not there and is named in `missing`: read the
period before the change and the one after it apart. Refusals: `network_not_found`,
`method_unknown`, `period_invalid`, and what `resample()` refuses
(`time_zone_required`).

An agent computes it as the person through the MCP server (`heat_balance`,
which returns the balance kept, and `heat_balances`,
[`packages/mcp`](../../packages/mcp/README.md)).

## What a heat pump gave for its electricity

`heat.seasonal_performance(device, from, to)` reads the seasonal
performance factor of a heat device over `[from, to)`: the heat it gave
(its measured `heat_energy` series) over the electricity it drew (its
measured `consumption_energy` series), both summed day by day in the time
zone of its participant. It is the factor as field measurements report it:
the boundary of the system is what the two series measure, and the result
names them (`heat_series_id`, `electricity_series_id`). A series missing,
more than one, or a day without a value leaves `spf` unknown and is named
in `missing`. It is a read, stored nowhere. Refusals: `device_not_found`
(also for a device that is not a heat device or that the person cannot
read), `period_invalid`.

```sql
select heat.seasonal_performance('<heat pump>', '2026-01-12', '2026-01-15');
-- {"spf": 3.00, "heat_kwh": 9000, "electricity_kwh": 3000, "missing": [], ...}
```

Both reads sum a measured series the same way, through
`heat.measured_total(device, quantity, from, to)`: the one that holds values
in the period, so that a device whose meter was replaced is read before and
after the change; a period across it finds two and stays unknown
(`one_heat_energy_series`). An agent reads it as the
person through the MCP server (`heat_seasonal_performance`).

## What a data centre gave back as heat

`heat.energy_reuse_factor(participant, from, to)` reads the energy reuse
factor of a participant over `[from, to)`, as EN 50600-4-6 (ISO/IEC
30134-6) defines it for a data centre: ERF = E_reuse / E_DC, between 0 and
1. E_reuse is the heat its waste heat recovery devices handed over (device
type `waste_heat`, role `source`, their measured `heat_energy` series);
E_DC is what it consumed (its measured `consumption_energy`, read along the
one path of `participant_series()`: its own series, else its meters', a
sub-metered device never being the whole). Both are summed day by day in
the time zone of the participant, and the result names every series it
read (`heat`, `consumption`). A participant without a waste heat device, a
series missing, or a day without a value leaves `erf` unknown and is named
in `missing`. It is a read, stored nowhere. Refusals:
`participant_not_found` (also for a participant the person cannot read),
`period_invalid`.

```sql
select heat.energy_reuse_factor('<data centre>', '2026-01-12', '2026-01-15');
-- {"erf": 0.10, "reused_kwh": 15000, "consumed_kwh": 150000, "missing": [], ...}
```

Every total is the sum of one series over local days,
`heat.series_total(series, participant, from, to)`, which
`heat.measured_total()` reads too. A day counts when it is whole: a series
of a regular step (hourly, by the quarter hour) that lacks a part of the
values of a day lacks that day. A series without a regular step counts a
day with a value, and so does a cumulative register, which forgets no
energy over a silence within the period; one that runs past an edge of the
period leaves a day out, since a part of its energy belongs elsewhere: the
register is read at an edge when a reading follows it within its step (an
hour at least, a day for one without a step). An agent reads the factor as the person through the MCP server
(`heat_energy_reuse_factor`).

## What a site recovered against what it could

`heat.recovered_heat(participant, from, to)` sets the heat a participant
recovered over `[from, to)` against the heat it could recover: for each of
its waste heat recovery devices (`heat.recoveries(participant, from, to)`: type
`waste_heat`, role `source`, there in the period), the heat it handed
over (its measured `heat_energy`, summed day by day in the time zone of the
participant) and the heat it could hand over running at its design thermal
power for the whole period (`thermal_power_kw` × the hours of the period,
elapsed time). Their ratio is the capacity factor of the recovery, the
share of its design output it gave; the heat over the power, its full load
hours. Device by device, and for the site. The thermal power is the one
already written on the device; nothing is assumed. A participant without a
recovery, a recovery without a thermal power, a series missing, or a day
without a value leaves the totals unknown and is named in `missing`. It is
a read, stored nowhere. Refusals: `participant_not_found` (also for a
participant the person cannot read), `period_invalid`.

```sql
select heat.recovered_heat('<data centre>', '2026-01-12', '2026-01-15');
-- {"recovered_kwh": 18600, "recoverable_kwh": 25200, "capacity_factor": 0.7381, "hours": 72,
--  "devices": [{"name": "Liquid cooling recovery", "thermal_power_kw": 250, "recovered_kwh": 15000,
--               "recoverable_kwh": 18000, "capacity_factor": 0.8333, "full_load_hours": 60}, ...], "missing": []}
```

`heat.energy_reuse_factor()` reads the same recoveries, so that which
device counts as one is written once. An agent reads it as the person
through the MCP server (`heat_recovered_heat`), a person with
`nexgen-os heat recovered`.

## What a heat pump gives for its temperatures

`heat.carnot_cop(sink, source, efficiency)` is the coefficient of
performance of a heat pump lifting heat from a source at `source` °C to a
sink at `sink` °C, by the Carnot method: COP = efficiency × T_sink /
(T_sink − T_source), temperatures in kelvin. The Carnot coefficient is the
bound no machine passes; the second-law efficiency, between 0 and 1, says
how far from it a machine works, and is the caller's — a datasheet, a
measured seasonal performance, a study — never assumed. The temperatures a
device is designed for are already written: the sink of a heat pump is its
`supply_temperature_c`, the source that of the device it draws from.

```sql
select heat.carnot_cop(pump.supply_temperature_c, recovery.supply_temperature_c, 0.5)
from heat.devices pump, heat.devices recovery
where pump.id = '<heat pump>' and recovery.id = '<waste heat recovery>';
-- 4.29: from 30 °C to 70 °C, 343.15 / 40 × 0.5
```

It is a read, stored nowhere. Refusals: `efficiency_invalid` (outside
(0, 1]), `temperatures_invalid` (a sink not warmer than its source, a
source at or below absolute zero).

## What a MWh of heat delivered costs

`heat.levelised_cost(investment, fixed_cost, energy_cost, delivered_kwh,
discount_rate, lifetime_years)` is the levelised cost of heat by the
annuity method of VDI 2067: the investment spread over its lifetime at the
discount rate by the capital recovery factor, CRF = r (1 + r)^n / ((1 +
r)^n − 1) (1 / n at a rate of zero), plus what is paid each year to run it
and for the energy it buys (the heat bought, the electricity a heat pump
draws), over the heat delivered in a year, per MWh. With constant yearly
figures it is the discounted costs over the discounted heat. Every figure
is the caller's, in the currency of the place — a study, a quotation, a
contract — never assumed; distance and temperature come in through them:
the investment of a network is its pipes over its `length_m`, the energy
cost of a heat pump its electricity at its coefficient of performance
(`heat.carnot_cop()`, `heat.seasonal_performance()`), the heat delivered a
year of balances (`heat.balances`). It is a read, stored nowhere.

```sql
select heat.levelised_cost(30000000, 300000, 2400000, 60000000, 0.04, 40);
-- {"cost_per_mwh": 70.26, "capital_recovery_factor": 0.050523, "investment_per_year": 1515704.68,
--  "cost_per_year": 4215704.68, "shares": {"investment": 0.3595, "fixed": 0.0712, "energy": 0.5693}, ...}
```

Refusals: `cost_invalid` (a negative amount), `delivered_invalid` (no heat
delivered), `discount_rate_invalid` (outside [0, 1)), `lifetime_invalid`
(under one year). An agent reads it through the MCP server
(`heat_levelised_cost`), a person with `nexgen-os heat cost`.

## What it does not model

The route of a network and its sections come with their own migration. The heat a building needs is read by the `building` module
(`building.heating_need()`); finer physics is an engine outside, of the
`building_thermal_demand` kind (`packages/connectors/README.md`): the heat
and the cold a building needs, step by step, from its envelope, the
outdoor temperature and the set points of the caller, with
`thermal-demand-example` to copy.

## Conventions

Powers in kW thermal, energies in kWh thermal, temperatures in °C, a value
dated at the start of its interval, in UTC.

## Heat shared on a network

Heat shared is settled as electricity shared is
([0060](../../docs/decisions/0060-heat-is-a-flow-between-devices-a-network-is-a-place.md)):
the key a project applies is its engine
([0056](../../docs/decisions/0056-the-key-a-community-applies-is-its-engine.md)),
and the module reads, checks and keeps.

- the **key** is the project's attribute `heat_allocation_key`,
  `{"method": "proportional", "parameters": {}}`, with its period and its
  source, beside the `allocation_key` its electricity is shared by;
- `settleHeat()` (`src/sharing.ts`) reads the participants the network
  joins over the period, what each one gave (the measured `heat_energy` of
  its sources) and took (that of its sinks) on one grid of steps by the
  core's `aggregate()` — a day is one of the project's place, and the period
  starts at a midnight there (`stepsOf()`); before the day it joins and after
  the day it leaves a participant gives and takes nothing —, and hands them with the key, their attributes and
  the caller's `rules` to an engine of the `energy_sharing` kind, the heat
  given as the injection of the contract and the heat taken as its offtake;
- the answer is checked against physics before anything is kept, by the
  same function as electricity's (`assertPhysical()` of the core): at every
  step a participant takes from the sharing at most the heat it took and
  gives at most the heat it gave, and the network shares no more than was
  given nor more than was taken (`settlement_exceeds_physics`);
- the settlement is a row of `heat.settlements`: per participant
  `given_kwh`, `taken_kwh`, `shared_given_kwh`, `shared_taken_kwh` over the
  period, the engine's totals, its provenance (the engine and its version)
  and its inputs (the key, the rules, the series read, a tank named as not
  modelled). A computation that names a settlement (`replaces`) replaces it.

```ts
import { settleHeat } from './src/sharing.js';

await settleHeat(db, {
  networkId, from: '2026-01-12T00:00:00Z', to: '2026-01-14T00:00:00Z', step: '1 day',
  engine: { name: 'sharing_example' }, // started from NEXGEN_ENGINE_SHARING_EXAMPLE
});
// { settlementId, engine: 'sharing_example 0.3.0', sharedKwh: 180,
//   participants: { <school>: { given_kwh: 0, taken_kwh: 110, shared_given_kwh: 0, shared_taken_kwh: 104.444444 }, … } }
```

An agent settles it as the person through the MCP server
(`heat_networks`, `heat_settle`, `heat_settlements`,
[`packages/mcp`](../../packages/mcp/README.md)).

A participant with no source gives nothing, one with no sink takes
nothing; a source or a sink without one measured series, or a step where
one has no value or a part of its values, is refused by name, never filled. Refusals before an
engine starts: `network_not_found` (also for a network the person cannot
read), `period_empty`, `period_misaligned`, `key_required`,
`key_changes_in_period`, `key_outside_period`, `key_invalid`,
`engine_kind_unsupported`, `participants_missing`,
`participation_changes_in_step`, `series_incomplete`;
after it, `settlement_exceeds_physics`; then the engine's own, passed on as
they come. The value of the heat shared, in the currency of the place when
a price is handed, comes next.
