-- Nexgen OS — core: an invitation written in the table holds what its gestures hold.
--
-- invite_member() lets only a person who holds members.manage offer
-- ownership, and invite_participant() takes the organisation of the
-- participant it names. The table `invitations` is written under row level
-- security too, and its policy asked for shares.manage alone: the two rules
-- held for the gestures and not for a row written directly.
--
--   * an invitation to ownership is written, or changed, by whoever holds
--     members.manage; whoever holds shares.manage still withdraws one
--     (revoke_invitation(), or inviting the address again);
--   * an invitation to the account of a participant names a participant of
--     its own organisation: participant_in_other_organisation, beside
--     project_in_other_organisation.
--
-- No column, no table, no gesture changes.

set search_path = nexgen, extensions;

drop policy invitations_write on invitations;
create policy invitations_write on invitations for all to authenticated
  using (has_capability('organisation', organisation_id, 'shares.manage'))
  with check (
    has_capability('organisation', organisation_id, 'shares.manage')
    and (role <> 'owner' or revoked_at is not null or has_capability('organisation', organisation_id, 'members.manage')));

create or replace function invitations_check()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
begin
  if new.project_id is not null and not exists (select 1 from projects p where p.id = new.project_id and p.organisation_id = new.organisation_id) then
    raise exception 'project_in_other_organisation: %', new.project_id using errcode = 'check_violation';
  end if;
  if new.participant_id is not null and not exists (select 1 from participants p where p.id = new.participant_id and p.organisation_id = new.organisation_id) then
    raise exception 'participant_in_other_organisation: %', new.participant_id using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

comment on function invitations_check() is
  'BEFORE INSERT / UPDATE on invitations: the project shared and the participant whose account is opened are of the organisation that invites (project_in_other_organisation, participant_in_other_organisation).';

drop trigger invitations_check on invitations;
create trigger invitations_check before insert or update of organisation_id, project_id, participant_id on invitations
  for each row execute function invitations_check();

-- One still open that names a participant of another organisation opens nothing.
update invitations i
   set revoked_at = now()
  from participants p
 where p.id = i.participant_id and p.organisation_id <> i.organisation_id
   and i.accepted_at is null and i.revoked_at is null;
