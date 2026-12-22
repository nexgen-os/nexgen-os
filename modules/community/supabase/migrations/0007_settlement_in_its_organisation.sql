-- Module `community` — a settlement is of the organisation of its project.
--
-- A settlement carries its organisation and its project, and its policy
-- reads the first. Every other table that hangs from an object of the core
-- compares the two through parent_check(); this one did not, so a row could
-- name the project of another organisation, whose participants read their
-- share of it. Refuses parent_in_other_organisation, and parent_not_found to
-- whoever does not see the project.

set search_path = nexgen, extensions;

create trigger settlements_project_id_check before insert or update of project_id, organisation_id on community.settlements
  for each row execute function parent_check('project_id', 'projects');

update nexgen.modules set version = '0.8.0' where code = 'community';
