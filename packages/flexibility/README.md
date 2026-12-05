# `@nexgen-os/flexibility` — the indicators of the activations of a flexible device, MIT

The figures a producer, an aggregator or a grid operator reads of the
activations of a flexible device, as plain functions of numbers: what an
application embeds to give what the `flexibility` module of Nexgen OS gives
month by month in `flexibility.monthly()`, by the same formulas. No database,
no network, no dependency.

| Function | What it computes | The column of `flexibility.monthly()` it reproduces, and its SQL |
|---|---|---|
| `realisation()` | the realisation rate: the energy adjusted over the energy asked, of the settled activations, a ratio of the sums | `realisation` — `sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'requested_kwh')::double precision), 0)` |
| `realisationAtRamp()` | the realisation against the energy the device could reach at the ramp it declares | `realisation_at_ramp` — `sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'ramped_kwh')::double precision), 0)` |
| `capacityKw()` | the dispatchable capacity: the power the device can be asked in a direction, kW | `capacity_kw` — `(case a.direction when 'up' then d.power_up_kw else d.power_down_kw end)::double precision` |
| `remunerationPerMw()` | the revenue intensity: the remuneration of a month per MW of that capacity | `remuneration_per_mw` — `sum((s.results->>'remuneration')::double precision) / nullif(<capacity_kw> / 1000.0, 0)` |
| `total()` | the sum of one figure of the settlements, the settled ones only | `requested_kwh`, `adjusted_kwh`, `remuneration` — `sum((s.results->>'<figure>')::double precision)` |
| `monthlyFigures()` | a whole row of `monthly()` for one month, direction and currency: the activations asked and settled, then every column above | `activations`, `settled` — `count(*)`, `count(s.id)` |
| `operatingKw()` | the operating point of a generator in a bucket: a production power as it is, a production energy of the bucket turned into its mean power, kW | `operating_kw` of `flexibility.power_down_available()` — `case when q.aggregation = 'sum' then x.value / (extract(epoch from p_step) / 3600.0) else x.value end` |
| `powerDownAvailable()` | the power a generator can give up in a bucket: its operating point, capped by the power downwards the device declares, never below zero, kW | `available_kw` of `flexibility.power_down_available()` — `greatest(0, least(r.op, coalesce(v_cap, r.op)))` |

```ts
import { capacityKw, monthlyFigures, realisation, remunerationPerMw, total } from '@nexgen-os/flexibility';

// A row of flexibility.devices, and the results of the settlement of each
// activation of a month downwards — null for one not settled.
const device = { power_up_kw: 3, power_down_kw: 4 };
const june = [
  { requested_kwh: 1, adjusted_kwh: 0.8, ramped_kwh: 0.9, remuneration: 0.096 },
  { requested_kwh: 2, adjusted_kwh: 1.5, ramped_kwh: 1.9, remuneration: 0.18 },
  null,
];

realisation(june);                                                // 2.3 / 3 = 0.766667
remunerationPerMw(total(june, 'remuneration'), capacityKw(device, 'down')); // 0.276 / 0.004 = 69 per MW
monthlyFigures(device, 'down', june);                             // { activations: 3, settled: 2, … }
```

Conventions: a device is a row of `flexibility.devices` and a settlement the
`results` of a row of `flexibility.settlements`, keys in snake case, so a row
read from an installation passes as it is. Powers are in kW, energies in kWh,
a remuneration in the currency of the country of the product of its offer,
which the caller groups by as `monthly()` does; the package assumes none.
Where SQL gives null, the package gives null: a sum of no value, a division by
zero or by an unknown figure. Months, directions and currencies are the
caller's grouping: `monthly()` cuts a month in the time zone of the
participant of the device, and counts an activation in the month it starts.

## Held equal to the SQL

`packages/flexibility/tests/package.test.ts` installs the `flexibility`
module in a Postgres in memory, writes two devices, their activations up and
down under an offer and outside one, and their settlements — an activation
across midnight in Brussels, an energy adjusted below zero, a settlement
without a ramp, nothing asked, no remuneration, a capacity of zero, none
declared — and checks that every column of every row `flexibility.monthly()`
gives is the one `monthlyFigures()` gives on the same rows. It also checks
that each SQL expression quoted above is still the one the migration
writes. On two PV systems, one declaring a power downwards and one declaring
none, their production as a power and as an energy — a bucket below zero, one
at zero, one above the cap, one missing — it checks that every bucket
`flexibility.power_down_available()` gives is the one `operatingKw()` and
`powerDownAvailable()` give on the same values. The formula stays the module's: a change of
`flexibility.monthly()` fails this test until the package follows.

## What is MIT, and what is AGPL

**This package is MIT** ([LICENSE](LICENSE)): any product, open or closed,
may embed it. It depends on nothing, and a test holds it so: it fails when
the package declares a dependency or when its code imports anything but its
own files.

**The `flexibility` module of an installation is AGPL-3.0**, like the core
([`modules/flexibility`](../../modules/flexibility/README.md)): its tables,
the offers, the activations carried out as commands, their settlement
against a baseline and `flexibility.monthly()` itself.

Why the line runs there: decision
[0063](../../docs/decisions/0063-the-computations-of-a-pv-yield-are-mit.md),
the same line drawn for the computations of a PV yield, and decision
[0064](../../docs/decisions/0064-an-mit-package-reaches-no-agpl-package.md).
