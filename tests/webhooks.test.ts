// A webhook: an event pushed to an organisation's https address when an
// import job is done, signed with the secret its vault names, tried again
// when it does not arrive, and delivered once.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { USER_A, USER_B, asUser, freshDatabase, one, organisation } from './helpers/db.js';
import {
  createWebhook, deleteWebhook, deliverWebhooks, listWebhooks, runImportJob, signWebhook, submitImportJob,
  verifyWebhookSignature, webhookEventsDue, type ImportJobProject,
} from '@nexgen-os/core';

let db: PGlite;
let org: string;

const PROJECT: ImportJobProject = { name: 'Customers of a supplier', country: 'FR' };
const LINES = [{ name: 'Home 1', time_zone: 'Europe/Paris', place: { city: 'Lyon', country: 'FR' } }, { name: 'Home 2', time_zone: 'Europe/Paris', place: { city: 'Lyon', country: 'FR' } }];
const VAULT: Record<string, string> = { supplier_hook: 'a-signing-secret' };

interface Posted { url: string; headers: Record<string, string>; body: string }

/** An address that answers each request with the next status of the list, and keeps what it received. */
function address(...statuses: (number | Error)[]) {
  const posted: Posted[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    posted.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
    const next = statuses.shift() ?? 200;
    if (next instanceof Error) throw next;
    return new Response(null, { status: next });
  }) as unknown as typeof globalThis.fetch;
  return { posted, fetch };
}

/** Runs `fn` as the person in one transaction, as a surface does. */
async function inTransaction<T>(user: string, fn: () => Promise<T>): Promise<T> {
  return asUser(db, user, async () => {
    await db.exec('begin');
    try {
      const result = await fn();
      await db.exec('commit');
      return result;
    } catch (error) {
      await db.exec('rollback');
      throw error;
    }
  });
}

/** Moves the last attempts back in time, as if the wait had passed. */
const later = (minutes: number) => db.query(`update nexgen.webhook_deliveries set last_attempt_at = last_attempt_at - make_interval(mins => $1)`, [minutes]);

beforeAll(async () => {
  db = await freshDatabase();
  org = await organisation(db, 'A supplier');
  await db.query('insert into auth.users (id) values ($1) on conflict do nothing', [USER_B]);
});

afterAll(async () => {
  await db.close();
});

describe('a webhook', () => {
  let hook: string;
  let job: string;

  it('is named by whoever manages the members, with an https address, known events and the name of its secret', async () => {
    const named = await inTransaction(USER_A, () => createWebhook(db, {
      organisation_id: org, url: 'https://integrator.example/hooks', events: ['import_job.done'], secret_ref: 'supplier_hook',
    }));
    hook = named.id;
    expect(named).toMatchObject({ organisation_id: org, events: ['import_job.done'], secret_ref: 'supplier_hook', created_by: USER_A });
    await expect(inTransaction(USER_A, () => createWebhook(db, { organisation_id: org, url: 'http://integrator.example', events: ['import_job.done'], secret_ref: 'x' })))
      .rejects.toThrow(/^webhook_url_https/);
    await expect(inTransaction(USER_A, () => createWebhook(db, { organisation_id: org, url: 'https://integrator.example', events: ['job.anything'], secret_ref: 'x' })))
      .rejects.toThrow(/^event_type_unknown: job\.anything/);
    await expect(inTransaction(USER_A, () => createWebhook(db, { organisation_id: org, url: 'https://integrator.example', events: [], secret_ref: 'x' })))
      .rejects.toThrow(/^webhook_events_required/);
    await expect(inTransaction(USER_A, () => createWebhook(db, { organisation_id: org, url: 'https://integrator.example', events: ['import_job.done'], secret_ref: ' ' })))
      .rejects.toThrow(/^webhook_secret_required/);
    await expect(inTransaction(USER_B, () => createWebhook(db, { organisation_id: org, url: 'https://elsewhere.example', events: ['import_job.done'], secret_ref: 'x' })))
      .rejects.toThrow(/row-level security/);
  });

  it('has nothing to receive until an import job is done', async () => {
    job = (await inTransaction(USER_A, () => submitImportJob(db, org, PROJECT, LINES))).id;
    await inTransaction(USER_A, () => runImportJob(db, job, { maxLines: 1 }));
    expect(await inTransaction(USER_A, () => webhookEventsDue(db, org))).toEqual([]);
    await inTransaction(USER_A, () => runImportJob(db, job));
    const due = await inTransaction(USER_A, () => webhookEventsDue(db, org));
    expect(due.map((d) => [d.webhook_id, d.event_type, d.subject_id, d.attempts])).toEqual([[hook, 'import_job.done', job, 0]]);
    expect(due[0]!.data).toMatchObject({ id: job, status: 'done', lines: 2, written: 2, failed: 0 });
  });

  it('posts the event signed with its secret, and tries it again later when the address refuses it', async () => {
    const first = address(503);
    const now = new Date('2026-12-05T01:00:00Z');
    const tried = await inTransaction(USER_A, () => deliverWebhooks(db, org, { secret: (ref) => VAULT[ref], fetch: first.fetch, now: () => now }));
    expect(tried).toEqual([{ webhook_id: hook, event_type: 'import_job.done', subject_id: job, status: 503, delivered: false,
      error: 'webhook_refused: https://integrator.example/hooks answered 503' }]);
    const [request] = first.posted;
    expect(request!.url).toBe('https://integrator.example/hooks');
    expect(request!.headers['nexgen-event']).toBe('import_job.done');
    expect(request!.headers['nexgen-delivery']).toBe(`import_job.done:${job}`);
    expect(request!.headers['nexgen-signature']).toBe(signWebhook('a-signing-secret', request!.body, now.getTime() / 1000));
    expect(verifyWebhookSignature('a-signing-secret', request!.headers['nexgen-signature']!, request!.body, { now })).toBe(true);
    expect(verifyWebhookSignature('another-secret', request!.headers['nexgen-signature']!, request!.body, { now })).toBe(false);
    expect(verifyWebhookSignature('a-signing-secret', request!.headers['nexgen-signature']!, request!.body + ' ', { now })).toBe(false);
    expect(verifyWebhookSignature('a-signing-secret', request!.headers['nexgen-signature']!, request!.body,
      { now: new Date(now.getTime() + 600_000) })).toBe(false);
    expect(JSON.parse(request!.body)).toMatchObject({ id: `import_job.done:${job}`, type: 'import_job.done', data: { id: job, status: 'done' } });

    // Tried again after a minute, not before.
    expect(await inTransaction(USER_A, () => webhookEventsDue(db, org))).toEqual([]);
    await later(1);
    const second = address(204);
    const delivered = await inTransaction(USER_A, () => deliverWebhooks(db, org, { secret: (ref) => VAULT[ref], fetch: second.fetch }));
    expect(delivered.map((a) => [a.status, a.delivered])).toEqual([[204, true]]);
    expect(JSON.parse(second.posted[0]!.body).id).toBe(JSON.parse(request!.body).id);
  });

  it('is delivered once', async () => {
    await later(60);
    const again = address();
    expect(await inTransaction(USER_A, () => deliverWebhooks(db, org, { secret: (ref) => VAULT[ref], fetch: again.fetch }))).toEqual([]);
    expect(again.posted).toEqual([]);
    const row = await one<{ attempts: number; last_status: number; delivered_at: string | null }>(db,
      'select attempts, last_status, delivered_at from nexgen.webhook_deliveries where webhook_id = $1', [hook]);
    expect(row).toMatchObject({ attempts: 2, last_status: 204 });
    expect(row.delivered_at).not.toBeNull();
  });

  it('keeps the event when the vault holds no secret or the address cannot be reached, and gives it up after six attempts', async () => {
    const other = await inTransaction(USER_A, async () => {
      const job2 = (await submitImportJob(db, org, PROJECT, [{ name: 'Home 3', time_zone: 'Europe/Paris', place: { city: 'Lyon', country: 'FR' } }])).id;
      await runImportJob(db, job2);
      return job2;
    });
    const missing = await inTransaction(USER_A, () => deliverWebhooks(db, org, { secret: () => undefined, fetch: address().fetch }));
    expect(missing).toEqual([{ webhook_id: hook, event_type: 'import_job.done', subject_id: other, status: null, delivered: false,
      error: 'webhook_secret_missing: the vault holds no secret named supplier_hook' }]);
    for (let attempt = 2; attempt <= 6; attempt++) {
      await later(60);
      const down = address(new Error('connect ECONNREFUSED'));
      const tried = await inTransaction(USER_A, () => deliverWebhooks(db, org, { secret: (ref) => VAULT[ref], fetch: down.fetch }));
      expect(tried.map((a) => [a.subject_id, a.status, a.error])).toEqual([[other, null, 'webhook_unreachable: https://integrator.example/hooks: connect ECONNREFUSED']]);
    }
    await later(60);
    expect(await inTransaction(USER_A, () => webhookEventsDue(db, org))).toEqual([]);
  });

  it('is read only by whoever may write the organisation, and removed by whoever manages its members', async () => {
    expect(await inTransaction(USER_B, () => listWebhooks(db, org))).toEqual([]);
    expect(await inTransaction(USER_B, () => webhookEventsDue(db, org))).toEqual([]);
    await expect(inTransaction(USER_B, () => db.query('select nexgen.record_webhook_attempt($1, $2, $3, 200)', [hook, 'import_job.done', job])))
      .rejects.toThrow(/^webhook_unknown/);
    await expect(inTransaction(USER_B, () => deleteWebhook(db, hook))).rejects.toThrow(/^webhook_unknown/);
    expect((await inTransaction(USER_A, () => listWebhooks(db, org))).map((w) => w.id)).toEqual([hook]);
    expect(await inTransaction(USER_A, () => deleteWebhook(db, hook))).toEqual({ id: hook });
    expect(await one<{ n: number }>(db, 'select count(*)::int n from nexgen.webhook_deliveries')).toEqual({ n: 0 });
  });
});
