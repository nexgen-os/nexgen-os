# nexgen-os — the installer of Nexgen OS

Nexgen OS is a world model for energy assets — organisations, projects, participants, their meters, devices and series — and the open source operating system built on it, driven by AI agents that work as users of the model.

`nexgen-os` installs Nexgen OS on a Postgres database with PostGIS — an
empty [Supabase](https://supabase.com) project is the usual one — brings an
installation up to date, and says what is wrong with one. It applies the
core's migrations and vocabularies, the modules and the country packs asked
for, in order, each file in its own transaction, and records every file in
`nexgen.schema_migrations` so that a second pass applies only what is missing.

The examples below run it with `npx nexgen-os`, with nothing installed. Once
installed (`npm install -g nexgen-os`), the same commands answer under the
shorter name `nexgen`: `nexgen init`, `nexgen doctor`, `nexgen migrate`.

## On an empty Supabase project, in five commands

1. In the project's SQL editor, enable PostGIS:

   ```sql
   create extension if not exists postgis with schema extensions;
   ```

2. Copy the connection string (*Connect → Session pooler*, or the direct
   connection) and keep it in the environment, not in a file:

   ```sh
   export NEXGEN_DB_URL='postgresql://postgres.<ref>:<password>@<host>:5432/postgres'
   ```

   Or give the project's ref and region, with the database password in the
   environment, and the installer finds the session pooler itself (the same
   flags as Ekwo OS):

   ```sh
   export NEXGEN_DB_PASSWORD='<password>'
   npx nexgen-os init --dry-run --project-ref <ref> --db-region <region>
   ```

3. See what would be applied, without applying it:

   ```sh
   npx nexgen-os init --dry-run
   ```

4. Install the core and every module shipped, and the packs of the countries
   you work in (none by default — a country is a choice, not a default):

   ```sh
   npx nexgen-os init --packs <country code>
   ```

5. Check the installation:

   ```sh
   npx nexgen-os doctor
   ```

Then expose the schema `nexgen` (and one schema per module) to the API in
*Project settings → Data API → Exposed schemas*. No schema is given to the
anonymous role: everything is read signed in, under row level security.

## Then, an organisation and the people in it

An installation holds no organisation. The first one is created by a person
of the project's Supabase Auth, who becomes its owner, and who then gives
the others their roles and issues the keys of the machines and the agents —
the gestures below, run as that person:

```sh
export NEXGEN_ACT_AS_USER_ID=<the owner's auth.users id>
npx nexgen-os organisation create --name "<name>"
npx nexgen-os member add --organisation <id> --user <a colleague's id> --role editor
npx nexgen-os key create --organisation <id> --name "<an agent>" --write
```

A colleague who has no account yet is invited by their address instead: they
join in the role offered as they sign in, with no id to look up.

```sh
npx nexgen-os member invite --organisation <id> --email colleague@example.org --role viewer
npx nexgen-os invitation list --organisation <id>
```

Who may do what with each role: [`docs/access.md`](../../docs/access.md).

## Signing in as yourself: `login`, `whoami`, `logout`, `mcp`

The commands of Ekwo OS under the same names. A person signs in to the
installation's own Supabase Auth, with the address they were invited by:

```sh
npx nexgen-os login --supabase-url https://<ref>.supabase.co --anon-key <publishable key> --email you@example.org
npx nexgen-os login --code <the code of the e-mail, or its sign-in link>
npx nexgen-os whoami
npx nexgen-os mcp        # the MCP server over stdio, as you
```

Somebody invited holds no connection string. Where the installation hosts
its MCP server ([how](../mcp/README.md#over-http-hosting-it-for-others)),
they name it once as they sign in, and `nexgen-os mcp` relays the protocol
there with their session:

```sh
npx nexgen-os login --supabase-url https://<ref>.supabase.co --anon-key <publishable key> \
  --email you@example.org --mcp-url https://mcp.example.org/mcp
npx nexgen-os login --code <the code of the e-mail, or its sign-in link>
```

```json
{ "mcpServers": { "nexgen": { "command": "npx", "args": ["-y", "nexgen-os", "mcp"] } } }
```

- **A code, or a password.** Without a password the installation sends a
  code to the address, and a second `login --code` finishes: it takes the
  six digits, or the whole link of the e-mail where the installation sends a
  link. With `NEXGEN_PASSWORD` set (or `--password`), `login` signs in at
  once. The password is sent to the installation once and written nowhere.
- **The session** is kept in `$NEXGEN_CONFIG_DIR`, else
  `$XDG_CONFIG_HOME/nexgen-os`, else `~/.config/nexgen-os`, readable by you
  alone, and renewed on its own. `logout` ends it, on this machine only.
- **Invitations are taken as you sign in**: through the installation's API
  where it exposes the `nexgen` schema, and otherwise on the database
  connection of your first gesture. `invitation accept` takes them by hand,
  and names the refusal of one that could not be taken.
- **The gestures below and `nexgen-os mcp` act as the session kept** whenever
  the environment names nobody else (`NEXGEN_API_KEY`, `NEXGEN_ACCESS_TOKEN`,
  `NEXGEN_ACT_AS_USER_ID`). They still reach the database through
  `NEXGEN_DB_URL`: row level security then binds as you.
- **`nexgen-os mcp` without `NEXGEN_DB_URL`** relays stdio to the hosted
  server kept at sign-in (`--mcp-url`, or `NEXGEN_MCP_URL`): each message is
  posted with your session, renewed on its own, and the database of the
  installation still decides what you read. The address is https — a session
  is never sent in clear — and a request that could not be relayed is
  answered by name (`sign_in_required`, `mcp_not_reached`).
- **Never a `service_role` key**: `login` refuses it by name.

## Commands

| Command | What it does |
|---|---|
| `init [--modules a,b] [--packs xx] [--dry-run]` | Installs the core, the modules (default: every module shipped: a folder of `modules/` with its `module.json`) and the packs (default: none). Idempotent: a recorded file is skipped, so `init --modules solar` on an installation adds the module. |
| `migrate [--dry-run]` | Applies what this release adds to the core and to the modules and packs already installed. |
| `doctor [--json]` | Schema version, files applied per scope, modules, packs, PostGIS, row level security on every table of `nexgen` and of the module schemas, vocabulary counts. Exits 1 with one named line per problem. |
| `status [--json]` | Version, modules, packs, and the number of organisations, participants, devices and series. |
| `pack build <cc>\|--all [--root dir] [--json]` | In a clone of the repository, no database: validates `packs/<cc>/` against `packs/schema/pack.1.json`, compiles it into `supabase/seed/<n>_pack_<cc>.sql` and writes its checksum into `pack.json`. |
| `pack check <cc>\|--all [--root dir] [--json]` | The same in memory: exits 1 with one named line per problem when a pack fails its checks, its golden cases do not hold their shape (`golden_missing`, `golden_source_missing`, `golden_tolerance_missing`…) or a committed seed is not its exact output. The CI runs `pack check --all`. What a pack holds and the checks: [`packs/README.md`](../../packs/README.md). |
| `try [--year yyyy] [--json]` | No database, no account: installs the core and the `solar` module in a Postgres in memory (PGlite with PostGIS, optional dependencies loaded by this command only, `pglite_required` when they are missing; `dataset_missing` when the assets of an older build lack example 01), loads the house of example 01 with its PV system, computes its yield for one calendar year (default: the last full one but two) as an estimate of `solar` and prints it by month, with the estimate's provenance and the weather it read. The yield is the module's code: run it from a clone, `npx tsx modules/cli.ts try`; started without it, the command refuses with `computation_not_loaded`. |

Every command but `try` and `pack` reads the connection string from `--db`,
then from `--project-ref` with `--db-region`, then from `NEXGEN_DB_URL`.
With a project's ref, the connection string is the session pooler of a
Supabase project, on port 5432; its host carries a generation
(`aws-0-<region>`, `aws-1-<region>`) that nothing says before asking, so both
are tried and the one that holds the project is kept. The password is read
from `NEXGEN_DB_PASSWORD`, or `--db-password`, which a shell's history keeps.
Each missing piece is refused by name: `invalid_project_ref`,
`db_region_required`, `invalid_region`, `db_password_required`, and
`pooler_not_found` when neither generation holds the project in that region;
any other refusal of the pooler, a wrong password for one, is printed as it
came. No address of the direct connection is built from a ref: it resolves to
IPv6 only on recent projects; pass it with `--db`.
A remote host is reached over TLS; pass `--ca <file>` (on Supabase, the
certificate under *Database settings → SSL configuration*) to verify the
server's certificate, or put `sslmode` in the connection string to decide
yourself. Prefer the session pooler or the direct connection to the
transaction pooler: a migration is one transaction and keeps its session.

## Gestures, as a person

The same gestures the MCP server offers ([`@nexgen-os/mcp`](../mcp/README.md)),
from the same functions of [`@nexgen-os/core`](../core/README.md), so a
command and a tool cannot disagree. `init`, `migrate` and `doctor` run as the
owner of the database, because they install it; these commands run as a
person, under row level security, in one transaction each:

| Variable | Who the command acts as |
|---|---|
| `NEXGEN_API_KEY` | the issuer of a key, within its organisation, read only unless the key carries `write` |
| `NEXGEN_ACCESS_TOKEN` | a person's session, verified with `SUPABASE_URL` and `SUPABASE_ANON_KEY` |
| `NEXGEN_ACT_AS_USER_ID` | a person by their `auth.users` id, for whoever holds the connection |

| Command | What it does |
|---|---|
| `organisation create --name <n>` | `create_organisation()`: an organisation, the person its owner |
| `member add --organisation <id> --user <id> [--role owner\|editor\|viewer]` | `add_member()`, as an owner; `viewer` when no role is given, `already_member` when the person has one |
| `member list --organisation <id>` | The members and their roles: an id and a role, nothing more of an account |
| `member role --organisation <id> --user <id> --role <r>` · `member remove --organisation <id> --user <id>` | `set_member_role()`, `remove_member()`, as an owner; `last_owner` when the organisation would have none left |
| `member invite --organisation <id> --email <address> --role owner\|editor\|viewer [--project <id>]` | `invite_member()`: offers the role to an address, in the organisation or, with `--project`, in that one project (`editor` or `viewer`); as whoever holds `shares.manage`, and only an owner offers `owner`. The token is printed once; inviting the same address again withdraws the invitation still open |
| `participant invite --participant <id> --email <address>` | `invite_participant()`: offers a participant its own account, as the end customer it is |
| `invitation list --organisation <id>` · `invitation revoke <id>` | The invitations still open, never a token; a withdrawal (`revoke_invitation()`), refused as `invitation_already_accepted` once the person joined |
| `invitation accept` | `accept_invitations()`: takes the invitations open to the address of the session, and says how many; `sign_in_required` for a person named by their id alone |
| `key create --organisation <id> --name <n> [--write \| --capabilities <code,…>] [--expires <iso>]` | Issues a key, as a person who holds `members.manage` (an owner), with `data.read`, and `data.write` with `--write`, or with the codes `--capabilities` lists (`flexibility.read`, and `flexibility.order` to order, for the party an offer is made to); the secret is printed once |
| `key list --organisation <id>` · `key revoke <id>` | The keys, never a secret; a withdrawal, at once |
| `key delegate <id> [--participant <id>]` | The one participant a key reaches, for the app of a final customer: the rows of that participant and of the participants it groups, nothing else of the organisation; none for the whole organisation |
| `key restrict <id> [--networks <cidr,…>]` | The networks a key is used from (`203.0.113.0/24,2001:db8::/32`), none for anywhere; a restricted key is refused from another address, and wherever the address of the client is unknown — the command line and the MCP server over stdio — so it serves through the MCP server over HTTP |
| `key rotate <id> [--overlap <interval>]` | A new key with the name, capabilities, lifetime and networks of the one it replaces, its secret printed once; the old key works for the overlap (`'1 hour'`, `'7 days'`; one day by default), then is refused as `api_key_expired` |
| `project create --organisation <id> --name <n> --country <cc> [--kind k]` | `create_project()` |
| `project import --organisation <id> --file <study.pvprj> --country <cc> [--time-zone tz] [--dry-run]` | A PV\*SOL study ([`@nexgen-os/pvsol`](../formats/pvsol/README.md), `importPvsolStudy()`): the project, one participant at the system's address in the country given, its inverters, and its PV system with one array per face, each with its orientation and power, in the `solar` module; prints what became of each and the results PV\*SOL simulated. Refused before anything is written as `pvsol_unreadable`, `pvsol_incomplete` (an array without its power or orientation) or `module_not_installed` |
| `project import --organisation <id> --file <description.json\|sheet.csv\|sheet.xlsx> [--worksheet <name>] [--dry-run]` | A project described as data — its participants with their place, their meters and devices, the identifiers each is known by — through the same functions (`importProject()`), or a project sheet a spreadsheet saved ([`@nexgen-os/project-sheet`](../formats/project-sheet/README.md), `importProjectSheet()`; in a workbook, the worksheet `--worksheet` names or the first; refused whole as `sheet_unreadable` with the line of each cell it cannot read); written again, it finds what is there and creates only what is new; `--dry-run` writes nothing and says what it would create |
| `job submit --organisation <id> --project-file <project.json> --file <lines.ndjson>` | An import job: a file of one participant per line (its place, time zone, identifiers, meters and devices, as in a description) queued at once to join the project of `project.json` (`{ name, country, kind?, identifiers? }`), `submit_import_job()`; a line that is not one JSON object fails there, `line_unreadable`. Prints the job and its counts |
| `job run <id> [--max-lines <n>]` · `job show <id>` | Writes the queued lines of a job in the order of the file, each as `project import` would (`runImportJob()`), in one transaction per command: `--max-lines` bounds it, run it again until the job is `done`; a line refused keeps its named refusal and the others are written. `show` prints where the job stands and the lines that failed |
| `webhook create --organisation <id> --url <https://…> --events <code,…> --secret-ref <name>` · `webhook list --organisation <id>` · `webhook delete <id>` | An https address of the organisation where the events it wants (`import_job.done`) are posted, signed with the secret `--secret-ref` names in the installation's vault, never the secret itself (`members.manage`); the webhooks; a removal |
| `webhook deliver --organisation <id>` | Posts each event its webhooks have not received yet (`deliverWebhooks()`), signed with the secret held by the environment variable its `secret_ref` names; prints each attempt. Run it after `job run`, or on a schedule: an event refused is tried again after 1, 2, 4, 8 then 16 minutes |
| `participant add --project <id> --name <n> [--place <json>\|--address <text>] [--country cc] [--time-zone tz] [--category c]` | `join_project()`; an address through the geocoders of `NEXGEN_GEOCODERS` |
| `meter declare --participant <id> --identifier <v> --scheme <s> [--direction d]` | `declare_meter()` |
| `device install --participant <id> --type <t> --name <n> [--product <id>] [--power kw]` | `install_device()` |
| `device status <id> --status installed\|in_service\|out_of_service [--on yyyy-mm-dd]` | `set_device_status()` |
| `series import --format homeassistant --file <path> --entity <id> --organisation <id> --object-kind <k> --object <id> --quantity <code> --source <code>` | The readings of a Home Assistant export, through `store()` |
| `series store --values <file.json> --organisation <id> --object-kind <k> --object <id> --quantity <code> --source <code> [--step <interval>] [--value-kind interval\|instant\|cumulative] [--unit <code>]` | Values `[{ "at", "value" }]`, each dated at the start of its interval, through `store()`, the gesture of the MCP tool `store_series`: the series is found or created once, a value already there replaced |
| `series read --series <id> --from <iso> --to <iso> --step <interval>` | The series per bucket of a regular step (`resample()`), as the tool `read_series` reads it. From zero to a first series: [`docs/first-series.md`](../../docs/first-series.md) |
| `size --module solar\|battery --request <file.json>` | To size with a named criterion ([0045](../../docs/decisions/0045-to-size-is-one-gesture.md)); the request is the module's |
| `kpis --object-kind <k> --object <id> --from <iso> --to <iso>` · `kpis compute … --indicator <code>` | `kpis.of()`, `kpis.compute()` |
| `solar estimate --project <id> --name <n> --country <cc> --lon <x> --lat <y> --kwp <p> --azimuth <deg> --tilt <deg> [--year yyyy] [--loss pct] [--time-zone tz]` | A PV system at a point and its yield, in one command: the participant joins the project at the point (`join_project()`), its system is described with one array (`describePvSystem()`: a device of type `solar`, `solar.devices`, `solar.pv_arrays`; azimuth in degrees clockwise from true north), the `solar` module estimates the yield — the mean of every year PVGIS covers, or the calendar year `--year` names — and it is read back by calendar month with its provenance. The system loss is the place's `system_loss`, resolved by `parameter_of()` (14 % at the generic level); `--loss`, a percentage, sets it on the participant, and the answer says the level it was read at. One transaction: a refusal keeps nothing. The yield is the module's code: from a clone, `npx tsx modules/cli.ts solar estimate …` |
| `heat balance --network <id> --from <iso> --to <iso>` · `heat balances --network <id>` · `heat performance --device <id> --from <iso> --to <iso>` · `heat reuse --participant <id> --from <iso> --to <iso>` · `heat recovered --participant <id> --from <iso> --to <iso>` · `heat cost --investment <a> --fixed-cost <a> --energy-cost <a> --delivered-kwh <kWh> --discount-rate <r> --lifetime <years>` | `heat.balance()`, kept in `heat.balances` and read back; `heat.seasonal_performance()`, `heat.energy_reuse_factor()` and `heat.recovered_heat()`, measured, and `heat.levelised_cost()`, from the amounts given, stored nowhere — the gestures the MCP server's heat tools call |

`--json` prints what the gesture answered; a refusal is printed by its name
and exits 1. `size` runs the code of its module: from a clone of the
repository, `npx tsx modules/cli.ts size …` carries it.

## Refusals

The refusals the database raises are listed in
[`docs/refusals.md`](../../docs/refusals.md). Those of the command line
itself also start with a name: `postgis_required` (with the line to run),
`not_installed`, `package_too_old` (the database is newer than this package),
`database_too_old` (the database is below this package's floor: run the
release named first), `unknown_module`, `unknown_pack`,
`pack_requires_module`, `db_url_required`, `sign_in_failed` (with what the
installation's auth answered), `sign_in_required` (nobody is signed in, or
the session ended: `nexgen-os login`), `mcp_not_started`, `mcp_not_reached` (the hosted MCP server did not answer), `schema_taken` (a schema a module
would create is already in the database, as Supabase's own `storage` is:
`init` refuses before applying anything and names the schema and the module)
and `module_renamed` (the database holds a module under the code it carried
in an earlier release, decision 0054). `doctor` adds `schema_taken` and
`module_renamed` too, `rls_disabled`,
`migrations_pending`, `module_unregistered`, `unknown_migration`,
`schema_version_missing`, `history_missing`, `vocabulary_empty` and
`module_table_detached` (a table of a module schema that carries
`organisation_id` and reaches no table of the core but `organisations` by a
path of foreign keys, decision 0042) and `attachments_orphaned` (attributes,
identifiers, documents, series or a module's table about an object of the
core whose object is gone, listed by kind, decision 0001), and, with the
`billing` module beside Ekwo OS on the same database, `billing_keys_missing`
(Ekwo OS was installed after the module and none of its foreign keys to
Ekwo's tables is there yet: `nexgen-os migrate` adds them),
`billing_key_unlinked` and `billing_held_twice`
([With Ekwo OS](../../docs/with-ekwo-os.md)).

`pack build` and `pack check` refuse with `not_a_checkout` (no
`packs/schema/pack.1.json` under the root) and `unknown_pack`, and name each problem of a pack: `pack_json_invalid`, `pack_schema_invalid`,
`pack_executable`, `default_without_unit`, `default_without_reference`,
`section_missing`, `section_required`, `file_unlisted`, `country_mismatch`,
`region_undeclared`, `region_foreign`, `time_zone_unknown`,
`time_zone_undeclared`, `pattern_invalid`, `example_mismatch`,
`source_undeclared`, `validity_invalid`, `validity_overlap`,
`voltage_range_invalid`, `module_required`, `certification_incomplete`,
`duplicate_code`, `code_taken`, `seed_sequence_taken`, `checksum_mismatch`,
`seed_missing`, `seed_stale` and `seed_orphan`. Usage errors exit 2.

## Versions

`nexgen.nexgen_schema_version()` answers the version of the schema in the
database. This package declares, in `package.json` under `nexgenOs`, the
version its migrations bring a database to (`schemaVersion`) and the oldest
database it can bring forward (`schemaMin`). How they move at a release:
[`docs/releasing.md`](../../docs/releasing.md).

## As a library

```ts
import { connect, install, doctor } from 'nexgen-os';

const db = await connect(process.env.NEXGEN_DB_URL!);
await install(db, { modules: ['solar', 'weather'], packs: [] });
console.log((await doctor(db)).problems);
await db.close();
```

The engine works on any `SqlClient` (`exec`, `query`, `close`); the tests of
this repository build every database through it, on PGlite.

Licence: AGPL-3.0-only.
