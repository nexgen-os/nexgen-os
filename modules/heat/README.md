# `heat` — a source, a sink or a tank of heat is a device

Heat is an energy of the place as electricity is
([0060](../../docs/decisions/0060-heat-is-a-flow-between-devices-a-network-is-a-place.md)):
a heat pump, a boiler, a solar thermal collector, a borehole or the heat
recovered from a data centre or a process gives it; a building or a process
takes it; a tank holds it. Each is a device of the core, and this module
says, with the same id, what a heat network or a community needs of it.
Networks, balances and the settlement of heat shared, the other objects of
0060, come next.

## What it holds

| Table | What a row is |
|---|---|
| `heat.devices` | a device of any type, same id: its `role` (`source`, `sink`, `storage`), its `carrier` (`heat.carriers`), the temperatures it supplies and returns at as designed (`supply_temperature_c`, `return_temperature_c`, °C), the heat it can give or take (`thermal_power_kw`, kW thermal) and, for a tank only, what it holds (`capacity_kwh`, kWh thermal) |
| `heat.carriers` | what heat goes through: `water`, `steam`, `air`; a module or a pack adds its own |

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
thermal, positive, dated at the start of its interval), and the supply and
return temperatures it measures, `temperature` (°C). The electricity a heat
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

## What it does not model

A network and the participants it joins, the heat lost on the way, a
balance of what was given and taken, the coefficient of performance of a
heat pump, the heat shared in a community: they come with their own
migrations. The heat a building needs is read by the `building` module
(`building.heating_need()`); finer physics is an engine outside.

## Conventions

Powers in kW thermal, energies in kWh thermal, temperatures in °C, a value
dated at the start of its interval, in UTC.
