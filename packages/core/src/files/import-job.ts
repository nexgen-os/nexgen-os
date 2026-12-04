/**
 * An import job: a file of lines (ndjson, one JSON object per line), each
 * line one participant of a project with the meters it carries and the
 * devices behind it, written one line at a time.
 *
 * `submitImportJob()` hands the file to the database, which queues its lines
 * and answers at once with the job (`submit_import_job()`); a line that is
 * not a JSON object fails there, `line_unreadable`. `runImportJob()` then
 * writes the queued lines through `importProject()`, the one importer of a
 * described project: each line is the project of the job with that one
 * participant, written in its own savepoint (`atomically()`), so that a line
 * refused leaves the others written and records the refusal by its name.
 * A line written again finds what it wrote: an import job is replayed as
 * safely as a description is. `importJobStatus()` counts the lines, and
 * `importJobFailures()` returns those that failed, with their refusal.
 *
 * Whoever runs a job writes its lines as themselves, under row level
 * security: the job reaches what the person may write, nothing more.
 */
import { atomically, type Db } from '../db.js';
import { GestureError, isRefusalState } from '../refusal.js';
import { importProject, type ImportedObject, type ParticipantDescription, type ProjectDescription } from './project.js';

/** The project every line of a job joins: a description without its participants. */
export type ImportJobProject = Omit<ProjectDescription, 'participants'>;

export interface ImportJobStatus {
  id: string;
  organisation_id: string;
  project: ImportJobProject;
  /** Queued until a run takes its first line, running, then done when none is left queued. */
  status: 'queued' | 'running' | 'done';
  lines: number;
  queued: number;
  written: number;
  failed: number;
  created_by: string;
  created_at: string;
  /** When its last line was written or failed, once none is queued. */
  finished_at: string | null;
}

export interface ImportJobLine {
  /** Its number in the file, from 1, blank lines counted. */
  line: number;
  status: 'queued' | 'written' | 'failed';
  /** The participant it describes; null when the line could not be read. */
  payload: ParticipantDescription | null;
  /** The named refusal that stopped it. */
  refusal: string | null;
  /** What became of each object of the line. */
  objects: ImportedObject[] | null;
}

export interface RunImportJobOptions {
  /** The most queued lines this run writes, in the order of the file. Default: every one. */
  maxLines?: number;
}

/**
 * The lines of an import job, as the text of a file or as the objects
 * themselves (each becoming one line).
 */
export type ImportJobLines = string | ParticipantDescription[];

/** Queues the lines of a file to join one project of an organisation; returns the job as it stands. */
export async function submitImportJob(db: Db, organisationId: string, project: ImportJobProject, lines: ImportJobLines): Promise<ImportJobStatus> {
  const text = typeof lines === 'string' ? lines : lines.map((l) => JSON.stringify(l)).join('\n');
  const { rows } = await db.query<{ id: string }>('select submit_import_job($1, $2::jsonb, $3) id',
    [organisationId, JSON.stringify(project), text]);
  return importJobStatus(db, rows[0]!.id);
}

/** The state of an import job, counted from its lines. */
export async function importJobStatus(db: Db, jobId: string): Promise<ImportJobStatus> {
  const { rows } = await db.query<ImportJobStatus>('select * from import_job_status($1)', [jobId]);
  return rows[0]!;
}

/** The lines of a job that failed, in the order of the file, with their refusal. */
export async function importJobFailures(db: Db, jobId: string, limit = 1000): Promise<ImportJobLine[]> {
  await importJobStatus(db, jobId);
  const { rows } = await db.query<ImportJobLine>(
    `select line, status, payload, refusal, objects from import_job_lines
      where job_id = $1 and status = 'failed' order by line limit $2`, [jobId, limit]);
  return rows;
}

/**
 * Whether an error a line raised is the line refused — a named refusal, a
 * right or a constraint, a value the database could not read — rather than
 * the connection or the database failing, which stops the run.
 */
function refusedLine(error: unknown): boolean {
  if (error instanceof GestureError) return true;
  const code = (error as { code?: string })?.code;
  return isRefusalState(code) || (code?.startsWith('22') ?? false);
}

/**
 * Writes the queued lines of a job, oldest first, each through
 * `importProject()` in its own savepoint; returns the job as it then stands.
 * A line taken by another run at the same time is skipped, not waited for.
 */
export async function runImportJob(db: Db, jobId: string, options: RunImportJobOptions = {}): Promise<ImportJobStatus> {
  const job = await importJobStatus(db, jobId);
  const limit = options.maxLines === undefined ? null : Math.max(1, Math.floor(options.maxLines));
  const { rows: queued } = await db.query<{ line: number; payload: ParticipantDescription }>(
    `select line, payload from import_job_lines
      where job_id = $1 and status = 'queued' order by line limit $2 for update skip locked`, [jobId, limit]);

  for (const { line, payload } of queued) {
    try {
      const imported = await atomically(db, () =>
        importProject(db, job.organisation_id, { ...job.project, participants: [payload] } as ProjectDescription));
      await db.query(
        `update import_job_lines set status = 'written', objects = $3::jsonb, processed_at = now() where job_id = $1 and line = $2`,
        [jobId, line, JSON.stringify(imported.objects)]);
    } catch (error) {
      if (!refusedLine(error)) throw error;
      const message = String((error as { message?: string })?.message ?? error);
      await db.query(
        `update import_job_lines set status = 'failed', refusal = $3, processed_at = now() where job_id = $1 and line = $2`,
        [jobId, line, message]);
    }
  }
  return importJobStatus(db, jobId);
}
