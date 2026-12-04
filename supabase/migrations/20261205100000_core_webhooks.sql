-- Nexgen OS — core: a webhook, an event pushed to an integrator, signed.
--
-- An integrator who submitted an import job polls `import_job_status()`
-- until it is done. Developer platforms let it name an address instead,
-- and push an event there when something happens, signed with a secret
-- both sides hold, so that it need not ask again and again.
--
-- So a webhook is:
--
--   event_types         what may be pushed, as a vocabulary: its code
--                       (`import_job.done`) and what it says;
--   webhooks            an organisation's address (https), the events it
--                       wants, and the name of its signing secret in the
--                       installation's vault (`secret_ref`): the secret
--                       itself is never here;
--   webhook_deliveries  what was tried for each event at each address:
--                       the attempts, the last answer, when it arrived.
--
-- An event is not stored either: it is read from what happened
-- (decision 0065). `import_job.done` is an import job whose last line was
-- written or failed after the webhook was named; `webhook_events_due()`
-- reads the events an address has not received yet, and
-- `deliverWebhooks()` of `@nexgen-os/core` posts each, signed, and
-- records the attempt (`record_webhook_attempt()`). An event that did not
-- arrive is tried again later, a few times, each wait twice the last.
--
-- Whoever manages the members of an organisation names its webhooks;
-- whoever writes its data — who runs its import jobs — reads them and
-- delivers their events.

set search_path = nexgen, extensions;

create table event_types (
  code         text primary key,
  description  text not null,
  constraint event_types_code_format check (code ~ '^[a-z][a-z_]*\.[a-z][a-z_]*$')
);

comment on table event_types is
  'What a webhook may be pushed: an event of the model, by its code (object.what_happened) and what it says.';

insert into event_types (code, description) values
  ('import_job.done', 'An import job has no line left queued: each was written or failed. The event carries the job as import_job_status() counts it.');

alter table event_types enable row level security;
create policy event_types_select on event_types for select to authenticated using (true);
grant select on event_types to authenticated;
grant all on event_types to service_role;

create table webhooks (
  id               uuid primary key default gen_random_uuid(),
  organisation_id  uuid not null references organisations(id) on delete cascade,
  -- Where the events are posted: an https address.
  url              text not null,
  -- The codes of event_types it wants.
  events           text[] not null,
  -- The name of the signing secret in the installation's vault. No secret here, ever.
  secret_ref       text not null,
  created_by       uuid not null default auth.uid(),
  created_at       timestamptz not null default now()
);

comment on table webhooks is
  'An address of an organisation where events are posted, signed with the secret its secret_ref names in the installation''s vault (HMAC-SHA256, header Nexgen-Signature). Its events are read by webhook_events_due() and posted by deliverWebhooks() of @nexgen-os/core.';
comment on column webhooks.secret_ref is
  'The name of the signing secret in the installation''s vault; whoever delivers resolves it. The secret is never stored here.';

create index webhooks_organisation_idx on webhooks (organisation_id);

create table webhook_deliveries (
  webhook_id       uuid not null references webhooks(id) on delete cascade,
  event_type       text not null references event_types(code),
  -- What the event is about: the import job of import_job.done.
  subject_id       uuid not null,
  attempts         integer not null default 0,
  -- The status the address answered last; null when it could not be reached.
  last_status      integer,
  -- Why the last attempt failed, when it did.
  last_error       text,
  last_attempt_at  timestamptz,
  -- When the address accepted it (a 2xx answer); null until then.
  delivered_at     timestamptz,
  primary key (webhook_id, event_type, subject_id),
  constraint webhook_deliveries_attempts check (attempts > 0)
);

comment on table webhook_deliveries is
  'What was tried for one event at one address: how many attempts, the last answer and its error, and when it was accepted (2xx). Written by record_webhook_attempt().';

alter table webhooks enable row level security;
alter table webhook_deliveries enable row level security;

create policy webhooks_select on webhooks for select to authenticated
  using (row_has_capability(organisation_id, null, null, 'data.write')
         or has_capability('organisation', organisation_id, 'members.manage'));
create policy webhooks_insert on webhooks for insert to authenticated
  with check (has_capability('organisation', organisation_id, 'members.manage') and created_by = auth.uid());
create policy webhooks_delete on webhooks for delete to authenticated
  using (has_capability('organisation', organisation_id, 'members.manage'));

create policy webhook_deliveries_select on webhook_deliveries for select to authenticated
  using (exists (select 1 from webhooks w where w.id = webhook_id));

grant select, insert, delete on webhooks to authenticated;
grant select on webhook_deliveries to authenticated;
grant all on webhooks, webhook_deliveries to service_role;

-- A webhook posts to an https address, wants events that exist, and names its secret.
create or replace function webhooks_check()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_unknown text;
begin
  if new.url is null or new.url !~* '^https://[^/\s]+' then
    raise exception 'webhook_url_https: a webhook posts to an https address, not %', coalesce(new.url, 'nothing')
      using errcode = '22023';
  end if;
  if new.events is null or cardinality(new.events) = 0 then
    raise exception 'webhook_events_required: name the events the webhook wants, among event_types'
      using errcode = '22023';
  end if;
  select e into v_unknown from unnest(new.events) e where not exists (select 1 from event_types t where t.code = e) limit 1;
  if v_unknown is not null then
    raise exception 'event_type_unknown: % is not an event of event_types', v_unknown
      using errcode = '22023';
  end if;
  if coalesce(btrim(new.secret_ref), '') = '' then
    raise exception 'webhook_secret_required: name the signing secret in the installation''s vault (secret_ref); never the secret itself'
      using errcode = '22023';
  end if;
  return new;
end;
$$;

create trigger webhooks_check
  before insert or update on webhooks
  for each row execute function webhooks_check();

-- How many times an event is tried at an address before it is given up.
create or replace function webhook_attempts_max()
returns integer
language sql
immutable
set search_path = nexgen, extensions, pg_temp
as $$ select 6 $$;

comment on function webhook_attempts_max() is
  'How many times an event is tried at an address before it is given up: 6, the waits between them 1, 2, 4, 8 and 16 minutes.';

create or replace function webhook_events_due(p_organisation_id uuid)
returns table (webhook_id uuid, url text, secret_ref text, event_type text, subject_id uuid,
               occurred_at timestamptz, data jsonb, attempts integer)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
begin
  return query
    with done as (
      -- import_job.done: an import job with no line left queued, the time of its last line.
      select j.id, j.organisation_id, c.last as occurred_at
        from import_jobs j
        cross join lateral (
          select max(l.processed_at) as last, bool_or(l.status = 'queued') as queued
            from import_job_lines l where l.job_id = j.id) c
       where j.organisation_id = p_organisation_id and not c.queued
    )
    select w.id, w.url, w.secret_ref, 'import_job.done'::text, d.id, d.occurred_at,
           (select to_jsonb(s) from import_job_status(d.id) s),
           coalesce(x.attempts, 0)
      from webhooks w
      join done d on d.organisation_id = w.organisation_id and d.occurred_at >= w.created_at
      left join webhook_deliveries x
        on x.webhook_id = w.id and x.event_type = 'import_job.done' and x.subject_id = d.id
     where w.organisation_id = p_organisation_id
       and 'import_job.done' = any (w.events)
       and x.delivered_at is null
       and coalesce(x.attempts, 0) < webhook_attempts_max()
       and (x.last_attempt_at is null
            or x.last_attempt_at <= now() - make_interval(mins => (2 ^ (x.attempts - 1))::integer))
     order by d.occurred_at, w.created_at;
end;
$$;

comment on function webhook_events_due(uuid) is
  'The events an organisation''s webhooks have not received yet and may be tried now: the address, the name of its secret, the event, what it is about, when it happened and what it carries. An event happened after the webhook was named; one not accepted is tried again after 1, 2, 4, 8 then 16 minutes, then given up (webhook_attempts_max()). Read by deliverWebhooks() of @nexgen-os/core.';

create or replace function record_webhook_attempt(
  p_webhook_id  uuid,
  p_event_type  text,
  p_subject_id  uuid,
  p_status      integer,
  p_error       text default null
)
returns webhook_deliveries
language plpgsql
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_org uuid;
  v_row webhook_deliveries;
begin
  select w.organisation_id into v_org from webhooks w where w.id = p_webhook_id;
  if v_org is null or auth.uid() is null
     or not (row_has_capability(v_org, null, null, 'data.write') or has_capability('organisation', v_org, 'members.manage')) then
    raise exception 'webhook_unknown: no webhook % whose events you may deliver', p_webhook_id
      using errcode = 'P0002';
  end if;
  if not exists (select 1 from event_types t where t.code = p_event_type) then
    raise exception 'event_type_unknown: % is not an event of event_types', p_event_type
      using errcode = '22023';
  end if;
  insert into webhook_deliveries as d (webhook_id, event_type, subject_id, attempts, last_status, last_error, last_attempt_at, delivered_at)
  values (p_webhook_id, p_event_type, p_subject_id, 1, p_status, p_error, now(),
          case when p_status between 200 and 299 then now() end)
  on conflict (webhook_id, event_type, subject_id) do update
     set attempts = d.attempts + 1, last_status = excluded.last_status, last_error = excluded.last_error,
         last_attempt_at = excluded.last_attempt_at, delivered_at = coalesce(d.delivered_at, excluded.delivered_at)
  returning * into v_row;
  return v_row;
end;
$$;

comment on function record_webhook_attempt(uuid, text, uuid, integer, text) is
  'Records one attempt to post an event to a webhook, by whoever may deliver its events: the status the address answered (null when it could not be reached) and the error; a 2xx answer marks it delivered. Refusals: webhook_unknown, event_type_unknown.';

revoke execute on function record_webhook_attempt(uuid, text, uuid, integer, text) from public, anon;
grant execute on function webhook_events_due(uuid) to authenticated;
grant execute on function record_webhook_attempt(uuid, text, uuid, integer, text) to authenticated;
grant execute on function webhook_attempts_max() to authenticated;
revoke execute on function webhooks_check() from public;
