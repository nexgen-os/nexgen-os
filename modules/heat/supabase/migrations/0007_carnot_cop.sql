-- Nexgen OS — module `heat` 0.7.0: the coefficient of performance of a heat
-- pump as a function of its temperatures.
--
-- A read, stored nowhere: `heat.carnot_cop(sink, source, efficiency)` is the
-- coefficient of performance of a heat pump lifting heat from a source at
-- `source` °C to a sink at `sink` °C, as the Carnot method writes it:
-- COP = efficiency × T_sink / (T_sink − T_source), temperatures in kelvin.
-- The Carnot coefficient is the bound no heat pump passes; the efficiency
-- (the second-law, or exergetic, efficiency, between 0 and 1) says how far
-- from it a machine works, and is the caller's: a datasheet, a measured
-- seasonal performance, a study. It is never assumed here.
--
-- The temperatures of a heat device as designed are already written
-- (`heat.devices.supply_temperature_c`, decision 0065): the sink of a heat
-- pump is its supply temperature, the source that of the device it draws
-- from, a waste heat recovery or a borehole. The function reads numbers, so
-- that a study, a forecast or a measured temperature series can call it too.

set search_path = nexgen, extensions;

create or replace function heat.carnot_cop(
  p_sink_temperature_c    double precision,
  p_source_temperature_c  double precision,
  p_efficiency            double precision
)
returns double precision
language plpgsql
immutable
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_sink    double precision := p_sink_temperature_c + 273.15;
  v_source  double precision := p_source_temperature_c + 273.15;
begin
  if p_efficiency is null or p_efficiency <= 0 or p_efficiency > 1 then
    raise exception 'efficiency_invalid: % is not a second-law efficiency in (0, 1]', p_efficiency using errcode = 'invalid_parameter_value';
  end if;
  if v_sink is null or v_source is null or v_source <= 0 or v_sink <= v_source then
    raise exception 'temperatures_invalid: a heat pump lifts heat from % °C to a warmer sink, not to % °C', p_source_temperature_c, p_sink_temperature_c
      using errcode = 'invalid_parameter_value';
  end if;
  return p_efficiency * v_sink / (v_sink - v_source);
end;
$$;

comment on function heat.carnot_cop(double precision, double precision, double precision) is
  'The coefficient of performance of a heat pump lifting heat from a source at source °C to a sink at sink °C, by the Carnot method: efficiency × T_sink / (T_sink − T_source), temperatures in kelvin; the efficiency is the second-law efficiency of the machine, in (0, 1], the caller''s, never assumed. Stored nowhere. Refuses efficiency_invalid, temperatures_invalid (a sink not warmer than its source, a source at or below absolute zero).';

grant execute on function heat.carnot_cop(double precision, double precision, double precision) to authenticated, service_role;

update modules
   set version = '0.7.0',
       description = 'Heat as a flow between devices: a source, a sink or a tank of heat with the same id, its role, the carrier it works through, its design supply and return temperatures, its thermal power and its capacity; the heat it gives or takes as series of the device; the heat networks of a project and the participants they join; what a network supplied, delivered, stored and lost over a period, by a named method; the seasonal performance factor of a heat pump and the energy reuse factor of a data centre, measured; the coefficient of performance of a heat pump as a function of its temperatures, by the Carnot method.'
 where code = 'heat';
