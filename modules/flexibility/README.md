# `flexibility` — what a device can be asked, and the power it can give up

A flexible asset is a device of the core
([0058](../../docs/decisions/0058-a-flexible-device-is-a-device-an-activation-is-a-command.md)):
a battery, a charger, a heat pump, a PV system curtailed. This module says
what each can be asked, with the same id, and computes the first figure a
producer, an aggregator or a grid operator reads of it: the power a
generator can give up, interval by interval; and it keeps the activations
asked of a device, one by one or as one order on an offer split over its devices, each carried out as a command of the
[`actions`](../actions) module, which it requires; and it settles each activation, what the
device delivered against a named baseline; and the offers a participant
makes of its devices, or a group of the devices of the participants it
groups, for a product its pack publishes, in a window, under which an
activation may be asked.

## What it holds

| Table | What a row is |
|---|---|
| `flexibility.devices` | a device of any type, same id: the power it can be asked above and below its operating point (`power_up_kw`, `power_down_kw`, kW), its ramp (`ramp_kw_per_min`), its minimum step (`min_step_kw`), the shortest and longest activation it takes (`min_duration`, `max_duration`) and the notice it needs (`notice`) |
| `flexibility.products` | a product a market buys of a flexible device, as the pack of its country publishes it (a vocabulary, no product in code): its `code`, its `country`, its `direction` when it buys only one, the smallest volume an offer may carry (`min_volume_kw`, kW), whether its market prequalifies the pool first (`prequalification_required`), its `source_code` and `reference` |
| `flexibility.offers` | an offer of a participant for a product: its `direction`, its window (`window_start`, `window_end`, UTC, the start of the first interval and the end of the last), its volume (`volume_kw`, kW), its price (`price_per_mwh`, in the currency of the country of the product, read from `countries` and never written on the offer), the party it is offered to as a contact (`contact_id`), its `status` (`draft`, `submitted`, `accepted`, `rejected`, `withdrawn`, `expired`) |
| `flexibility.prequalifications` | what a system operator granted the participant that offers — a household, or a group for the households it holds — for a product and a direction: the capacity it may offer (`capacity_kw`, kW), from `valid_from` until `valid_to` (empty: no end), and the `reference` the operator gave it; a capacity changed is a new row, the earlier one closed |
| `flexibility.offer_devices` | a flexible device an offer pools, a device of the participant that offers or, for a group, of a participant it groups, in the country of the product, and the power the offer may ask of it (`max_kw`, kW, in its direction; zero gives nothing, empty leaves what the device declares) |
| `flexibility.activations` | an activation of one flexible device: its direction (`up`, more injection or less offtake as the grid sees it; `down`, the reverse), `start_at` and `end_at` (UTC), the power asked (`requested_kw`, kW, a change from the operating point), who asked (`requested_by`, a contact of the core) in which market role (`requested_role`), their reference (`external_ref`), the offer it is asked under (`offer_id`, or none), and the id of the command that carries it out (`command_id`) |
| `flexibility.settlements` | what an activation delivered, one row per activation and baseline method: its `provenance` (the program and its version), its `inputs` (the series read and its sign as the grid sees it, the step, the baseline window) and its `results` (`baseline_kw`, the power delivered and the power reachable at the ramp interval by interval, `delivered_kw`, `requested_kwh`, `adjusted_kwh`, `deviation_kw`, `deviation_pct`, `realisation`, `ramped_kwh`, `realisation_at_ramp`, `remuneration`, the worst `quality` read) |

A column left empty is not decided: no cap on the power, no ramp, no
minimum. The table carries the organisation of its device and is read by
whoever reads the device, its participant's account included.

## What it computes

- `flexibility.power_down_available(series, from, to, step)`: the power a
  generator can give up in each bucket of `step` (15 minutes by default),
  in kW, the mean of the bucket dated at its start. Its operating point is
  read from a production series of the device through `resample()` —
  `production_power` as it is, `production_energy` turned into its mean
  power (the energy of the bucket divided by its length in hours) — and
  capped by the `power_down_kw` the device declares, never below zero. A
  bucket without a value, or whose energy was measured in part, is left out,
  and so is that of a cumulative register not read at both its edges
  (`flexibility.register_whole()`: a reading less than one step of the
  register after each, or within a tenth of the bucket for a register without
  a step), whose increment is that of a silence;
  an energy kept by a longer step than the bucket is refused; the quality of each bucket is the
  worst of the values it read.

```sql
insert into flexibility.devices (id, power_down_kw, ramp_kw_per_min)
values ('<device>', 4, 2);

select bucket, operating_kw, available_kw
from flexibility.power_down_available('<production series>', '2026-06-01T06:00:00Z', '2026-06-01T08:00:00Z', '1 hour');
```

- An offer is a row of `flexibility.offers` and its devices rows of
  `flexibility.offer_devices`, checked as they are written: a product of
  the country of the participant, a direction the product buys, at least
  its minimum volume, devices of the participant that offers.

- A pool is a group of the core: a participant without a place that groups
  others of its project (`participants.parent_id`), the households of a
  supplier, the buildings of a campus. Its offer pools the devices of the
  participants it groups, at any depth, each in the country of the product;
  a group has no place, so its offer is in the country of its project
  (`flexibility.offer_country()`). Who is in the pool is written once, on
  the participant; an activation under the offer is asked of one of its
  devices, as for any offer, while it takes part: its participant, and each
  group between it and the one that offers, has joined (`join_date`) and
  not left (`leave_date`, the day included) on the days the activation
  starts and ends, in the time zone of its place, and for no more than the
  power the offer allows of its device (`max_kw`, as the supplier decides
  it for each household; `activation_power_invalid`).

- A household that leaves returns to its own control, its history kept.
  When the period of a participant changes (`join_date`, `leave_date`), the
  commands still waiting — `proposed` or `validated` — of the activations
  under an offer that have not ended, asked of a device of the participant
  or of one it groups, are dismissed when the participant of the device, or
  a group between it and the one that offers, no longer takes part on their
  days (as `participation_gaps()` reads it); the note of each command says
  why. The device is then driven as before, by its own optimisation. The
  activation, its command and its settlement stay; an activation that has
  ended, or a command launched, done or failed, is not touched, and a
  household that comes back is not asked again — the party the offer is
  made to reads its orders dismissed in `offer_orders()` and asks anew.
  A participant whose period changes without a time zone is refused
  `time_zone_required` when such a command is to be read.

- A household that moves to another group is no longer asked by the offers
  of the group it left. When the walk up from the participant of a device
  no longer meets the participant that offers, `participation_gaps()` names
  it (`held` false), the one check every activation under an offer reads:
  an activation of its device under the offer is refused
  `activation_outside_participation`, an order on the offer is split over
  the devices the group still holds, its forecast leaves the device out,
  and when a participant moves (`parent_id`) the commands still waiting
  under an offer it, or a group it holds, is no longer held by are
  dismissed as for a household that leaves, each saying why. A move inside
  the group changes nothing. The device stays pooled by the offer, a row of
  `offer_devices`: what it was asked and delivered stays its history, and a
  household that comes back is not asked again.

- A device taken out is asked nothing. From the day of its removal
  (`devices.removal_date`, by `retire_device()` or `replace_device()`),
  `participation_gaps()` names it as it names a household that left: it no
  longer counts in the capacity, the forecast and the quarter hours of the
  offers that pool it, an order on them is split over the others, an
  activation under an offer is refused `activation_outside_participation`
  and one outside any offer `device_retired`. The commands still waiting of
  its activations that end after that day starts are dismissed, each saying
  why. The device that replaces it is pooled by whoever offers.

- A household says what its devices give, and every order respects it.
  On its device, with the consent it already gives and withdraws
  (`account.consent`), the account of a participant writes the most power
  it allows downwards or upwards: the attributes
  `flexibility_household_down_kw` and `flexibility_household_up_kw`, kW,
  zero for nothing, dated by the period of the attribute (`valid_from`,
  `valid_to`; history kept by closing a period and opening the next).
  `flexibility.household_kw(device, direction, from, to)` reads the lowest
  over a period, null when the household says nothing. What an offer may
  ask of one of its devices is the lesser of the three layers it reads —
  what the offer allows (`max_kw`), what the device declares, what its
  household allows — taken in one place,
  `flexibility.offer_device_kw(offer, device, from, to)`, which the split of
  an order, the forecast and the capacity read. Any activation of the
  device, under an offer or not, that asks more is refused
  `household_limit_exceeded`. A limit lowered after an order leaves the
  commands already asked as they are: the household dismisses them, as any
  command it decides. No table, no column: the limit is written once, by
  the household, on its device.

- A device is never asked more at once than it can give, whatever the
  offers that ask it. `flexibility.device_asked_kw(device, direction, from,
  to)` gives the most power asked of a device at once over a period, kW:
  the sum of its activations in that direction that run at the same
  instant and whose command still holds — neither dismissed nor failed, as
  the forecast reads them — under any offer or none. Every activation is
  checked with the others: past what its household allows,
  `household_limit_exceeded`; past what the device declares, or what its
  offer may ask of it (`offer_device_kw()`), `activation_power_invalid`;
  each with the power already asked. An order on an offer is split over
  what each device can still give, as the forecast shows it. Read each
  time, stored nowhere.

```sql
select flexibility.device_asked_kw('<battery>', 'down', '2026-06-01T18:00:00Z', '2026-06-01T19:00:00Z');
```

- An offer on a product whose market prequalifies the pool never offers
  more than the capacity granted. The pack says it of the product
  (`prequalification_required`); what the system operator granted is a row
  of `flexibility.prequalifications`, for the participant that offers, a
  product and a direction, with its period and its reference.
  `flexibility.prequalified_kw(participant, product, direction, from, to)`
  gives the capacity that holds at every instant of a period: the period
  is cut at each start and end of a prequalification inside it, each piece
  takes the largest capacity that holds there, and the period the lowest of
  its pieces — two prequalifications that follow each other, the earlier
  closed when the operator changed the capacity, are joined to cover a
  window; null when an instant of the period has none.
  An offer submitted or accepted whose volume is more than that capacity
  over its window, or which has none, is refused `offer_not_prequalified`;
  a draft is not checked, it is prepared before the test. The volume stays
  written on the offer, the capacity on the prequalification.
- An order under such an offer is held to the capacity that holds when it
  runs. The operator may lower a capacity, or withdraw it, after the offer
  was accepted: the offer stays as it is, and each activation under it,
  with what is already asked under the offer at the same instant, is
  checked against the capacity prequalified over its own period; more, or
  none, is refused `offer_not_prequalified`. An order on the offer is all
  or none; an activation already kept is not checked again.

```sql
insert into flexibility.prequalifications (participant_id, product_code, direction, capacity_kw, valid_from, reference)
values ('<group>', '<product>', 'down', 250, '2026-09-01T00:00:00Z', '<reference of the operator>');
select flexibility.prequalified_kw('<group>', '<product>', 'down', '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z');
```

```sql
insert into attributes (object_kind, object_id, attribute_type, value, valid_from, source)
values ('device', '<battery>', 'flexibility_household_down_kw', '2', '2026-06-01T00:00:00Z', 'the household, in its app');
select flexibility.offer_device_kw('<offer>', '<battery>', '2026-06-01T18:00:00Z', '2026-06-01T19:00:00Z');
```

- `flexibility.offer_capacity(offer)`: the power an offer can give in its
  direction now, kW — the sum over its devices that take part now of what the offer may ask of
  each (`offer_device_kw()`: the lesser of what the offer allows, what the
  device declares in that direction and what its household allows now);
  null when one device says none of the three, zero without a device; with the number
  of devices and the volume offered. The figure the party an offer is made
  to reads of a pool, never a household. Read each time, stored nowhere.

```sql
select devices, capacity_kw, volume_kw from flexibility.offer_capacity('<offer>');
```

- `flexibility.offer_capacity_by_type(offer)`: the same power, device type
  by device type (`devices.device_type`) — per type, the number of devices
  the offer pools that take part now and the sum of what it may ask of each now (kW), null when
  one device of the type says none of the three. Its rows sum to
  `offer_capacity()`, which reads them: so many charging points, so many
  batteries, so many heat pumps, and what each kind can give, the figure the
  party an offer is made to plans on. A figure of the pool, never a
  household, read by whoever reads the offer, its key included
  (`offer_read()`). Read each time, stored nowhere.

```sql
select device_type, devices, capacity_kw from flexibility.offer_capacity_by_type('<offer>');
```

- `flexibility.offer_intervals_by_type(offer, step)`: how long each kind of
  device was there to be asked, over the window of the offer cut in buckets
  of the step (15 minutes by default) — per device type, the devices the
  offer pools, the buckets of the window, the device-buckets in which a
  device of the type is a member of the pool (its participant, and each
  group up to the one that offers, takes part and is still held by it, the
  rule of `offer_forecast()`), and those of them in which it is available,
  the offer may ask it something (`offer_device_kw()` over the bucket above
  zero); available is null when one device of the type says nothing it can
  give in a bucket it is a member. The quarter hours member and available
  the settlement data of a pool name, read by whoever reads the offer, its
  key included, never a household. Read each time, stored nowhere.

```sql
select device_type, devices, member_intervals, available_intervals
  from flexibility.offer_intervals_by_type('<offer>');
```

- `flexibility.offers_monthly_intervals(participant, from, to, step)`: the
  same quarter hours month by month over the offers of a participant — a
  household, or a group for the households it holds — for the buckets of
  their windows that start in the period, the month cut in the time zone of
  the participant of each device as `offers_monthly()` cuts it: per month
  and device type, the offers and the devices with a member bucket, the
  device-buckets members and those available. Both read the buckets of
  `offer_device_buckets()`, the one place the window of an offer is cut for
  its members, which the module reads for itself and the API roles never
  call. Read by whoever reads the offers of the participant, the key of the
  party they are made to included, never a household.

```sql
select month, device_type, member_intervals, available_intervals
  from flexibility.offers_monthly_intervals('<group>', '2026-06-01', '2026-07-01');
```

- An offer is never asked more at once than the volume it offers. Its
  volume (`volume_kw`) is the limit of the market, what the party it is
  made to may ask of the pool, beside what each device declares and what
  the offer allows of it. `flexibility.offer_asked_kw(offer, from, to)`
  gives the most power asked under the offer at once over a period, kW:
  the sum of the activations under it that run at the same instant and
  whose command still holds — neither dismissed nor failed, as the
  forecast reads them. An order (`activate_offer()`), an activation of one
  device under the offer, or a change of the power an activation asks,
  that would take it past the volume is refused `offer_volume_exceeded`,
  with the power already asked and the volume; a command dismissed frees
  what it held. Read each time, stored nowhere.

```sql
select flexibility.offer_asked_kw('<offer>', '2026-06-01T18:00:00Z', '2026-06-01T19:00:00Z');
```

- `flexibility.offer_forecast(offer, step)`: the flexibility an offer can
  still give over its window, bucket by bucket of `step` (15 minutes by
  default, dated at its start, in UTC), the grid on which the party it is
  made to plans its orders: the devices that take part in the bucket (as
  `participation_gaps()` reads it), the power they can give in the direction
  of the offer (`capacity_kw`, `offer_device_kw()` over the bucket, what
  each household allows then included), the power
  already asked of them in that direction over the bucket (`asked_kw`, its
  mean, under this offer, another or none; an activation whose command was
  dismissed or failed holds nothing), the power still available
  (`available_kw`, device by device, never below zero), its energy
  (`available_kwh`) and the energy cumulated from the start of the window
  (`cumulative_kwh`). A device that says neither what it can give, nor what
  the offer allows of it, nor what its household allows leaves the bucket undecided, null, and the
  cumulated energy from there on. A forecast, never a limit: read each
  time, stored nowhere.

```sql
select bucket, devices, capacity_kw, asked_kw, available_kw, cumulative_kwh
from flexibility.offer_forecast('<offer>');
```

- `flexibility.offer_delivery(offer, method)`: what an offer delivered, the
  figure of a pool the party it is made to settles with whoever offers,
  never a household — the activations asked under it and the devices they
  were asked of, the activations settled with the baseline `method`
  (`meter_before_meter_after` by default), the energy asked and adjusted of
  the settled ones, the realisation rate against the power asked and
  against the ramp, and the remuneration at the price of the offer, in the
  currency of the country of its product. Read each time from the
  activations and their settlements, stored nowhere; a settlement computed
  again is read as it is now.

```sql
select activations, devices, settled, adjusted_kwh, realisation, remuneration, currency
from flexibility.offer_delivery('<offer>');
```

- `flexibility.offer_delivery_intervals(offer, method)`: what an offer
  delivered interval by interval, the report a balance responsible party
  reconciles its position with — for each interval its activations were
  settled on (`interval_start`, `interval_end`, UTC, at the step of the
  settlement, 15 minutes by default), the activations settled there and
  their devices, the power asked of them (`requested_kw`, kW, in the
  direction of the offer), the power delivered against the baseline
  `method` (`delivered_kw`) and the power reachable at the ramp each device
  declares (`ramped_kw`), the deviation (`deviation_kw`, delivered less
  asked) and the realisation (delivered over asked). The energy of its
  intervals sums to the energy adjusted of `offer_delivery()`. Read each
  time from the intervals of the settlements, stored nowhere; a figure of
  the pool, never a household, read by whoever reads the offer
  (`offer_read()`), its key included.

```sql
select interval_start, requested_kw, delivered_kw, deviation_kw, realisation
from flexibility.offer_delivery_intervals('<offer>');
```

- The party an offer is made to reads it with a key, never a household. A
  capability of the module, `flexibility.read` (held by the presets `owner`
  and `editor`), reads the offers of a participant and the figures of their
  pool. A key that holds it alone, issued by an owner of the organisation
  that offers and delegated to the group that offers, reads the rows of
  `flexibility.offers` and what `offer_capacity()`, `offer_capacity_by_type()`, `offer_intervals_by_type()`, `offer_forecast()`,
  `offer_delivery()`, `offer_delivery_intervals()` and `offer_orders()` give, and what `offers_monthly()` gives of the group, — the same figures the organisation reads — and
  nothing else: no participant, device, series, activation or share. Its
  capabilities all end in `.read`, so it runs read only. The four functions
  check the offer once, in `flexibility.offer_read(offer)` (with `data.read`
  as before, or with `flexibility.read`; `offer_not_found` otherwise), then
  read the pool as their owner.

  With `flexibility.order` as well (held by the same presets), the key asks
  its orders on the offer through `activate_offer()` below: each share is a
  command that is only proposed, which the organisation validates; the key
  validates nothing, asks no device one by one, changes no offer and still
  reads no household.

- `flexibility.offer_orders(offer)`: the orders asked on an offer and where
  they stand — one row per order, the activations asked under the offer with
  the same reference (`external_ref`), role (`requested_role`) and period
  (`start_at`, `end_at`), as `activate_offer()` keeps them: the power asked
  of the pool (`requested_kw`, kW, in the direction of the offer), the
  devices it was split over (`devices`), and how many of their commands are
  `proposed`, `validated`, `launched`, `done`, `failed` or `dismissed`. Read
  by whoever reads the offer, its key included (`offer_read()`), as its
  owner: no device, participant or command id. Read each time, stored
  nowhere.

```sql
select external_ref, start_at, end_at, requested_kw, devices, proposed, validated, done, dismissed
from flexibility.offer_orders('<offer>');
```

```sql
select * from create_api_key('<organisation>', 'Balance responsible party', '{flexibility.read,flexibility.order}');
select * from delegate_api_key('<key>', '<the group that offers>');
```

- `flexibility.offer_shares(offer, method)`: the share of each participant
  in what an offer delivered, the figures whoever offers a pool rewards
  each household for — one row per participant whose devices were asked
  under the offer, with the same columns as `offer_delivery()`, which they
  sum to. Read under row level security by whoever reads the devices of the
  offer: the organisation that offers, never the party it is made to, whose
  key gets no row.

```sql
select participant_id, activations, adjusted_kwh, remuneration, currency
from flexibility.offer_shares('<offer>');
```

- `flexibility.offers_monthly(participant, from, to, method)`: what the
  offers of a participant delivered, month by month — the period a pool is
  settled on, over every offer of the month, by the party its offers are
  made to with whoever offers, and by a supplier with the households it
  groups. Per month, direction and currency of the country of the product:
  the offers asked (`offers`), the activations asked under them and their
  devices, the activations settled with the baseline `method`
  (`meter_before_meter_after` by default), the energy asked and adjusted of
  the settled ones, the realisation against the power asked and against the
  ramp, and the remuneration at the price of each offer. An activation
  counts in the month it starts, cut in the time zone of the participant of
  its device, as `monthly()` cuts it; its months sum to what
  `offer_delivery()` gives of each offer. A figure of the pool, never a
  household, read by whoever reads the offers of the participant — with
  `data.read`, or with `flexibility.read`, its key included. Read each time,
  stored nowhere.

```sql
select month, offers, activations, adjusted_kwh, realisation, remuneration, currency
from flexibility.offers_monthly('<group>', '2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z');
```

- `flexibility.offers_monthly_shares(participant, from, to, method)`: the
  share of each participant in the month of `offers_monthly()`, the figures
  a supplier rewards each household of its pool for, month by month — one
  row per month, participant whose devices were asked, direction and
  currency, with the same columns as `offers_monthly()`. The rows of a
  month sum to the month of the pool, and over an offer to what
  `offer_shares()` gives. Read under row level security by whoever reads
  the devices of the pool: the organisation that offers, never the party its
  offers are made to, whose key reads no participant (`participant_not_found`).
  Read each time, stored nowhere.

```sql
select month, participant_id, activations, adjusted_kwh, remuneration, currency
from flexibility.offers_monthly_shares('<group>', '2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z');
```

```sql
insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh)
values ('<participant>', '<product of its pack>', 'down', '2026-06-01T06:00:00Z', '2026-06-01T08:00:00Z', 3, 120)
returning id;
insert into flexibility.offer_devices (offer_id, device_id) values ('<offer>', '<device>');
```

- `flexibility.device_cost(device, direction, from, to, step)`: the cost of
  flexibility of a device, what its household gives up when the device is
  asked, bucket by bucket of `step` (15 minutes by default, dated at its
  start, UTC), per MWh in the currency of its place — `down`, one MWh more
  taken now (or less injected), the price of the bucket less the cheapest
  price of the other intervals of its price that day in its time zone;
  `up`, one MWh less taken now, that cheapest price less the price of the
  bucket; never below zero. A price holds over its own interval: an hourly
  price over each quarter hour of the hour. The price is the one the
  [`kpis`](../kpis) module reads for the same household, which this module
  requires: its nearest `energy_price` series, of the device, its parents
  or its organisation, holding values in the days read
  (`kpis.price_series_of()`), and of several the latest described that holds
  a price in the interval; without one, the energy
  price of its segment the savings indicator `self_consumption_savings`
  reads, the same at every hour, hence a cost of zero; with neither, or a
  bucket without a price, undecided (null). Read under row level security,
  stored nowhere. It does not model a peak shaved, a production consumed,
  the comfort of a heat pump or the losses of a battery.
- `flexibility.offer_cost(offer, step)`: the same on the grid of
  `offer_forecast()`, the figure of a pool, never a household — per bucket
  the devices that take part and the lowest and highest cost among them
  (`min_cost_per_mwh`, `max_cost_per_mwh`), in the currency of the country
  of the product: below the lowest no device is worth asking, above the
  highest all of them are. A device whose cost is undecided leaves the
  bucket undecided. It reads the prices of the households, read by whoever
  reads them (`data.read`): a key holding `flexibility.read` alone reads no
  series and is refused `not_allowed`.
```sql
select bucket, devices, min_cost_per_mwh, max_cost_per_mwh, currency
from flexibility.offer_cost('<offer>');
```
- `flexibility.activate(device, direction, start, end, kW, requested_by,
  requested_role, external_ref, source, offer)`: an activation, checked against
  what the device declares — the power in its direction, its minimum step,
  its shortest and longest activation, the notice it needs from the moment
  the activation is asked to its start (`activation_notice_short`) — and,
  when it names an offer,
  against it: accepted, one of its devices, its direction, inside its
  window, within its volume with what is already asked under it; kept in `flexibility.activations`
  and carried out as a command (`actions.command()`) on the setpoint series
  of power of the device, at its start, with the source ref
  `flexibility.activations:<id>`. The command is proposed: the person, or
  an agent the person allowed, validates it, a connector carries it out and
  reports it (`actions.report()`), as for every command. What the device
  delivered is never a column of the activation: it is read from the series
  of its meter.

```sql
select flexibility.activate('<device>', 'down', '2026-06-01T06:00:00Z', '2026-06-01T06:30:00Z', 3,
                            null, 'aggregator', '<reference of the requester>');
```

- `flexibility.activate_offer(offer, start, end, kW, requested_by,
  requested_role, external_ref, source, split)`: one order on an offer, the power
  the party it is made to asks of the pool in the direction of the offer,
  split over its devices — never a household it names. The power is shared
  pro rata to what each device that takes part on those days, and whose
  notice the order gives from the moment it is asked, can still give over
  the period: the lesser of what the offer allows of it, what it
  declares and what its household allows (`offer_device_kw()`), less what
  is already asked of it at once (`device_asked_kw()`); each share rounded down to the watt and to
  the minimum step of its device, the devices with a step first so that the
  ones without absorb what the rounding left. By merit order
  (`split` `merit_order`, the name the literature gives the dispatch of the
  cheapest units first), the devices are taken in the order of the mean of
  their cost of flexibility over the period (`device_cost()`, at the price
  the indicators read), the household that gives up least first, each asked
  as much as it can still give of what is left, rounded the same way; a
  device whose cost is undecided comes last. Least asked (`split`
  `least_asked`), the devices are taken in the order of the energy already
  asked of them in the direction of the offer (`device_asked_kwh()`: the
  power of each of their activations whose command still holds times its
  length, under any offer or none), the device asked least first, each asked
  as much as it can still give of what is left, rounded the same way: the
  order rotates over the devices as they are asked. Every limit holds the
  same way in all three. By merit order the split reads the prices of the
  households, with `data.read`, as `offer_cost()` does: a key that holds
  `flexibility.order` alone is refused `not_allowed` and splits pro rata or
  least asked, which read the activations of the module and no series of a
  household. Another way is refused `split_method_unknown`. One activation per device
  through `activate()`, each carried out as a command, all or none; the
  order is its activations, with the same reference, and nothing else is
  kept. It is asked by whoever writes the devices of the offer (`data.write`)
  or by the party it is made to (`flexibility.order`), and splits the order
  as its owner. Who takes part is read by `flexibility.participation_gaps(device,
  participant, start, end)`, the participants between a device and the one
  that offers that do not take part on those days, which the check of every
  activation under an offer reads as well.

```sql
select device_id, requested_kw
from flexibility.activate_offer('<offer>', '2026-06-01T18:00:00Z', '2026-06-01T18:30:00Z', 4,
                                null, 'balance_responsible', '<reference of the requester>');

select device_id, requested_kw
from flexibility.activate_offer('<offer>', '2026-06-01T18:00:00Z', '2026-06-01T18:30:00Z', 4,
                                null, 'balance_responsible', '<reference of the requester>', 'person', 'merit_order');

select device_id, requested_kw
from flexibility.activate_offer('<offer>', '2026-06-01T18:00:00Z', '2026-06-01T18:30:00Z', 4,
                                null, 'balance_responsible', '<reference of the requester>', 'person', 'least_asked');
```

- `flexibility.device_asked_kwh(device, direction)`: the energy already
  asked of a device in a direction, kWh — the power of each of its
  activations whose command still holds (neither dismissed nor failed),
  under any offer or none, times its length, whatever their period. Read
  each time, stored nowhere; zero when nothing was asked. Refuses
  `direction_invalid` and `device_not_flexible` (also for a device the
  person cannot read).

- `flexibility.settle(activation, series, method, step)`: what an
  activation delivered, kept in `flexibility.settlements`. It reads a
  measured series of the device, or of a meter of its participant — a
  production or an injection counts as more injection, a consumption or an
  offtake as more offtake, as the grid sees them — each bucket of `step`
  (15 minutes by default) as a mean power, against the baseline of the
  method. The method keeps the name the literature cites it by:
  `meter_before_meter_after` (Meter Before / Meter After, NAESB Business
  Practice Standards for the measurement and verification of demand
  response), the mean power of the bucket just before the activation, held
  for its whole length. The power delivered is the change from that
  baseline in the direction asked; the energy adjusted is its sum over the
  activation, the deviation its mean less the power asked (kW and per cent),
  the realisation the energy adjusted over the energy asked. A device that
  declares a ramp cannot reach the power asked at once: each interval also
  gives the power it could reach at its ramp (`ramped_kw`, the mean over the
  interval of the lesser of the power asked and the ramp times the minutes
  since the start, `flexibility.ramped_kw()`), their energy (`ramped_kwh`)
  and the realisation against it (`realisation_at_ramp`). The ramp is read
  from the device each time; without one, both realisations are the same.
  An activation asked under an offer is paid the energy it adjusted, never
  below zero, at the price per MWh of its offer (`remuneration`, in the
  currency of the country of its product, both kept in the inputs); outside
  an offer, or without a price, it has none.
  A new computation of the same method replaces the settlement.

```sql
select flexibility.settle('<activation>', '<measured production series>');

select results->>'adjusted_kwh', results->>'deviation_pct', results->>'realisation', results->>'realisation_at_ramp'
from flexibility.settlements where activation_id = '<activation>';
```

- `flexibility.monthly(device, from, to, method)`: what the activations of
  a device gave, month by month, read each time from the activations, their
  settlements of one method (`meter_before_meter_after` by default) and the
  device — nothing is stored. Per month, direction and currency: the
  activations asked (`activations`) and settled (`settled`), the energy
  asked and adjusted of the settled ones (`requested_kwh`, `adjusted_kwh`),
  the realisation rate against the power asked and against the ramp
  (`realisation`, `realisation_at_ramp`), the remuneration, in the currency
  of the country of the product of the offer, the power the device can be
  asked in that direction (`capacity_kw`) and the remuneration per MW of it
  (`remuneration_per_mw`). A month is cut in the time zone of the
  participant of the device; an activation counts in the month it starts.

```sql
select month, activations, settled, adjusted_kwh, realisation, remuneration, currency, remuneration_per_mw
from flexibility.monthly('<device>', '2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z');
```

The same figures, by the same formulas, as plain functions an application
embeds without the database: [`@nexgen-os/flexibility`](../../packages/flexibility/README.md),
MIT and without dependency, each function naming the column and the SQL
expression of `monthly()` it reproduces, held equal to it by a test.

The party an offer is made to, with its key, or an agent working for whoever offers,
finds its offers (`flexibility_offers`), reads the capacity, the forecast, the delivery and the shares of an offer
and asks an order on it through the MCP server
([`@nexgen-os/mcp`](../../packages/mcp/README.md), tools `flexibility_offers`, `flexibility_offer_*`
and `flexibility_activate_offer`), as the person whose key or session it
uses; each share of an order is a command the person validates.

An aggregator, a grid operator or an energy manager whose platform asks
activations is a connector of the core: `collectActivations()` of
`@nexgen-os/core` keeps what it asked, each activation through
`activate()`, once per device and reference
([connectors](../../packages/connectors/README.md)).

The availability is a read: the production is written once, in its series, and the
availability is computed from it each time it is asked for. An
availability the operator of the device publishes is a series of the
device, `published`, and is read as such.

Refusals of `power_down_available()`: `series_not_found` (also for a series the person cannot read),
`production_series_required` (a series that is not a measured, simulated or
forecast production of a device), `step_unsupported`, `series_step_too_long`
(an energy kept by a longer step than the one asked, which says nothing of the
power within), and what
`resample()` refuses (`time_zone_required`). Refusals of `activate()`:
`device_not_flexible`, `module_required`, `direction_invalid`,
`activation_period_invalid`, `activation_duration_invalid`,
`activation_notice_short` (a start sooner than the notice of the device from the moment it is asked),
`activation_power_invalid`, `activation_step_invalid`, `offer_not_accepted`,
`activation_outside_offer`, `activation_outside_participation`, `offer_volume_exceeded` (more, with what is already asked under the offer at the same instant, than its volume), `offer_not_prequalified` (more, with what is already asked under the offer at the same instant, than the capacity prequalified over its period, on a product that asks a prequalification), `household_limit_exceeded` (more, with what is already asked of the device at the same instant, than its household allows over the period), `activation_power_invalid` also when, with what is already asked of the device at the same instant, it asks more than the device declares or its offer may ask of it, `time_zone_required` (a period without a time zone), and what `actions.command()` refuses. Refusals of a change of the period or of the group of a participant (`join_date`, `leave_date`, `parent_id`) with a command still waiting under an offer: `time_zone_required` (a period without a time zone). Refusals
of an offer: `offer_product_country`, `offer_direction_invalid`,
`offer_volume_invalid`, `offer_not_prequalified` (submitted or accepted with more volume than the capacity prequalified over its window, or none), `offer_device_foreign`. Refusals of `settle()`: `activation_not_found`,
`baseline_method_unknown`, `series_not_found`, `delivery_series_required`
(a series that is not a measured power or energy of the device or of a meter
of its participant), `step_unsupported` (a step of a day or more, or one
that does not divide the activation), `series_step_too_long` (an energy kept
by a longer step than the one it is settled by), `baseline_values_required`,
`delivery_values_required` (an interval of the activation without a value,
whose energy was measured in part, or whose register was not read at both its
edges),
and what `resample()` refuses. Refusals of `offer_read()`, `offer_capacity()`, `offer_capacity_by_type()` and `offer_orders()`: `offer_not_found` (also for an offer the person cannot read). Refusals of `offer_forecast()` and `offer_intervals_by_type()`: `offer_not_found` (also for an offer the person cannot read), `step_unsupported` (a step of a day or more, or one that does not divide the window of the offer), `time_zone_required` (a participant with a period and no time zone). Refusals of `activate_offer()`: `split_method_unknown` (a split other than `pro_rata` or `merit_order`), `offer_not_found` (also for an offer the person cannot read), `not_allowed` (an offer the person reads and may not order on), `offer_not_accepted`,
`activation_period_invalid`, `offer_capacity_undecided` (a device that says
neither what it can give in the direction of the offer, nor what the offer
allows of it, nor what its household allows), `activation_power_invalid` (more than the devices that take
part can give), `offer_volume_exceeded` (more, with the orders already
asked at the same instant, than the volume offered), `activation_step_invalid` (a rest the steps of the devices
cannot hold), `not_allowed` also for an order by merit order without `data.read`, and what `activate()` refuses. Refusals of `offers_monthly()` and `offers_monthly_shares()`: `participant_not_found` (also for a participant the person cannot read), `period_invalid`, `baseline_method_unknown`, `time_zone_required` (a device whose participant has no time zone). Refusals of `monthly()`: `device_not_flexible`
(also for a device the person cannot read), `period_invalid`,
`baseline_method_unknown`, `time_zone_required` (a participant without a
time zone). Refusals of `device_asked_kwh()`: `direction_invalid`,
`device_not_flexible` (also for a device the person cannot read).

## What it does not model

The power upwards of a generator (its headroom below its rated power, which
a PV system curtailed only has when it already is); the power a load can
shift; a minimum operating point below which a device cannot run; the ramp back
to the operating point after an activation, which is held and not yet
applied; the setpoint of a device under two activations that overlap: each
is carried out as its own command, at its start, with its own power, so the
later one replaces the earlier on the setpoint series rather than adding to
it (2 kW from 10:00 and 1 kW from 10:30 give a setpoint of 1 kW at 10:30,
where 3 kW are asked) — the checks, the forecast and the split read the sum,
the commands do not; the volume of an offer against the power its devices
can give, which is the person's to say; the operating point of each device in the forecast of an offer, which reads what it declares and not a forecast series of its production or its consumption, and the power an activation in one direction frees in the other; the period a participant takes part
in a pool kept as a history when it moves from one group to another; the comfort a household sets in its own terms (a temperature, a charge by an hour), which it says in kW; a prequalification withdrawn or lowered after an offer was accepted, which leaves the offer as it is and holds only the orders from then on; another split of an order than pro rata to what
each device can give, by the cost of each or by the energy already asked of
each (by the energy each delivered, read from its meter, or a cost that
counts the comfort or the wear of a device); the penalty of an activation that fell
short, which reads the rules of its product and comes with them; no pack publishes a product yet.

## Conventions

Powers in kW, energies in kWh, a bucket dated at its start, in UTC.
