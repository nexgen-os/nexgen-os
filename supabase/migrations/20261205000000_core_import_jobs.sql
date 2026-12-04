-- Nexgen OS — core: an import job, a file of lines written one line at a time.
--
-- An integrator who brings a thousand customers does not call a gesture a
-- thousand times and keep the count of what failed. Developer platforms take
-- a file of one JSON object per line (ndjson), answer at once with a job, and
-- let the caller poll its state and read the lines that failed.
--
-- So an import job is:
--
--   import_jobs       the organisation, the project every line joins (the
--                     project of a description, `importProject()`: name,
--                     country, kind, identifiers), who submitted it, when;
--   import_job_lines  one row per non-blank line of the file: its number,
--                     the participant it describes (its meters and devices
--                     inside it, as in a description), and what became of
--                     it — queued, written with what was found or created,
--                     or failed with the named refusal that stopped it.
--
-- `submit_import_job()` reads the file and queues its lines; a line that is
-- not a JSON object fails there, `line_unreadable`. The lines are then
-- written by `runImportJob()` of `@nexgen-os/core`, the importer of a
-- described project, one line in its own savepoint: a line refused leaves
-- the others written, and a line written again finds what it wrote. Nothing
-- here writes a participant: the importer calls the gestures of the core.
--
-- The state of a job is never stored: `import_job_status()` counts its
-- lines (decision 0065).

set search_path = nexgen, extensions;

create table import_jobs (
  id               uuid primary key default gen_random_uuid(),
  organisation_id  uuid not null references organisations(id) on delete cascade,
  -- The project every line joins, as a description gives it: {name, country, kind?, start_date?, identifiers?}.
  project          jsonb not null,
  created_by       uuid not null default auth.uid(),
  created_at       timestamptz not null default now(),
  constraint import_jobs_project_object check (jsonb_typeof(project) = 'object')
);

comment on table import_jobs is
  'A file of lines to import, one participant per line, submitted by submit_import_job() and written by runImportJob() of @nexgen-os/core. Its state is counted from its lines by import_job_status(), never stored.';
comment on column import_jobs.project is
  'The project every line joins, as the description of a project gives it (importProject()): {name, country, kind?, start_date?, identifiers?}. Found by an identifier or by its name, created otherwise.';

create index import_jobs_organisation_idx on import_jobs (organisation_id, created_at desc);

create table import_job_lines (
  job_id        uuid not null references import_jobs(id) on delete cascade,
  -- Its number in the file, from 1, blank lines counted.
  line          integer not null,
  -- The participant it describes, as a description gives one; null when the line could not be read.
  payload       jsonb,
  status        text not null default 'queued',
  -- The named refusal that stopped it: `name_required: participants[0] has none`.
  refusal       text,
  -- What became of each object of the line: [{kind, path, name, outcome, id, identifiers_added}].
  objects       jsonb,
  processed_at  timestamptz,
  primary key (job_id, line),
  constraint import_job_lines_line_positive check (line > 0),
  constraint import_job_lines_status check (status in ('queued', 'written', 'failed')),
  constraint import_job_lines_outcome check (
    (status = 'queued'  and refusal is null and objects is null and processed_at is null and payload is not null) or
    (status = 'written' and refusal is null and objects is not null and processed_at is not null) or
    (status = 'failed'  and refusal is not null and objects is null and processed_at is not null))
);

comment on table import_job_lines is
  'One non-blank line of the file of an import job: the participant it describes, and what became of it — queued, written (objects says what was found or created) or failed (refusal names why).';

create index import_job_lines_queued_idx on import_job_lines (job_id, line) where status = 'queued';

alter table import_jobs enable row level security;
alter table import_job_lines enable row level security;

-- Whoever may write the organisation's descriptions submits, follows and
-- runs its jobs; a key delegated to one participant does not.
create policy import_jobs_select on import_jobs for select to authenticated
  using (row_has_capability(organisation_id, null, null, 'data.write'));
create policy import_jobs_insert on import_jobs for insert to authenticated
  with check (row_has_capability(organisation_id, null, null, 'data.write') and created_by = auth.uid());

create policy import_job_lines_select on import_job_lines for select to authenticated
  using (exists (select 1 from import_jobs j where j.id = job_id));
create policy import_job_lines_insert on import_job_lines for insert to authenticated
  with check (exists (select 1 from import_jobs j where j.id = job_id));
create policy import_job_lines_update on import_job_lines for update to authenticated
  using (exists (select 1 from import_jobs j where j.id = job_id))
  with check (exists (select 1 from import_jobs j where j.id = job_id));

grant select, insert on import_jobs to authenticated;
grant select, insert on import_job_lines to authenticated;
grant update (status, refusal, objects, processed_at) on import_job_lines to authenticated;
grant all on import_jobs, import_job_lines to service_role;

-- A queued line is written once: a line written or failed keeps its outcome.
create or replace function import_job_lines_keep_outcome()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
begin
  if old.status <> 'queued' then
    raise exception 'import_line_processed: line % of job % was % already', old.line, old.job_id, old.status
      using errcode = '23514';
  end if;
  if new.payload is distinct from old.payload then
    raise exception 'import_line_processed: the participant of line % of job % is the one submitted', old.line, old.job_id
      using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger import_job_lines_keep_outcome
  before update on import_job_lines
  for each row execute function import_job_lines_keep_outcome();

create or replace function submit_import_job(
  p_organisation_id uuid,
  p_project         jsonb,
  p_lines           text
)
returns uuid
language plpgsql
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_job   uuid;
  v_text  text;
  v_no    integer;
  v_value jsonb;
  v_count integer := 0;
begin
  if auth.uid() is null or not row_has_capability(p_organisation_id, null, null, 'data.write') then
    raise exception 'not_allowed: importing into organisation % needs data.write on it', p_organisation_id
      using errcode = '42501';
  end if;
  if p_project is null or jsonb_typeof(p_project) <> 'object'
     or coalesce(btrim(p_project ->> 'name'), '') = '' or coalesce(btrim(p_project ->> 'country'), '') = '' then
    raise exception 'import_project_required: the project every line joins is an object with at least its name and its country'
      using errcode = '22023';
  end if;
  if p_project ? 'participants' then
    raise exception 'import_project_required: the participants are the lines of the file, not a field of the project'
      using errcode = '22023';
  end if;

  insert into import_jobs (organisation_id, project) values (p_organisation_id, p_project) returning id into v_job;

  for v_text, v_no in
    select t, n::integer from regexp_split_to_table(coalesce(p_lines, ''), E'\n') with ordinality as l(t, n)
  loop
    continue when btrim(v_text, E' \t\r') = '';
    v_count := v_count + 1;
    begin
      v_value := v_text::jsonb;
    exception when others then
      v_value := null;
    end;
    if v_value is null or jsonb_typeof(v_value) <> 'object' then
      insert into import_job_lines (job_id, line, status, refusal, processed_at)
      values (v_job, v_no, 'failed', 'line_unreadable: line ' || v_no || ' is not one JSON object', now());
    else
      insert into import_job_lines (job_id, line, payload) values (v_job, v_no, v_value);
    end if;
  end loop;

  if v_count = 0 then
    raise exception 'import_lines_required: the file holds no line; one participant per line, as a JSON object'
      using errcode = '22023';
  end if;
  return v_job;
end;
$$;

comment on function submit_import_job(uuid, jsonb, text) is
  'Queues a file of lines (ndjson: one JSON object per line, one participant with its meters and devices as a project description gives one) to join one project of an organisation, as whoever holds data.write on it; a line that is not a JSON object fails at once, line_unreadable. Returns the job; runImportJob() of @nexgen-os/core writes its lines, import_job_status() follows it. Refusals: not_allowed, import_project_required, import_lines_required.';

create or replace function import_job_status(p_job_id uuid)
returns table (id uuid, organisation_id uuid, project jsonb, status text, lines integer, queued integer,
               written integer, failed integer, created_by uuid, created_at timestamptz, finished_at timestamptz)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
begin
  if not exists (select 1 from import_jobs j where j.id = p_job_id) then
    raise exception 'import_job_unknown: no import job % you may follow', p_job_id
      using errcode = 'P0002';
  end if;
  return query
    select j.id, j.organisation_id, j.project,
           case when c.queued = 0 then 'done' when c.run = 0 then 'queued' else 'running' end,
           c.lines, c.queued, c.written, c.failed, j.created_by, j.created_at,
           case when c.queued = 0 then c.last end
      from import_jobs j
      cross join lateral (
        select count(*)::integer as lines,
               (count(*) filter (where l.status = 'queued'))::integer as queued,
               (count(*) filter (where l.status = 'written'))::integer as written,
               (count(*) filter (where l.status = 'failed'))::integer as failed,
               -- The lines a run took: written, or failed with the participant they describe.
               (count(*) filter (where l.status <> 'queued' and l.payload is not null))::integer as run,
               max(l.processed_at) as last
          from import_job_lines l where l.job_id = j.id) c
     where j.id = p_job_id;
end;
$$;

comment on function import_job_status(uuid) is
  'The state of an import job, counted from its lines: queued until a run takes its first line, running, then done with the time its last line was; how many lines it holds, are queued, were written and failed. The lines that failed are rows of import_job_lines with status failed. Refusal: import_job_unknown.';

grant execute on function submit_import_job(uuid, jsonb, text) to authenticated;
grant execute on function import_job_status(uuid) to authenticated;
revoke execute on function import_job_lines_keep_outcome() from public;
