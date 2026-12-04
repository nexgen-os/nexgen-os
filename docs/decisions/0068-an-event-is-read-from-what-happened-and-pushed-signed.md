# 0068 — An event is read from what happened, and pushed signed by whoever delivers

> Status: accepted

## Context

An integrator who submitted an import job
([0067](0067-a-file-of-lines-is-a-job-each-line-written-on-its-own.md))
polls `import_job_status()` until the job is done. Developer platforms let
it name an address instead and push an event there, signed with a secret
both sides hold. Three tables beside the six objects are a decision
([0006](0006-the-core-names-six-objects.md)), and so is who holds the
secret and who posts.

## Decision

**What may be pushed is a vocabulary.** `event_types` names each event by
its code, `object.what_happened`; the first is `import_job.done`. A
webhook (`webhooks`) is an https address of an organisation, the events it
wants and the name of its signing secret in the installation's vault,
`secret_ref`, as a connector names its credential: the secret is never in
the database.

**An event is not stored: it is read from what happened**
([0065](0065-a-value-is-written-once.md)). `import_job.done` is an import
job with no line left queued, at the time of its last line.
`webhook_events_due()` reads the events an address has not received yet —
those that happened after it was named — and `webhook_deliveries` keeps
only what was tried: the attempts, the last answer, when it was accepted.
An event not accepted is tried again after 1, 2, 4, 8 then 16 minutes, then
given up; its identifier, `<type>:<subject>`, is the same at each attempt,
so the receiver keeps it once.

**Whoever delivers resolves the secret and posts, as themselves.**
`deliverWebhooks()` of `@nexgen-os/core` posts each event due, signed —
HMAC-SHA256 of `<timestamp>.<body>`, header
`Nexgen-Signature: t=<timestamp>,v1=<hex>` — and records each attempt
(`record_webhook_attempt()`). The database posts nothing: no extension,
no outbound network from Postgres, the same on every installation. Whoever
manages the members of an organisation names its webhooks
(`members.manage`); whoever writes its data, who runs its import jobs,
reads them and delivers their events (`data.write`), under row level
security ([0046](0046-a-key-acts-as-its-issuer-an-agent-reaches-the-database-as-the-person.md)).
`verifyWebhookSignature()` checks a signature on the receiving side.

## Consequences

A surface delivers when it runs: `nexgen-os webhook deliver` after
`nexgen-os job run`, or a program on `@nexgen-os/core` on its own schedule;
the command line resolves a `secret_ref` from its environment. A new event
is a row of `event_types` and the place in `webhook_events_due()` that reads
it from the tables where it happens.
