-- Module `community` — the contact who gave a consent is of its organisation.
--
-- A consent names the contact who gave it.
-- Each could be of another organisation: nothing of it was shown, but what
-- happened to it there reached the row here. parent_check() compares the two
-- now, as for every object a row hangs from. Refuses
-- parent_in_other_organisation, and parent_not_found to whoever does not see
-- what is named. Rows already written are left as they are.

set search_path = nexgen, extensions;

create trigger consents_given_by_contact_id_check before insert or update of given_by_contact_id, organisation_id on community.consents
  for each row execute function parent_check('given_by_contact_id', 'contacts');

update nexgen.modules set version = '0.11.0' where code = 'community';
