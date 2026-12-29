-- Module `kpis` — a device read by two sources counts once.
--
-- The indicators of a device added up its production as its inverter's portal
-- and a gateway both gave it. It is now read as a meter is, through
-- meter_series_once() of the core; those of a participant and of a project
-- follow from participant_series(). No signature changes.

set search_path = nexgen, extensions;

create or replace function kpis.series_of(
  p_kind        text,
  p_id          uuid,
  p_quantity    text,
  p_series_kind text default 'measured',
  p_from        timestamptz default null,
  p_to          timestamptz default null
)
returns setof uuid
language plpgsql
stable
set search_path = nexgen, extensions, pg_temp
as $$
declare
  p   uuid;
  ids uuid[];
begin
  if p_kind = 'project' then
    for p in select id from participants where project_id = p_id order by id loop
      return query select kpis.series_of('participant', p, p_quantity, p_series_kind, p_from, p_to);
    end loop;
    return;
  end if;
  if p_kind = 'participant' then
    return query select s from participant_series(p_id, p_quantity, p_series_kind, p_from, p_to) s order by s;
    return;
  end if;
  ids := array(select se.id from series se
    where se.object_kind = p_kind and se.object_id = p_id and se.quantity_code = p_quantity and se.kind = p_series_kind
      and (p_from is null or exists (
            select 1 from series_values v
             where v.series_id = se.id and v.at >= p_from and (p_to is null or v.at < p_to) and v.quality <> 3))
    order by se.id);
  if p_kind in ('meter', 'device') and p_series_kind = 'measured' and p_from is not null and p_to is not null and cardinality(ids) > 1 then
    ids := meter_series_once(ids, p_from, p_to);
  end if;
  return query select unnest(ids);
end;
$$;

comment on function kpis.series_of(text, uuid, text, text, timestamptz, timestamptz) is
  'The series of a quantity and kind an object''s amount is read from, holding values in the period when one is given: for a participant, participant_series(); for a project, each participant''s; for a meter or a device, its own, one source of them where two measured the same steps (meter_series_once()).';

update nexgen.modules set version = '0.17.0' where code = 'kpis';
