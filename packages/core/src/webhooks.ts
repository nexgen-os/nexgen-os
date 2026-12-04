/**
 * A webhook: an organisation's https address where the events of the model
 * are posted, signed with a secret both sides hold, so that an integrator
 * need not poll (`import_job.done` when an import job has no line left
 * queued).
 *
 * The secret is never stored: a webhook names it in the installation's
 * vault (`secret_ref`), and whoever delivers resolves it, as a connector's
 * caller does. `deliverWebhooks()` reads the events an organisation's
 * addresses have not received yet (`webhook_events_due()`), posts each with
 * its signature and records the attempt (`record_webhook_attempt()`); an
 * event not accepted is tried again on a later run, each wait twice the
 * last, then given up. Whoever delivers acts as themselves, under row level
 * security: they deliver the events of an organisation whose data they write.
 *
 * The signature is an HMAC-SHA256, in hex, of `<timestamp>.<body>` with the
 * secret, sent as `Nexgen-Signature: t=<timestamp>,v1=<hex>`, the timestamp
 * in seconds since the epoch; `verifyWebhookSignature()` checks it on the
 * receiving side.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Db } from './db.js';
import { GestureError } from './refusal.js';

export interface Webhook {
  id: string;
  organisation_id: string;
  url: string;
  /** The codes of `event_types` it wants: `import_job.done`. */
  events: string[];
  /** The name of the signing secret in the installation's vault; never the secret. */
  secret_ref: string;
  created_by: string;
  created_at: string;
}

export interface NewWebhook {
  organisation_id: string;
  url: string;
  events: string[];
  secret_ref: string;
}

/** An event a webhook has not received yet, as `webhook_events_due()` reads it. */
export interface WebhookEventDue {
  webhook_id: string;
  url: string;
  secret_ref: string;
  event_type: string;
  subject_id: string;
  occurred_at: string;
  /** What the event carries: for `import_job.done`, the job as `import_job_status()` counts it. */
  data: Record<string, unknown>;
  /** The attempts already made. */
  attempts: number;
}

/** The body posted for an event. */
export interface WebhookEvent {
  /** The same for every attempt of one event: `<type>:<subject>`. */
  id: string;
  type: string;
  occurred_at: string;
  data: Record<string, unknown>;
}

export interface WebhookAttempt {
  webhook_id: string;
  event_type: string;
  subject_id: string;
  /** The status the address answered; null when it could not be reached. */
  status: number | null;
  delivered: boolean;
  error: string | null;
}

export interface DeliverWebhooksOptions {
  /** The signing secret a `secret_ref` names, from the installation's vault; undefined when it holds none. */
  secret: (secretRef: string) => string | undefined | Promise<string | undefined>;
  /** Posts a request; the global `fetch` by default. */
  fetch?: typeof fetch;
  /** How long an address may take to answer, in milliseconds. Default: 10 000. */
  timeoutMs?: number;
  /** The time of the signature; now by default. */
  now?: () => Date;
}

/** Names a webhook of an organisation, as whoever manages its members. */
export async function createWebhook(db: Db, webhook: NewWebhook): Promise<Webhook> {
  const { rows } = await db.query<Webhook>(
    `insert into webhooks (organisation_id, url, events, secret_ref) values ($1, $2, $3::text[], $4) returning *`,
    [webhook.organisation_id, webhook.url, webhook.events, webhook.secret_ref]);
  return rows[0]!;
}

/** The webhooks of an organisation, oldest first. */
export async function listWebhooks(db: Db, organisationId: string): Promise<Webhook[]> {
  const { rows } = await db.query<Webhook>(
    'select * from webhooks where organisation_id = $1 order by created_at, id', [organisationId]);
  return rows;
}

/** Removes a webhook, with what was tried at its address; refused as `webhook_unknown` when there is none you may remove. */
export async function deleteWebhook(db: Db, webhookId: string): Promise<{ id: string }> {
  const { rows } = await db.query<{ id: string }>('delete from webhooks where id = $1 returning id', [webhookId]);
  if (rows.length === 0) throw new GestureError(`webhook_unknown: no webhook ${webhookId} you may remove`);
  return rows[0]!;
}

/** The events of an organisation's webhooks that may be tried now. */
export async function webhookEventsDue(db: Db, organisationId: string): Promise<WebhookEventDue[]> {
  const { rows } = await db.query<WebhookEventDue>('select * from webhook_events_due($1)', [organisationId]);
  return rows.map((r) => ({ ...r, occurred_at: new Date(r.occurred_at).toISOString() }));
}

/** The value of the `Nexgen-Signature` header of a body, signed at `timestamp` (seconds since the epoch). */
export function signWebhook(secret: string, body: string, timestamp: number): string {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

/**
 * Whether a `Nexgen-Signature` header signs this body with this secret, at
 * a time no further than `toleranceSeconds` (default 300) from `now`.
 */
export function verifyWebhookSignature(secret: string, header: string, body: string,
  options: { toleranceSeconds?: number; now?: Date } = {}): boolean {
  const parts = new Map(header.split(',').map((p) => {
    const at = p.indexOf('=');
    return [p.slice(0, at).trim(), p.slice(at + 1).trim()] as const;
  }));
  const t = Number(parts.get('t'));
  const v1 = parts.get('v1');
  if (!Number.isInteger(t) || v1 === undefined || !/^[0-9a-f]{64}$/.test(v1)) return false;
  const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if (Math.abs(now - t) > (options.toleranceSeconds ?? 300)) return false;
  const expected = signWebhook(secret, body, t).slice(`t=${t},v1=`.length);
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(v1, 'hex'));
}

/** The body of an event, the same at every attempt. */
export function webhookEvent(due: Pick<WebhookEventDue, 'event_type' | 'subject_id' | 'occurred_at' | 'data'>): WebhookEvent {
  return { id: `${due.event_type}:${due.subject_id}`, type: due.event_type, occurred_at: due.occurred_at, data: due.data };
}

async function record(db: Db, due: WebhookEventDue, status: number | null, error: string | null): Promise<WebhookAttempt> {
  const { rows } = await db.query<{ delivered_at: string | null }>(
    'select delivered_at from record_webhook_attempt($1, $2, $3, $4, $5)',
    [due.webhook_id, due.event_type, due.subject_id, status, error]);
  return { webhook_id: due.webhook_id, event_type: due.event_type, subject_id: due.subject_id, status,
    delivered: rows[0]!.delivered_at !== null, error };
}

/**
 * Posts each event an organisation's webhooks have not received yet, signed,
 * and records each attempt; returns what each attempt gave. An address that
 * answers outside 2xx, does not answer in time, or whose secret the vault
 * does not hold, keeps its event for a later run.
 */
export async function deliverWebhooks(db: Db, organisationId: string, options: DeliverWebhooksOptions): Promise<WebhookAttempt[]> {
  const post = options.fetch ?? fetch;
  const attempts: WebhookAttempt[] = [];
  for (const due of await webhookEventsDue(db, organisationId)) {
    const secret = await options.secret(due.secret_ref);
    if (secret === undefined || secret === '') {
      attempts.push(await record(db, due, null, `webhook_secret_missing: the vault holds no secret named ${due.secret_ref}`));
      continue;
    }
    const event = webhookEvent(due);
    const body = JSON.stringify(event);
    const timestamp = Math.floor((options.now?.() ?? new Date()).getTime() / 1000);
    try {
      const response = await post(due.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'nexgen-event': due.event_type,
          'nexgen-delivery': event.id,
          'nexgen-signature': signWebhook(secret, body, timestamp),
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      });
      const ok = response.status >= 200 && response.status < 300;
      attempts.push(await record(db, due, response.status, ok ? null : `webhook_refused: ${due.url} answered ${response.status}`));
    } catch (error) {
      const message = String((error as { message?: string })?.message ?? error);
      attempts.push(await record(db, due, null, `webhook_unreachable: ${due.url}: ${message}`));
    }
  }
  return attempts;
}
