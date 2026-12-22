-- Module `consumption` — an estimate is of the organisation of its participant.
--
-- An estimate carries its organisation and its participant, and its policy
-- reads the first. Every other table that hangs from an object of the core
-- compares the two through parent_check(); this one did not, so a row could
-- name the participant of another organisation, whose account reads it.
-- Refuses parent_in_other_organisation, and parent_not_found to whoever does
-- not see the participant.

set search_path = nexgen, extensions;

create trigger estimates_participant_id_check before insert or update of participant_id, organisation_id on consumption.estimates
  for each row execute function parent_check('participant_id', 'participants');

update nexgen.modules set version = '0.7.0' where code = 'consumption';
