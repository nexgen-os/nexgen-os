# Changelog

Every change that a user of Nexgen OS can see, by release, under
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The project
follows [Semantic Versioning](https://semver.org/); before 1.0 a minor
release may break, and says how. How a release is cut:
[`docs/releasing.md`](docs/releasing.md).

## [Unreleased]

### Added

- A household says what its devices give, and every order respects it — module `flexibility` 0.22.0. The account of a participant writes on its device, with the consent it already gives and withdraws (`account.consent`), the most power it allows downwards or upwards: two attribute types the module publishes, `flexibility_household_down_kw` and `flexibility_household_up_kw`, kW, zero for nothing, dated by the period of the attribute. `flexibility.household_kw(device, direction, from, to)` reads the lowest over a period; `flexibility.offer_device_kw(offer, device, from, to)` takes, in one place, the lesser of what the offer allows of a device, what the device declares and what its household allows, and the split of an order (`activate_offer()`), the forecast (`offer_forecast()`) and the capacity (`offer_capacity()`, now) read it. Any activation of the device, under an offer or not, that asks more is refused `household_limit_exceeded`. No table, no column: the limit is written once, by the household, on its device. `modules/flexibility/supabase/migrations/0022_household_limit.sql`.
- An offer is never asked more at once than the volume it offers — module `flexibility` 0.21.0. `flexibility.offer_asked_kw(offer, from, to)` gives the most power asked under an offer at once over a period, from the activations whose command still holds (neither dismissed nor failed). An order on the offer (`activate_offer()`, the MCP tool `flexibility_activate_offer`), an activation of one device under it, or a change of the power an activation asks, that would take it past its volume is refused `offer_volume_exceeded`, with the power already asked and the volume; a dismissed command frees what it held. No table, no column: the volume stays written once, on the offer. `modules/flexibility/supabase/migrations/0021_offer_volume.sql`.

## [0.7.0] — 2026-12-08

The `heat` module, from a heat device to heat shared on a network and the cost of a MWh delivered; the offers of the `flexibility` module, pooled over a group, ordered, delivered and shared; API keys rotated, bound to networks and delegated to a participant; import jobs and signed webhooks; inviting a person, signing in and reaching a hosted MCP server from the command line; and `@nexgen-os/core` under MIT.

**Compatibility.** The schema moves to 0.7.0 (`supabase/migrations/20261208100000_schema_version_0_7_0.sql`). Nothing raises a floor: `nexgen-os` 0.7.0 still brings forward an installation from 0.3.0 on, and `@nexgen-os/mcp` 0.7.0 still speaks to one from 0.4.0 on. What an installation reaches only after `nexgen-os migrate` is what this release adds: `rotate_api_key()`, `restrict_api_key()`, `delegate_api_key()`, import jobs, webhooks, and the module migrations listed below. The modules that change move on: `flexibility` to 0.20.0 and the new `heat` at 0.10.0. The one change marked breaking is a licence: `@nexgen-os/core` is MIT from this version on, no code changes with it, and the versions published before keep the licence they were published under. Two packages are published for the first time, `@nexgen-os/flexibility` and `@nexgen-os/ekwo-document`.

### Added

- A household that moves to another group is no longer asked by the offers of the group it left — module `flexibility` 0.20.0. `participation_gaps()`, the one check of every activation under an offer, also names the participant of a device when the participant that offers no longer holds it (a new column `held`, false then): an activation of its device under the offer is refused `activation_outside_participation`, an order on the offer is split over the devices the group still holds, its forecast leaves the device out, and when a participant moves (`parent_id`) the commands still waiting under an offer of a group it left are dismissed as for a household that leaves, each saying why. A move inside the group changes nothing; the device stays pooled by the offer and its history is kept. No table, no column of a table: who holds whom stays written once, on the participant. `modules/flexibility/supabase/migrations/0020_move_between_groups.sql`.
- A household that leaves a pool returns to its own control, its history kept — module `flexibility` 0.19.0. When the period of a participant changes (`join_date`, `leave_date`), the commands still waiting (proposed or validated) of the activations under an offer that have not ended, asked of a device of the participant or of one it groups, are dismissed when the participant of the device, or a group between it and the one that offers, no longer takes part on their days (`participation_gaps()`, the check of every activation under an offer); each says why in its notes. The activation, its command and its settlement stay; an activation that has ended, or a command launched, done or failed, is not touched; the party the offer is made to reads the orders dismissed in `offer_orders()`. A trigger on `participants` (`flexibility.participants_left()`); no table, no column. `modules/flexibility/supabase/migrations/0019_leave_returns_local.sql`.
- The MCP tool `flexibility_offer_orders`, offered when the module `flexibility` is installed: the orders asked on an offer and where their commands stand, through `flexibility.offer_orders()` — what the party an offer is made to reads with its key after `flexibility_activate_offer`, to say whether the person validated its order. The gesture is `offerOrders()` of `@nexgen-os/core`. No migration.
- `flexibility.offer_orders(offer)`, module `flexibility` 0.18.0: the orders asked on an offer and where they stand, one row per order — the activations asked under the offer with the same reference, role and period, as `activate_offer()` keeps them: the power asked of the pool, the devices it was split over, and how many of their commands are proposed, validated, launched, done, failed or dismissed. The party an offer is made to reads it with its key (`flexibility.read`), and still reads no device, participant or command; checked once by `offer_read()`, then read as its owner. Read each time, stored nowhere (decision 0065). Refused by name: `offer_not_found`. `modules/flexibility/supabase/migrations/0018_offer_orders.sql`.
- The MCP tool `flexibility_offers`, offered when the module `flexibility` is installed: the offers the person reads, newest window first, with the country of their product and the currency of their price, of one status when named — where the party an offer is made to, with its key, starts before `flexibility_offer_forecast` and `flexibility_activate_offer`. The gesture is `listOffers()` of `@nexgen-os/core`. No migration.

- The party an offer is made to asks its orders with a key, never a household — module `flexibility` 0.17.0. A second capability of the module, `flexibility.order` (held by the presets `owner` and `editor`), asks an order on an offer. A key that holds it with `flexibility.read` (`nexgen-os key create --capabilities flexibility.read,flexibility.order`, delegated to the group that offers) asks an order through `flexibility.activate_offer()`, split over the devices of the pool as before, each share a command that is only proposed: the key validates nothing, asks no device one by one, changes no offer and still reads no household. `activate_offer()` checks the offer once (`offer_read()`), then that the person may order on it — `data.write` as before, or `flexibility.order` — else `not_allowed`, and splits the order as its owner. A member who only reads the devices is now refused as `not_allowed` rather than by a row level security error. No table, no column. `modules/flexibility/supabase/migrations/0017_offer_order_key.sql`.

- The party an offer is made to reads it with a key, never a household — module `flexibility` 0.16.0. A capability of the module, `flexibility.read` (held by the presets `owner` and `editor`), reads the offers of a participant and the figures of their pool. A key issued with it alone (`nexgen-os key create --capabilities flexibility.read`, delegated to the group that offers with `key delegate`) reads `flexibility.offers` and what `offer_capacity()`, `offer_forecast()` and `offer_delivery()` give, and nothing else of the organisation: no participant, device, series, activation or share; its capabilities all end in `.read`, so it runs read only. The three functions check the offer once, in `flexibility.offer_read()` (with `data.read` as before, or with `flexibility.read`), then read the pool as their owner; `offer_shares()` stays a read under row level security. `nexgen-os key create --capabilities <code,…>` issues a key with the codes it lists. No table, no column. `modules/flexibility/supabase/migrations/0016_offer_read.sql`.

- `nexgen-os mcp` reaches a hosted MCP server as the person signed in, with no connection string. `nexgen-os login --mcp-url <https://host/mcp>` keeps the address of the server the installation hosts with the session (`NEXGEN_MCP_URL` names it too); without `NEXGEN_DB_URL`, `nexgen-os mcp` then relays the protocol from stdio to that server, each message with the person's session, renewed on its own, so somebody invited connects an MCP client with nothing but their sign-in. With `NEXGEN_DB_URL` the server is started here, as before. The address is https only, and a request that could not be relayed is answered under its own id (`sign_in_required`, `mcp_not_reached`). `whoami --json` shows the address. No migration.

- Inviting and signing in from the command line and the MCP server, under the names of Ekwo OS. `nexgen-os member invite`, `participant invite`, `invitation list`, `invitation revoke` and `invitation accept`, and the MCP tools `invite_member`, `invite_participant`, `list_invitations` and `revoke_invitation`, call the functions the schema already had (`invite_member()`, `invite_participant()`, `revoke_invitation()`, `accept_invitations()`); nothing is sent, and a list never shows a token. `nexgen-os login` signs a person in to the installation's Supabase Auth — a code sent to their address then `login --code` with the code or the link of the e-mail, or a password in `NEXGEN_PASSWORD` — and keeps the session in their configuration directory, readable by them alone and renewed on its own; `whoami` and `logout` (this machine only) read and end it; `nexgen-os mcp` starts `@nexgen-os/mcp` over stdio as the person signed in. The gestures act as the session kept when the environment names nobody. A verified session now carries the person's address to the database (`auth.email()`), and the command line and the MCP server — over stdio and over HTTP — take the invitations open to it before they answer (`takeInvitations()` of `@nexgen-os/core`): somebody invited reads what they were invited to at their first sign-in. No migration.

- MCP tools of a flexibility offer, offered when the module `flexibility` is installed: `flexibility_offer_capacity`, `flexibility_offer_forecast`, `flexibility_offer_delivery` and `flexibility_offer_shares` read the functions of the module, stored nowhere; `flexibility_activate_offer` asks one order of the pool through `flexibility.activate_offer()`, each share a command proposed by the agent (`source = 'agent'`) that the person validates. The gestures are `offerCapacity()`, `offerForecast()`, `offerDelivery()`, `offerShares()` and `activateOffer()` of `@nexgen-os/core`.

- `flexibility.offer_forecast(offer, step)`, module `flexibility` 0.15.0: the flexibility an offer can still give over its window, bucket by bucket (15 minutes by default) — the devices that take part on the days of the bucket, the power they can give in the direction of the offer (as `offer_capacity()` reads it), the power already asked of them in that direction under any offer or none (an activation whose command was dismissed or failed holds nothing), the power still available device by device, never below zero, its energy and the energy cumulated from the start of the window: the grid on which the party an offer is made to plans its orders, never a household. A forecast, never a limit: computed each time, stored nowhere (decision 0065). Refused by name: `offer_not_found`, `step_unsupported`, `time_zone_required`. `modules/flexibility/supabase/migrations/0015_offer_forecast.sql`.

- `flexibility.activate_offer(offer, start, end, kW, …)`, module `flexibility` 0.14.0: one order on an offer, the power the party it is made to asks of the pool, split over its devices pro rata to what each that takes part on those days can give (the lesser of what the offer allows of it and what it declares), each share rounded down to the watt and to the minimum step of its device; one activation per device through `activate()`, each carried out as a command, all or none. The order is its activations, nothing else is kept (decision 0065); who takes part is read once, by `flexibility.participation_gaps()`, which the check of every activation under an offer now reads too. Refused by name: `offer_not_found`, `offer_not_accepted`, `activation_period_invalid`, `offer_capacity_undecided`, `activation_power_invalid`, `activation_step_invalid`. `modules/flexibility/supabase/migrations/0014_offer_order.sql`.

- `flexibility.offer_shares(offer, method)`, module `flexibility` 0.13.0: the share of each participant in what an offer delivered, one row per participant whose devices were asked under it — the activations, the devices, the settled ones, the energy asked and adjusted, the realisation rate and the remuneration at the price of the offer, in the currency of the country of its product: what whoever offers a pool rewards each household for. The rows sum to `flexibility.offer_delivery()`; computed each time, never typed (decision 0065). Refused by name: `offer_not_found`, `baseline_method_unknown`. `modules/flexibility/supabase/migrations/0013_offer_shares.sql`.

- `flexibility.offer_delivery(offer, method)`, module `flexibility` 0.12.0: what an offer delivered, read each time from the activations asked under it and their settlements of one baseline method (`meter_before_meter_after` by default) — the activations asked and the devices they were asked of, the activations settled, the energy asked and adjusted, the realisation rate against the power asked and against the ramp, and the remuneration at the price of the offer, in the currency of the country of its product: the one figure of a pool the party an offer is made to settles, never a household. A total computed each time, never typed (decision 0065). Refused by name: `offer_not_found`, `baseline_method_unknown`. `modules/flexibility/supabase/migrations/0012_offer_delivery.sql`.

- `flexibility.offer_capacity(offer)`, module `flexibility` 0.11.0: the power an offer can give in its direction, kW — the sum over the devices it pools of the lesser of what the offer allows of each (`max_kw`) and what the device declares in that direction, null when one device says neither, zero without a device — with the number of devices and the volume offered: the one figure the party an offer is made to reads of a pool. A total computed each time, never typed (decision 0065). Refused by name: `offer_not_found`. `modules/flexibility/supabase/migrations/0011_offer_capacity.sql`.

- What an offer may ask of each device it pools, module `flexibility` 0.10.0: `max_kw` of `flexibility.offer_devices`, kW in the direction of the offer, as the participant that offers decides it for each household of its pool — zero gives nothing, a household that withdrew its consent; empty leaves what the device declares. An activation under the offer that asks more is refused `activation_power_invalid`, the name an activation asking more than its device declares already carries, also when its power is changed afterwards. Written once, on the row that pools the device. `modules/flexibility/supabase/migrations/0010_offer_device_limit.sql`.

- An activation under an offer is asked of a participant that takes part, module `flexibility` 0.9.0: the participant of its device, and each group between it and the participant that offers, has joined and not left its project on the days the activation starts and ends — `join_date` and `leave_date` of the core, in the time zone of its place, the leave day included, as `community` reads them. A household that left its supplier's pool, or has not joined it yet, is not asked; nothing is added, the period is written once, on the participant. Refused by name: `activation_outside_participation`, `time_zone_required`. `modules/flexibility/supabase/migrations/0009_activation_in_participation.sql`.

- An offer of a group pools the devices of the participants it groups, module `flexibility` 0.8.0 (decision 0058): the households of a supplier or the buildings of a campus offered as one, for a product too large for any of them. The pool is the group the core already holds — a participant without a place that groups others of its project — and no table is added: who is in the pool is written once, on the participant. A device of a participant the group holds, at any depth, joins its offer, in the country of the product; a group has no place, so its offer is in the country of its project (`flexibility.offer_country()`); an activation under the offer is asked of one of its devices, as for any offer. Refused by name: `offer_device_foreign` (a device outside the group), `offer_product_country` (a device or a group outside the country of the product). Worked on a group of two households, one through a street it groups, with a household of another project and one abroad kept out. `modules/flexibility/supabase/migrations/0008_pooled_offers.sql`.

- The power a generator can give up, in `@nexgen-os/flexibility`: `operatingKw(value, aggregation, stepSeconds)` reads the operating point of a bucket — a production power as it is, a production energy turned into its mean power — and `powerDownAvailable(operating, device)` caps it by the power downwards the device declares, never below zero, each the formula of a column of `flexibility.power_down_available()`. An application shows the available power from the production it already reads, without an installation and without a second formula. A test holds every bucket equal to the SQL on two systems, one declaring a cap and one declaring none, from a power and from an energy series, with a bucket below zero, at zero, above the cap and missing. The SQL is unchanged. `packages/flexibility`.

- A webhook, an event pushed signed to an organisation's https address ([0068](docs/decisions/0068-an-event-is-read-from-what-happened-and-pushed-signed.md)): `webhooks` names the address, the events it wants among `event_types` (`import_job.done`, an import job with no line left queued) and the name of its signing secret in the installation's vault (`secret_ref`), as whoever holds `members.manage`. An event is read from what happened, never stored: `webhook_events_due()` reads those an address has not received yet, and `deliverWebhooks()` of `@nexgen-os/core` posts each as JSON `{ id, type, occurred_at, data }`, signed in `Nexgen-Signature: t=<seconds>,v1=<HMAC-SHA256 hex of "<t>.<body>">`, recording each attempt in `webhook_deliveries` (`record_webhook_attempt()`); one refused is tried again after 1, 2, 4, 8 then 16 minutes, then given up. `verifyWebhookSignature()` checks a signature on the receiving side. As the MCP tools `create_webhook`, `list_webhooks` and `delete_webhook`, and the commands `nexgen-os webhook create|list|delete|deliver`, the last resolving a `secret_ref` from its environment. Refusals: `webhook_url_https`, `webhook_events_required`, `event_type_unknown`, `webhook_secret_required`, `webhook_unknown`. `supabase/migrations/20261205100000_core_webhooks.sql`.

- An import job, for a file too long to import in one call: `submit_import_job(organisation, project, lines)` queues the lines of an ndjson file — one participant per line, with its place, time zone, identifiers, meters and devices, as the description of a project gives one — to join one project, as whoever holds `data.write` on the organisation, and answers at once with the job; a line that is not one JSON object fails there, `line_unreadable`. `runImportJob()` of `@nexgen-os/core` writes the queued lines in the order of the file through `importProject()`, each in its own savepoint, so a line refused keeps its named refusal and the others are written, and a line written again finds what it wrote; `maxLines` bounds a run, and two runs never take the same line. `import_job_status()` counts the lines — queued, running or done, never stored — and the failed lines are rows of `import_job_lines` with their refusal, which keep their outcome (`import_line_processed`). As the MCP tools `submit_import_job`, `run_import_job` and `import_job`, and the commands `nexgen-os job submit|run|show`. Refusals: `import_project_required`, `import_lines_required`, `import_job_unknown`. `supabase/migrations/20261205000000_core_import_jobs.sql`.

- A key delegated to one participant, for the app of a final customer: `delegate_api_key(key, participant)` sets `api_keys.participant_id`, as whoever holds `members.manage`, signed in (a null participant lifts it; one of another organisation is refused as `api_key_participant_outside`); `use_api_key()` puts the participant in the claims and `row_has_capability()` answers only for a row of that participant or of a participant it groups, so the organisation's other participants and its projects stay out of reach. A rotation carries the delegation, and `list_api_keys()` returns it. As the MCP tool `delegate_api_key` and the command `nexgen-os key delegate <id> [--participant <id>]`, through `delegateApiKey()` of `@nexgen-os/core`. `supabase/migrations/20261204020000_core_api_key_participant.sql`.

- A key used from the networks its owner names: `restrict_api_key(key, networks)` sets `api_keys.allowed_networks` (`cidr[]`, an empty list for anywhere), as whoever holds `members.manage`; `use_api_key(secret, address)` is told the address of the client by the surface and refuses a restricted key from another address (`api_key_address_refused`) or where no address is known (`api_key_address_unknown`). The MCP server over HTTP gives the address of the connection, or the one its host trusts behind a proxy (`clientAddress` of `HttpOptions`); the command line and stdio know none. A rotation carries the networks, and `list_api_keys()` returns them. As the MCP tool `restrict_api_key` and the command `nexgen-os key restrict <id> [--networks <cidr,…>]`, through `restrictApiKey()` of `@nexgen-os/core`. `supabase/migrations/20261204010000_core_api_key_networks.sql`.

- A key replaced without a gap: `rotate_api_key(key, overlap)` issues a new key through `create_api_key()` with the name, organisation and capabilities of the one it replaces and the same lifetime from now — a key for 90 days is replaced by a key for 90 days, a key without an expiry by one without — acting as the person who rotates it, its secret shown once; the old key stays valid for the overlap (one day when none is named, never longer than it already was), then `use_api_key()` refuses it as `api_key_expired`. The new key names the key it replaced (`api_keys.replaces`, returned by `list_api_keys()`); a key is replaced once (`api_key_rotated`), a negative overlap is refused (`api_key_overlap_invalid`). As the MCP tool `rotate_api_key` and the command `nexgen-os key rotate <id> [--overlap <interval>]`, through one gesture of `@nexgen-os/core`, `rotateApiKey()`. `supabase/migrations/20261204000000_core_api_key_rotation.sql`.

- The limits of a request, one figure each: `@nexgen-os/core` exports `MAX_ROWS` (1000, the rows one list returns, PostgREST's `max_rows`) and `MAX_VALUES` (100 000, the values one write sends and `window()` reads by default), which the gestures, the MCP tools `list_*` and `store_series` now read instead of their own copies. [`docs/usage.md`](docs/usage.md) says them with the defaults of each list, why writing again is safe, how often to read what changed and what the installation decides; `tests/limits.test.ts` fails when the page, `supabase/config.toml`, the schema's `window()` or the Python client say another figure.
- The reference of the REST API's functions as OpenAPI 3.1: [`docs/openapi/`](docs/openapi/) holds one document per schema — `nexgen` and each of the fifteen modules, 203 functions — read from a database installed with every module: each function a signed-in person may execute, as `POST /rpc/<name>` with its schema in the `Content-Profile` header, its named arguments and their types, the ones without a default required, what it returns and its comment, and a refusal pointing to [`docs/refusals.md`](docs/refusals.md). `tests/openapi.test.ts` writes them (`-u`) and fails when one is behind the migrations, when a callable function is overloaded or has an argument without a name.
- The catalogue of the named refusals of the database: [`docs/refusals.md`](docs/refusals.md) lists the 310 names the schema of the core and of its fifteen modules raise — each with the functions that raise it and what the text after the name says to do, `…` for the value put in at the time — written by `node scripts/refusals.mjs` from the migrations, the one source. `tests/refusals.test.ts` fails when the page is behind them, when a refusal of a migration does not start with a name in snake case, or when a name `AGENTS.md` tells an agent to read is raised nowhere. AGENTS.md, the docs index and the installer's guide point to it.
- From zero to a first series, a page and two commands: [`docs/first-series.md`](docs/first-series.md) walks from an installation to a value read back — an owner issues a key that writes, the key creates a project, a participant with its time zone and a meter, sends four quarter-hours and reads them as one hour — each step as a command of `nexgen-os`, a tool of the MCP server, a call of the Python client and a call of the REST API. `nexgen-os series store --values <file.json> …` sends values `[{ at, value }]`, dated at the start of their interval, through `storeSeries()`, the gesture of the tool `store_series`; `nexgen-os series read --series <id> --from --to --step` reads a series per bucket of a regular step through `readSeries()`, as `read_series` does. `packages/cli/tests/first-series.test.ts` plays the page: 0.25 + 0.30 + 0.20 + 0.25 kWh read as 1.00 kWh between 08:00 and 09:00 UTC, four samples of four, and the same file sent again into the same series.
- `@nexgen-os/ekwo-document`, MIT and without dependency: the lines of a settlement written as the drafts Ekwo OS creates — the arguments of its `create_document` — a sale invoice of the organisation's Ekwo company to a contact it sells to, a purchase invoice from a contact it buys from, one document per side, counterparty and currency, one line per contract and interval, its quantity in the unit the price is quoted per (UN/ECE recommendation 20) and the tax code `billing.tax_of()` names. Each document carries a `client_ref` made of the settlement and its key, so that a settlement sent again returns the drafts Ekwo OS holds instead of a second invoice, and the engine's amount, which Ekwo's untaxed total reads back. A line it cannot place is named, never corrected: `line_without_the_organisation`, `line_within_the_organisation`, `ekwo_counterparty_missing`, `unit_not_known`, `total_negative`. On one database holding both cores, in every layout of Ekwo OS, a month of two lines becomes one draft through Ekwo's own `create_document`, 95 untaxed and 5.70 of tax at BE-S-06, refused when sent again, and recorded by `billing.record_invoice()` with its settlement. `packages/formats/ekwo-document`.
- The heat and the cold a building needs, as an engine contract: the request kind `building_thermal_demand` (`packages/core/src/connectors/thermal-demand.ts`) sends a building's transmission heat transfer coefficient as `building.transmission_heat_loss()` reads it, the outdoor `temperature` on one grid of steps and the set points the caller gives; an engine answers `heating_need` and `cooling_need` in kWh thermal per step, only for the set points given, with its method and what it did not model. `assertThermalDemand()` checks an answer before anything is kept (`demand_invalid`). `thermal_demand_example` (`packages/connectors/thermal-demand-example`, pure Python, MIT) answers it with the transmission term alone, to be copied and replaced by an hourly method of EN ISO 52016-1, EnergyPlus or Modelica Buildings. Worked by hand: 250 W/K, set points 20 and 26 °C, four hours at −2, 4, 21 and 28 °C, 9.5 kWh of heating and 0.5 of cooling.
- `@nexgen-os/flexibility`, MIT and without dependency: the indicators of the activations of a flexible device as plain functions, each the formula of a column of `flexibility.monthly()` — the realisation rate (`realisation()`, `realisationAtRamp()`), the dispatchable capacity in a direction (`capacityKw()`), the remuneration per MW of it (`remunerationPerMw()`), the sums of the settlements (`total()`) and a whole row of the month (`monthlyFigures()`). A device is a row of `flexibility.devices` and a settlement the `results` of a row of `flexibility.settlements`, read as they are; where SQL gives null, so does the package. A test installs the module in memory and holds every column of every row of `monthly()` equal to the package on the same rows — an activation across midnight in Brussels, an energy adjusted below zero, no ramp, nothing asked, no remuneration, a capacity of zero or none. The SQL is unchanged. `packages/flexibility`.
- The cost of a MWh of heat delivered, as the person: the MCP tool `heat_levelised_cost` and the command `nexgen-os heat cost` read `heat.levelised_cost()` through one gesture of `@nexgen-os/core`, `heatLevelisedCost()`, from the amounts the person gives. Worked by hand: 70.26 per MWh for 30 000 000 over 40 years at 4 %, 300 000 of upkeep, 2 400 000 of heat bought and 60 000 MWh a year; 90 per MWh at a rate of zero.
- The cost of a MWh of heat delivered, a read of the `heat` module (0.10.0): `heat.levelised_cost(investment, fixed_cost, energy_cost, delivered_kwh, discount_rate, lifetime_years)`, the levelised cost of heat by the annuity method of VDI 2067 — the investment times the capital recovery factor, plus the yearly fixed and energy costs, over the heat delivered in a year, per MWh, with the share of each. Every figure is the caller's, in the currency of the place. Stored nowhere. Refused by name: `cost_invalid`, `delivered_invalid`, `discount_rate_invalid`, `lifetime_invalid`. Worked by hand: 30 000 000 over 40 years at 4 %, 300 000 of upkeep and 2 400 000 of heat bought a year, 60 000 MWh delivered, 70.26 per MWh; equal to the discounted costs over the discounted heat. `modules/heat/supabase/migrations/0010_levelised_cost.sql`.
- The heat a site recovered, as the person: the MCP tool `heat_recovered_heat` and the command `nexgen-os heat recovered --participant <id> --from <iso> --to <iso>` read `heat.recovered_heat()` through one gesture of `@nexgen-os/core`, `heatRecovered()`, under the person's row level security. Worked by hand: 180 kWh recovered of 10 kW × 48 h = 480, 0.375, 18 full load hours.
- The heat a site recovered against what its recoveries could give, a read of the `heat` module (0.9.0): `heat.recovered_heat(participant, from, to)` sets, for each waste heat recovery device of the participant, its measured `heat_energy`, summed day by day in its time zone, against its design `thermal_power_kw` times the hours of the period, and gives the capacity factor of each recovery and of the site, and its full load hours. The thermal power is the one already written on the device. A participant without a recovery, a recovery without a thermal power, a series missing, or a day without a value leaves the totals unknown and is named. Stored nowhere. Refused by name: `participant_not_found`, `period_invalid`. The recoveries of a participant are one read, `heat.recoveries()`, which `heat.energy_reuse_factor()` now reads, its figures unchanged. Worked by hand over three winter days: 18 600 kWh recovered of 25 200, 0.7381. `modules/heat/supabase/migrations/0009_recovered_heat.sql`.
- The figures of the heat module as commands of `nexgen-os`, as the person: `heat balance` and `heat balances`, `heat performance` and `heat reuse`, the gestures of `@nexgen-os/core` the MCP server's heat tools call (`balanceHeat()`, `heatBalancesOf()`, `heatSeasonalPerformance()`, `heatEnergyReuseFactor()`), so a command and a tool cannot disagree. Worked by hand on the same district loop: 30 kWh lost of 180 supplied, 2.25, 0.10.
- The figures of the heat module on the MCP server, as the person: `heat_balance` computes what a network supplied, delivered, stored and lost over a period (`heat.balance()`, kept in `heat.balances`, `balanceHeat()` of `@nexgen-os/core`) and returns the balance kept, `heat_balances` reads them back (`heatBalancesOf()`); `heat_seasonal_performance` (`heatSeasonalPerformance()`) and `heat_energy_reuse_factor` (`heatEnergyReuseFactor()`) read the measured seasonal performance factor of a heat device and the energy reuse factor of a participant, stored nowhere. Each calls the module's own function: no figure is computed twice. Worked by hand through the server on two winter days of a district loop: 180 kWh supplied, 150 delivered, 30 lost (16.67 %); the recovery's heat pump 180 kWh for 80, 2.25; the data centre 180 kWh handed over for 1 800 drawn, 0.10.
- The heat module on the MCP server: `heat_networks` (the heat networks of a project and the participants each joins, `heatNetworksOf()` of `@nexgen-os/core`), `heat_settlements` (`heatSettlementsOf()`) and `heat_settle`, the computation `heat.settle` of `modules/computations.ts`: an agent settles the heat shared on a network as the person, by the key of the project and the sharing engine the person configured (`NEXGEN_ENGINE_<NAME>`). Worked by hand through the server: 140 kWh shared over two days, the school 140 of its 150 kWh.
- Heat shared on a network, settled by the key of its project, in the `heat` module (0.8.0, the last object of decision 0060): `settleHeat()` (`modules/heat/src/sharing.ts`) reads what each participant a network joins gave (the measured `heat_energy` of its sources) and took (that of its sinks) on one grid of steps, hands them with the project's `heat_allocation_key` (a new attribute type, beside the `allocation_key` of electricity) to an engine of the `energy_sharing` kind, and keeps in `heat.settlements` what each one gave, took and shared, with the engine's version as provenance and the series read as inputs; a tank is named as not modelled. The physical check of an engine's answer, `assertPhysical()`, moves from the `community` module to `@nexgen-os/core`, one function for electricity and heat. Refused by name: `network_not_found`, `key_required`, `series_incomplete`, `settlement_exceeds_physics` and the refusals of a sharing. Worked by hand on two winter days of a district loop: 180 kWh of waste heat shared, the school 104.444444 of its 110 kWh, the flats 75.555556 of their 80. `modules/heat/supabase/migrations/0008_settlements.sql`.
- The coefficient of performance of a heat pump as a function of its temperatures, a read of the `heat` module (0.7.0): `heat.carnot_cop(sink, source, efficiency)`, by the Carnot method, efficiency × T_sink / (T_sink − T_source) in kelvin; the second-law efficiency is the caller's, never assumed. Stored nowhere. Refused by name: `efficiency_invalid`, `temperatures_invalid`. Worked by hand: from 30 °C to 60, 70 and 80 °C at 0.5, 5.55, 4.29 and 3.53. `modules/heat/supabase/migrations/0007_carnot_cop.sql`.
- A tank in the balance of a heat network, in the `heat` module (0.6.0): `heat.balance()` now gives the heat supplied, delivered, stored and lost, lost = supplied − delivered − stored (EN 15316-4-5). What a tank stored is `heat.storage_change(device, from, to)`: its measured `charge_level` (percent of its capacity, the core's quantity) stamped at the end minus stamped at the start, times `heat.devices.capacity_kwh`, negative when it released heat. A tank without a capacity, without one measured level series or without a level at either instant is named and leaves the losses unknown; a balance of a network with a tank, which said it as not modelled, now names what it lacks. Provenance `heat.balance 0.6.0`. Worked by hand: a 2 000 kWh tank from 60 % to 75 % on the district loop, 9 000 kWh supplied, 8 100 delivered, 300 stored, 600 lost, 6.67 %. `modules/heat/supabase/migrations/0006_storage_in_balance.sql`.
- The energy reuse factor of a data centre, a read of the `heat` module (0.5.0): `heat.energy_reuse_factor(participant, from, to)`, EN 50600-4-6 (ISO/IEC 30134-6), ERF = E_reuse / E_DC — the measured `heat_energy` of the participant's waste heat recovery devices over its measured `consumption_energy`, read along the one path of `participant_series()`, both summed day by day in its time zone. A participant without a waste heat device, a series missing, or a day without a value leaves the factor unknown and is named; a sub-metered device is never the whole consumption. Stored nowhere. Refused by name: `participant_not_found`, `period_invalid`. The sum of one series over local days is one read, `heat.series_total()`, which `heat.measured_total()` now reads, its figures unchanged. Worked by hand: 15 000 kWh of heat handed over for 150 000 kWh drawn through two meters, 0.10. `modules/heat/supabase/migrations/0005_energy_reuse_factor.sql`.
- The seasonal performance factor of a heat pump, a read of the `heat` module (0.4.0): `heat.seasonal_performance(device, from, to)`, the measured `heat_energy` of a heat device over its measured `consumption_energy`, both summed day by day in the time zone of its participant. A series missing, more than one, or a day without a value leaves the factor unknown and is named. Stored nowhere. Refused by name: `device_not_found`, `period_invalid`. `heat.balance()` and it share one read of a measured total, `heat.measured_total()`; the provenance of a balance is now `heat.balance 0.4.0`, its figures unchanged. Worked by hand: 9 000 kWh of heat for 3 000 kWh of electricity, 3.00. `modules/heat/supabase/migrations/0004_seasonal_performance.sql`.
- What a heat network supplied, delivered and lost, the first figure of the `heat` module (0.3.0, decision 0060): `heat.balance(network, from, to, method)` reads the measured `heat_energy` series of each source and sink of the participants a network joins, day by day, and keeps in `heat.balances` the heat supplied, delivered and lost, in kWh and in per cent of the supply, by the method `supply_minus_delivery` (EN 15316-4-5), with its provenance and its inputs. A source or a sink without one measured series, or with a day without a value, is named and leaves the figures unknown; a tank is said as not modelled. Refused by name: `network_not_found`, `method_unknown`, `period_invalid`. Worked by hand on three winter days of a district loop: 9 000 kWh supplied, 8 100 delivered, 900 lost, 10 %. `modules/heat/supabase/migrations/0003_balances.sql`.
- Heat networks in the `heat` module (0.2.0, decision 0060): `heat.networks`, a heat network of a project with its carrier, its design supply and return temperatures and the length of its pipes, and `heat.network_participants`, the participants of that project it joins; `heat.network_devices(network)` reads the sources, sinks and tanks of those participants from their heat devices, removed devices left out. A role stays on its device and the losses of a network are a figure, never a column. Refused by name: `participant_outside_project`, `network_not_found`. Worked by hand on a district loop joining a data centre, a school and a block of flats. `modules/heat/supabase/migrations/0002_networks.sql`.
- The `heat` module (0.1.0), its first object (decision 0060): `heat.devices`, a source, a sink or a tank of heat, a device of any type with the same id — its role, the carrier it works through (`heat.carriers`: water, steam, air), its design supply and return temperatures, its thermal power and, for a tank, its capacity; the device types `solar_thermal`, `waste_heat` and `thermal_storage` beside the heat pump, the boiler and the geothermal system of the core; and the quantity `heat_energy`, the heat a device gave or took in kWh thermal, a series of the device. The rated power of a device stays its nameplate's, never copied as its thermal power. Refused by name: `device_not_found`, a capacity on a device that is not a tank. `modules/heat/supabase/migrations/0001_heat.sql`.
- `flexibility.monthly(device, from, to, method)`, module `flexibility` 0.7.0 (decision 0058): what the activations of a device gave, month by month — the activations asked and settled, the energy asked and adjusted, the realisation rate, against the power asked and against the ramp the device declares, the remuneration in the currency of the country of the product of its offer, and the remuneration per MW of the power the device can be asked in that direction. A read of the activations, their settlements and the device: nothing new is stored. A month is cut in the time zone of the participant of the device, and an activation counts in the month it starts. Refused by name: `device_not_flexible`, `period_invalid`, `baseline_method_unknown`, `time_zone_required`. Worked by hand on a system in Brussels whose activation at 00:30 local time on 1 June counts in June. `modules/flexibility/supabase/migrations/0007_monthly.sql`.

### Changed

- `@nexgen-os/enedis-sge` speaks the services of the operator's catalogue of homologation cases for third parties, SGE 26.11 (November 2026), which a connector of 0.6.0 could not pass: detailed measures are asked in v3.0 (`consulterMesuresDetailleesV3`, the direction as `sens`, the customer's agreement as `cadreAcces` `ACCORD_CLIENT`, points read as `<points>`, the `<mesure>` of v2.0 still read), and `orderCollection()` sends `CommandeServicesAccesDonnees` v1.0, the access-to-data order that replaced the retired `CommandeCollectePublicationMesures` — a load curve (`CDC`) published every day until the end of the customer's agreement. An access starts on the day it is ordered: the `from` of an order is now optional, accepted and not sent, so a caller of 0.6.0 compiles unchanged. `SGE_HOMOLOGATION_URL` is `https://sge-homologation-ws.enedis.fr`, the host the operator moved its web services to in September 2024, and a service may carry a SOAPAction that is not its operation's name (`SgeService.action`). Still a skeleton until homologation: how a v3.0 answer dates a step on a real point is confirmed there, and refused by name until then if it differs.
- `@nexgen-os/core` is MIT, with its own `LICENSE` in `packages/core`: an application, open or closed, reads and writes a Nexgen OS database with the same functions as the command line and the MCP server without taking the AGPL. The core schema, the modules, the packs, the installer and the MCP server stay AGPL-3.0; versions of `@nexgen-os/core` published up to 0.5.1 keep the licence they were published under. `scripts/check-licences.mjs` judges the core as an MIT package and refuses it the day it reaches an AGPL one (`licence_crossed`). No code changes. Decision [0066](docs/decisions/0066-the-core-package-is-mit.md).

### Fixed

- `--project-ref` finds the session pooler of a project again when the first pooler tried refuses it with `tenant/user postgres.<ref> not found`, the sentence Supabase's pooler answers since December 2026 beside `Tenant or user not found`. Before, `nexgen-os` stopped on that sentence for a project held by the other generation of poolers; a connection string in `NEXGEN_DB_URL` or `--db` was not affected.

## [0.6.0] — 2026-11-29

The `flexibility` module; the heat loss and the heating need of a building; what the energy taken from the grid costs, by the segment of each participant; the power cap and the derogation to the distance of an energy sharing operation; one installed power and one path to the series of a participant; a device that moves through the works by named transitions; and the connectors that no longer bring the AGPL core with them.

**Compatibility.** The schema moves to 0.6.0 (`supabase/migrations/20261128030000_schema_version_0_6_0.sql`). Nothing raises a floor: `nexgen-os` 0.6.0 still brings forward an installation from 0.3.0 on, and `@nexgen-os/mcp` 0.6.0 still speaks to one from 0.4.0 on. What an installation reaches only after `nexgen-os migrate` is what this release adds: `set_device_status()`, `installed_power()`, `participant_series()`, the derogation attribute type, and the module migrations listed below. The modules that change move on — `battery` 0.5.0, `building` 0.6.0, `community` 0.7.0, `consumption`, `kpis` and `solar` 0.6.0, and the new `flexibility` at 0.2.0 — and the packs `be` 0.5.0, `de` 0.2.0, `es` 0.6.0, `fr` 0.7.0, `it` 0.3.0 and `nl` 0.3.0. Several figures move on purpose; each entry under *Changed* says what moves.

### Added

- `flexibility.settle()` gives the remuneration of an activation asked under an offer, module `flexibility` 0.6.0 (decision 0058): the energy it adjusted, never below zero, at the price per MWh of its offer, in the currency of the country of its product; the price and the currency are kept in the inputs of the settlement, and stay written once, on the offer and the country. Worked by hand: 1 kWh adjusted at 120 per MWh is 0.12. `modules/flexibility/supabase/migrations/0006_remuneration.sql`.
- `flexibility.offers` and `flexibility.offer_devices`, with `flexibility.products`, module `flexibility` 0.5.0 (decision 0058): an offer of a participant pools its flexible devices for a product its pack publishes — a vocabulary of the module, with its country, its direction, its minimum volume and its source, no product in code — in a window, with a volume and a price per MWh in the currency of the country of the product, read from `countries` and never written twice. `flexibility.activate()` takes the offer an activation is asked under, last and optional, and checks it: accepted, one of its devices, its direction, inside its window. Refused by name: `offer_product_country`, `offer_direction_invalid`, `offer_volume_invalid`, `offer_device_foreign`, `offer_not_accepted`, `activation_outside_offer`. `modules/flexibility/supabase/migrations/0005_offers.sql`.
- `flexibility.settle()` reads the ramp the device declares, module `flexibility` 0.4.0 (decision 0058): beside the power asked, each interval of a settlement gives the power the device could reach at its ramp (`ramped_kw`, the mean of the lesser of the power asked and the ramp times the minutes since the start, `flexibility.ramped_kw()`), and the settlement the energy it could adjust (`ramped_kwh`) and the realisation against it (`realisation_at_ramp`). Nothing new is stored: the ramp stays a column of the device. Worked by hand on a PV system that reaches the power asked after 20 minutes. `modules/flexibility/supabase/migrations/0004_settle_at_ramp.sql`.
- `flexibility.settle(activation, series, method, step)` and `flexibility.settlements`, module `flexibility` 0.3.0 (decision 0058): what an activation delivered, read from a measured power or energy series of the device or of a meter of its participant against a baseline named by the method the literature cites it by, `meter_before_meter_after` (NAESB), the mean power of the interval just before the activation. Kept once per activation and method, with its provenance and inputs: the power delivered interval by interval in the direction asked, the energy asked and adjusted (kWh), the deviation from the power asked (kW and per cent) and the realisation rate. Refused by name: `activation_not_found`, `baseline_method_unknown`, `delivery_series_required`, `step_unsupported`, `baseline_values_required`, `delivery_values_required`. Worked by hand on a PV system curtailed and a heat pump read at the meter of its roof. `modules/flexibility/supabase/migrations/0003_settlements.sql`.
- `flexibility.activate(device, direction, start, end, kW, …)` and `flexibility.activations`, module `flexibility` 0.2.0, which now requires `actions` (decision 0058): an activation asked of a flexible device by a grid operator, an aggregator or an energy manager, with who asked, in which role and under which reference, checked against what the device declares (power in its direction, minimum step, shortest and longest activation) and carried out as a command of `actions` on the setpoint series of power of the device at its start. Refused by name: `device_not_flexible`, `direction_invalid`, `activation_period_invalid`, `activation_duration_invalid`, `activation_power_invalid`, `activation_step_invalid`. `modules/flexibility/supabase/migrations/0002_activations.sql`.
- The `flexibility` module (0.1.0), its first object and its first figure (decision 0058): `flexibility.devices`, what a device of any type can be asked, with the same id — the power above and below its operating point, its ramp, its minimum step, the shortest and longest activation and the notice it needs; and `flexibility.power_down_available(series, from, to, step)`, the power a generator can give up bucket by bucket, its operating point read from its production series (power, or energy turned into its mean power) and capped by the power downwards it declares. Nothing is stored. Refused by name: `production_series_required`, `device_not_found`, `step_unsupported`. Worked by hand on a 10 kW PV system over a morning. `modules/flexibility/supabase/migrations/0001_flexibility.sql`.
- `building.transmission_heat_loss(building)` and `building.heating_need(building, temperature series, from, to, base)`, reads of the `building` module (0.6.0): H_T, the sum of area times thermal transmittance over the faces of a building facing outside, in W/K (EN ISO 13789, direct term), each face with its share; and the transmission heat need of a period by the degree-day method, H_T x the heating degree-days of `weather.degree_days()` x 24 h, in kWh. A face facing outside without its figures, or a face that does not say which side it faces, leaves the coefficient unknown and is named; thermal bridges, the ground, unheated spaces, ventilation and gains are said as not modelled. Nothing is stored. Worked by hand on three topologies: a detached house, an apartment block between two neighbours over an unheated cellar, and the office of example 7 before and after its facades are insulated, which now carries the areas of its faces. `modules/building/supabase/migrations/0004_heat_loss.sql`.
- What the energy taken from the grid costs, four indicators of the `kpis` module read from the country packs: `offtake_cost` (energy plus grid fees and taxes, VAT excluded), its parts `offtake_energy_cost` (the energy price of the participant's segment) and `offtake_grid_fees_and_taxes` (the band of its segment), and `offtake_excise` (`electricity_excise` of its segment, a part of the grid fees and taxes, never added to them). The template `offtake_cost_breakdown` puts them month by month beside `scope2_location_based` and `scope2_market_based`. Where a pack declares no excise or no emission factor (`be`), the indicator is refused by name, `parameter_missing`. Three golden cases check them on the pack's own rows: a household in Belgium, a household and a business in France. `modules/kpis/supabase/migrations/0004_offtake_cost.sql`.
- The energy prices and the network costs and taxes of Italy in the pack `it` 0.3.0, read on the Eurostat datasets: `energy_price_household` 180.0 €/MWh (2024 and 2025), `energy_price_business` 126.7 and 131.2, `grid_fees_and_taxes` 139.3 and 133.2 for a household, 90.6 and 91.3 for a professional participant. The indicators valued at a price give a figure in Italy in place of `parameter_missing`.
- The emission factor of grid electricity (`grid_co2_factor`) in the packs `es` 0.5.0, `it` 0.2.0 and `nl` 0.2.0, each the publisher's own yearly figure: Red Eléctrica's factor of the electricity generated in Spain (0.10305 kg/kWh in 2024, 0.10839 from 2025), ISPRA's factor of the electricity consumed in Italy (0.1926 kg/kWh, 2024), the CBS factor of the electricity produced in the Netherlands (0.20 kg/kWh, 2024). `co2_avoided` and `scope2_location_based` give a figure there in place of `parameter_missing`; `be` still decides none.
- `@nexgen-os/mqtt` writes the gas, water or heat meter of a P1 port's bus on the meter its own equipment identifier names, in the stream's scheme: its volume at the stamp it sent, `meterSeriesOfDsmr(readings, { channel })`. A meter of the bus no object carries is said as `bus_meter_unknown` among the problems of the message. `@nexgen-os/dsmr` names those meters in `bus`, by channel, device type and equipment identifier.
- `set_device_status(device, status, day)`, a gesture of the core: a device moves from `planned` to `installed` or `in_service` (the day it leaves `planned` is its installation date), from `installed` to `in_service` or `out_of_service` (it failed its commissioning), from `in_service` to `out_of_service` and back, on a day that has come, under the rights of the person. Any other move is refused by name (`device_status_invalid`, `device_day_invalid`, `device_retired`, `not_allowed`); `removed` stays `retire_device()`'s. `actions.progress()` reads the status it writes.
- `setDeviceStatus()` of `@nexgen-os/core`, the tool `set_device_status` of `@nexgen-os/mcp` and `nexgen-os device status <id> --status installed|in_service|out_of_service [--on yyyy-mm-dd]`: the same gesture from a field tool, an agent or a terminal, answering the device's status and installation date.
- `community.check_power(project, day)`: the installed power of an energy sharing operation, the sum of `installed_power()` of its producers and prosumers, against `sharing_max_power_kw` resolved by `parameter_of()` at the place of each participant taking part, the project's own value first, the smallest applying (module `community` 0.7.0, `modules/community/supabase/migrations/0006_power_cap_by_place.sql`).
- The power cap of a collective self-consumption in the pack `fr` 0.7.0: `sharing_max_power_kw` of an `fr_acc` is 5000 kW on the mainland and 500 kW in the non-interconnected zones, from 6 March 2025 (order of 21 February 2025). `community.check_power()` gives a French operation its cap in place of nothing; a cap granted by derogation (10 MW for an operation of public bodies with a municipality or an EPCI) is recorded on the project with its decision.
- `solar.power_warnings(device)` names what does not add up in the power of a PV system, without refusing it: an array whose `kwp_dc` differs by more than 1 % from its modules times their unit power (`kwp_not_modules`), a participant whose PV systems carry more than its roof, carport and ground faces times `pv_power_per_area` (`kwp_over_roof`).
- `battery_end_of_life_capacity`, a parameter of the `battery` module (0.5.0): the share of its usable capacity a battery keeps after `battery_lifetime` years. Said, a sizing fades the capacity linearly to it and dispatches each year again at what is left; not said, no fade is counted and the inputs say so.
- `economics.degradationPctPerYear` of `solar.size()` and of the tool `solar_size`: the yearly loss of output from ageing, in percent a year (0 to 5).
- `@nexgen-os/connector`, MIT: what a connector speaks — `Point`, `CollectedSeries`, `WeatherProvider`, `Fetch` and `azimuthFromSouth()`; `Address`, `Place`, `Precision`, `SearchOptions`, `Geocoder` and `SourceRow`; the meter data hub, its mandate and `requireMandate()`; `readMeterFile()` and `meterSeriesOfR6x()`, an operator's R63 or R64 file as the series of a meter, and `meterSeriesOfDsmr()`, the readings of a P1 port as the series of a meter, moved from the core; `MeasuredObjects`, what a connector that streams readings asks of its caller, which `measuredObjects(db)` of the core gives; `ChargerReading` and `ChargingSessionRecord`, what a charging station's connector read of a charger; `GestureError` and `refusalCode()` — as types and pure functions, its dependencies `@nexgen-os/solar` for the type of a series point, `@nexgen-os/enedis-r6x` for the operator's files and `@nexgen-os/dsmr` for a P1 port, all MIT. The core re-exports every name, so a caller that imported them from `@nexgen-os/core` keeps them. Decision [0064](docs/decisions/0064-an-mit-package-reaches-no-agpl-package.md).
- `self_consumption_savings`, an indicator of the `kpis` module: the savings by self-consumption at the energy price of the participant's segment, the household price for a residential participant and the business price for a professional one, plus the grid fees and taxes. A parameter variable of an indicator may name, by segment, the attribute type read in its place (`by_segment`), chosen by `kpis.parameter_by_segment()`; a project whose participants differ in segment reads the parameter the variable names, and the figure says so in its fallbacks. `modules/kpis/supabase/migrations/0003_segment_price.sql`.
- An importer of the history of a WeSmart Database, table to table into the core (`packages/core/src/files/wesmart-db.ts`). `planWesmartImport()` is pure: organisations, projects, participants with their place (`participants.address`, `postal_code`, `city`, `latitude`, `longitude`, `country`), the meter each carries (`participants.smart_meter_id`, in the scheme the grid operators of its country issue, `meterSchemesOf()`) and the devices behind it (`devices.participant_id`, unchanged), every row it does not write refused by name with its table and its id, every value it does not carry counted by its column. `importWesmartHistory()` writes a plan through `create_organisation()`, `create_project()`, `join_project()`, `declare_meter()` and `install_device()`, acting as the person; a second import writes nothing again.
- The identifier scheme `imported_row` (`<database>:<table>:<id>`), recorded on an object in the statement that creates it, so that an importer finds what it already wrote (migration `20261128000000_core_imported_row`).

### Changed

- A derogation to the distance of an energy sharing operation is a decision recorded on the project (module `community` 0.6.0, pack `fr` 0.6.0). The 10 and 20 km the French order on collective self-consumption grants by the density class of the municipalities, on request to the minister, are `sharing_max_distance_derogation_m`, a new attribute type of the core, never applied by itself; `sharing_max_distance_m` is the pack's 2 km, or the project's own attribute once the derogation is granted, with the decision as its source. `community.check_perimeter()` says beside the distance it read what a derogation may grant (`derogation_m`, `derogation_from`), when every participant's place allows one. **What moves:** an `fr_acc` project in peri-urban or rural municipalities that records no derogation is held to 2 km, and a settlement leaves out the members beyond it; record the derogation granted on the project to keep 10 or 20 km. The golden case `acc_rural` records its derogation; its figures do not move. `nexgen-os migrate` applies `supabase/migrations/20261127000000_core_sharing_derogation.sql`, `modules/community/supabase/migrations/0005_derogation.sql` and the new version of the pack `fr`.
- `grid_fees_and_taxes` is chosen by the segment of the participant: the packs `be` 0.5.0, `de` 0.2.0, `es` 0.6.0, `fr` 0.5.0 and `nl` 0.3.0 hold, beside the household band (`nrg_pc_204_c`, band KWH2500-4999), the non-household band the business price already comes from (`nrg_pc_205_c`, band MWH2000-19999, network costs and taxes, VAT excluded) under the condition `{"segment": "professional"}`. `parameter_of()` gives a professional participant, and every segment refining it, its own band: 92.9 €/MWh in Belgium in 2025 where the household reads 199.5, 59.2 in France, 56.5 in Spain, 132.2 in Germany, 123.6 in the Netherlands. **What moves:** the self-consumption savings of a business, a public entity or an association, and the gain of a battery behind it, are valued at those figures; a residential participant, and a project read as a whole, keep the household band. No attribute type is added; `nexgen-os migrate` brings the new versions of the packs installed.
- The energy community report reads `self_consumption_savings`, the savings at the price of each participant's segment, in place of `self_consumption_savings_household`: a business of a community is valued at the business price. The two indicators by price stay.
- The installed power of a participant or a project is read from its devices, and no longer entered beside them ([0065](docs/decisions/0065-a-value-is-written-once.md)). `installed_power(object, at)` of the core sums the rated powers of the electricity-producing devices (the type `generator` and its refinements) that are not removed at that moment, behind a participant or behind the participants of a project. `parameter_of(…, 'installed_power')`, the indicators `specific_yield` and `performance_ratio` and a condition on `installed_power` read it through `attribute_at()`; the attribute declared by hand is read only where no device carries a power. **What moves:** a participant whose declared attribute differs from its devices now answers its devices, and the parameters an indicator read say so. `nexgen-os migrate` applies `supabase/migrations/20261123000000_core_installed_power.sql`; nothing stored changes.
- The rated power of a PV system is its peak DC power, one figure (module `solar`). The system's `kwp_dc` is the sum of its arrays of reality when they carry a power, the device's `rated_power_kw` is what the module describes, and the database keeps them equal; writing another figure on the device or on the system is refused, `power_from_arrays`. `solar.system_kwp()` reads the device's rated power last, so a system installed with its power alone computes a yield and its indicators. `nexgen-os migrate` applies `modules/solar/supabase/migrations/0006_one_power.sql` where `solar` is installed: a system described with two figures takes its arrays', then its own, and the migration says how many moved. No column goes.
- The payback and the net present value of a PV sizing count the ageing of the modules: year t produces the first year's curve times (1 − d/100)^(t−1), split again step by step, and the payback is the years the gains take to cover the cost, up to 100. A sizing not told the rate counts none and says `degradation_not_counted` in its new `warnings`; a rate outside 0 to 5 is refused, `degradation_out_of_range`. Provenance `solar-size-0.4.0`.
- The tilt of a PV array goes from 0 (flat) to 90 (vertical); `pv_arrays_tilt_range` refuses more. Arrays already past 90 are kept, and a change of one asks for its tilt first. `nexgen-os migrate` applies `modules/solar/supabase/migrations/0007_units_and_bounds.sql`.
- Every figure of a PV system, an array, a battery and a battery product says its unit on its column, in the catalogue and the REST API: a name ending in `_pct` a percent, a share without it a ratio from 0 to 1, the band of state of charge in percent of the usable capacity. Nothing is renamed. `modules/battery/supabase/migrations/0003_units_and_fade.sql`.
- A settlement of energy sharing applies the perimeter of the operation (module `community` 0.5.0). Where the rules of the places say one, `settleSharing()` checks it on the first day of the period: a consumer outside it is left out of the sharing (`outside_perimeter`), a producer or a prosumer outside it is kept and named (`producer_outside_perimeter`), one that cannot be decided is kept and named (`perimeter_undecided`); a power above the cap of the rules is named (`power_over_cap`). The result and the settlement carry these `warnings`, its inputs what was checked. **What moves:** a settlement that shared with a participant outside the perimeter no longer does; the golden cases `cer_same_substation` (`be`), `cer_bologna` (`it`), `autoconsumo_colectivo_madrid` (`es`) and `acc_rural` (`fr`) settle without it, worked again by hand. `modules/community/supabase/migrations/0004_power_cap.sql`.
- The consumption of a participant is read along one path ([0065](docs/decisions/0065-a-value-is-written-once.md)). `participant_series(participant, quantity, kind, from, to)` of the core chooses the series an amount of a participant is read from, and both `consumption.curve()` and the indicators (`kpis.series_of()`) read it: measured first, its own, else its meters' (added up), else its devices'; the latest estimate of each object; a device's consumption is never its participant's whole; the simulated energy of a planned device adds to the participant's estimate; a figure an indicator wrote back is never read; only series holding values in the period count. **What moves:** a participant whose only measured consumption is a device's sub-meter is read from its estimate, by the curve and by the indicators alike; two estimates of one period no longer add up in an indicator; a planned heat pump's simulated consumption enters the participant's estimate; `consumption.curve()` answers `bucket, value, series` (each series read with its kind, as `solar.curve()`) in place of `series_id, kind`, and `consumption.curve_series()` the list of `series_id, kind`; the inputs of a PV sizing name the consumption series as `series`. `nexgen-os migrate` applies `supabase/migrations/20261124000000_core_participant_series.sql`, `modules/consumption/supabase/migrations/0003_one_curve.sql` and `modules/kpis/supabase/migrations/0002_one_path.sql`; nothing stored changes.
- The golden cases `school_pv` and `pv_farm_injection` of `fr` and the PV cases of `be`, `de` and `nl` enter the power once, on the device.
- `@nexgen-os/open-meteo` and `@nexgen-os/pvgis` depend on `@nexgen-os/connector` instead of `@nexgen-os/core`: an application that embeds them no longer brings the AGPL core with them. Their exports do not change.
- So do the geocoders `@nexgen-os/ban`, `geopunt`, `icar`, `mapbox`, `nominatim`, `photon`, `urbis`, and `@nexgen-os/grb`; the meter data hubs `@nexgen-os/enedis-sge`, `fluvius` and `ores`; `@nexgen-os/homewizard` and `@nexgen-os/homeassistant-api`. So does `@nexgen-os/switchgrid`.
- `@nexgen-os/easee` and `@nexgen-os/zaptec` no longer reach the core, and no longer write: `readEasee(connector, window)` and `readZaptecSessions(connector, window)` replace `collectEasee()` and `collectZaptecSessions()` and return what they read as a `ChargerReading`, which `recordCharger(db, { organisationId, deviceId }, reading)` of the `charging` module writes as before: each session once through `charging.record()`, each series `measured` on the charger with the connector's source. A caller of `collectEasee(db, cloud, request)` now calls `recordCharger(db, { organisationId, deviceId }, await readEasee(cloud, { chargerId, from, to }))`; the result names the series of the charger, `series`, in place of the `energy` of `collectZaptecSessions()`.
- `@nexgen-os/mqtt` no longer reaches the core: `p1Stream(objects, options)` takes the `MeasuredObjects` its caller gives in place of a database, and `registerP1PortSource(db)` goes. A caller of `p1Stream(db, options)` now calls `p1Stream(measuredObjects(db), options)`, and `registerSource(db, P1_PORT_SOURCE)` once; what the stream finds, refuses and writes does not change.
- `scripts/check-licences.mjs` refuses an MIT package of this repository that reaches an AGPL one at run time (`licence_crossed`), outside the connectors listed in `STILL_CROSSING`, a list that only shrinks (`licence_crossing_listed`) and is now empty.

## [0.5.1] — 2026-11-21

### Fixed

- 0.5.1 completes 0.5.0 on npm. The release run of 0.5.0 stopped on a test of the `weather` module that held only in the time zone of the machine that ran it, after the new packages of 0.5.0 were on the registry and before the others; 0.5.1 is the same code with that test corrected, and every package is published at it. Nothing changes for an installation: no migration, the schema stays 0.5.0.

## [0.5.0] — 2026-11-21

Three country packs, `de`, `it` and `nl`; the `forecast` and `energy_contracts` modules; `@nexgen-os/solar`, the computations of a PV yield under MIT; a project imported from a description, a spreadsheet or a PV\*SOL study; documents published as they were; P1 meters, charging stations and the Flemish and Walloon grid hubs read by new connectors. One change breaks a direct caller: `readPan()` of `@nexgen-os/panond` (under *Changed*).

**Compatibility.** The schema moves to 0.5.0 (`supabase/migrations/20261121100000_schema_version_0_5_0.sql`). Nothing raises a floor: `nexgen-os` 0.5.0 still brings forward an installation from 0.3.0 on, and `@nexgen-os/mcp` 0.5.0 still speaks to one from 0.4.0 on, so a 0.4.x installation keeps working with the packages of 0.5.0 before it migrates. What it reaches only after `nexgen-os migrate` is what this release adds: `aggregate()` (and `settleSharing()` of `community`, which now adds up through it), `series_retain()`, `publish()` and `withdraw()`, the schema `published`, and the module migrations listed below. The modules that change move to 0.5.0 — `actions`, `billing`, `building`, `solar`, `weather`, and the new `energy_contracts` and `forecast` — the packs `de`, `it` and `nl` start at 0.1.0 and `be` moves to 0.4.2; `fr` and `es` do not change.

### Added

- `@nexgen-os/solar`, MIT: the computations of a PV yield as plain functions with no dependency — the PVWatts DC model, the Faiman cell temperature, the Finkelstein-Schafer typical year, the local standard years, and `exceedanceLevels()` with the normal quantile under it — for an application that embeds them without the AGPL. The `solar` module stays AGPL and computes with the package; a test fails when the package reaches an AGPL package. Decision [0063](docs/decisions/0063-the-computations-of-a-pv-yield-are-mit.md).
- A PV\*SOL study imported: `@nexgen-os/pvsol` (MIT) reads the `.pvprj` file PV\*SOL premium saves — the project, its arrays with their tilt, their azimuth clockwise from north and their modules, the inverters, the load profile the designer imported at its own step, the losses, and the results PV\*SOL simulated in kWh and °C — naming what the study lacks or what disagrees inside it, never correcting it; the weather file it carries is licensed and never read. `importPvsolStudy()` in `@nexgen-os/core`, and `nexgen-os project import --file <study.pvprj> --country <cc>`, write the project and its participant with its inverters through `importProject()`, and the PV system with one array per face through `describePvSystem()` of the `solar` module; imported again, it finds what is there. Refusals: `pvsol_unreadable`, `pvsol_incomplete`. `requireModule()` of the core is exported.
- `@nexgen-os/mqtt`: the readings of P1 dongles received from an MQTT broker as the series of the meters they read. `p1Stream()` places each message — a P1M5 message or a DSMR telegram — on the meter or the device its dongle is known by, in an identifier scheme the installation names, dates it by the meter clock in the time zone of that participant, keeps one reading a minute and writes the batches through `meterSeriesOfDsmr()` and `storeSeries()` under the source `p1_port`; `listen()` ties it to any MQTT client that subscribes and emits `message` events, and no broker library is shipped. A message it cannot place is refused by name (`identifier_unknown`, `identifier_ambiguous`, `object_not_measured`, `time_zone_required`, `identifier_missing`) and the stream goes on. MIT.
- `geojson-export.1.json`, the JSON Schema of the document `exportGeoJson()` writes, shipped in `@nexgen-os/core` (`schema/`): every property of a project, a participant, its ground, buildings, surfaces and devices with its type and meaning, the `nexgen_os` member (schema version, moment, open or not, sources with their licences, objects withheld), and the properties an open export never carries (`address_line1`, `address_line2`, `serial_number`, `metadata`). A citizens' portal or an open-data catalogue checks the file it receives against it; the tests validate every export against it, so the export and its schema change together.
- The schema the public reads ([0015](docs/decisions/0015-publications.md)): `published.documents`, the publications not withdrawn — what the document was, its licence, its sources with their licences, its version, its date, its sha256 and the name of the organisation that published it, without any identifier of the organisation, its document or its people. It is the only relation the anonymous role may read; PostgREST serves it once `published` is listed among the exposed schemas. `nexgen-os migrate` applies `supabase/migrations/20261121000000_core_published_schema.sql`; nothing that exists changes.
- `weather.degree_days(series, from, to, base, kind)`: the heating or cooling degree-days of each local day of a temperature series, a weather point's or a participant's own, by the mean daily temperature method, against a base the caller gives (none by default), the day cut in the series' time zone; a day without values has none. It refuses `base_required`, `degree_day_kind_unknown`, `series_not_found`, `temperature_required` and `time_zone_required`. `nexgen-os migrate` applies `modules/weather/supabase/migrations/0003_degree_days.sql` where `weather` is installed.
- `system_loss`, the aggregate loss of a PV system, a parameter of the `solar` module resolved by `parameter_of()` from the system up to the organisation and the country, with PVGIS PVcalc's 14 % at the generic level ([0055](docs/decisions/0055-a-parameter-is-resolved-once-from-the-country-down-to-the-device.md)); an estimate records it in `inputs.system_loss` and in its loss chain.
- A `pvgis_like` yield estimate without years reads every year PVGIS covers and gives their mean annual.
- `nexgen-os solar estimate`: a PV system at a point and its yield by month, in one command, as a person — the mean of every year PVGIS covers unless `--year` names one, the system loss given by `--loss` set on the participant; `describePvSystem()` in the core and the MCP tool `solar_describe_system` describe a system and its arrays as the `solar` module reads them.
- `importGeoJsonParticipants()` of `@nexgen-os/core`: the participants of a GeoJSON FeatureCollection — the export's, or any file whose features carry its properties — join a project at their place, with their category, address, time zone and identifiers. The file is attached to the project with its checksum and imported once (`already_imported`), whole or not at all; a feature without a name or a country refuses it by its index (`name_required`, `country_required`).
- After `init`, an organisation and the people in it are commands, run as a person under row level security: `nexgen-os organisation create` (the person becomes its owner), `member add`, `member list`, `member role` and `member remove`, through `create_organisation()`, `add_member()`, `set_member_role()` and `remove_member()`, and as `createOrganisation()`, `listMembers()`, `addMember()`, `setMemberRole()` and `removeMember()` of `@nexgen-os/core`. `init` names them in what to do next, and the installer's README follows an installation with them.
- `aggregate(series[], from, to, step, time_zone?)`, a read of the core: several series of one quantity that adds up — the meters of a community, the registers of one participant — summed bucket by bucket, each read as `resample()` reads it (a register by its consumption), with the count of series that held a value in each bucket so that a missing one shows instead of a smaller total. Days are cut in the time zone the series share, or the one given; it refuses `quantities_differ`, `quantity_not_summable` (a power, a temperature, a state) and `time_zone_required` (series in several time zones). `aggregate()` of `@nexgen-os/core` calls it. `nexgen-os migrate` applies `supabase/migrations/20261028000000_core_series_aggregate.sql`.
- `@nexgen-os/utilityrate5`, a format library for the electricity rates of SAM (NREL): the `ur_` inputs of its `utilityrate5` module read into plain rates — energy charges by period and tier, the 12 × 24 weekday and weekend schedules, time-series buy and sell rates, every other input as read — and written back to the same inputs; `hourlyRates()` gives the rate of each hour of SAM's year, and `rateFromHourly()` folds an hourly year back into its schedules, or keeps it as time-series rates when no schedule holds it. No database, no currency named.
- `docs/demo/compared.ts`: the yield of one PV system by several methods of the `solar` module (PVGIS, PVWatts, PVWatts computed by an engine such as pvlib), month by month in the participant's local year, and the gap of each month and of the year against the first method or against another tool's report (PVsyst, PV*SOL) given with its source. The case of a roof in Brussels in 2023 is published in `docs/demo/README.md` and held by a test on recorded answers.
- `@nexgen-os/dsmr`: what the P1 port of a smart meter says, read into plain values — the DSMR telegram (2.2 to 5.0.2, and the Belgian e-MUCS variant) and the JSON message of the open P1M5 dongle. Each value says what it measures from its OBIS code (energy, power, voltage, current, volume), in which direction (offtake or injection), on which phase and in which tariff register, in the unit the meter writes; the reading is dated by the meter's clock, local time with its season letter, in UTC with the zone the caller gives, never by the time it was received. The CRC16 of DSMR 4 and 5 is checked; every object is kept as written; problems by name (`crc_mismatch`, `time_missing`, `season_mismatch`…). MIT, no database, no network.
- `meterSeriesOfDsmr()` in `@nexgen-os/core`: the readings of a P1 port as the series of a meter, ready for `storeSeries()` — the energy registers as cumulative `offtake_energy` / `injection_energy` series named by tariff, the power and the voltage as instants by phase, and with `channel` the volume of a gas, water or heat meter of the bus at the stamp it sent. A reading that cannot be dated or whose checksum does not match is left out and said in `skipped`; a stream is never refused for one bad telegram.
- Georeferenced models in the `building` module, 0.5.0 ([0008](docs/decisions/0008-the-building-module-describes-what-is-built.md)): `building.models` holds a model of a building or a ground — an IFC, a CityJSON, a glTF, a point cloud — by the address, format, size and checksum of its file, never its bytes, and places it by data: its frame (an EPSG code, or a local frame at its origin with true north up), its origin in WGS 84, the heading of its +Y axis, its scale, the length of a model unit, its up axis, its vertical datum, its bounds and the source's georeferencing block as it came. `building.model_to_world()` places any geometry of a model in WGS 84 and `building.model_footprint()` gives the plan of its bounds; `building.add_model()` refuses `model_host_kind`, `model_origin_required`, `crs_unknown` and `already_imported` (one checksum, one model of an organisation). `addModel()` writes one from `placementOfIfc()` or `placementOfCityJson()`, and `@nexgen-os/ifc` gives its placement as values (`georeference.placement`) and the box its meshes fit in (`bounds`). An IFC and a CityJSON of one house land as two models of its building, on its footprint to the centimetre.
  **From 0.4.0.** `nexgen-os migrate` applies `modules/building/supabase/migrations/0002_models.sql` where `building` is installed; nothing that exists changes.
- Three country packs, each version 0.1.0 and certification `community` (checked by the toolchain, read by no professional of the country yet), each needing the `grid` module and carrying its golden scenarios: `de`, Germany (seed `13_pack_de.sql`); `it`, Italy (seed `14_pack_it.sql`, the reduced VAT for individuals only); `nl`, the Netherlands, its twelve European provinces and their municipalities (seed `15_pack_nl.sql`). `npx nexgen-os init --packs de,it,nl` installs them; nothing changes for an installation that does not name them.
- The `forecast` module: a series of the core forecast by a method of `forecast.methods`, over a horizon, from a history (`forecast.forecasts`). `forecast.issue()` writes the forecast as known at a time into a forecast series of the same object, through `store()` with its issue time: every step after the last value observed, up to the horizon; an issue in the past is a backtest. `forecast.accuracy()` gives the mean absolute error, root mean square error and bias of a forecast against its series, at a horizon. The module ships the two benchmarks every forecast is measured against, `naive` and `seasonal_naive` ([README](modules/forecast/README.md)).
- An account opened by an invitation: `before_user_created(event)`, the
  Before User Created hook of Supabase Auth, lets in the email address an
  open invitation was sent to, and the installation's first person while
  no organisation has a member, and refuses every other sign-up as
  `invitation_required`. It does nothing until the installation enables it
  (docs/access.md).
- A weather point keeps a time zone, and `weather.time_zone_of(series)` gives it to the series of the point: `resample(s, from, to, '1 day', weather.time_zone_of(s))` cuts the days and the months of a point's temperatures or irradiance where its participants live. Until now no participant owned these series, and their days were refused as `time_zone_required`. `weather.point_for()` gives a new point the participant's time zone, and a point without one the first a participant brings; migration `0002_point_time_zone` fills the points already there from the participants that read them, and `nexgen-os migrate` applies it.
- Raw values are kept as long as the place decides (decision 0007): the attribute type `series_retention`, an ISO 8601 duration (P3Y) set on a series, an object above it, the organisation or as a pack's default, and `series_retain()`, which removes the values older than it, cut at the hour in UTC, and keeps the hourly and daily rollups, so that `resample()` reads the same days afterwards. A series without a retention keeps every value; forecast issues are not touched; a duration that is not ISO 8601 is refused as `retention_invalid`. For the installation's service role or a pg_cron job, not the API roles (migration `20261103100000_core_series_retain`).
- A document an owner publishes is kept as it was published ([0015](docs/decisions/0015-publications.md)): `nexgen.document_publications`, one row per version published, with a copy of the document, its licence, the sources it draws on with their licences, its date, its publisher and the sha256 the database writes (`publication_digest()`). `publish(document, licence, sources)` and `withdraw(publication)` are its gestures, held by the new capability `publications.manage` of the owner preset; `publish()` refuses `license_required`, `checksum_required`, `source_unknown` and `source_not_redistributable`, and the withdrawal is the only change a publication takes. The anonymous role reaches none of it; the schema the public reads comes next.
- A project described as data — its participants with their place, the meters they carry, the devices behind them and the identifiers each is known by elsewhere — is written into an organisation through the gestures of the schema (`importProject()` in `@nexgen-os/core`, `nexgen-os project import --file <description.json> [--dry-run]`, the MCP tool `import_project`). Each object is looked for first, by an identifier it carries, then by what names it in its parent; the same description written again creates nothing and adds only what is new, so the import of another system is replayed as often as that system changes. A dry run writes nothing and lists what would be created. Refusals by name: `name_required`, `country_required`, `scheme_required`, `identifier_required`, `device_type_required`, `identifiers_disagree`, `meter_carried_elsewhere`.
- A project as one table a spreadsheet saves: `@nexgen-os/project-sheet` (MIT) reads a project sheet — one row per meter or device of a participant, columns from its published `template.csv`, the separator taken from the header so a comma, a semicolon or a tab all read — names with its line every cell it cannot read and writes projects back as a sheet that reads the same. `importProjectSheet()` in `@nexgen-os/core` gives each project of it to `importProject()`, `nexgen-os project import --file <sheet.csv>` and the MCP tool `import_project_sheet` call it. A sheet with a cell it cannot read is refused before anything is written: `sheet_unreadable` with each problem and its line, `sheet_empty`.
- The project sheet read straight from the `.xlsx` workbook a spreadsheet keeps (`readProjectWorkbook()`, `nexgen-os project import --file <sheet.xlsx>`): the first worksheet or the one named, dates from their serial numbers, and an identifier the spreadsheet stored as a number and rounded reported as `number_rounded`, never given.
- The workbook of a project sheet handed by an agent: the MCP tool `import_project_sheet` takes it in base64 (`workbook`) beside the text of a CSV (`sheet`), and the worksheet that holds the sheet by its name (`worksheet`); `nexgen-os project import --worksheet <name>` and `importProjectSheet(…, { worksheet })` name it too. What the workbook reader refuses comes back by its name, `workbook_unreadable` or `sheet_not_found`; a worksheet named beside a CSV is refused as `worksheet_without_workbook`, a sheet given twice or not at all as `sheet_required`.
- `nexgen-os doctor` names `billing_keys_missing` when Ekwo OS shares the database and the `billing` module holds no foreign key to it yet, as after installing Ekwo OS second; `nexgen-os migrate` (or `billing.reference_ekwo()`) adds them. Until now the doctor said nothing, and the keys stayed missing until someone remembered the statement.
- The scene of a place, `placeScene()` of `@nexgen-os/viewer` (not published yet): the sites of a participant, its buildings raised from their elevation to their height and its models with the matrix that places each one, in one local frame of metres, read as the person who opens it under row level security. A model's matrix is read from `building.model_to_world()`, never again from its file; nothing is written. Refuses `participant_not_found`, `place_required` and `module_not_installed`.
- `@nexgen-os/fluvius`: the Flemish operator's API for service providers as a meter data connector. `consentLink()` gives the page where the customer signs, `mandates()` and `mandateStatusOf()` follow the mandates, and `readings()` gives the quarter-hour `offtake_energy` and `injection_energy` of a meter by its EAN, under the mandate `grid.authorise_reading()` returns. Sandbox secret or live certificate (`clientAssertion()`), secrets given by the caller from the vault.
- Pack be 0.4.1: the source `fluvius_service_provider_api` and the conventions of the Fluvius hub (`meter_data`: zone, quarter hours, quality table), with the guide it cites.
- `@nexgen-os/ores`: the main Walloon operator's API for energy service providers as a meter data connector. `consentLink()` gives the page of My ORES the customer follows, `mandates()` and `oresMandateStatus()` follow the mandates of a reference, and `readings()` gives the quarter-hour `offtake_energy` and `injection_energy` of a meter by its EAN, seven days per call, under the mandate `grid.authorise_reading()` returns. Subscription key and registered certificate (`certificateFetch()`), secrets given by the caller from the vault. The answers are read by `energySeries()` of `@nexgen-os/fluvius`, which now reads a list of metering points and a meter read remotely as well, and names the operator in a refusal.
- Pack be 0.4.2: the source `ores_service_provider_api` and the conventions of the ORES hub (`meter_data`: zone, quarter hours, three years of history, quality table), with the guide it cites.
- The Python client attaches a value with its quality: `attach(..., quality="measured")` writes `published`, `measured`, `estimated` or `assumed`, and without one the database's default, `estimated`, as before. Another word is refused as `quality_unknown`, the name the domain `value_quality` gets on the client.
- The Python client reads a parameter through the one cascade of defaults, `parameter_of(kind, object_id, attribute_type, at=None)`: the value with the level it was found at, its source and its quality, or `parameter_missing`; and lists the projects the connection may read, `projects(organisation_id=None)`.
- `docs/demo/ifc.ts`, an IFC model to the places of a participant and back out as GeoJSON: `ifcToGeoJson()` reads the file with `@nexgen-os/ifc`, writes it through `importIfc()` of the `building` module and exports the participant with `exportGeoJson()`, and its command runs it in one transaction acting as the person (`NEXGEN_API_KEY`, `NEXGEN_ACCESS_TOKEN` or `NEXGEN_ACT_AS_USER_ID`), the open export (`--open`) leaving out what a source's licence does not let pass on.
- `@nexgen-os/grb`: the buildings of a place in Flanders from open data. The footprints of GRB (the Large-scale Reference Database of Digitaal Vlaanderen) around a point, each by its persistent object id, and the surface and terrain models of DHM Vlaanderen II at 1 m over their box; `heightsInFootprint()` gives the ground (median of the terrain), the eave and the ridge (two percentiles of the surface, given as data) of each footprint, and `siteModel()` returns the whole as a CityJSON model in Lambert 72 that `importCityJson()` of the `building` module writes: footprint, elevation, height, `global_id`, and the GRB version and dates in its metadata. Sources `grb` and `dhmv` ship with the package. MIT; open, no key.
- A device connector, in `@nexgen-os/core`: `DeviceReadingsProvider` reads series of a charger, a heat pump, an inverter or a battery from its maker's platform, and `collectDeviceReadings()` keeps them as measured series of the device, found by its identifier in the platform's scheme; `CommandCarrier` carries out a command of the `actions` module, and `carryCommands()` sends the validated commands of a connector that are due and reports each answer through `actions.report()`, or the report a module passes. Refusals `identifier_missing`, `device_in_other_organisation`, `connector_source_mismatch`, `module_not_installed`. Decision [0061](docs/decisions/0061-a-device-connector-reads-series-and-carries-commands.md).
- `@nexgen-os/sunspec`, a format library for SunSpec Modbus: the map of a device (`SunS`, then its models until `0xFFFF`), each information model read from its registers with the definitions the SunSpec Alliance publishes (all 112 included, Apache-2.0), every point scaled by its scale factor with its units, enum symbol and bitfield flags, and `writePoint()`, the registers that set a writable point. Tested against the values pysunspec2, the SunSpec Alliance's reader, computes from the same registers.
- Every release writes the software bill of materials of each package it publishes: one CycloneDX document per package, listing what it ships with its version, its hash and its licence (`node scripts/sbom.mjs`), kept with the run of the Release workflow. `SECURITY.md` says how a vulnerability is handled, from the report to the advisory.
- The licences a package ships are checked on every pull request (`node scripts/check-licences.mjs`, from `package-lock.json`): a format library or a connector takes nothing a closed product could not take, and no package takes a licence that forbids commercial use, a source-available licence or none, each refusal named `licence_refused` with the path that brings it (decision 0005).
- `@nexgen-os/evcc` (MIT): the device templates of [evcc](https://evcc.io) read into plain shapes — the products a template drives, its class and group, capabilities, the uses of a meter template, how the device is found on a local network (DNS-SD, host name, MAC prefix) and whether evcc asks for a sponsorship; `connectorsByBrand()` gives the templates each brand can be reached through.
- `importEvccCatalogue()` in `@nexgen-os/core`: the products of evcc's open templates in the catalogue, one entry per model, its device type read through `EVCC_DEVICE_TYPES` (data, replaceable), the templates a device of the model can be driven through under `metadata.evcc` with the commit read and evcc's licence. Sponsored templates and brands without a model are left out, each with its reason; an entry already known keeps its values; replayed, the import changes nothing.
- `@nexgen-os/homeassistant-api`, a live Home Assistant read over its WebSocket API: `homeAssistantSnapshot({ url, token }, { from, to, entities })` gives the floors, areas, devices and entities of an installation and the states its recorder kept over the period (or the current ones) as the snapshot `@nexgen-os/homeassistant` reads, so that `readHomeAssistant()` and `importHomeAssistant()` of the `building` module take it as they take a file. The token is the caller's, from the secret its `connectors` row names; refusals are named (`source_unauthorised`, `source_refused`, `source_timeout`, `entity_not_found`).
- `@nexgen-os/ocpp` starts and stops a session from afar: `writeRemoteStart()` and `readRemoteStart()` (an EVSE, an id token, the remote start id 2.0.1 requires, a profile for the session alone), `writeRemoteStop()` and `readRemoteStop()`, under the action of each version (`RemoteStartTransaction` in 1.6, `RequestStartTransaction` from 2.0.1, `COMMAND_ACTIONS`). `readStationLog()` gives the `commands` of a log with their answers and, from 2.0.1, the transaction a start opened. `readAnswer()` reads the answer to any command; `readProfileAnswer()` stays as the same function.
- `@nexgen-os/ocpp` reads OCPP 2.1 as 2.0.1 where the two agree, and refuses by name what only 2.1 says (`purpose_unsupported` for `PriorityCharging` and `LocalGeneration`, `limit_required` for a period without a limit); `SUBPROTOCOLS` and `versionOfSubprotocol()` give the version a station asks for. The `charging` module already accepts `2.1` as the version of a charger.
- `@nexgen-os/homewizard`, the HomeWizard P1 meter read on the participant's own network (local API v1, no key, no mandate): `homewizard({ host, timeZone })` with `identify()` and `read()`, and `readingOfHomeWizard()` for an answer already fetched. A reading gives the offtake and injection registers by tariff, the power of the connection and of each phase split by direction, the voltage of each phase, all dated when read, and the gas and water meters of the bus at their own stamp in the participant's time zone, each to be stored on its own meter. What it cannot date or read is skipped by name (`time_zone_required`, `stamp_ambiguous`, `unit_unsupported`, `value_invalid`). The package ships its `homewizard` source.
- `@nexgen-os/s2`, a format library for S2 (EN 50491-12-2), the messages between a customer energy manager and the resource manager of a device: the 36 messages of the S2 JSON schemas 1.0.0 read, checked field by field with every problem named by its path, and written; the reception status a receiver answers; a device's details, its power measurements in the unit of their commodity quantity, its power forecasts as steps dated at their start; a power envelope instruction written from dated steps.
- `@nexgen-os/zaptec`, Zaptec charging stations read from their cloud with the owner's account: `zaptec({ username, password })` with `chargers()`, `state()` (the power, voltage and current of each phase at their own stamps, the operation mode in words) and `sessions()` (every page of the archive), and `collectZaptecSessions()`, which records each session once through `charging.record()` and keeps their energy as one `consumption_energy` register of the charger, read by hour or day through `resample()`. What it leaves out is named (`voided`, `clock_unreliable`, `stamp_invalid`, `value_invalid`); the person who authorised a session is not read. The package ships its `zaptec` source.
- `@nexgen-os/easee`, Easee charging stations read from their cloud with the owner's account: `easee({ username, password })` with `chargers()`, `observations()` (the history of the charger's lifetime energy register, `consumption_energy` cumulative, and of its power) and `sessions()`, and `collectEasee()`, which records each session once through `charging.record()` and stores the observations as series of the charger, read by hour or day through `resample()`. A refusal for asking too often is named (`source_rate_limited`); the price and the cost of a session are not read. The package ships its `easee` source.
- `@nexgen-os/mdns`, the devices of a place found on its own network by DNS-SD over multicast DNS, with no dependency: `discover({ services, timeoutMs })` sends a one-shot query for the service types it is given and returns the instances that answer (name, service, host, port, addresses, TXT pairs); `matchDiscovered()` gives each one the entries of a catalogue passed as data (`{ key, mdns, hostname }`) it may be; `readMessage()`, `writeMessage()` and `queryOf()` read and write the DNS messages, compressed names included. Refusals by name: `service_invalid`, `message_invalid`.
- The `energy_contracts` module ([README](modules/energy_contracts/README.md)): the contracts of a participant — `supply`, `injection`, `ppa_physical`, `ppa_virtual`, `community_tariff`, `market` (`energy_contracts.kinds`) — each with the flow of its meter it prices (`offtake`, `injection`), the other party (a participant of its project or a contact of the organisation), the meter, how its volume is counted (`pay_as_consumed`, `pay_as_produced`, `allocated_power`), its priority in the cascade of its flow, its period, the currency of its prices (that of the participant's country when none is named), its reference and its signed document (`energy_contracts.contracts`); the prices it sets over ISO 8601 periods (`valid_from`, `duration`), a priced quantity of the core, fixed or indexed on a price series of the core (`factor` × index + `value`, within `floor` and `cap`) (`energy_contracts.price_signals`). `energy_contracts.in_force(participant, flow, on)` lists the contracts of a flow in the order of the cascade, `energy_contracts.price_at(contract, component, at)` reads a price at an instant. Every refusal is named; row level security by the participant's organisation, project and account. Install it with `npx nexgen-os init --modules contracts`; nothing changes for a database that does not.
- `actions.progress()` says where the devices of a participant or a project stand, beside its actions: how many in each status of the core, the share in service among those not removed, and the ones not yet in service, by name — what a site board shows (migration `0003_progress_devices` of `actions`). The status is the device's own; the module reads it and never writes it.

### Changed

- `offsetAt()` and `SeriesPoint` live in `@nexgen-os/solar`; `@nexgen-os/core` re-exports both, unchanged for its callers.
- The `pvgis_like` and `pvwatts` yield profiles no longer carry 14 %: their `system` loss is the place's `system_loss`. Where nobody sets it, the generic level gives the same 14 %, so an estimate moves only where an organisation, a project, a participant or a system says its own. `nexgen-os migrate` applies `modules/solar/supabase/migrations/0005_system_loss.sql` where `solar` is installed.
- **Breaking:** `@nexgen-os/panond` computes no figure ([0035](docs/decisions/0035-a-format-library-touches-no-database.md)). `readPan()` gives the file's one-diode model without the light current and the saturation current PVsyst does not store (`PvsystFileParameters`), and the point the file states them by, `reference` (`isc`, `voc`, `t_ref`); `diodeCurrents()` leaves the library. A direct caller of `readPan()` sees it at once: `parameters.I_L_ref` and `parameters.I_o_ref` no longer exist (a type error in TypeScript, `undefined` in JavaScript), the import of `diodeCurrents` fails, and `readPan()` no longer refuses a file as `pan_inconsistent`. What to do: let the `solar` module solve the two currents — `importProduct()` stores the product with them as before, and `pvsystModel()` of `modules/solar/src/products.ts` gives them for a file already read, the same `I_L_ref` and `I_o_ref` as 0.4.2, with `pan_inconsistent` as its refusal: `readPan(…).parameters.I_L_ref` becomes `pvsystModel(readPan(…)).I_L_ref`. A caller that solves them itself finds what it needs in `reference` and `parameters`. `readOnd()` does not change.
- `settleSharing()` of the `community` module adds up the meters of a participant with `aggregate()`, where it summed their `resample()` itself: the same figures, from the one sum of the core.

### Fixed

- `exportGeoJson()` names the source that described a device (`source_code`), as its README said, and lists that source with its licence among those the document owes.
- `building.surface_orientation()` reads a face's azimuth and tilt on PostGIS 3.3 and 3.4 too (module `building` 0.5.0). It asked `ST_HasZ()`, which exists from PostGIS 3.5: on an older one, the function and `building.add_surface()` without an azimuth and a tilt failed with `function st_hasz(geometry) does not exist`. It now asks `ST_NDims()`, as the module's geometry constraints do; no value it returns changes. `nexgen-os migrate` applies `modules/building/supabase/migrations/0003_surface_orientation_ndims.sql` where `building` is installed.
- `importEnergyBill()` and `importWeatherFile()` write a file whole or not at all: one transaction, or a savepoint when the caller already holds one, through `atomically()` of `@nexgen-os/core`. A bill refused after its document was attached left the document behind, and the same bill was then refused as `already_imported`; a weather file refused at one quantity kept the series stored before it.
- Ekwo OS sharing the database writes a company's archive, and applies its updates, again once the `billing` module is linked to it: `billing.reference_ekwo()` now declares `billing.organisations`, `billing.contacts` and `billing.invoices` to Ekwo's `company_archive_registry` as excluded, with their reason (`billing.declare_to_ekwo_archive()`), and leaves a row already there as it is. Until now the foreign keys made them reach an Ekwo company unclassified, and Ekwo OS refused every archive as `unclassified_table`. `nexgen-os migrate` applies `modules/billing/supabase/migrations/0003_ekwo_archive.sql`, which declares them on an installation already linked; without Ekwo OS it does nothing.
- `building`: `importCityJson()` writes a building whose ground is not a whole number of metres. The elevation was read as an integer by the query that places the footprint, and an elevation of 7.84 m was refused with `invalid input syntax for type integer`.

## [0.4.2] — 2026-11-02

The `billing` module finds Ekwo OS in the schema it lives in.

### Fixed

- On a database where Ekwo OS 0.23 or later keeps its core in `ekwo`, `billing` saw no Ekwo OS: no foreign key, no legal number, no tax read from it. Migration `0002_ekwo_schema` finds Ekwo OS by its own marker, in `ekwo` then `public`. Installations with Ekwo OS in `public` keep working, and `nexgen-os migrate` adds the missing foreign keys.

### Added

- 32 currencies in the core seed, following Ekwo OS 0.24.

### Fixed

- `billing` finds Ekwo OS in the schema it lives in: `ekwo` since Ekwo OS 0.23, `public` from 0.17 to 0.22, by Ekwo's own marker (`ekwo_schema_version()` beside its `instance` table), looked for in `ekwo` then `public` and never assumed (`billing.ekwo_schema()`, `billing.ekwo_table()`, migration `0002_ekwo_schema`). Before it, the module looked in `public` only, and beside Ekwo OS 0.23 or later it added no foreign key and read no legal number, reach or tax from Ekwo OS. The foreign keys added beside an Ekwo OS in `public` follow its tables when it moves. Run `nexgen-os migrate` before or with the `ekwo migrate` that moves Ekwo OS ([docs/with-ekwo-os.md](docs/with-ekwo-os.md)).
- The core's currencies hold, row for row, the ISO 4217 currencies Ekwo OS 0.24 seeds (32 more, from the same ISO 4217 list one), so that a database holding both cores keeps one list.

## [0.4.1] — 2026-10-27

The same code as 0.4.0, published by the release workflow of this repository through npm trusted publishing, with provenance: every package of `@nexgen-os/*` and `nexgen-os` now comes from a tag of `nexgen-os/nexgen-os`, built and published by GitHub Actions. Nothing changes for a database: the schema stays at 0.4.0, and `nexgen-os migrate` has nothing to apply.

## [0.4.0] — 2026-10-26

The first version published to npm: `npx nexgen-os init` installs it, and the libraries are published under `@nexgen-os/*`. Release 0.3.0 was cut in the repository and never published.

### Added

- The command is also `nexgen`: once installed (`npm install -g nexgen-os`), `nexgen init`, `nexgen doctor` and every other command of `nexgen-os` answer under the shorter name.
- `battery.size()` says in `warnings` when its period is under a year (`period_under_a_year`, with the number of days): the savings of the period are scaled to a year, so the season it covers weighs on the savings, the payback, the net present value and the rates. On one site, a 5 kWh battery saved 318 a year sized on a whole year, 374 on June alone and 94 on December alone.
- `battery_opex`, the yearly operating cost of one MWh of usable storage capacity, an attribute type of the `battery` module: `battery.size()` takes it off the savings of a year for the payback and the net present value, gives `opex_per_year` on each point of its curve, and records it in its inputs, null when nobody says it and none is counted.
- `--project-ref <ref> --db-region <region>`, with the database password in `NEXGEN_DB_PASSWORD` (or `--db-password`): every command that reaches a database finds the session pooler of a Supabase project itself, trying both generations of its host (`aws-0-`, `aws-1-`) and keeping the one that holds the project — the flags Ekwo OS takes for the same thing. A missing or malformed piece is refused by name (`invalid_project_ref`, `db_region_required`, `invalid_region`, `db_password_required`), and `pooler_not_found` names the hosts tried, never the password.
- `nexgen-os try`: the core and the `solar` module in a Postgres in memory, the house of example 01 and its yield for a year, by month, with its provenance — no database, no account.
- `nexgen-os init` reads, before applying anything, the schema each module it installs would create, and refuses one the database already holds by name: `schema_taken`, naming the schema, the module and the objects already in it. `nexgen-os doctor` names the same schemas for the modules not installed yet.
- A module manifest may list the codes the module carried in an earlier release, `formerly` ([0054](docs/decisions/0054-a-module-that-cannot-install-changes-its-code.md)); `migrate` and `doctor` refuse an installation that holds one as `module_renamed`, naming the new code.

### Changed

- **Breaking:** what kind of value a value is has one word, `quality` ([0057](docs/decisions/0057-one-word-per-thing-in-the-lists-of-the-core.md), superseding 0048). The table `value_statuses` is now the domain `nexgen.value_quality`, carried by `attributes.quality`, `defaults.quality` and `solar.estimate_losses.quality` (formerly `status`); the conventional value a study starts from is `assumed` (formerly `default`); `set_attribute()` takes `p_quality`, `parameter_of()`, `grid.market_of()` and `solar.soiling_of()` return the key `quality`; a pack writes `quality` on a value of `defaults.json` (`packs/schema/pack.1.json`), and the packs `fr`, `be` and `es` move to 0.4.0, their values unchanged. `status` names a lifecycle only.

  **From 0.3.0.** `nexgen-os migrate` applies `supabase/migrations/20261025000000_core_value_quality.sql` and, where `solar` is installed, `modules/solar/supabase/migrations/0004_estimate_losses_quality.sql`; every row keeps its word, `default` becoming `assumed`. A database that added its own rows to `value_statuses` maps them to the four words first, then migrates:

  ```sql
  update nexgen.attributes set status = 'estimated' where status not in ('published', 'measured', 'estimated', 'default');
  update nexgen.defaults   set status = 'estimated' where status not in ('published', 'measured', 'estimated', 'default');
  ```

  A caller that names the old words changes them: `set_attribute(…, p_quality => 'assumed')` where it passed `p_status => 'default'`, `parameter_of(…)->>'quality'` where it read `->>'status'`, `where quality = 'assumed'` where it filtered `status = 'default'`.
- **Breaking:** a project's kind is the frame it is carried out in, or none ([0057](docs/decisions/0057-one-word-per-thing-in-the-lists-of-the-core.md)). `projects.kind` is nullable, without a default, and `create_project()` takes no kind unless given one; the generic kinds nothing reads are gone — `study` (a project being studied is in `simulation`), `other`, `buildings`, `construction` and `district_plan`. `pv_roof`, `self_consumption`, `individual_self_consumption`, `collective_self_consumption`, `energy_community` and the frames of the packs stay. The golden case `pv_farm_injection` of the pack `fr` has no kind.
- **Breaking:** what a participant does with energy is its `category`, `producer`, `consumer` or `prosumer` (formerly `participants.role`): `join_project()` takes `p_category`, `add_participant` of the MCP server and `participant add --category` of the command line take `category`, the request of a sharing engine (`energy_sharing`) and `community.check_perimeter()` give `category`, a golden case of a pack writes `category` for each participant, and the GeoJSON of a participant carries it. `role` names an access preset only.
- **Breaking:** the region a region is part of is `regions.parent_code` (formerly `parent`), as the parent row of every tree of the core; `grid.operator_of()` and the cascade of `parameter_of()` climb by it.

  **From 0.3.0.** `nexgen-os migrate` applies `supabase/migrations/20261025100000_core_what_a_project_is.sql`, then `modules/community/supabase/migrations/0003_participant_category.sql` and `modules/grid/supabase/migrations/0002_region_parent_code.sql` where those modules are installed. A project of a removed kind keeps everything else and has no kind; a kind an installation added under one of them loses its parent. The migration refuses a database where a default holds for a removed kind (`project_kind_in_use`); close those rows or move them first:

  ```sql
  select id, attribute_type, country, condition from nexgen.defaults
   where condition->>'project_kind' in ('study', 'other', 'buildings', 'construction', 'district_plan');
  ```

  A caller changes `participants.role` to `participants.category`, `regions.parent` to `regions.parent_code`, `join_project(…, p_role => …)` to `p_category`, and reads a project's `kind` as possibly null; an action template of an installation whose condition names a removed kind no longer applies.
- A value `store()` writes in a simulated series without a quality is estimated (1), no longer measured (0): a computation measures nothing. A measured series, a setpoint and a command keep 0 for a value as its source delivered it; a forecast's values carry no quality. Every estimate a module writes from now on stores its series in quality 1, and the worst quality of a bucket of `resample()` says so.
- The schema is 0.4.0 (`supabase/migrations/20261026000000_schema_version_0_4_0.sql`): `nexgen_schema_version()` answers it once the migrations of this release are applied. `nexgen-os` brings a database of 0.3.0 forward, its floor staying 0.3.0; `@nexgen-os/mcp` reads a participant's `category`, which a database of 0.3.0 does not have, and its floor rises to 0.4.0 — run `nexgen-os migrate` first. The modules `battery`, `community`, `grid` and `solar` move to 0.4.0.
- `role_capabilities.role` is one of the four presets, `owner`, `editor`, `viewer` and `participant` (`role_capabilities_role`), where it took any word of a given shape.
- Nexgen OS describes itself as a world model for energy assets and the open source operating system built on it, in the READMEs, the package descriptions and the instructions of the MCP server; the model and its names are unchanged.
- The battery dispatch splits the round-trip efficiency η between the two ways, √η on charge and √η on discharge, as the hourly engine of the platform it was taken from does: a full battery takes `capacity / √η` of the surplus and serves `capacity × √η`, where it took `capacity` and served `capacity × η`. At η = 0.85 a 10 kWh battery serves 9.22 kWh a full cycle, no longer 8.5. Every dispatch and sizing with an efficiency below 1 moves; the provenance is `battery-dispatch-0.3.1`.
- **Breaking:** the batteries module `storage` is now `battery` — its folder, its code, its schema and every name in it: `battery.devices`, `battery.products` (formerly `storage.battery_products`), `battery.objectives`, `battery.estimates`, `battery.battery_of()`, the computation `battery.size`, the MCP tools `battery_estimates` and `battery_size`, `size --module battery`, the `battery` section of a golden scenario's device, the provenance `battery-dispatch-0.3.0` and the rows it publishes (`published_by = 'battery'`). Every Supabase project already holds a schema `storage`, the one of Supabase Storage, so the module installed on none of them ([0054](docs/decisions/0054-a-module-that-cannot-install-changes-its-code.md)). The modules are applied in the order of their folders, `battery` now second.

  **From `storage` to `battery`.** Only a plain Postgres can hold the module of 0.3.0, since a Supabase project could not install it. `nexgen-os migrate` refuses such a database as `module_renamed`. Export what `storage.devices` and `storage.battery_products` hold, and the attributes set on `battery_cost`, `battery_lifetime` and `discount_rate`, then, in one transaction:

  ```sql
  drop schema storage cascade;
  delete from nexgen.defaults where published_by = 'storage';
  delete from nexgen.sources where published_by = 'storage';
  delete from nexgen.attribute_types where published_by = 'storage';
  delete from nexgen.modules where code = 'storage';
  delete from nexgen.schema_migrations where scope = 'module:storage';
  ```

  then `nexgen-os migrate`, `nexgen-os init --modules battery` with the modules and packs already installed, and load the export into `battery.devices` and `battery.products`. The series the estimates of `storage` wrote keep their source, `storage.estimates:<id>`.

### Fixed

- `nexgen-os doctor` counts the vocabularies `project_kinds`, `segments` and `capabilities`, which it left out, and no longer `value_statuses`.
- Text files are checked out with LF on every platform (`.gitattributes`): on Windows, Git's line-ending conversion changed the bytes of the pack seeds and `nexgen-os pack check` refused them.
- Pack `be` 0.3.1: VAT on electricity for a professional customer, 21 % and the Ekwo OS tax `BE-S-21` (circular 2023/C/64 of FPS Finance). The 6 % row held for every segment, so `billing.tax_of()` gave a business participant `BE-S-06`.

## [0.3.0] — 2026-10-22

The first release of Nexgen OS: an open digital twin of energy places —
organisations, projects, participants, their meters, devices and series —
driven by AI agents that work as users of the model, in a Postgres
database with PostGIS that its owner keeps
([0039](docs/decisions/0039-an-agent-is-a-user-of-the-model.md)). Schema
version `0.3.0`, schema floor `0.3.0`.

### Added

**The core**, in the schema `nexgen`: thirty-seven tables and one view
([docs/model.md](docs/model.md)), its migrations and seed in `supabase/`
([supabase/README.md](supabase/README.md)).

- Six objects, in the order a page walks them: the organisation and its
  members, the project, the participant — the node that carries the place,
  the meters and the devices — the meter, the device and the series
  ([0006](docs/decisions/0006-the-core-names-six-objects.md),
  [0043](docs/decisions/0043-the-participant-is-the-node.md)). The
  hierarchy is the foreign keys
  ([0001](docs/decisions/0001-the-hierarchy-is-the-foreign-keys.md)).
- The place in one shape on the participant: address (`address_line1`,
  `address_line2`, named as Ekwo OS names them), point in WGS 84 with
  its height, precision, source, time zone; `join_project()`,
  `locate_participant()`, `place_of()`
  ([0025](docs/decisions/0025-a-place-has-one-shape.md)). Geometry stored
  in EPSG:4326 in 3D and measured in its UTM zone
  ([0003](docs/decisions/0003-geometry-wgs84-3d-utm.md)).
- Attributes with their period and source, external identifiers checked
  against their scheme (with the ISO 6523 code of a register of companies,
  `icd`), documents with their size, checksum and uploader as Ekwo OS
  describes an attachment, each naming its object by kind and id;
  `set_attribute()`, `attributes_of()`, `add_identifier()`,
  `attach_document()`; every attribute and every default of a pack says
  what kind of value it is — published, measured, estimated or default, in
  the words of the series quality (`value_statuses`) — and `parameter_of()`
  returns it with the value
  ([0048](docs/decisions/0048-a-value-says-what-kind-of-value-it-is.md))
  ([0019](docs/decisions/0019-a-column-only-for-what-every-row-has.md)).
- Meters under the identifier their operator knows, one open participant
  per meter within a project, the same meter described again in a study or
  a scenario of another project, never carrying production
  (`declare_meter()`, `assign_meter()`, `close_meter()`;
  `production_on_meter`); devices as instances of a product
  catalogue (`install_device()`, `retire_device()`, `replace_device()`,
  `derive_devices()`)
  ([0022](docs/decisions/0022-the-instrument-is-a-device-the-point-is-the-series.md),
  [0027](docs/decisions/0027-a-product-is-a-catalogue-entry.md)).
- Series in plain Postgres, partitioned by week, values dated at the start
  of their interval in the unit of their quantity: one way to write,
  `store()`, and one family of reads, `resample()`, `window()`,
  `latest()`, `fill()`, `coverage()`, `forecast_at()`, `export_rows()`,
  with hourly and daily aggregates kept by every write
  ([0007](docs/decisions/0007-series-at-scale.md),
  [0029](docs/decisions/0029-a-series-belongs-to-an-object.md),
  [0030](docs/decisions/0030-a-value-is-stored-in-the-unit-of-its-quantity.md),
  [0031](docs/decisions/0031-one-way-to-write-a-series-one-way-to-read-it.md)).
- The vocabularies mapped to the standards (Brick, IFC, QUDT, bSDD), the
  countries, their regions and the defaults of the packs, resolved by one
  cascade, `parameter_of()`, which reads a project's own country for the
  project itself
  ([0002](docs/decisions/0002-standards-as-vocabulary-mappings.md),
  [0021](docs/decisions/0021-one-cascade-of-defaults.md)).
- What a project is and who a participant is, as vocabularies:
  `project_kinds` (generic kinds in the core, the legal frames of a country
  in its pack, each refining one; `projects.kind` checked by a foreign key)
  and `segments` (`participants.segment`, residential or professional and
  their refinements), refused by name outside them
  ([0019](docs/decisions/0019-a-column-only-for-what-every-row-has.md)).
- Defaults that hold for a condition — a kind of project, a segment, a
  device type, a density class, an attribute — in the one shape of a
  condition, checked by `condition_check()` and matched by
  `condition_matches()` for `parameter_of()` and `actions.plan()` alike
  ([0044](docs/decisions/0044-a-condition-has-one-shape.md)); and
  municipalities as `regions` rows of
  their country, with their density class: `parameter_of()` takes, from the
  municipality up to the country, the most specific row the object meets
  and names it ([0009](docs/decisions/0009-what-applies-follows-the-region.md),
  [0021](docs/decisions/0021-one-cascade-of-defaults.md)). The municipality
  is a key of the shape of a place.
- Currencies as Ekwo OS holds them (`currencies`, ISO 4217, seeded from
  the same list), named by countries, products, series and units; prices
  as quantities (`energy_price`, `power_price`, `fixed_price`) and an
  amount of money (`amount`), their units
  copied for every currency a country declares, a price
  series keeping its currency; the energy self-consumed, charged into and
  discharged from a battery
  ([0030](docs/decisions/0030-a-value-is-stored-in-the-unit-of-its-quantity.md)).
- A figure says where it comes from: each module keeps what it computes in
  a plain table of its own (`solar.estimates`, `consumption.estimates`,
  `community.settlements`), each row with its subject, its provenance, its
  inputs and its results, written by the module's function that computes
  it, and replaced by a new computation that names it
  ([0004](docs/decisions/0004-a-figure-says-where-it-comes-from.md)).
- A project shared with a person beside the members of its organisation
  (`project_shares`, viewer or editor, read by the policies of everything
  under the project), and invitations by email to an organisation or a
  project, in the columns and the gestures of Ekwo OS's invitations: the
  token returned once and kept as its sha256 (`token_hash`), revoked by hand
  or by inviting the same address again (`invite_member()`,
  `accept_invitation()`, `accept_invitations()`, `revoke_invitation()`).
- Access by capability, in the shape and the words of Ekwo OS
  ([0051](docs/decisions/0051-roles-resolve-into-capabilities.md),
  [docs/access.md](docs/access.md)): `capabilities` and
  `role_capabilities`, a role being a preset (`owner`, `editor`, `viewer`,
  `participant`); every policy and every gesture of the core and of the
  modules asks `has_capability(object_kind, object_id, capability)` or
  `row_has_capability()`, and the hygiene script refuses a policy that
  compares a role; `my_capabilities()` lists what a person holds.
- The end customer is a participant
  ([0052](docs/decisions/0052-the-end-customer-is-a-participant.md)): one
  account on `participants.user_id`, which reads its participant, the
  participants it groups and everything under them, writes its contact
  details and notification settings (`attribute_types.written_with`), its
  consents and its answer to a recommendation (`actions.decide()`), and reads
  its share of a settlement (`community.settlement_share()`); opened by
  `invite_participant()`.
- The vocabulary of what a sizing aims at, `sizing_criteria`, read by every
  module that sizes ([0045](docs/decisions/0045-to-size-is-one-gesture.md)).
- Sources and an organisation's connectors, naming their secret
  ([0011](docs/decisions/0011-external-data.md)); row level security on
  every table, no function resolving `public`, which stays the
  installation's; rights granted by name, refusals by name
  ([0037](docs/decisions/0037-the-schema-grants-its-own-rights.md),
  [0038](docs/decisions/0038-everything-raises-by-name.md));
  `nexgen_schema_version()`.
- Keys for a machine or an agent, in the shape of Ekwo OS's (`api_keys`,
  `create_api_key()`, `list_api_keys()`, `revoke_api_key()`,
  `use_api_key()`): issued by whoever holds `members.manage`, kept as a
  hash, carrying codes of `capabilities` their issuer holds, acting as their
  issuer within their organisation and their list, read only with `.read`
  capabilities only; and
  `create_project()`, the gesture that opens a project
  ([0046](docs/decisions/0046-a-key-acts-as-its-issuer-an-agent-reaches-the-database-as-the-person.md)).
- The quantities a meter measures at its connection point:
  `offtake_power`, `injection_power`, `apparent_power` (kVA), the inductive
  and capacitive reactive power and energy, and `voltage`, with the units
  var, kvar, varh, kvarh, V and kV; a mandate may allow a five-minute step
  (`PT5M`). The attribute types of a supply contract read from a bill:
  `subscribed_apparent_power`, `supply_contract_type`,
  `supply_energy_price` and `supply_tariff`.
- The core library, `@nexgen-os/core`, version `0.3.0`: the database
  seam, the standard place and the geocoder chain, the series API, the importers and exporters of the core, the
  connector interfaces and the runner of the program connectors; the
  gestures the command line and the MCP server share, each in a
  transaction acting as a person; `importEnergyBill()`, which attaches a
  bill with its checksum, finds or declares its meter and writes its
  contract as published attributes; `collectMeterReadings()`, the one path
  from a meter connector to the series of a meter, asking the mandate check
  first (`authoriseReading()`) and handing the connector the hub's
  conventions (`meterDataHub()`), with `meterSeriesOfR6x()` and
  `registerSource()`.

**The modules**, each in its own schema, each starting from an object of
the core and each a folder with its manifest `module.json`
(`modules/schema/module.1.json`), its migrations, its code and its tests
([modules/README.md](modules/README.md),
[0042](docs/decisions/0042-a-module-starts-from-an-object-of-the-core.md)).

- `building`: the ground of a participant, its buildings, their spaces
  (floors, rooms, zones, units) and surfaces (roof faces, facades, ground
  areas), the uses of a building, and the importers of CityJSON, IFC and
  Home Assistant homes
  ([0008](docs/decisions/0008-the-building-module-describes-what-is-built.md)).
- `grid`: the operators of a country, with the regions, municipalities and
  identifier prefixes they cover, their substations with their hosting
  capacity, the grid side of each meter with its substation,
  `grid.operator_of()`, the operator of a meter from the most precise level
  up, `grid.same_substation()`, and the mandates that allow an organisation
  to read a meter at its operator's hub: `grid.authorise_reading()` is the
  one check a connector asks before reading, with what is read and the step
  asked, refusing by name (`mandate_missing`, `mandate_expired`,
  `mandate_scope`); how an operator's hub publishes meter data
  (`grid.operators.meter_data`: who reads it, its time zone, its quality
  letters, its history and steps); the market a
  place trades in — bidding zone, control area, imbalance settlement period
  from the pack, the transmission operator with its EIC code
  (`grid.market_of()`) — the market series naming a zone
  (`grid.zone_series()`), the roles of the market an organisation or a
  contact holds (`grid.market_parties`); the support schemes of a country
  from its pack, the contract of a producing device, the obligation to stop
  at negative prices by date and the revenue of injection hour by hour
  (`grid.support_of()`, `grid.injection_revenue()`)
  ([0049](docs/decisions/0049-the-market-follows-the-place-a-scheme-is-the-countrys-its-contract-the-devices.md)).
- `community`: energy sharing among the participants of a project, as
  settlements of a sharing program, read from the meters or, for a study,
  from the production and consumption curves, and kept to physics
  (`settlement_exceeds_physics`); the consents of the participants, a
  settlement refusing a participant without a consent to sharing where its
  rules require one; the perimeter of the operation, checked participant by
  participant against the rule of its pack (`check_perimeter()`).
- `billing`: the bridge to Ekwo OS — the participant is billed, Ekwo OS
  keeps the invoice; Ekwo OS recognised by its own marker, its keys added by
  `nexgen-os init` (`billing.link_organisation()`, `billing.reference_ekwo()`);
  on a database holding both cores, one source for each fact: a linked
  party's legal numbers, matched by their ISO 6523 code, and how it is
  reached are read from Ekwo OS (`billing.legal_identifiers()`,
  `billing.reach_of()`), and the tax of an invoice is Ekwo's tax of the
  code the pack names beside its rate (`billing.tax_of()`); `nexgen-os
  doctor` names what is held on both sides (`billing_held_twice`); an
  energy bill recorded as a purchase (`billing.record_invoice()`)
  ([0010](docs/decisions/0010-the-participant-is-billed-ekwo-os-keeps-the-invoice.md),
  [docs/with-ekwo-os.md](docs/with-ekwo-os.md)).
- `consumption`: load profiles, activity hours and a participant's curve,
  measured, estimated from a bill (`estimateFromBill()` spreads the energy
  of a bill over its period), or typical.
  A device recognised by disaggregation (`consumption.recognise_device()`):
  a device of the participant signed by its source, its
  `recognition_confidence`, the simulated series of its consumption and the
  recommendation that asks its customer to confirm it; it requires `actions`.
- `kpis`: indicators as data, their targets, the figures computed for a
  participant, a project, a meter or a device and written back as series,
  a portfolio of projects and export templates; the self-consumption a
  series measures, else the balance that gives it, said in the figure;
  the batteries in the balance and the self-consumption they add; the
  value of an energy hour by hour at a price series (day-ahead values of
  injection, sharing and residual offtake); the CO2 avoided and the scope 2
  emissions, location-based hour by hour at the carbon intensity series of
  the bidding zone when there is one, month by month at the pack's factor
  otherwise, and market-based at the supplier's mix or the residual mix,
  the figure saying which.
- `weather`: weather sources with their coverage, the points participants
  read, and the source each participant reads for each purpose.
- `solar`: PV systems and arrays, product physics, horizons, named yield
  profiles, design variants, and yields computed by PVGIS, by
  `pvwatts.ts` or by pvlib, with the IEC 61724-1 indicators read on the
  measured production of the system, the loss chain of a yield as rows
  (`solar.estimate_losses`, by the codes of `solar.loss_kinds`, each with
  its source and status) and its exceedance levels (P50, P75, P90, P95, P99
  in `solar.estimate_levels`)
  ([0012](docs/decisions/0012-a-yield-says-what-it-was-computed-from.md));
  the production of a participant read measured first
  (`solar.curve_series()`); `size()`, the PV power that best meets a named
  criterion within the roof, an estimate about the participant
  ([0045](docs/decisions/0045-to-size-is-one-gesture.md)).
- `storage`: batteries and their product physics, their dispatch on the interval series of a participant's place or of a project's sharing (self-consumption, peak shaving, arbitrage, batteries chained), and the sizing of a battery for a named criterion, as estimates ([README](modules/storage/README.md)).
  It publishes the C-rate (0.4) and the round-trip efficiency (0.85) of the
  representative residential battery of the Annual Technology Baseline 2025
  at the generic level of `parameter_of()`, valid in every country below
  every place
  ([0053](docs/decisions/0053-a-technology-figure-holds-everywhere-below-every-place.md)).
- `actions`: what has to be done on an object of the core, now or later,
  of three kinds in one table and one lifecycle (proposed, validated,
  launched, done or failed, dismissed): the steps of a project, planned from
  action templates per country, region and condition, with its phases and
  roles; recommendations resting on the estimate that gives their gain; and
  commands, a setpoint or an order asked of a device at an instant, carried
  out by a connector and stored in a setpoint or command series of the
  device (`actions.command()`, `actions.report()`)
  ([0017](docs/decisions/0017-an-action-is-something-to-do.md)).
- `charging`: electric vehicle chargers with their EVSEs and connectors,
  their OCPP identity and the meter they sit behind; their sessions,
  recorded once per source and transaction (`charging.record()`, the id
  token kept as personal data); charging profiles asked as command actions
  on the charger (`charging.limit()`), the station's answer recorded and
  the schedule stored as a setpoint series (`charging.report()`,
  [0047](docs/decisions/0047-a-charging-profile-is-a-command.md)); the
  import of a station's OCPP log; `size()`, the number of charge points and
  their power for `demand_served` or `max_power`, from the arrivals and
  departures of the vehicles and the power of the connection
  ([README](modules/charging/README.md)).

**The format libraries**, MIT, one per format, each reading a file into
plain shapes and touching no database
([packages/formats/README.md](packages/formats/README.md),
[0035](docs/decisions/0035-a-format-library-touches-no-database.md),
[0036](docs/decisions/0036-a-file-is-imported-once.md)).

- `@nexgen-os/cityjson`, `geojson`, `homeassistant`, `ifc`, `panond`,
  `parquet`, `weather-files` (EPW and TMY3) and `ocpp` (OCPP 1.6J and
  2.0.1).
- `@nexgen-os/enedis-r6x`: the R63 (load curve) and R64 (index) files of
  Enedis, JSON and XML, every step at its start in UTC from the operator's
  legal time given by the caller (the repeated autumn hour told apart by
  line order), the quality letters by the caller's table, a missing step
  kept missing, problems by name.
- `@nexgen-os/energy-bill`: the energy of a bill read once
  ([0050](docs/decisions/0050-an-energy-bill-is-read-once-a-generic-invoice-then-its-energy.md)),
  from the EN 16931 invoice a generic reader returns and the energy facts
  beside it: the meter, the consumption period, kWh per band counted once,
  prices by band and season, the revision and the projection, network
  included or billed, taxes, contributions, totals checked with named
  remarks; generic by country and currency.

**The connectors**, MIT ([packages/connectors/README.md](packages/connectors/README.md)).

- Weather and yield: `@nexgen-os/open-meteo` (forecast and ERA5 history),
  `@nexgen-os/pvgis`.
- Geocoders: `@nexgen-os/nominatim`, `@nexgen-os/photon`, and the national
  registers `@nexgen-os/ban`, `@nexgen-os/geopunt`, `@nexgen-os/urbis`,
  `@nexgen-os/icar`, chained by `geocoderChain()`.
- Meter data under the customer's mandate: `@nexgen-os/switchgrid`
  (Switchgrid's API v0 — the consent, the mandate approved on
  `ask.contract_access_granted`, R63 orders per direction, the operator's
  files read by `enedis-r6x`) and `@nexgen-os/enedis-sge` (the operator's
  web services for a third party under contract, a skeleton until
  homologation; what the contract settles is listed in its README); each
  ships its `sources` row.
- A commercial geocoder: `@nexgen-os/mapbox` (Geocoding API v6, in the
  permanent mode its terms require for a stored place), told apart from the
  open fallback by its `sources` row.
- Program connectors in any language, one JSON request in and one JSON
  result out: `pvlib` (Python), and the `sharing-example` and
  `settlement-example` programs, meant to be copied and replaced
  ([0013](docs/decisions/0013-a-program-connector-reads-one-request.md)).

**The packs**, version `0.3.0`, certification `community`, written as
JSON against `packs/schema/pack.1.json` and compiled into `supabase/seed/`
by `nexgen-os pack build` — identity and regions, identifiers, sources,
grid operators, frames of projects, municipalities and defaults, each value
with its source and reference
([packs/README.md](packs/README.md),
[0020](docs/decisions/0020-a-pack-holds-what-a-function-reads.md),
[0034](docs/decisions/0034-a-pack-upgrade-is-never-silent.md)). Each carries
golden cases, one per kind of project — a scenario and the figures an
installation must find from it, each with its source and its tolerance —
replayed for every pack by one runner (`tests/golden.test.ts`) and checked
by `pack check`, which refuses a pack without a case unless it says why.

- `fr` (France): the departments under their regions; the PRM of a meter,
  the INSEE code, SIREN and SIRET, the cadastral parcel, the address and
  building registers; the frames of collective and individual
  self-consumption; the VAT
  rate on electricity beside the code of the Ekwo OS tax it mirrors; the
  control area, the imbalance settlement period and the EIC code of the
  transmission operator; the purchase obligation and its negative-price
  threshold from 2025; the residual mix of 2024 (`market_co2_factor`,
  Association of Issuing Bodies); how Enedis's hub publishes meter data, and
  the source `enedis_sge`; five golden cases
  ([packs/fr/README.md](packs/fr/README.md)).
- `be` (Belgium): the languages in the order of its Constitution and of
  Ekwo OS; the regions; the NIS code, the enterprise number, the regional
  address and building registers; the frames of renewable, citizen and
  local energy communities and of energy sharing; the
  EAN prefixes by which `grid.operator_of()` finds an operator (the Brussels
  operator's among them), the residual mix of 2024, the reference price of
  injection of 2024 (CREG); five golden cases
  ([packs/be/README.md](packs/be/README.md)).
- `es` (Spain): the euro, four official languages, the peninsula's and the
  Canary Islands' time zones, the 50 provinces under their autonomous
  communities and the two autonomous cities; the CUPS with its control
  letters, the INE municipality code, the NIF of a legal entity and the
  cadastral reference; Red Eléctrica and eleven distribution operators found
  by the CUPS prefix the transmission operator assigns them; the bidding
  zone and the control area by their EIC code; the frames of
  Real Decreto 244/2019 and Ley 24/2013; the perimeter of a collective
  self-consumption in the wording of the Real Decreto-ley 7/2026 (the same
  transformer station, or 500 m; 5 000 m for a photovoltaic or wind
  device); VAT, the off-peak window of the 2.0 TD tariff, prices and fees,
  each with its text; four golden cases
  ([packs/es/README.md](packs/es/README.md)).

**The command line**, version `0.3.0`: `nexgen-os`, the installer: `init`,
`migrate`, `doctor`, `status`, `pack build` and `pack check`; and the
gestures of the model as a person — `key`, `project create`, `participant
add`, `meter declare`, `device install`, `series import`, `size`, `kpis` —
with `--json` ([packages/cli/README.md](packages/cli/README.md),
[0040](docs/decisions/0040-a-release-has-a-tag-a-schema-version-and-a-floor.md)).

**The MCP server**, version `0.3.0`: `@nexgen-os/mcp`, the MCP server on the
model of Ekwo OS's: over stdio, and over Streamable HTTP with the OAuth
discovery a remote client follows (RFC 9728, RFC 8414, RFC 7591), scopes
`energy` and `energy.write`; acting as the person, read only unless they
allow writing, a `service_role` key refused; the tools of the core and of
the modules installed ([packages/mcp/README.md](packages/mcp/README.md),
[0046](docs/decisions/0046-a-key-acts-as-its-issuer-an-agent-reaches-the-database-as-the-person.md)).

**The Python client**, version `0.3.0`: `nexgen_os`: the reads of the model
and attributes attached with their source, with dataframes as optional
extras ([0024](docs/decisions/0024-one-language-per-layer.md)).

**The demo**: seven loadable datasets — a house, a school, an energy
community, a farm, a district from open data, a drone survey, an office —
and the twenty-minute yield of the README
([docs/demo/README.md](docs/demo/README.md)).

**The doctrine**: the rules on one screen and fifty-three decision records
([docs/doctrine.md](docs/doctrine.md),
[docs/decisions/](docs/decisions/README.md)), and the road to 1.0
([docs/road-to-1.0.md](docs/road-to-1.0.md)).
