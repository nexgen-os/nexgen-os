-- Module `solar` — what an array and a horizon name is of their organisation.
--
-- An array names the products of its modules and its inverter (its own or the
-- shared catalogue's), a horizon the variant it exists in.
-- Each could be of another organisation: nothing of it was shown, but what
-- happened to it there reached the row here. parent_check() compares the two
-- now, as for every object a row hangs from. Refuses
-- parent_in_other_organisation, and parent_not_found to whoever does not see
-- what is named. Rows already written are left as they are.

set search_path = nexgen, extensions;

create trigger pv_arrays_module_product_id_check before insert or update of module_product_id, organisation_id on solar.pv_arrays
  for each row execute function parent_check('module_product_id', 'products');
create trigger pv_arrays_inverter_product_id_check before insert or update of inverter_product_id, organisation_id on solar.pv_arrays
  for each row execute function parent_check('inverter_product_id', 'products');
create trigger horizons_variant_id_check before insert or update of variant_id, organisation_id on solar.horizons
  for each row execute function parent_check('variant_id', 'solar.variants');

update nexgen.modules set version = '0.7.0' where code = 'solar';
