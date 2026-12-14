/**
 * The tools of the modules: offered when the module is installed on the
 * database (`modules`), under its code as a prefix, as Ekwo OS offers its
 * modules' tools. A figure comes from the module that computes it, kept in
 * the table named after what it gives, with its provenance; these tools
 * call the module and read back what it kept.
 */
import * as core from '@nexgen-os/core';
import { z } from 'zod';
import { tool, type Tool } from './tool.js';

const uuid = z.string().uuid();
const instant = z.string().describe('An ISO 8601 instant');
const objectKind = z.enum(['participant', 'project', 'meter', 'device']);
const engineName = z.string().regex(/^[a-z0-9_-]+$/)
  .describe('The name of the engine; its command is the one the person configured (NEXGEN_ENGINE_<NAME>), never one given here');

const economics = z.object({
  offtakePricePerKwh: z.number(), injectionPricePerKwh: z.number(), costPerKwp: z.number(),
  horizonYears: z.number().int().positive(), discountRate: z.number(), currency: z.string().length(3),
  degradationPctPerYear: z.number().min(0).max(5).optional()
    .describe('The yearly loss of output from ageing, in percent a year (0.5 for 0.5 %/year), as the person or the datasheet states it; omitted, no ageing is counted and the sizing says so'),
}).describe('The money of the person, in the currency of the place. Never assumed');

export const MODULE_TOOLS: Tool[] = [
  // ------------------------------------------------------------------- kpis
  tool({
    name: 'kpis_of',
    title: 'Indicators of an object',
    module: 'kpis',
    description: 'The indicators of a participant, a project, a meter or a device over a period (kpis.of()): each value with its unit, its target and whether it is met, and the figure it was kept as.',
    input: z.object({ object_kind: objectKind, object_id: uuid, from: instant, to: instant }),
    writes: false,
    run: ({ db }, a) => core.kpisOf(db, a.object_kind, a.object_id, a.from, a.to),
  }),
  tool({
    name: 'kpis_compute',
    title: 'Compute an indicator',
    module: 'kpis',
    description: 'Computes one indicator of an object over a period and keeps it as a figure (kpis.compute()). Returns the figure id; kpis_of reads it back.',
    input: z.object({ object_kind: objectKind, object_id: uuid, indicator: z.string(), from: instant, to: instant }),
    writes: true,
    run: ({ db }, a) => core.computeKpi(db, a.object_kind, a.object_id, a.indicator, a.from, a.to),
  }),
  // ------------------------------------------------------------------ solar
  tool({
    name: 'solar_estimates',
    title: 'PV estimates',
    module: 'solar',
    description: 'The estimates of the solar module about a participant or a PV system — yields and sizings — with their inputs, their provenance and their results, latest first.',
    input: z.object({ participant_id: uuid.optional(), device_id: uuid.optional(), kind: z.string().optional() }),
    writes: false,
    run: ({ db }, a) => core.estimatesOf(db, 'solar', a),
  }),
  tool({
    name: 'solar_size',
    title: 'Size a PV system',
    module: 'solar',
    description: 'The PV power that best meets a named criterion for a participant (solar.size(), decision 0045), within the limit of its roof or a stated maximum. The criterion is a code of sizing_criteria the person chose — never assume one. Keeps a sizing estimate and returns it.',
    input: z.object({
      participantId: uuid, criterion: z.string(), target: z.number().min(0).max(1).optional(),
      from: instant, to: instant, step: z.string(),
      shape: z.object({ seriesId: uuid, kwp: z.number().positive() }).describe('A production series and the power it was computed for'),
      bounds: z.object({ maxKwp: z.number().positive().optional(), source: z.string().optional() }).optional(),
      economics: economics.optional(),
    }),
    writes: true,
    run: ({ db, computations }, a) => core.compute(db, computations, 'solar.size', a),
  }),
  tool({
    name: 'solar_describe_system',
    title: 'Describe a PV system',
    module: 'solar',
    description: 'A PV system of a participant as the solar module reads it: a device of type solar, its DC power, and its arrays, each with its own azimuth (degrees clockwise from true north, 180 faces south) and tilt (degrees from horizontal) as the person stated them. Then solar_estimate_yield computes its yield.',
    input: z.object({
      participant_id: uuid, name: z.string().min(1), kwp: z.number().positive(),
      arrays: z.array(z.object({
        name: z.string().min(1), azimuth_deg: z.number().min(0).max(360), tilt_deg: z.number().min(0).max(90),
        kwp: z.number().positive().optional(), mounting: z.string().optional(),
      })).min(1),
      installed_on: z.string().optional(),
    }),
    writes: true,
    run: ({ db }, a) => core.describePvSystem(db, a),
  }),
  tool({
    name: 'solar_estimate_yield',
    title: 'Estimate a PV yield',
    module: 'solar',
    description: 'The yield of a PV system over whole years, with a named profile (pvgis_like by default, pvwatts, or an engine), kept in solar.estimates with what it was computed from. pvgis_like without years gives the mean of every year PVGIS covers. The system loss is the place\'s system_loss, read by parameter_of() (14 % at the generic level); set it on the system, its participant, its project or its organisation, never invent one. It reaches PVGIS on the Internet unless the profile computes here.',
    input: z.object({
      deviceId: uuid, years: z.object({ from: z.number().int(), to: z.number().int() }).optional(), profileCode: z.string().optional(),
      raddatabase: z.string().optional(), typicalYear: z.boolean().optional(), anchor: z.enum(['pvgis', 'none']).optional(),
      engine: z.object({ name: engineName }).optional(), replaces: uuid.optional(),
    }),
    writes: true,
    run: ({ db, computations }, a) => core.compute(db, computations, 'solar.yield', a),
  }),
  // ---------------------------------------------------------------- battery
  tool({
    name: 'battery_estimates',
    title: 'Battery estimates',
    module: 'battery',
    description: 'The estimates of the battery module about a participant or a battery — dispatches and sizings — with their inputs, provenance and results, latest first.',
    input: z.object({ participant_id: uuid.optional(), device_id: uuid.optional(), kind: z.string().optional() }),
    writes: false,
    run: ({ db }, a) => core.estimatesOf(db, 'battery', a),
  }),
  tool({
    name: 'battery_size',
    title: 'Size a battery',
    module: 'battery',
    description: 'The battery capacity that best meets a named criterion for a participant or a project (battery.size(), decision 0045), over a period, sweeping the capacities of the bounds. The criterion is the person\'s. Keeps a sizing estimate and returns it.',
    input: z.object({
      perimeter: z.object({ kind: z.enum(['participant', 'project']), id: uuid }),
      criterion: z.enum(['self_consumption_rate', 'self_sufficiency', 'payback', 'net_present_value', 'max_power']),
      from: instant, to: instant, step: z.string().optional(),
      bounds: z.object({ minKwh: z.number().optional(), maxKwh: z.number().optional(), stepKwh: z.number().optional(), points: z.number().int().optional() }).optional(),
    }),
    writes: true,
    run: ({ db, computations }, a) => core.compute(db, computations, 'battery.size', a),
  }),
  // -------------------------------------------------------------- community
  tool({
    name: 'community_settlements',
    title: 'Settlements of a sharing',
    module: 'community',
    description: 'The settlements of the energy shared within a project, latest first: who received what, step by step, and the engine that computed it.',
    input: z.object({ project_id: uuid }),
    writes: false,
    run: ({ db }, a) => core.settlementsOf(db, a.project_id),
  }),
  tool({
    name: 'community_settle',
    title: 'Settle a sharing',
    module: 'community',
    description: 'Settles the energy shared within a project over a period, by the sharing engine the person configured, and keeps the settlement in community.settlements. The rules are what the pack of the country or the project sets.',
    input: z.object({ projectId: uuid, from: instant, to: instant, step: z.string(), engine: z.object({ name: engineName }), replaces: uuid.optional() }),
    writes: true,
    run: ({ db, computations }, a) => core.compute(db, computations, 'community.settle', a),
  }),
  // ------------------------------------------------------------------- heat
  tool({
    name: 'heat_networks',
    title: 'Heat networks of a project',
    module: 'heat',
    description: 'The heat networks of a project: their carrier, their design supply and return temperatures, the length of their pipes and the participants each joins. Which participant gives heat and which takes it is the role of its heat devices.',
    input: z.object({ project_id: uuid }),
    writes: false,
    run: ({ db }, a) => core.heatNetworksOf(db, a.project_id),
  }),
  tool({
    name: 'heat_settlements',
    title: 'Settlements of heat shared',
    module: 'heat',
    description: 'The settlements of the heat shared on a network, latest first: what each participant gave, took and shared over the period, and the engine that computed it.',
    input: z.object({ network_id: uuid }),
    writes: false,
    run: ({ db }, a) => core.heatSettlementsOf(db, a.network_id),
  }),
  tool({
    name: 'heat_settle',
    title: 'Settle heat shared',
    module: 'heat',
    description: 'Settles the heat shared on a network over a period, by the key its project holds (heat_allocation_key) and the sharing engine the person configured, and keeps the settlement in heat.settlements. What each participant gave and took is read from the measured series of its heat devices. The rules are what the pack of the country or the project sets.',
    input: z.object({ networkId: uuid, from: instant, to: instant, step: z.string(), engine: z.object({ name: engineName }), replaces: uuid.optional() }),
    writes: true,
    run: ({ db, computations }, a) => core.compute(db, computations, 'heat.settle', a),
  }),
  tool({
    name: 'heat_balance',
    title: 'Balance of a heat network',
    module: 'heat',
    description: 'Computes what a heat network supplied, delivered, stored and lost over a period (heat.balance(), method supply_minus_delivery, EN 15316-4-5) from the measured series of its sources, sinks and tanks, read day by day, and keeps it in heat.balances; a new computation of the same period replaces it. A device without its series, or a day without a value, is named in missing and leaves the losses unknown: say so, never fill them.',
    input: z.object({ network_id: uuid, from: instant, to: instant }),
    writes: true,
    run: ({ db }, a) => core.balanceHeat(db, a.network_id, a.from, a.to),
  }),
  tool({
    name: 'heat_balances',
    title: 'Balances of a heat network',
    module: 'heat',
    description: 'The balances of a heat network kept by heat.balance(), latest period first: the heat supplied, delivered, stored and lost, the devices read and those missing, and the program that computed it.',
    input: z.object({ network_id: uuid }),
    writes: false,
    run: ({ db }, a) => core.heatBalancesOf(db, a.network_id),
  }),
  tool({
    name: 'heat_seasonal_performance',
    title: 'Seasonal performance of a heat pump',
    module: 'heat',
    description: 'The seasonal performance factor of a heat device over a period (heat.seasonal_performance()): its measured heat over its measured electricity, summed day by day. Null when a series is missing or a day lacks a value, and missing names it. Measured only; stored nowhere.',
    input: z.object({ device_id: uuid, from: instant, to: instant }),
    writes: false,
    run: ({ db }, a) => core.heatSeasonalPerformance(db, a.device_id, a.from, a.to),
  }),
  tool({
    name: 'heat_energy_reuse_factor',
    title: 'Energy reuse factor of a data centre',
    module: 'heat',
    description: 'The energy reuse factor of a participant over a period (heat.energy_reuse_factor(), EN 50600-4-6): the measured heat of its waste heat recovery devices over its measured consumption, summed day by day. Null when a series is missing or a day lacks a value, and missing names it. Measured only; stored nowhere.',
    input: z.object({ participant_id: uuid, from: instant, to: instant }),
    writes: false,
    run: ({ db }, a) => core.heatEnergyReuseFactor(db, a.participant_id, a.from, a.to),
  }),
  tool({
    name: 'heat_recovered_heat',
    title: 'Heat a site recovered',
    module: 'heat',
    description: 'The heat a participant recovered over a period against the heat its waste heat recovery devices could give at their design thermal power (heat.recovered_heat()): per device and for the site, the measured heat, the heat at design power for the whole period, their ratio (capacity factor) and the full load hours. Null when a device has no thermal power, a series is missing or a day lacks a value, and missing names it. Measured only; stored nowhere.',
    input: z.object({ participant_id: uuid, from: instant, to: instant }),
    writes: false,
    run: ({ db }, a) => core.heatRecovered(db, a.participant_id, a.from, a.to),
  }),
  tool({
    name: 'heat_levelised_cost',
    title: 'Cost of a MWh of heat delivered',
    module: 'heat',
    description: 'The levelised cost of heat delivered (heat.levelised_cost(), annuity method of VDI 2067): the investment times the capital recovery factor, plus the yearly fixed and energy costs, over the heat delivered in a year, per MWh, with the share of each. Every amount is one the person or a study gives, in the currency of the place: ask for it, never assume one. Stored nowhere.',
    input: z.object({
      investment: z.number().min(0), fixed_cost: z.number().min(0).describe('Paid each year to run it'),
      energy_cost: z.number().min(0).describe('Paid each year for the energy it buys: the heat bought, the electricity a heat pump draws'),
      delivered_kwh: z.number().positive().describe('The heat delivered in a year, kWh thermal'),
      discount_rate: z.number().min(0).lt(1).describe('Yearly, 0.04 for 4 %'), lifetime_years: z.number().int().positive(),
    }),
    writes: false,
    run: ({ db }, a) => core.heatLevelisedCost(db, a),
  }),
  // --------------------------------------------------------------- charging
  tool({
    name: 'charging_sessions',
    title: 'Charging sessions',
    module: 'charging',
    description: 'The charging sessions of a charger or of a participant\'s chargers, latest first: EVSE, start and end, energy delivered, peak power, why it stopped, where it comes from. The id token is personal data and is not returned.',
    input: z.object({ device_id: uuid.optional(), participant_id: uuid.optional(), from: instant.optional(), to: instant.optional() }),
    writes: false,
    run: ({ db }, a) => core.chargingSessionsOf(db, a),
  }),
  tool({
    name: 'charging_limit',
    title: 'Limit a charger',
    module: 'charging',
    description: 'Asks a charger to keep a charging profile (charging.limit(), an OCPP SetChargingProfile): a command action, proposed by you, on the charger\'s setpoint series. Nothing is sent until the person validates it with actions_validate; the station\'s answer marks it done or failed.',
    input: z.object({
      device_id: uuid,
      schedule: z.object({
        evse_id: z.number().int().min(0).optional(),
        purpose: z.enum(['station_max', 'tx_default', 'tx', 'external_constraints']).optional(),
        stack_level: z.number().int().min(0).optional(),
        kind: z.enum(['absolute', 'relative', 'recurring']).optional(),
        recurrency: z.enum(['daily', 'weekly']).optional(),
        rate_unit: z.enum(['W', 'A']),
        starts_at: instant.optional(), duration_s: z.number().int().positive().optional(),
        valid_from: instant.optional(), valid_to: instant.optional(), transaction_id: z.string().optional(),
        periods: z.array(z.object({ start_s: z.number().min(0), limit: z.number().min(0), phases: z.number().int().min(1).max(3).optional() })).min(1),
      }),
    }),
    writes: true,
    run: ({ db }, a) => core.limitCharging(db, a.device_id, a.schedule),
  }),
  tool({
    name: 'charging_size',
    title: 'Size charge points',
    module: 'charging',
    description: 'The number of charge points and their power for a participant or a project (charging.size(), decision 0045), from the arrivals and departures of its vehicles as the person gives them, within the power of its connection. The criterion is the person\'s: demand_served with a target, or max_power. Keeps a sizing estimate and returns it.',
    input: z.object({
      subject: z.object({ kind: z.enum(['participant', 'project']), id: uuid }),
      criterion: z.enum(['demand_served', 'max_power']),
      target: z.number().min(0).max(1).optional(),
      vehicles: z.array(z.object({
        arrival: z.string().regex(/^\d{2}:\d{2}$/), departure: z.string().regex(/^\d{2}:\d{2}$/),
        energyKwh: z.number().min(0), count: z.number().int().positive().optional(),
      })).min(1),
      bounds: z.object({
        powersKw: z.array(z.number().positive()).min(1), maxPoints: z.number().int().positive().optional(),
        connectionKw: z.number().positive().optional(), baseLoadKw: z.number().min(0).optional(),
      }),
    }),
    writes: true,
    run: ({ db, computations }, a) => core.compute(db, computations, 'charging.size', a),
  }),
  // ------------------------------------------------------------ flexibility
  tool({
    name: 'flexibility_offers',
    title: 'Flexibility offers',
    module: 'flexibility',
    description: 'The flexibility offers the person reads, newest window first: product, country, direction, window (UTC), volume (kW), price per MWh in the currency of the country of the product, the party it is offered to and status; of one status when named (draft, submitted, accepted, rejected, withdrawn, expired). The party an offer is made to, with a key holding flexibility.read, finds its offers here and reads no household. Start here, then flexibility_offer_forecast.',
    input: z.object({ status: z.enum(['draft', 'submitted', 'accepted', 'rejected', 'withdrawn', 'expired']).optional() }),
    writes: false,
    run: ({ db }, a) => core.listOffers(db, a.status),
  }),
  tool({
    name: 'flexibility_offer_capacity',
    title: 'Power an offer can give',
    module: 'flexibility',
    description: 'The power a flexibility offer can give in its direction, kW (flexibility.offer_capacity()): the sum over the devices it pools of the lesser of what the offer allows of each, what it declares and what its household allows now, with the number of devices and the volume offered, and the same device type by device type (by_type: the type, its devices and their power, flexibility.offer_capacity_by_type(), rows that sum to the pool). Null when a device says none of the three: say so, never fill it. A figure of the pool, never a household, which a key holding flexibility.read reads too; stored nowhere.',
    input: z.object({ offer_id: uuid }),
    writes: false,
    run: ({ db }, a) => core.offerCapacity(db, a.offer_id),
  }),
  tool({
    name: 'flexibility_offer_forecast',
    title: 'Flexibility an offer can still give',
    module: 'flexibility',
    description: 'Over the window of a flexibility offer, bucket by bucket (15 minutes by default, dated at its start, UTC), what its devices that take part can still give (flexibility.offer_forecast()): the devices, the power they can give, the power already asked of them in its direction, the power still available (kW), its energy and the energy cumulated (kWh). A forecast, not a limit; null where a device says neither what it can give nor what the offer allows of it. Read it before an order; stored nowhere.',
    input: z.object({ offer_id: uuid, step: z.string().optional().describe('A PostgreSQL interval under a day that divides the window, 15 minutes by default') }),
    writes: false,
    run: ({ db }, a) => core.offerForecast(db, a.offer_id, a.step),
  }),
  tool({
    name: 'flexibility_offer_cost',
    title: 'Cost of the flexibility of an offer',
    module: 'flexibility',
    description: 'Over the window of a flexibility offer, on the grid of flexibility_offer_forecast (15 minutes by default, dated at its start, UTC), what giving the flexibility costs the households (flexibility.offer_cost()): the devices that take part and the lowest and highest cost among them, per MWh, in the currency of the country of the product — below the lowest no device is worth asking, above the highest all of them are. Read at the price the indicators read for each household: zero at a price that does not change in the day, the spread to its cheapest other hour at a price that changes. Null where a device has no price: say so, never fill it. A peak shaved, a production consumed, comfort and losses are not modelled. Read by the organisation that offers; a key holding flexibility.read alone is refused not_allowed. Stored nowhere.',
    input: z.object({ offer_id: uuid, step: z.string().optional().describe('A PostgreSQL interval under a day that divides the window, 15 minutes by default') }),
    writes: false,
    run: ({ db }, a) => core.offerCost(db, a.offer_id, a.step),
  }),
  tool({
    name: 'flexibility_offer_delivery',
    title: 'What an offer delivered',
    module: 'flexibility',
    description: 'What a flexibility offer delivered (flexibility.offer_delivery()): the activations asked under it and the devices they were asked of, those settled against a baseline method (meter_before_meter_after by default), the energy asked and adjusted, the realisation rate and the remuneration at the price of the offer, in the currency of the country of its product. A figure of the pool, never a household; stored nowhere.',
    input: z.object({ offer_id: uuid, method: z.string().optional() }),
    writes: false,
    run: ({ db }, a) => core.offerDelivery(db, a.offer_id, a.method),
  }),
  tool({
    name: 'flexibility_offer_delivery_intervals',
    title: 'What an offer delivered, interval by interval',
    module: 'flexibility',
    description: 'What a flexibility offer delivered, interval by interval (flexibility.offer_delivery_intervals()): for each interval its activations were settled on (start and end, UTC), the activations settled and their devices, the power asked of them and the power delivered against a baseline method (meter_before_meter_after by default), the power reachable at the ramp, the deviation (delivered less asked, kW) and the realisation. The report a balance responsible party reconciles its position with; an activation not yet settled gives no interval. A figure of the pool, never a household; stored nowhere.',
    input: z.object({ offer_id: uuid, method: z.string().optional() }),
    writes: false,
    run: ({ db }, a) => core.offerDeliveryIntervals(db, a.offer_id, a.method),
  }),
  tool({
    name: 'flexibility_offers_monthly',
    title: 'What the offers of a participant delivered, month by month',
    module: 'flexibility',
    description: 'What the flexibility offers of a participant — a household, or a group for the households it holds — delivered, month by month (flexibility.offers_monthly()): per month, direction and currency of the country of the product, the offers asked, the activations under them and their devices, the activations settled against a baseline method (meter_before_meter_after by default), the energy asked and adjusted (kWh), the realisation against the power asked and against the ramp, and the remuneration at the price of each offer. An activation counts in the month it starts, in the time zone of the participant of its device. The period a pool is settled on; a figure of the pool, never a household; stored nowhere.',
    input: z.object({ participant_id: uuid, from: instant, to: instant, method: z.string().optional() }),
    writes: false,
    run: ({ db }, a) => core.offersMonthly(db, a.participant_id, a.from, a.to, a.method),
  }),
  tool({
    name: 'flexibility_offer_orders',
    title: 'Orders on an offer',
    module: 'flexibility',
    description: 'The orders asked on a flexibility offer and where they stand (flexibility.offer_orders()): one row per reference, role and period, with the power asked of the pool (kW), the devices it was split over, and how many of their commands are proposed, validated, launched, done, failed or dismissed. Read it after flexibility_activate_offer to say whether the person validated the order; a figure of the pool, never a household; stored nowhere.',
    input: z.object({ offer_id: uuid }),
    writes: false,
    run: ({ db }, a) => core.offerOrders(db, a.offer_id),
  }),
  tool({
    name: 'flexibility_offer_shares',
    title: 'Share of each participant in an offer',
    module: 'flexibility',
    description: 'The share of each participant in what a flexibility offer delivered (flexibility.offer_shares()), the figures whoever offers a pool rewards each household for, which sum to flexibility_offer_delivery. Read by the organisation that offers, never the party it is made to; stored nowhere.',
    input: z.object({ offer_id: uuid, method: z.string().optional() }),
    writes: false,
    run: ({ db }, a) => core.offerShares(db, a.offer_id, a.method),
  }),
  tool({
    name: 'flexibility_offers_monthly_shares',
    title: 'Share of each participant in the month of a pool',
    module: 'flexibility',
    description: 'The share of each participant in what the flexibility offers of a participant — a household, or a group for the households it holds — delivered, month by month (flexibility.offers_monthly_shares()): per month, participant whose devices were asked, direction and currency, the offers, the activations and their devices, the activations settled against a baseline method (meter_before_meter_after by default), the energy asked and adjusted (kWh), the realisation and the remuneration — the figures a supplier rewards each household for, which sum to flexibility_offers_monthly. Read by the organisation that offers, never the party its offers are made to; stored nowhere.',
    input: z.object({ participant_id: uuid, from: instant, to: instant, method: z.string().optional() }),
    writes: false,
    run: ({ db }, a) => core.offersMonthlyShares(db, a.participant_id, a.from, a.to, a.method),
  }),
  tool({
    name: 'flexibility_activate_offer',
    title: 'Order on an offer',
    module: 'flexibility',
    description: 'One order on an accepted flexibility offer (flexibility.activate_offer()): the power asked of the pool in the direction of the offer, from a start to an end, split over the devices that take part pro rata to what each can still give, never more at once than a device can give whatever the offers that ask it, all or none, and never more at once, with the orders already asked, than the volume offered (offer_volume_exceeded; flexibility_offer_orders says what is asked). Each share is an activation carried out as a command proposed by you: nothing reaches a device until the person validates it with actions_validate. Read flexibility_offer_forecast first; only on the person\'s word.',
    input: z.object({
      offer_id: uuid, start_at: instant, end_at: instant, requested_kw: z.number().positive(),
      requested_role: z.string().optional().describe('The market role of whoever asks, as the person names it'),
      external_ref: z.string().optional().describe('The reference of the order at whoever asks'),
    }),
    writes: true,
    run: ({ db }, a) => core.activateOffer(db, a),
  }),
  tool({
    name: 'flexibility_offer_activations',
    title: 'Activations of an offer',
    module: 'flexibility',
    description: 'The activations asked under a flexibility offer, one per device and order (flexibility.activations): the device, direction, start and end (UTC), power asked (kW), role and reference of whoever asked, the command that carries it out, and the settlement kept for a baseline method (meter_before_meter_after by default), null while it is not settled. Read it to find what is left to settle with flexibility_settle. It names the devices of the households: read by the organisation that offers; a key holding flexibility.read alone is refused not_allowed.',
    input: z.object({ offer_id: uuid, method: z.string().optional() }),
    writes: false,
    run: ({ db }, a) => core.offerActivations(db, a.offer_id, a.method),
  }),
  tool({
    name: 'flexibility_settle',
    title: 'Settle an activation',
    module: 'flexibility',
    description: 'Computes what an activation delivered (flexibility.settle()) and keeps it in flexibility.settlements with its provenance: read from a measured power or energy series of its device or of a meter of its participant (find it with list_series), bucket by bucket of the step (15 minutes by default), against the baseline of the method (meter_before_meter_after, NAESB: the mean power of the bucket just before the activation); gives the power delivered, the energy asked and adjusted (kWh), the deviation, the realisation and the remuneration at the price of its offer. A new computation of the same method replaces it. Missing values are refused by name (baseline_values_required, delivery_values_required): say so, never fill them. What the offer delivered then reads it (flexibility_offer_delivery).',
    input: z.object({
      activation_id: uuid, series_id: uuid, method: z.string().optional(),
      step: z.string().optional().describe('A PostgreSQL interval, 15 minutes by default'),
    }),
    writes: true,
    run: ({ db }, a) => core.settleActivation(db, a.activation_id, a.series_id, a.method, a.step),
  }),
  // ---------------------------------------------------------------- actions
  tool({
    name: 'actions_of_project',
    title: 'Actions of a project',
    module: 'actions',
    description: 'What is to be done on a project and its participants: steps, recommendations and commands, each with its phase, its status and the estimate its gain rests on.',
    input: z.object({ project_id: uuid }),
    writes: false,
    run: ({ db }, a) => core.actionsOf(db, a.project_id),
  }),
  tool({
    name: 'actions_propose',
    title: 'Propose an action',
    module: 'actions',
    description: 'What you recommend, as an action proposed by an agent (actions.propose(), source agent), resting on the estimate that gives its gain. The person validates it; you never do it for them.',
    input: z.object({
      object_kind: z.string(), object_id: uuid, phase: z.string(), name: z.string().min(1),
      estimate_kind: z.string().optional(), estimate_id: uuid.optional(), gain_per_year: z.number().optional(), horizon_years: z.number().int().optional(),
    }),
    writes: true,
    run: ({ db }, a) => core.proposeAction(db, a),
  }),
  tool({
    name: 'actions_validate',
    title: 'Validate an action',
    module: 'actions',
    description: 'Moves an action along its lifecycle (actions.move()): validated, launched, done, failed or dismissed. Only on the person\'s explicit word.',
    input: z.object({ action_id: uuid, status: z.enum(['validated', 'launched', 'done', 'failed', 'dismissed']), on: z.string().optional() }),
    writes: true,
    destructive: true,
    run: ({ db }, a) => core.moveAction(db, a.action_id, a.status, a.on),
  }),
];

/** The tools of the modules installed, in the order above. */
export function moduleToolsFor(installed: readonly string[]): Tool[] {
  return MODULE_TOOLS.filter((t) => t.module !== undefined && installed.includes(t.module));
}
