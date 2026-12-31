-- What a second call leaves unsaid stays as it was.
--
-- grid.connect_to_operator() kept the voltage level and the substation a
-- second call did not name, and erased the operator: saying the voltage of a
-- meter lost who runs it. A call naming another operator kept the substation
-- of the first one, the pair the same function refuses by name
-- (substation_of_other_operator), and grid.same_substation() went on reading
-- it. The operator now stays when the call names none, and a substation goes
-- with the operator that runs it.

set search_path = nexgen, extensions;

create or replace function grid.connect_to_operator(
  p_meter_id       uuid,
  p_operator_code  text,
  p_voltage_level  text default null,
  p_substation_id  uuid default null
)
returns void
language plpgsql
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_operator text;
begin
  if not exists (select 1 from meters where id = p_meter_id) then
    raise exception 'meter_not_found: %', p_meter_id using errcode = 'no_data_found';
  end if;
  if p_operator_code is not null and not exists (select 1 from grid.operators where code = p_operator_code) then
    raise exception 'grid_operator_unknown: %', p_operator_code using errcode = 'foreign_key_violation';
  end if;
  if p_substation_id is not null then
    select s.operator into v_operator from grid.substations s where s.id = p_substation_id;
    if v_operator is null then
      raise exception 'substation_not_found: %', p_substation_id using errcode = 'no_data_found';
    end if;
    if p_operator_code is not null and v_operator <> p_operator_code then
      raise exception 'substation_of_other_operator: % is run by %, not %', p_substation_id, v_operator, p_operator_code
        using errcode = 'check_violation';
    end if;
  end if;
  insert into grid.meters (id, grid_operator, voltage_level, substation_id)
  values (p_meter_id, coalesce(p_operator_code, v_operator), p_voltage_level, p_substation_id)
  on conflict (id) do update set grid_operator = coalesce(excluded.grid_operator, grid.meters.grid_operator),
                                 voltage_level = coalesce(excluded.voltage_level, grid.meters.voltage_level),
                                 substation_id = case
                                   when excluded.substation_id is not null then excluded.substation_id
                                   when excluded.grid_operator is null
                                     or excluded.grid_operator = (select s.operator from grid.substations s where s.id = grid.meters.substation_id)
                                     then grid.meters.substation_id
                                 end;
end;
$$;

comment on function grid.connect_to_operator(uuid, text, text, uuid) is
  'Says which operator runs a connection point of the core, at which voltage level it is connected and the substation it sits downstream of; a second call updates what it names and leaves the rest, but the substation of another operator than the one it names. Refuses meter_not_found, grid_operator_unknown, substation_not_found, substation_of_other_operator.';

update nexgen.modules set version = '0.12.0' where code = 'grid';
