# `packages/formats/` — one MIT library per format

One npm package per file format, `@nexgen-os/<format>`, organised by format
and never by country: which formats a place uses is said by its data, never
by this directory ([0035](../../docs/decisions/0035-a-format-library-touches-no-database.md)).

Each package:

- has its own `LICENSE` (MIT), `package.json`, `README` and tests on its own
  fixtures, and can be used without Nexgen OS;
- imports nothing from Nexgen OS, opens no database connection and calls no
  network, and declares the plain shapes it reads and writes in its own
  types (`scripts/hygiene.mjs` checks it);
- carries what the file says, in the file's units and conventions,
  converted only where the format defines the conversion; reports what it
  cannot read, by name, and never corrects it.

Writing what a file holds into the model is an importer's job, in
[`@nexgen-os/core`](../core/README.md) (`src/files/`) or in the module whose
tables it fills; an exporter reads the rows back into the same shapes.

| Package | Format | Reads | Writes | Importer, exporter |
|---|---|---|---|---|
| [`homeassistant`](homeassistant/README.md) | Home Assistant registries and recorder states | floors, areas, devices, entities, states → spaces, devices, points, readings | the snapshot, no field lost | `importHomeAssistant`, `exportHomeAssistant` (`modules/building/src`) |
| [`cityjson`](cityjson/README.md) | CityJSON 2.0 (3DBAG, UrbIS, converted CityGML) | Buildings and their parts: attributes, footprint faces, semantic surfaces | LoD 1 solid, LoD 2 surfaces, attributes | `importCityJson`, `exportCityJson` (`modules/building/src`) |
| [`ifc`](ifc/README.md) | IFC4, IFC2x3 | buildings, storeys, spaces, roof faces, equipment, placed by the map conversion or the IfcSite's coordinates | — | `importIfc` (`modules/building/src`) |
| [`geojson`](geojson/README.md) | GeoJSON (RFC 7946) | features of a collection, a feature, a geometry | a FeatureCollection with its bbox | `exportGeoJson`, `importGeoJsonParticipants` (core) |
| [`weather-files`](weather-files/README.md) | EPW, TMY3 | hourly series dated at their start in UTC | EPW | `importWeatherFile`, `exportWeatherYear` (core) |
| [`parquet`](parquet/README.md) | Parquet | — | series rows | `exportSeriesParquet` (core) |
| [`evcc`](evcc/README.md) | evcc device templates (YAML) | the products a template drives, brand and model, its class and group, capabilities, uses, discovery on a local network, sponsorship | — | `importEvccCatalogue` (core) |
| [`ocpp`](ocpp/README.md) | OCPP 1.6J, 2.0.1 and 2.1 frames (Open Charge Alliance) | station identity, connector states, meter values, sessions, charging profiles, remote starts and stops and their answers | a schedule as `SetChargingProfile`, a session started or stopped from afar | `importStationLog` (`modules/charging/src`) |
| [`sunspec`](sunspec/README.md) | SunSpec Modbus (SunSpec Alliance information models, all 112 included) | the map of a device, each model's points scaled by their scale factors, repeating groups | the registers that set a writable point | — (a Modbus connector reads and writes the registers) |
| [`panond`](panond/README.md) | PVsyst PAN, OND | a module's one-diode model, an inverter's curves | — | `importProduct` (`modules/solar/src/products.ts`) |
| [`enedis-r6x`](enedis-r6x/README.md) | Enedis R63 (load curve) and R64 (index), JSON and XML | active and reactive power, voltage, index dials, each step at its start in UTC from the operator's legal time, quality letters by the caller's table | — | `collectMeterReadings` (core), through the connectors `switchgrid` and `enedis-sge` |
| [`dsmr`](dsmr/README.md) | DSMR P1 telegrams (2.2 to 5.0.2, e-MUCS) and P1M5 dongle messages | energy registers by direction and tariff, power, voltage and current by phase, the volume of a gas meter on the bus, dated by the meter's clock in UTC with the caller's zone | — | `meterSeriesOfDsmr` (core) |
| [`project-sheet`](project-sheet/README.md) | A project sheet: one table, as CSV or an .xlsx workbook | a project, its participants with their place, their meters and devices, identifiers; every unreadable cell named with its line | the sheet, read back the same | `importProjectSheet` (core, through `importProject`) |
| [`pvsol`](pvsol/README.md) | A PV\*SOL study (`.pvprj`, PV\*SOL premium) | the project, its arrays with their orientation and modules, inverters, the imported load profile at its step, losses, the simulated results in kWh | — | `importPvsolStudy` (core, through `importProject` and `describePvSystem`) |
| [`energy-bill`](energy-bill/README.md) | An energy bill: an EN 16931 invoice (`ReceivedInvoice` of `@ekwo-ai/factur-x`) and its energy facts | meter, consumption period, kWh per band, prices by band and season, network, taxes, totals reconciled | — | `importEnergyBill` (core), `estimateFromBill` (`modules/consumption/src`) |
| [`utilityrate5`](utilityrate5/README.md) | SAM `utilityrate5` electricity rates (NREL) | energy charges by period and tier, 12 × 24 weekday and weekend schedules, time-series rates, every other `ur_` input as read; the rate of each hour of SAM's year | the same inputs; an hourly year folded back to its schedules | — |
| [`ekwo-document`](ekwo-document/README.md) | The drafts Ekwo OS creates (`create_document`): sale and purchase invoices of an organisation's Ekwo company | — | the lines of a settlement as one draft per side, counterparty and currency, quantities in the unit of the price (UN/ECE rec. 20), a reference that makes sending it again harmless | `billing.record_invoice()` keeps the draft created |
| [`s2`](s2/README.md) | S2, EN 50491-12-2 (S2 JSON 1.0.0) | the 36 messages between an energy manager and a device's resource manager, checked against the schemas; a device's details, measurements in their units, forecasts dated at their start | any message, checked; a power envelope instruction from dated steps | — (a device connector's) |

The geocoders are not formats: they speak to services, which are sources,
and live with the [connectors](../connectors/README.md).
