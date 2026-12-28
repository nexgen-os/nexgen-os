-- Module `kpis` — an energy is never weighted by the price of another zone.
--
-- An organisation keeps the day-ahead price of each bidding zone it works
-- in, each series naming its zone (the attribute `bidding_zone`). Unless the
-- variable asked for its zone, price_series_of() took them all, and an
-- energy was weighted by the average of the zones. A series that names
-- another zone than the object's no longer counts. A series that names no
-- zone (a tariff) counts as before, and so does every series for an object
-- whose zone nobody says. Nothing else changes.

set search_path = nexgen, extensions;

create or replace function kpis.price_series_of(p_kind text, p_id uuid, p_quantity text, p_series_kind text, p_zone boolean default false,
                                     p_from timestamptz default null, p_to timestamptz default null)
returns table (ids uuid[], kind text)
language plpgsql
stable
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o       record;
  v_zone  jsonb;
begin
  begin
    v_zone := nullif(parameter_of(p_kind, p_id, 'bidding_zone')->'value', 'null'::jsonb);
  exception when no_data_found then
    v_zone := null;
  end;
  if p_zone and v_zone is null then
    ids := '{}';
    kind := null;
    return next;
    return;
  end if;
  for o in
    select 0 n, p_kind k, p_id i
    union all select row_number() over (), x.kind, x.object_id from parents_of(p_kind, p_id) x
    union all select 1000, 'organisation', object_organisation(p_kind, p_id)
    order by 1
  loop
    foreach kind in array case when p_series_kind is not null then array[p_series_kind] else array['measured', 'simulated'] end loop
      ids := array(select se.id from series se
                    where se.object_kind = o.k and se.object_id = o.i and se.quantity_code = p_quantity and se.kind = price_series_of.kind
                      and (not p_zone or exists (select 1 from attributes a where a.object_kind = 'series' and a.object_id = se.id
                                                   and a.attribute_type = 'bidding_zone' and a.value = v_zone))
                      -- A price of another zone is no price of this place; one that names no zone is.
                      and not exists (select 1 from attributes a where a.object_kind = 'series' and a.object_id = se.id
                                         and a.attribute_type = 'bidding_zone' and a.value <> v_zone)
                      and (p_from is null or exists (
                            select 1 from series_values v
                             where v.series_id = se.id and v.at >= p_from and (p_to is null or v.at < p_to) and v.quality <> 3))
                    order by se.id);
      if cardinality(ids) > 0 then
        return next;
        return;
      end if;
    end loop;
  end loop;
  ids := '{}';
  kind := null;
  return next;
end;
$$;

comment on function kpis.price_series_of(text, uuid, text, text, boolean, timestamptz, timestamptz) is
  'The price series an energy of an object is weighted by, holding values in the period when one is given: the object''s, its parents'' nearest first, its organisation''s; measured first unless a kind is named; never a series whose bidding_zone attribute is another zone than the object''s; given a zone, only the series that name the object''s bidding zone (none when the object has no zone).';

update nexgen.modules set version = '0.12.0' where code = 'kpis';
