# `packages/connectors/` — reading the outside world

Code that reaches outside the database is a **connector**, whatever language
it runs. A **source** (a vocabulary row) says what exists out there: an API,
a dataset, a register. A **connector** is the code that reads it, and, in the
core, a `connectors` row is an organisation's configured use of that code:
which source, for what, with which secret by name, its status and its last
run. Decision [0011](../../docs/decisions/0011-external-data.md).

A connector comes in one of two kinds:

- **a client of an external API**, in TypeScript: a library that implements
  one of the interfaces of [`@nexgen-os/connector`](../connector/README.md) (MIT, re-exported by
  [`@nexgen-os/core`](../core/src/connectors/interfaces.ts)) and
  answers in the core's terms, so that what it brings back lands on ordinary
  objects, attributes, documents and series, each carrying its source;
- **a program in any language** that reads one JSON request on stdin and
  answers one JSON result on stdout (pvlib in Python, the settlement and
  sharing examples): the computation of an estimate or a settlement, done by code the core calls
  without rewriting it. Decision
  [0013](../../docs/decisions/0013-a-program-connector-reads-one-request.md); the contract is
  [below](#programs-in-any-language).

## Clients of an external API

| Interface | Answers with | Lands on |
|---|---|---|
| `WeatherProvider` | forecast (with its issue time) and history of weather quantities at a point | `series` of kind `forecast` on the participant or its weather point, every issue kept; history as `measured` or `simulated` values |
| `MeterDataProvider` | readings of a meter from a grid operator's hub, by identifier and scheme | `series` of kind `measured` on the meter |
| `DeviceReadingsProvider` | series of a device from its maker's platform, an aggregator or its local interface, by its identifier in the platform's scheme | `series` of kind `measured` on the device |
| `CommandCarrier` | the answer of a device to a command of the `actions` module: the instant it acknowledged it, or why not | the command done and its value in the setpoint or command series of the device, or failed with why (`actions.report()`) |
| `ActivationProvider` | the activations an aggregator, a grid operator or an energy manager asked of the flexible devices it knows: device by identifier, direction, start and end, power asked, its reference | `flexibility.activations`, each through `flexibility.activate()` and carried out as a proposed command of `actions` |
| `PlacesProvider` | places around a point, with their external identifier, address and attributes | `participants` / `building.buildings`, `identifiers`, `attributes` with `source_code` |
| `Geocoder` (in [`@nexgen-os/connector`](../connector/README.md)) | an address ⇄ a point | the participant's address and point, with precision and source |

A meter is read at its operator's hub only under the customer's mandate:
`collectMeterReadings(db, provider, request)` asks the one check
(`grid.authorise_reading()`, refusing `mandate_missing`, `mandate_expired`,
`mandate_scope`), hands the provider the mandate and the conventions of the
hub from its pack row (`meterDataHub()`), and stores what comes back on the
meter. A provider whose source reads under mandate calls `requireMandate()`
first and refuses without one.

A device — a charger, a heat pump, an inverter, a battery — is reached
through two interfaces and nothing else
([decision 0061](../../docs/decisions/0061-a-device-connector-reads-series-and-carries-commands.md)).
Each names the identifier scheme its platform knows devices by, and the
device carries its value in `identifiers`.
`collectDeviceReadings(db, provider, request)` checks the organisation's
connector against the provider's source and stores what comes back as the
measured series of the device. `carryCommands(db, carrier, { connectorId,
until })` hands the carrier the validated commands that name the connector
and are due, the earliest first, and reports each answer through
`actions.report()`: acknowledged, the command is done and its value lands
in its series; refused, unanswered or not sent, it failed and says why
(`identifier_missing` for a device the platform cannot be told), and a
person proposes it again. A module that keeps more of a command than its
value passes its own `report`. A carrier sends what a person validated; it
never decides, and never writes a series itself.

An aggregator is reached the same way, by the identifier its platform
knows a flexible device by
([decision 0058](../../docs/decisions/0058-a-flexible-device-is-a-device-an-activation-is-a-command.md)).
`collectActivations(db, provider, { connectorId, from, to })` tells the
provider the flexible devices of the connector's organisation that carry an
identifier in its scheme — a device is declared to an aggregator by that
identifier and its row of `flexibility.devices`, nothing else — and keeps
each activation it answers through `flexibility.activate()`, with the
provider's market role and the platform's reference: checked against what
the device declares, carried out as a command proposed with `source =
'detector'`, which a person validates before a carrier sends it. An
activation answered again, same device and reference, is kept once
(`already_received`); one for an identifier of no device of the
organisation (`identifier_unknown`), without a reference
(`external_ref_required`) or refused by `activate()` writes nothing and says
why, the others are kept. What the device delivered is read from the series
of its meter, never sent back by the connector.

`storeSeries(db, target, series, { issuedAt })` writes what a weather or
meter connector returned through `store()`, the one write path of the core:
the series is found or created once on the object (another value kind or
step is refused by name), the values are converted from `series.unit` by
the core's `units` vocabulary, keep their quality, and a forecast keeps its
issue time.

One package per service, `@nexgen-os/<service>`, MIT, with its own `package.json`
and `README`; the interfaces, the standard shape of a place and `storeSeries()` come
from `@nexgen-os/core`. [`series.ts`](../core/src/series.ts) types the same calls for any TypeScript client:
`store()`, `seriesEnsure()`, and the reads `resample()`, `aggregate()`, `window()`,
`latest()`, `fill()`, `coverage()`, `forecastAt()`, `exportRows()`,
`convertUnit()` — each one call of the SQL function of the same name.

### Shipped

| Connector | Source | Licence |
|---|---|---|
| [`open-meteo`](open-meteo/README.md) | `open_meteo` — hourly forecast of temperature and irradiance, and history from the ERA5 archive (irradiance on a plane, horizontal components `ghi`, `dni`, `dhi`, temperature, wind speed), worldwide | data CC BY 4.0; the free API is for non-commercial use, a paid plan otherwise |
| [`pvgis`](pvgis/README.md) | `pvgis` — hourly energy, in-plane irradiance and temperature of a PV system over whole years (seriescalc), and its multi-year yield (PVcalc); azimuth from true north turned into PVGIS's aspect from south, hours dated at their start in UTC | free, no key, no restriction on use |
| [`switchgrid`](switchgrid/README.md) | `switchgrid` (shipped with the package) — an intermediary: the customer's consent on its page, then the operator's raw R63 files read by `enedis-r6x` into the meter's offtake, injection and reactive power, under mandate | Switchgrid's terms; not redistributable, kept as long as the consent holds |
| [`fluvius`](fluvius/README.md) | `fluvius_service_provider_api` (be pack) — the Flemish operator's API for service providers: the consent link signed on the operator's page, the mandates, and the quarter-hour offtake and injection energy of a meter, under mandate | the operator's data access contract; not redistributable, kept as long as the mandate holds |
| [`ores`](ores/README.md) | `ores_service_provider_api` (be pack) — the main Walloon operator's API for energy service providers: the consent link followed to My ORES, the mandates, and the quarter-hour offtake and injection energy of a meter the day after, with three years of history, under mandate; the answers read by the reader of `fluvius` | the operator's data access contract; not redistributable, kept as long as the mandate holds |
| [`enedis-sge`](enedis-sge/README.md) | `enedis_sge` (fr pack) — the operator's web services for a third party under contract: point search, technical data, detailed measures (the end of a step with its offset), collection orders, under mandate; a skeleton until homologation | the operator's third-party contract; not redistributable, kept as long as the authorisation holds |
| [`homeassistant-api`](homeassistant-api/README.md) | `homeassistant` (registered by the `building` module) — a household's Home Assistant, live over its WebSocket API: floors, areas, devices, entities and the recorder's states as the snapshot `@nexgen-os/homeassistant` reads, then `importHomeAssistant()` | the household's data, read with its own access token; Home Assistant is Apache-2.0 |
| [`homewizard`](homewizard/README.md) | `homewizard` (shipped with the package) — the P1 meter on the participant's own network, local API v1: the offtake and injection registers by tariff, the power and voltage of each phase, the gas and water meters of its bus; no mandate, the participant owns the dongle | the participant's data; no key, the local API enabled in the HomeWizard Energy app |
| [`zaptec`](zaptec/README.md) | `zaptec` (shipped with the package) — the cloud of Zaptec charging stations, with the owner's account: the chargers, what each reported last (power, voltage and current of each phase, operation mode), and its completed sessions, recorded by `charging.record()` with their energy as one register of the charger | Zaptec's terms; the charger owner's data, not redistributable |
| [`easee`](easee/README.md) | `easee` (shipped with the package) — the cloud of Easee charging stations, with the owner's account: the chargers, the history of their lifetime energy register and of their power, and their sessions, recorded by `charging.record()` | Easee's terms; the charger owner's data, not redistributable |
| [`mqtt`](mqtt/README.md) | `p1_port` (shipped with the package) — what a smart meter says on its P1 port, published by a dongle (a P1M5 message or a DSMR telegram) to an MQTT broker: each message placed on the meter its dongle is known by, dated by the meter clock in its participant's zone, one reading a minute written as the meter's registers, power and voltage; any MQTT client fits | the household's own data; not redistributable |
| [`nominatim`](nominatim/README.md) | `nominatim` — an address ⇄ a point on OpenStreetMap, worldwide, ISO 3166-2 regions | ODbL; the public instance wants a named user agent and one request per second |
| [`photon`](photon/README.md) | `photon` — search as you type on OpenStreetMap, worldwide | ODbL; no country filter on the server, applied on the answers |
| [`mapbox`](mapbox/README.md) | `mapbox` (shipped with the package) — a commercial geocoder, worldwide: search as you type, a full address, a point to its full address; the commercial service of the chain | Mapbox's terms: permanent geocoding (asked by default) may be stored, never redistributed; temporary geocoding may not be stored |
| [`ban`](ban/README.md) | `ban` — Base Adresse Nationale, France, house-number precision | Licence Ouverte 2.0; no key |
| [`geopunt`](geopunt/README.md) | `geopunt` — the Flemish address register | open; no key |
| [`grb`](grb/README.md) | `grb` and `dhmv` (shipped with the package) — the buildings of a place in Flanders: GRB footprints by persistent object id, their ground, eave and ridge from the surface and terrain models of DHM Vlaanderen II at 1 m, as a CityJSON model the `building` module imports | Modellicentie Gratis Hergebruik; open, no key |
| [`urbis`](urbis/README.md) | `urbis` — the Brussels address register | open; no key |
| [`icar`](icar/README.md) | `icar` — the Walloon address register | open; no key |

A national address register is a connector of the same shape, as code never
belongs in a pack: the pack names the register as a source. One connector per
region when a country keeps one register per region (`BE-VLG`, `BE-BRU`,
`BE-WAL`). `geocoderFor({ national, fallback, commercial })` of
`@nexgen-os/core` chains them: the register of the country or its regions
first, the open fallback next, the commercial one last (`geocoderChain()`
tells the two worldwide ones apart by their `sources` row: an open one may be
passed on, a commercial one, Mapbox, may not); each place says which
one answered ([decision 0009](../../docs/decisions/0009-what-applies-follows-the-region.md)).

### Finding the devices of a place on its own network

Before a device is read, it is found. [`mdns`](mdns/README.md)
(`@nexgen-os/mdns`) asks the place's local network, by DNS-SD over multicast
DNS, which instances of the service types it is given answer — name, host,
port, addresses, key=value pairs — and `matchDiscovered()` proposes, for
each, the entries of a catalogue given as data (`{ key, mdns, hostname }`)
it may be. It reads no series and writes nothing: the person installing
the device confirms which one it is, and the connector of that device reads
it. It runs on a machine of that network, never from a server elsewhere. No
source, no key, no dependency; MIT.

### Private connectors

The interfaces are the contract. A connector whose data is not open — a
commercial map or solar provider, a licensed register, a company's own data
service — is a private package that implements the same interface, ships
its `sources` rows with their licence and retention, and is listed in the
installation's configuration. The core and the pages never import it; the
data it writes says where it came from, so licence and attribution follow
the data, and `sources.retention_days` says when a cache expires.

### Planned: dashboards, warehouses and streams

Grafana, Power BI, Spark, InfluxDB, Kafka and MQTT come through three doors
— SQL, Parquet files, one message shape over a stream — and none of them gets
a copy of the model
([decision 0014](../../docs/decisions/0014-integrations-dashboards-warehouses-streams.md)).
`packages/formats/parquet` writes the files; the readers and connectors still
to come, in the order installations ask for them, are in the
[road to 1.0](../../docs/road-to-1.0.md).

## Programs in any language

Much of the open science of the world and of renewables is written in
Python (pvlib, pandapower, EnergyPlus bindings, PySAM), some in R or Julia.
Nexgen OS keeps its truth in Postgres and its logic in TypeScript, and calls
such code without rewriting it: a program connector reads one request as
JSON on stdin and writes one result as JSON on stdout. The database side
stays language-agnostic; the program never touches the database. In the
contract below the program is named by the word an estimate or a settlement records it
under, its **engine** (`inputs.engine`, and the row's `provenance`): the envelope's `engine` field,
`runEngine()`, `NEXGEN_ENGINE_<NAME>` and the refusals `engine_*`.

| Connector | Request kinds | Language | Licence |
|---|---|---|---|
| [`pvlib`](pvlib/README.md) | `pv_yield` | Python 3.9+ with pvlib, pandas, numpy | MIT (pvlib itself is BSD-3) |
| [`settlement_example`](settlement-example/README.md) | `settlement` | Python 3.9+, no dependency | MIT |
| [`sharing_example`](sharing-example/README.md) | `energy_sharing` | Python 3.9+, no dependency | MIT |
| [`thermal_demand_example`](thermal-demand-example/README.md) | `building_thermal_demand` | Python 3.9+, no dependency | MIT |

Program connectors are optional. An installation without any runs everything
else; a computation that asks for one that is not installed is refused by name
(`engine_not_found`) with the line that installs it.

### The contract (version 1)

**One request in, one result out.** Both are JSON, UTF-8. The runner writes
the request on the program's stdin and closes it; the program writes its
answer on stdout and exits. stderr is a log: the runner keeps its lines and
never parses them.

```jsonc
// in
{ "engine": "pvlib", "contract": 1, "request": { "kind": "pv_yield", ... } }
// out, exit code 0
{ "engine": "pvlib", "version": "pvlib 0.16.1", "contract": 1, "result": { ... }, "log": ["..."] }
// out, exit code 1: a refusal by name
{ "error": "weather_incomplete", "detail": "no wind speed series (wind_speed)" }
```

- `version` is what the program is, in one string: the computing library and
  its version (`pvlib 0.16.1`). It is the string an estimate or a settlement records as
  its provenance, so that a figure says which program computed it.
- `contract` is this page's version. The runner refuses an answer in
  another version (`engine_contract_mismatch`); a program refuses a request
  in a version it does not speak, with the same name.
- A refusal is `{ "error": "<named_error>", "detail": "<what to fix>" }` on
  stdout with exit code 1. The runner throws it as it is,
  `weather_incomplete: no wind speed series (wind_speed)`, like every
  refusal of the core.

**Discovery.** `{ "engine": "<name>", "contract": 1, "request": { "describe": true } }`
answers, in `result`, the versions of the program's main dependencies and
the request kinds it accepts:

```json
{ "engine": "pvlib", "version": "pvlib 0.16.1", "contract": 1,
  "result": { "dependencies": { "nexgen_pvlib": "0.3.0", "python": "3.14.7", "pvlib": "0.16.1", "pandas": "3.0.6", "numpy": "2.5.4", "scipy": "1.18.1" },
              "kinds": ["pv_yield"] }, "log": [] }
```

`describeEngine()` sends it: to check that a program is installed and
answers, and to know the engine string before a computation.

**Time and series.** Every stamp is ISO 8601 with its offset and dates the
**start** of its interval, as everywhere in the core. A series is the
`CollectedSeries` of [`packages/core/src/connectors/interfaces.ts`](../core/src/connectors/interfaces.ts), with
its unit and, when it belongs to one part of the request, that part's name:

```json
{ "quantity_code": "poa_irradiance", "value_kind": "interval", "step": "1 hour", "unit": "W/m²", "array": "South",
  "values": [{ "at": "2023-01-01T10:00:00Z", "value": 149.52 }] }
```

**Units.** The `unit` of a series is a code or a symbol of the `units`
vocabulary of the core (`kWh`, `W/m²`, `°C`): the values come in that unit and
`store()` converts them to the quantity's own, or refuses by name
(`unit_unknown`) a label the vocabulary does not hold. A caller stores what a
program answers with `storeSeries()`, without translation (`engineUnit()` of
`@nexgen-os/core` reads the ASCII spellings `W/m2` and `degC` that an earlier
release of the pvlib connector used). An `interval` value is the mean (or the total, for an
energy) over its interval; an `instant` value is read at its stamp, and a
program that needs it over an interval takes the mean of the readings at the
two ends.

**Conventions, once.** Azimuth in degrees clockwise from true north (180 is
south); tilt in degrees from horizontal; energy in kWh per interval;
power in kW; irradiance in W/m²; temperature in °C; wind speed in m/s at
the height the series says (10 m unless told otherwise); losses as
fractions, in order, each applying to what the previous ones left.

### Request kinds

A request kind is a shape, written once in TypeScript beside the runner,
that any program accepting it answers in.

- `pv_yield` ([`pvlib.ts`](../core/src/connectors/pvlib.ts)): a PV system's arrays,
  models, losses and weather in; its production, plane-of-array irradiance
  and module temperature out.
- `settlement` ([`settlement.ts`](../core/src/connectors/settlement.ts)): the contracts in force
  over a period (`from`, `to`, `step`), each with its parties, its type,
  its volume basis, its priority, its price signals
  (`SettlementPriceSignal`, read from the `price_signals` of the
  [`energy_contracts`](../../modules/energy_contracts/README.md) module) and the series its volume is read from (a
  point of the request and one of its quantities, kWh per step); the
  values of the indices a price follows (`indices`) and the rules of the
  country or the project passed as they are (`rules`). Out, the settlement
  lines of each contract: over each interval a price holds, the energy,
  the price, its currency and unit, the amount and who pays whom; the
  totals of each contract and `meta`, what the program applied. How energy
  is matched with contracts — pay as consumed, pay as produced, a cascade
  by priority — and how an index, a cap or a floor are read are the
  program's own. Amounts are not rounded to a currency's minor unit, and
  no invoice comes out of a program: a line goes to Ekwo (decision
  [0010](../../docs/decisions/0010-the-participant-is-billed-ekwo-os-keeps-the-invoice.md)).
  [`settlement-example`](settlement-example/README.md) is one to copy.
- `energy_sharing` ([`sharing.ts`](../core/src/connectors/sharing.ts)): the
  participants of a sharing over a period (`from`, `to`, `step`), each with
  its category (producer, consumer, prosumer), its attributes (`allocation_share`, `allocation_rank`…) and its
  metered `offtake_energy` and `injection_energy`, kWh per step; the
  allocation key as the project holds it (`method`, `parameters`) and the
  rules of the country or the project passed as they are (`rules`). Out,
  for each participant and step, what it received from the sharing
  (`shared_offtake_energy`) and gave to it (`shared_injection_energy`),
  what is left for its supplier and the grid (`offtake_energy`,
  `injection_energy`), the totals and `meta`. How energy is shared — in
  proportion, by fixed shares, in order, in a cascade from a site to its
  community — is the program's own; the `community` module runs it on a
  project (`modules/community/src/sharing.ts`).
  [`sharing-example`](sharing-example/README.md), in proportion to offtake,
  is one to copy.
- `building_thermal_demand` ([`thermal-demand.ts`](../core/src/connectors/thermal-demand.ts)):
  a building over a period (`from`, `to`, `step`) with its transmission
  heat transfer coefficient (`h_t_w_per_k`, as
  `building.transmission_heat_loss()` reads it) and what else the caller
  knows of it (`attributes`), the outdoor `temperature`, °C per step, the
  heating and cooling set points the caller gives (never assumed) and the
  rules passed as they are. Out, the `heating_need` and the
  `cooling_need` of each set point given, kWh thermal per step, their
  totals and `meta`: the method, what was read, what was not modelled.
  `assertThermalDemand()` checks an answer's shape before anything is
  kept (`demand_invalid`). How the need is computed — the transmission
  term, an hourly method of EN ISO 52016-1, EnergyPlus, Modelica
  Buildings — is the program's own.
  [`thermal-demand-example`](thermal-demand-example/README.md), the
  transmission term alone, is one to copy.

### Finding a program

`packages/connectors/<name>/` holds the program. The runner never guesses how to start
it: the caller gives the command (`{ command: ['python3', '-m', 'nexgen_pvlib'] }`),
or the environment variable `NEXGEN_ENGINE_<NAME>` does, as words separated
by spaces or as a JSON array when a path has a space:

```bash
export NEXGEN_ENGINE_PVLIB=".venv-pvlib/bin/python -m nexgen_pvlib"
export NEXGEN_ENGINE_PVLIB='["/opt/my tools/python", "-m", "nexgen_pvlib"]'
```

Nothing depends on a country, a locale or a language. The runner's
refusals:

| Name | When | Says |
|---|---|---|
| `engine_not_found` | no command given, or the program cannot be started | the line that installs the program |
| `engine_failed` | an exit code other than 0 without a refusal on stdout | the exit code and the last lines of stderr |
| `engine_contract_mismatch` | an answer that is not one JSON object, another contract version, another program's name, no version or no result | what was expected |
| `engine_timeout` | no answer within the time given (120 s by default) | the time; the program is stopped |

### What stays out of a program

A program never reads or writes the database: what it needs is in the
request, what it computes is in the result, and the caller stores it with
its provenance. It never calls the network unless the request says so and
the result records what was fetched: reading the weather is the job of a
client of an external API. It never writes a file outside a temporary
directory it creates and removes. Everything it decides is in its answer (`meta`):
the models it ran, the defaults it applied, the versions it used.

### Writing a program, in any language

1. Read stdin to the end; parse the envelope; answer `describe`.
2. Check `engine` and `contract`; refuse anything else with
   `engine_contract_mismatch`.
3. Dispatch on `request.kind`; refuse an unknown kind with `kind_unknown`.
4. Compute; refuse by name what cannot be computed (`weather_incomplete`,
   `model_unknown`…), never with a default the request did not ask for.
5. Write one JSON object on stdout, the series in the shape above, the
   choices in `meta`; exit 0.

The runner ([`runner.ts`](../core/src/connectors/runner.ts)) needs no change for a new program. The
fake program of the tests, [`tests/fixtures/connectors/fake.mjs`](../../tests/fixtures/connectors/fake.mjs),
is a complete one in forty lines of Node.

### Installing pvlib

```bash
python3 -m venv .venv-pvlib
.venv-pvlib/bin/pip install -e packages/connectors/pvlib
export NEXGEN_ENGINE_PVLIB=".venv-pvlib/bin/python -m nexgen_pvlib"
echo '{"engine":"pvlib","contract":1,"request":{"describe":true}}' | $NEXGEN_ENGINE_PVLIB
```

The last line answers the versions in use. Details: [`pvlib/README.md`](pvlib/README.md).

## Licence

MIT, every connector in its own folder with its own [`LICENSE`](pvgis/LICENSE).
An MIT connector reaches no package under the AGPL at run time: it imports
what it speaks from [`@nexgen-os/connector`](../connector/README.md), and
`scripts/check-licences.mjs` refuses one that brings the core with it
(`licence_crossed`). Every connector depends on the package rather than the
core; one that writes hands what it read to its caller, the core or a module
([0064](../../docs/decisions/0064-an-mit-package-reaches-no-agpl-package.md)).
