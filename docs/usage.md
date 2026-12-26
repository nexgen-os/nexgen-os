# Usage — the limits of a request

What one request may ask of an installation of Nexgen OS, the same through
every surface: a command of `nexgen-os`, a tool of the MCP server, the Python
client and the REST API the installation's Supabase serves. Each figure is a
constant of `@nexgen-os/core` (`packages/core/src/limits.ts`);
`tests/limits.test.ts` holds this page, `supabase/config.toml`, the core's
`window()` and the Python client equal to it.

| Limit | Figure | Where it holds |
|---|---|---|
| Rows one list returns | **1000** (`MAX_ROWS`) | PostgREST's `max_rows`; a gesture or a tool that lists clamps its `limit` between 1 and 1000 |
| Rows a list returns when no `limit` is given | 100 for objects, 50 for charging sessions, 20 for estimates, settlements and balances | The gestures of `@nexgen-os/core` and the tools that call them |
| Values one write sends | **100000** (`MAX_VALUES`) | `store_series` refuses more; send a longer history in several writes |
| Bytes the body of one request to the MCP server over HTTP holds | **16777216** (`MAX_BODY_BYTES`) | A longer body is answered `413`, `body_too_large`; send a longer history in several writes |
| Values `window()` reads by default | **100000** (`MAX_VALUES`) | `nexgen.window()`, `window()` of the core and of the Python client; ask a shorter period or a larger `limit` |

## Writing again is safe

A value sent again for the same series and instant replaces the one stored:
a write that failed halfway is sent again whole, never sorted out by hand. A
building model already imported is refused by name (`already_imported`), and
a settlement sent again to Ekwo OS returns the drafts it holds.

## Writing many at once

A thousand customers are one file, not a thousand calls. Send it as an
import job: one participant per line (ndjson), with its place, its time
zone, the identifiers it is known by, its meters and its devices, as the
description of a project gives one, and the project they all join.
`submit_import_job()` (`POST /rpc/submit_import_job`, the MCP tool
`submit_import_job`, `nexgen-os job submit`) answers at once with the job;
`runImportJob()` of `@nexgen-os/core` (the tool `run_import_job`,
`nexgen-os job run`) writes its lines in the order of the file, a bounded
number per run if you ask, each line on its own: a line refused keeps its
named refusal and the others are written. `import_job_status()` says where
the job stands, and its failed lines are rows of `import_job_lines` with
their refusal. A line written again finds what the first one wrote: a job
sent twice creates nothing twice.

Rather than asking again and again whether a job is done, name a webhook:
an https address of the organisation, the events it wants
(`import_job.done`) and the name of its signing secret in the
installation's vault (`create_webhook`, `nexgen-os webhook create`, or an
insert into `webhooks`). `deliverWebhooks()` of `@nexgen-os/core`
(`nexgen-os webhook deliver`) posts each event not received yet as JSON
`{ id, type, occurred_at, data }`, `data` the job as `import_job_status()`
counts it, signed in the header
`Nexgen-Signature: t=<seconds>,v1=<HMAC-SHA256 hex of "<t>.<body>">`;
check it with `verifyWebhookSignature()` and keep each `id` once. An
answer outside 2xx is tried again after 1, 2, 4, 8 then 16 minutes, and
`webhook_deliveries` says what was tried.

## Reading what changed

Series are not pushed: a client reads them. Ask `latest()` (`POST /rpc/latest`, or
`latest()` of `@nexgen-os/core` and of the Python client) no more often than
the step of the series — a series of quarter-hours
changes at most every 15 minutes, a daily one once a day. A computation
(`size`, a settlement, a balance) answers in the same request and keeps its
result with its provenance: read it back from its table rather than
computing it again.

## What the installation decides

Nexgen OS sets no rate of requests of its own. The installation's Supabase
project does — its plan, its pooler and the limits of its Auth — and so does
the person who runs it: a hosted installation says its own figures, beside
these. A request beyond them is answered by Supabase, not by the schema.
