-- Module `flexibility` — the contact an offer or an order names is of its organisation.
--
-- An offer names the contact it is made to, an activation the one who asked it.
-- Each could be of another organisation: nothing of it was shown, but what
-- happened to it there reached the row here. parent_check() compares the two
-- now, as for every object a row hangs from. Refuses
-- parent_in_other_organisation, and parent_not_found to whoever does not see
-- what is named. Rows already written are left as they are.

set search_path = nexgen, extensions;

create trigger offers_contact_id_check before insert or update of contact_id, organisation_id on flexibility.offers
  for each row execute function parent_check('contact_id', 'contacts');
create trigger activations_requested_by_check before insert or update of requested_by, organisation_id on flexibility.activations
  for each row execute function parent_check('requested_by', 'contacts');

-- A settlement reads its organisation and its device from its activation,
-- when either is written too: the device it names says who reads it.
drop trigger settlements_activation on flexibility.settlements;
create trigger settlements_activation before insert or update of activation_id, device_id, organisation_id on flexibility.settlements
  for each row execute function flexibility.settlements_activation();

update nexgen.modules set version = '0.38.0' where code = 'flexibility';
