-- Nexgen OS — module `solar`: a roof carries the PV systems that are there.
--
-- power_warnings() set every PV system a participant ever had against its
-- roof: panels replaced by better ones, whose first system is kept as
-- removed, were added to the new ones, and kwp_over_roof named a roof that
-- had room. A system removed carries nothing now. The function is otherwise
-- the one of 0007_units_and_bounds.

set search_path = nexgen, extensions;

create or replace function solar.power_warnings(p_device_id uuid)
returns table (code text, message text, figures jsonb)
language plpgsql
stable
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_participant  uuid;
  v_installed    numeric;
  v_roof         numeric;
  v_per_area     jsonb;
begin
  -- Each array of reality whose DC power is not its modules times their unit power, by more than 1 %.
  return query
    select 'kwp_not_modules'::text,
           format('array %s says %s kWp, its %s modules of %s kW make %s kWp', a.name, a.kwp_dc, a.module_count, p.unit_power_kw,
                  round(a.module_count * p.unit_power_kw, 3)),
           jsonb_build_object('array_id', a.id, 'kwp_dc', a.kwp_dc, 'module_count', a.module_count,
                              'unit_power_kw', p.unit_power_kw, 'modules_kwp', round(a.module_count * p.unit_power_kw, 3))
      from solar.pv_arrays a
      join products p on p.id = a.module_product_id
     where a.device_id = p_device_id and a.variant_id is null
       and a.kwp_dc is not null and a.module_count is not null and p.unit_power_kw is not null
       and abs(a.kwp_dc - a.module_count * p.unit_power_kw) > 0.01 * a.module_count * p.unit_power_kw;

  -- The PV systems of the participant that are not removed against what its roof, carport and ground faces carry.
  select d.participant_id into v_participant from devices d where d.id = p_device_id;
  if v_participant is null or to_regclass('building.surfaces') is null then
    return;
  end if;
  execute
    'select sum(s.area_m2) from building.surfaces s
       left join building.buildings b on b.id = s.building_id
       left join building.sites t on t.id = s.site_id
      where s.kind in (''roof'', ''carport'', ''ground'') and coalesce(b.participant_id, t.participant_id) = $1'
    into v_roof using v_participant;
  if not (v_roof > 0) then
    return;
  end if;
  begin
    v_per_area := parameter_of('participant', v_participant, 'pv_power_per_area');
  exception when others then
    -- Nobody says what a square metre carries (parameter_missing,
    -- parameter_not_decided…): nothing to read the roof against.
    if sqlerrm like 'parameter\_%' then
      return;
    end if;
    raise;
  end;
  select sum(solar.system_kwp(s.id)) into v_installed
    from solar.devices s join devices d on d.id = s.id
   where d.participant_id = v_participant and d.status <> 'removed';
  if v_installed > v_roof * (v_per_area->>'value')::numeric then
    return query select 'kwp_over_roof'::text,
      format('the PV systems of this participant carry %s kWp, its %s m² of roof, carport and ground carry %s kWp at %s kWp/m²',
             v_installed, v_roof, round(v_roof * (v_per_area->>'value')::numeric, 3), v_per_area->>'value'),
      jsonb_build_object('participant_id', v_participant, 'installed_kwp', v_installed, 'roof_m2', v_roof,
                         'roof_kwp', round(v_roof * (v_per_area->>'value')::numeric, 3), 'pv_power_per_area', v_per_area);
  end if;
end;
$$;

comment on function solar.power_warnings(uuid) is
  'What does not add up in the power of a PV system, one row a warning {code, message, figures}: kwp_not_modules (an array whose kwp_dc differs by more than 1 % from its module count times its module product''s unit power), kwp_over_roof (the PV systems of its participant, less those removed, carry more than its roof, carport and ground faces times pv_power_per_area). Reads, never refuses.';

update nexgen.modules set version = '0.9.0' where code = 'solar';
