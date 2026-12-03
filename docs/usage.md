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
| Values `window()` reads by default | **100000** (`MAX_VALUES`) | `nexgen.window()`, `window()` of the core and of the Python client; ask a shorter period or a larger `limit` |

## Writing again is safe

A value sent again for the same series and instant replaces the one stored:
a write that failed halfway is sent again whole, never sorted out by hand. A
building model already imported is refused by name (`already_imported`), and
a settlement sent again to Ekwo OS returns the drafts it holds.

## Reading what changed

Nothing is pushed: a client reads. Ask `latest()` (`POST /rpc/latest`, or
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
