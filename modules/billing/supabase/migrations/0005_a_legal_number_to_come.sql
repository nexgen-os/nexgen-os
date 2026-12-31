-- A legal number is that of an organisation from the day it holds.
--
-- billing.legal_identifiers() left out a number that ended and not one that
-- has not begun: an organisation whose new registration number is written
-- down ahead of a change of company had two of them, the one of today and the
-- one to come. An identifier is now read as every connector reads it, at the
-- present moment on both sides.

set search_path = nexgen, extensions;

create or replace function billing.legal_identifiers(p_object_kind text, p_object_id uuid)
returns table (scheme text, icd text, value text, held_by text)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_ekwo uuid;
begin
  if p_object_kind = 'organisation' then
    if not exists (select 1 from organisations where id = p_object_id) then
      raise exception 'organisation_not_found: %', p_object_id using errcode = 'no_data_found';
    end if;
    select b.ekwo_company_id into v_ekwo from billing.organisations b where b.organisation_id = p_object_id;
    if v_ekwo is not null and billing.ekwo_present() then
      return query select e.scheme, e.icd, e.value, 'ekwo'::text from billing.ekwo_identifiers('public.companies', v_ekwo) e order by 2, 1;
    else
      return query
        select i.scheme, s.icd, i.value, 'nexgen'::text
          from identifiers i join identifier_schemes s on s.code = i.scheme
         where i.object_kind = 'organisation' and i.object_id = p_object_id and s.icd is not null
           and (i.valid_from is null or i.valid_from <= now()) and (i.valid_to is null or i.valid_to > now())
         order by 2, 1;
    end if;
  elsif p_object_kind = 'contact' then
    if not exists (select 1 from contacts where id = p_object_id) then
      raise exception 'contact_not_found: %', p_object_id using errcode = 'no_data_found';
    end if;
    select b.ekwo_contact_id into v_ekwo from billing.contacts b where b.id = p_object_id;
    if v_ekwo is not null and billing.ekwo_present() then
      return query select e.scheme, e.icd, e.value, 'ekwo'::text from billing.ekwo_identifiers('public.contacts', v_ekwo) e order by 2, 1;
    end if;
  else
    raise exception 'kind_unknown: % (an organisation or a contact)', p_object_kind using errcode = 'invalid_parameter_value';
  end if;
end;
$$;

comment on function billing.legal_identifiers(text, uuid) is
  'The legal numbers of an organisation or a contact — scheme, ISO 6523 code, value, and who holds them (ekwo or nexgen) — read from Ekwo OS when the party is linked to it on this database, from the identifiers the organisation holds now otherwise; never from both. Refuses organisation_not_found, contact_not_found, kind_unknown.';

update nexgen.modules set version = '0.7.0' where code = 'billing';
