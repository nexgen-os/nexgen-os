# 0067 — A file of lines is a job, each line written on its own by the one importer

> Status: accepted

## Context

An integrator — a supplier, a community operator, the app of a final
customer — brings its customers by the thousand. `importProject()` writes a
described project whole or not at all, in one request: one participant it
cannot write refuses the thousand, and a request that long meets the limits
of an installation ([usage](../usage.md)). Developer platforms answer this
with a job: a file of one JSON object per line (ndjson), accepted at once,
written in the background, followed by its state, and the lines that failed
read with their reason.

The core keeps what the six objects need ([0006](0006-the-core-names-six-objects.md));
two tables beside them are a decision.

## Decision

**A file of lines is a job.** `import_jobs` holds what a job was given —
its organisation, the project every line joins, who submitted it — and
`import_job_lines` one row per non-blank line: its number, the participant
it describes with its meters and devices, and what became of it (queued,
written with the objects found or created, failed with the named refusal).
`submit_import_job()` queues the lines and answers at once; a line that is
not one JSON object fails there.

**Each line is written on its own, by the one importer.** `runImportJob()`
writes a line as `importProject()` writes the project with that one
participant, in its own savepoint: no second importer, no second way of
finding what is there ([0036](0036-a-file-is-imported-once.md)). A line
refused keeps its refusal, the others are written; a line written again
finds what it wrote. Whoever runs a job writes as themselves, under row
level security ([0046](0046-a-key-acts-as-its-issuer-an-agent-reaches-the-database-as-the-person.md)).

**The state of a job is counted, never stored** ([0065](0065-a-value-is-written-once.md)):
`import_job_status()` reads its lines. A line keeps its outcome; a trigger
refuses to write it twice (`import_line_processed`).

## Consequences

A job is run by a surface that holds the importer — the MCP server, the
command line, a program on `@nexgen-os/core` — in runs a caller bounds
(`maxLines`); the REST API submits and follows it. Events pushed to the
integrator when a job is done are a later step, on top of these tables
([0068](0068-an-event-is-read-from-what-happened-and-pushed-signed.md)).
