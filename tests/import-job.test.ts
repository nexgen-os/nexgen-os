// An import job: a file of lines, one participant each, queued at once and
// written one line at a time through the importer of a described project; a
// line refused is named and leaves the others written.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { USER_A, USER_B, asUser, freshDatabase, one, organisation } from './helpers/db.js';
import { importJobFailures, importJobStatus, runImportJob, submitImportJob, type ImportJobProject } from '@nexgen-os/core';

let db: PGlite;
let org: string;

const PROJECT: ImportJobProject = { name: 'Customers of a supplier', country: 'FR', identifiers: [{ scheme: 'wikidata', value: 'Q90' }] };

const PLACE = { city: 'Lyon', country: 'FR' };

const line = (name: string, gsrn: string) => JSON.stringify({
  name, time_zone: 'Europe/Paris', place: PLACE,
  meters: [{ identifier: gsrn, scheme: 'gs1_gsrn', direction: 'offtake' }],
});

const FILE = [
  line('Home 1', '541448000000000017'),
  '',
  line('Home 2', '541448000000000024'),
  '{"name": "Home 3", "meters": [',
  JSON.stringify({ name: 'Home 4', meters: [{ identifier: '541448000000000031', scheme: '' }] }),
  '[1, 2]',
  line('Home 5', '541448000000000017'),
].join('\n');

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

const count = async (table: string) => (await one<{ n: number }>(db, `select count(*)::int n from ${table}`)).n;

beforeAll(async () => {
  db = await freshDatabase();
  org = await organisation(db, 'A supplier');
  await db.query('insert into auth.users (id) values ($1) on conflict do nothing', [USER_B]);
});

afterAll(async () => {
  await db.close();
});

describe('an import job', () => {
  let job: string;

  it('queues the lines of the file at once, and fails a line that is not one JSON object', async () => {
    const submitted = await inTransaction(USER_A, () => submitImportJob(db, org, PROJECT, FILE));
    job = submitted.id;
    expect(submitted).toMatchObject({ organisation_id: org, status: 'queued', lines: 6, queued: 4, written: 0, failed: 2, finished_at: null });
    expect(submitted.project).toEqual(PROJECT);
    expect(await count('participants')).toBe(0);
    const failures = await inTransaction(USER_A, () => importJobFailures(db, job));
    expect(failures.map((f) => [f.line, f.refusal])).toEqual([
      [4, 'line_unreadable: line 4 is not one JSON object'],
      [6, 'line_unreadable: line 6 is not one JSON object'],
    ]);
  });

  it('writes the queued lines a few at a time, in the order of the file', async () => {
    const first = await inTransaction(USER_A, () => runImportJob(db, job, { maxLines: 2 }));
    expect(first).toMatchObject({ status: 'running', queued: 2, written: 2, failed: 2 });
    expect((await db.query<{ name: string }>('select name from participants order by name')).rows.map((r) => r.name)).toEqual(['Home 1', 'Home 2']);
  });

  it('names the refusal of a line and leaves the others written', async () => {
    const done = await inTransaction(USER_A, () => runImportJob(db, job));
    expect(done).toMatchObject({ status: 'done', lines: 6, queued: 0, written: 2, failed: 4 });
    expect(done.finished_at).not.toBeNull();
    const failures = await inTransaction(USER_A, () => importJobFailures(db, job));
    expect(failures.map((f) => f.line)).toEqual([4, 5, 6, 7]);
    expect(failures[1]!.refusal).toMatch(/^scheme_required: participants\[0\]\.meters\[0\]/);
    expect(failures[3]!.refusal).toMatch(/^meter_carried_elsewhere: gs1_gsrn 541448000000000017/);
    expect([await count('projects'), await count('participants'), await count('meters')]).toEqual([1, 2, 2]);
    const written = await one<{ objects: { kind: string; outcome: string }[] }>(db,
      'select objects from import_job_lines where job_id = $1 and line = 1', [job]);
    expect(written.objects.map((o) => [o.kind, o.outcome])).toEqual([['project', 'created'], ['participant', 'created'], ['meter', 'created']]);
  });

  it('keeps the outcome of a line: a line written or failed is not written again', async () => {
    await expect(inTransaction(USER_A, () => db.query(
      `update import_job_lines set status = 'queued', refusal = null, objects = null, processed_at = null where job_id = $1 and line = 4`, [job])))
      .rejects.toThrow(/^import_line_processed/);
  });

  it('a second job with the same lines finds what the first wrote and creates nothing', async () => {
    const again = await inTransaction(USER_A, async () => runImportJob(db, (await submitImportJob(db, org, PROJECT, [
      { name: 'Home 1', meters: [{ identifier: '541448000000000017', scheme: 'gs1_gsrn' }] },
      { name: 'Home 6', time_zone: 'Europe/Paris', place: PLACE },
    ])).id));
    expect(again).toMatchObject({ status: 'done', written: 2, failed: 0 });
    expect([await count('projects'), await count('participants'), await count('meters')]).toEqual([1, 3, 2]);
  });

  it('refuses a project without its country, a file without a line, and participants given in the project', async () => {
    await expect(inTransaction(USER_A, () => submitImportJob(db, org, { name: 'No country', country: '' }, line('X', '1'))))
      .rejects.toThrow(/^import_project_required/);
    await expect(inTransaction(USER_A, () => submitImportJob(db, org, PROJECT, '\n  \n')))
      .rejects.toThrow(/^import_lines_required/);
    await expect(inTransaction(USER_A, () => submitImportJob(db, org, { ...PROJECT, participants: [] } as ImportJobProject, line('X', '1'))))
      .rejects.toThrow(/^import_project_required/);
  });

  it('is submitted, followed and run only by whoever may write the organisation', async () => {
    await expect(inTransaction(USER_B, () => submitImportJob(db, org, PROJECT, line('X', '1')))).rejects.toThrow(/^not_allowed/);
    await expect(inTransaction(USER_B, () => importJobStatus(db, job))).rejects.toThrow(/^import_job_unknown/);
    await expect(inTransaction(USER_B, () => runImportJob(db, job))).rejects.toThrow(/^import_job_unknown/);
    expect(await asUser(db, USER_B, async () => (await db.query('select * from import_job_lines')).rows)).toEqual([]);
  });
});
