-- Nexgen OS — core: a device is an instance of a product its organisation
-- may use.
--
-- `products` holds the shared catalogue (no organisation) beside the products
-- an organisation adds for itself. A device could name the product another
-- organisation added: nothing of it was shown, but its deletion there emptied
-- the reference here. `parent_check()` compares every other reference of a
-- row with its organisation; it now takes a parent of no organisation as
-- shared by all of them, where it said it was not found, and reads the
-- product of a device. Refuses parent_in_other_organisation, and
-- parent_not_found to whoever does not see the product. Rows already written
-- are left as they are.

set search_path = nexgen, extensions;

create or replace function parent_check()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  col  text := tg_argv[0];
  pid  uuid;
  org  uuid;
  seen boolean;
begin
  execute format('select ($1).%I', col) into pid using new;
  if pid is null then
    return new;
  end if;
  execute format('select organisation_id, true from %s where id = $1', tg_argv[1]) into org, seen using pid;
  if seen is null then
    raise exception 'parent_not_found: %', pid using errcode = 'foreign_key_violation';
  end if;
  if org <> new.organisation_id then
    raise exception 'parent_in_other_organisation: %', col using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

comment on function parent_check() is
  'Trigger of a foreign key to a parent (its column, then the parent''s table): the parent is in the same organisation, or shared by all of them (a product of the catalogue, without one).';

create trigger devices_product_id_check before insert or update of product_id, organisation_id on devices
  for each row execute function parent_check('product_id', 'products');
