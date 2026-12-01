-- Nexgen OS — module `heat` 0.10.0: the cost of a MWh of heat delivered,
-- levelised over the life of what delivers it.
--
-- A read, stored nowhere: `heat.levelised_cost(investment, fixed_cost,
-- energy_cost, delivered_kwh, discount_rate, lifetime_years)` is the
-- levelised cost of heat (LCOH) by the annuity method of VDI 2067: the
-- investment spread over the lifetime at the discount rate by the capital
-- recovery factor, CRF = r (1 + r)^n / ((1 + r)^n − 1) (1 / n at a rate of
-- zero), plus what is paid each year to run it (fixed_cost) and for the
-- energy it buys (energy_cost: the heat bought, the electricity a heat pump
-- draws), over the heat delivered in a year, per MWh. With constant yearly
-- figures it equals the discounted costs over the discounted heat.
--
-- Every figure is the caller's, in the currency of the place, never
-- assumed: a study, a quotation, a contract. Distance and temperature come
-- in through them — the investment of a network is its pipes over its
-- length (`heat.networks.length_m`), the energy cost of a heat pump its
-- electricity at its coefficient of performance (`heat.carnot_cop()`,
-- `heat.seasonal_performance()`), the heat delivered a year of balances
-- (`heat.balances`). The function reads numbers, so that each of them stays
-- written once where it is.

set search_path = nexgen, extensions;

create or replace function heat.levelised_cost(
  p_investment      double precision,
  p_fixed_cost      double precision,
  p_energy_cost     double precision,
  p_delivered_kwh   double precision,
  p_discount_rate   double precision,
  p_lifetime_years  integer
)
returns jsonb
language plpgsql
immutable
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_crf         double precision;
  v_annuity     double precision;
  v_yearly      double precision;
begin
  if p_investment is null or p_investment < 0
     or p_fixed_cost is null or p_fixed_cost < 0
     or p_energy_cost is null or p_energy_cost < 0 then
    raise exception 'cost_invalid: investment %, fixed cost % and energy cost % are amounts of zero or more', p_investment, p_fixed_cost, p_energy_cost
      using errcode = 'invalid_parameter_value';
  end if;
  if p_delivered_kwh is null or p_delivered_kwh <= 0 then
    raise exception 'delivered_invalid: % kWh delivered a year; a cost per MWh needs heat delivered', p_delivered_kwh
      using errcode = 'invalid_parameter_value';
  end if;
  if p_discount_rate is null or p_discount_rate < 0 or p_discount_rate >= 1 then
    raise exception 'discount_rate_invalid: % is not a yearly rate in [0, 1)', p_discount_rate using errcode = 'invalid_parameter_value';
  end if;
  if p_lifetime_years is null or p_lifetime_years < 1 then
    raise exception 'lifetime_invalid: % is not a lifetime of one year or more', p_lifetime_years using errcode = 'invalid_parameter_value';
  end if;

  v_crf := case when p_discount_rate = 0 then 1.0 / p_lifetime_years
                else p_discount_rate * power(1 + p_discount_rate, p_lifetime_years) / (power(1 + p_discount_rate, p_lifetime_years) - 1) end;
  v_annuity := p_investment * v_crf;
  v_yearly := v_annuity + p_fixed_cost + p_energy_cost;
  return jsonb_build_object(
    'cost_per_mwh', round((v_yearly / (p_delivered_kwh / 1000))::numeric, 2),
    'capital_recovery_factor', round(v_crf::numeric, 6),
    'investment_per_year', round(v_annuity::numeric, 2),
    'cost_per_year', round(v_yearly::numeric, 2),
    'shares', case when v_yearly > 0 then jsonb_build_object(
      'investment', round((v_annuity / v_yearly)::numeric, 4),
      'fixed', round((p_fixed_cost / v_yearly)::numeric, 4),
      'energy', round((p_energy_cost / v_yearly)::numeric, 4)) end,
    'method', 'levelised cost of heat, annuity method (VDI 2067): the investment times the capital recovery factor r(1+r)^n/((1+r)^n-1), plus the yearly fixed and energy costs, over the heat delivered in a year, per MWh; in the currency of the inputs');
end;
$$;

comment on function heat.levelised_cost(double precision, double precision, double precision, double precision, double precision, integer) is
  'The levelised cost of heat delivered, by the annuity method of VDI 2067: (investment × CRF + fixed_cost + energy_cost) / (delivered_kwh / 1000), CRF = r(1+r)^n/((1+r)^n-1), 1/n at a rate of zero; costs a year and heat delivered a year, every figure the caller''s, in the currency of the place. {cost_per_mwh, capital_recovery_factor, investment_per_year, cost_per_year, shares: {investment, fixed, energy}, method}. Stored nowhere. Refuses cost_invalid, delivered_invalid, discount_rate_invalid (outside [0, 1)), lifetime_invalid (under one year).';

grant execute on function heat.levelised_cost(double precision, double precision, double precision, double precision, double precision, integer) to authenticated, service_role;

update modules
   set version = '0.10.0',
       description = 'Heat as a flow between devices: a source, a sink or a tank of heat with the same id, its role, the carrier it works through, its design supply and return temperatures, its thermal power and its capacity; the heat it gives or takes as series of the device; the heat networks of a project and the participants they join; what a network supplied, delivered, stored and lost over a period, by a named method; the seasonal performance factor of a heat pump, the energy reuse factor of a data centre and the heat a site recovered against what its recoveries could give, measured; the coefficient of performance of a heat pump as a function of its temperatures, by the Carnot method; the levelised cost of the heat delivered, by the annuity method; the heat shared on a network, settled by the key of its project.'
 where code = 'heat';
