# From zero to a first series

The shortest way from an installation to a value read back: a key, a
project, a participant, a meter, readings sent and read again as one hour.
Each step is a command of [`nexgen-os`](../packages/cli/README.md), and
says the same gesture as a tool of the [MCP server](../packages/mcp/README.md),
in Python ([`packages/python`](../packages/python/README.md)) and over the
REST API Supabase gives the schema. The commands below are the ones
[`packages/cli/tests/first-series.test.ts`](../packages/cli/tests/first-series.test.ts)
plays, with the same figures.

## 0. An installation

On an empty Supabase project with PostGIS, from its connection string in
`NEXGEN_DB_URL` (never in a file), with the packs of the countries you work
in — there is no default country:

```sh
npx nexgen-os init --dry-run
npx nexgen-os init --packs <cc>
npx nexgen-os doctor
```

Then expose `nexgen` and the module schemas in *Project settings → Data API
→ Exposed schemas*. Every refusal starts with its name; the installer's
guide has the rest: [`packages/cli/README.md`](../packages/cli/README.md).

## 1. An organisation and a key

A person of the project's Supabase Auth creates the organisation, becomes
its owner, and issues a key for the machine that will send the readings —
with `--write`, since it writes:

```sh
export NEXGEN_ACT_AS_USER_ID=<the owner's auth.users id>
npx nexgen-os organisation create --name "Harbour cooperative" --json
npx nexgen-os key create --organisation <organisation> --name "Meter import" --write --json
```

The secret (`ngk_…`) is printed once. The key acts as the person who issued
it, within that organisation only ([access](access.md#api-keys)); a key
without `--write` only reads. From here, the commands run as the key:

```sh
unset NEXGEN_ACT_AS_USER_ID
export NEXGEN_API_KEY=<the secret>
```

## 2. Where the readings come from

A value says where it comes from: every series names a row of `sources`.
The vocabulary is the installation's, written by its owner — the seeds
carry the open sources (registers, weather, grid operators' hubs); the
system your readings come from is added once, in the SQL editor:

```sql
insert into nexgen.sources (code, name, kind, description)
values ('harbour_meter_export', 'Harbour cooperative meter export', 'file',
        'The quarter-hour readings the cooperative exports from its metering system.');
```

## 3. A project, a participant, a meter

```sh
npx nexgen-os project create --organisation <organisation> --name Harbour --country <cc> --json
npx nexgen-os participant add --project <project> --name Bakery --time-zone Europe/Brussels \
  --address "<street and number, postcode, town>" --json
npx nexgen-os meter declare --participant <participant> --identifier 541448000000000001 --scheme gs1_gsrn --json
```

A participant is a place: its country, its time zone and its point decide
its rules and its days. Without a time zone, it has no daily readings
(`time_zone_required`). The address goes through the geocoders of
`NEXGEN_GEOCODERS`; `--place` takes a GeoJSON point instead.

As tools: `create_project`, `add_participant`, `declare_meter`.

## 4. Readings sent

Four quarter-hours of energy taken from the grid, in kWh, each dated at the
**start** of its interval, in a file `readings.json`:

```json
[
  { "at": "2026-06-01T08:00:00Z", "value": 0.25 },
  { "at": "2026-06-01T08:15:00Z", "value": 0.30 },
  { "at": "2026-06-01T08:30:00Z", "value": 0.20 },
  { "at": "2026-06-01T08:45:00Z", "value": 0.25 }
]
```

```sh
npx nexgen-os series store --values readings.json --organisation <organisation> \
  --object-kind meter --object <meter> --quantity offtake_energy \
  --source harbour_meter_export --step "15 minutes" --json
# { "seriesId": "<series>", "inserted": 4 }
```

The series of the meter, its quantity, kind and source is found or created
once; a value already there is replaced, so sending a file again writes no
second series. Another unit is converted to the quantity's with `--unit`
(`--unit W-HR`). Quantities and their units: `select code, unit from nexgen.quantities`.

The same gesture, `store()`, the one write path of the model:

- MCP: the tool `store_series`, with `object_kind`, `object_id`,
  `organisation_id`, `quantity_code`, `source_code`, `step` and `values`;
- Python: `nexgen.store({"object_kind": "meter", "object_id": meter, "quantity_code": "offtake_energy", "step": "15 minutes", "source_code": "harbour_meter_export"}, [(at, value), …])`, in the quantity's unit when none is named;
- REST, as a person signed in with Supabase Auth:

  ```sh
  curl -X POST "$SUPABASE_URL/rest/v1/rpc/store" \
    -H "apikey: $SUPABASE_ANON_KEY" -H "Authorization: Bearer $ACCESS_TOKEN" \
    -H "Content-Profile: nexgen" -H "Content-Type: application/json" \
    -d '{"p_series_id": null,
         "p_at": ["2026-06-01T08:00:00Z", "2026-06-01T08:15:00Z", "2026-06-01T08:30:00Z", "2026-06-01T08:45:00Z"],
         "p_value": [0.25, 0.30, 0.20, 0.25],
         "p_series": {"object_kind": "meter", "object_id": "<meter>", "quantity_code": "offtake_energy",
                      "step": "15 minutes", "source_code": "harbour_meter_export"}}'
  ```

## 5. Read back

```sh
npx nexgen-os series read --series <series> --from 2026-06-01T08:00:00Z --to 2026-06-01T09:00:00Z --step "1 hour" --json
# [ { "bucket": "2026-06-01T08:00:00Z", "value": 1, "samples": 4, "expected": 4, … } ]
```

One hour, 1.00 kWh, from the four quarter-hours it expected. A step of a
day is cut in the participant's time zone. The same read, `resample()`:

- MCP: `read_series` with `series_id`, `from`, `to`, `step`;
- Python: `nexgen.resample(series, start, end, "1 hour")`;
- REST: `POST /rest/v1/rpc/resample` with `Content-Profile: nexgen` and
  `{"p_series_id": "<series>", "p_from": "…", "p_to": "…", "p_step": "1 hour"}`.

The indicators of the participant over a period, from the same series:
`npx nexgen-os kpis --object-kind participant --object <participant> --from <iso> --to <iso>`.

## When it says no

Every refusal is named and says what to fix: `read_only` (a gesture that
writes, from a key without `write`), `object_not_found` (an object the key
does not reach, or may not write a series of), `series_not_found`,
`time_zone_required`. Report it with its name, never retry blindly
([AGENTS.md](../AGENTS.md#when-the-database-says-no)).
