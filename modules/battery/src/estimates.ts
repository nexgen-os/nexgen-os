// The two gestures of the `battery` module, each recorded as estimates:
//
//   dispatch()  runs the batteries of a perimeter — a participant's place,
//               or a project's sharing — over a period, at the step of its
//               series, chained in the order they were described; writes
//               one estimate per battery, its charge, discharge and state
//               of charge as `simulated` series of the device.
//   size()      sweeps the capacity of one more battery for a participant or
//               a project, after the batteries it already has, and returns
//               the curve and the point a named criterion recommends; writes
//               one estimate about the participant or the project.
//
// What a dispatch reads is said in its inputs, each figure with where it
// came from: the battery from `battery.battery_of()` (the device, its
// product, else `parameter_of()`), the series by their ids, the prices from
// a price series of the perimeter or from `parameter_of()`. Nothing is a
// constant of this file.

import { missedSteps, resample, seriesParts, store, type Db } from '@nexgen-os/core';
import {
  OBJECTIVES, BATTERY_ENGINE_VERSION, dispatchChain, indicators, round,
  type Battery, type Dispatch, type Flows, type Indicators, type Objective,
} from './dispatch.js';

/**
 * The criteria of the core's vocabulary `sizing_criteria` a battery's
 * recommended point is found for; the vocabulary is the one list of the
 * words, read by `size()`.
 */
export const RECOMMENDED_FOR = ['self_consumption_rate', 'self_sufficiency', 'payback', 'net_present_value', 'max_power'] as const;
export type Criterion = (typeof RECOMMENDED_FOR)[number];

/** A Julian year, in hours: the year a figure of a period is scaled to. */
const YEAR_HOURS = 8766;

export interface Perimeter {
  kind: 'participant' | 'project';
  id: string;
}

export interface PeriodRequest {
  /** The participant whose place, or the project whose sharing, the batteries see. */
  perimeter: Perimeter;
  /** The period, as instants: `from` included, `to` excluded. */
  from: string;
  to: string;
  /** The step of the dispatch, a Postgres interval under a day; the longest step of the consumption and production series when absent. */
  step?: string;
  /**
   * The series to read, by id. Absent: for a participant, the
   * `production_energy` and `consumption_energy` series the core's
   * `participant_series()` gives, added up; for a project, its
   * `injection_energy` (the surplus left once energy is shared) and
   * `offtake_energy` (the residual), measured first, then the latest; the
   * prices, an `energy_price` series of the participant, its project or its
   * organisation, when one holds values over the period.
   */
  series?: { production?: string; consumption?: string; prices?: string };
  /**
   * The property of the price of energy taken from the grid. Absent: the
   * energy price of the segment of the participant (of the first battery
   * on a project's sharing), `energy_price_household` for a residential
   * one, `energy_price_business` for a professional one.
   */
  offtakePrice?: string;
}

/** A battery of a perimeter, with what the dispatch read of it. */
interface Described {
  deviceId: string;
  participantId: string;
  battery: Battery;
  /** What `battery.battery_of()` answered. */
  of: BatteryOf;
}

interface Read {
  flows: Flows;
  buckets: string[];
  step: string;
  /** The buying price of each interval, per kWh, when a price series was read. */
  priceSeries: string | null;
  production: string[];
  consumption: string[];
  timeZone: string | null;
}

// ---------------------------------------------------------------------------
// Reading the perimeter
// ---------------------------------------------------------------------------

async function perimeterOf(db: Db, perimeter: Perimeter): Promise<{ participantId: string | null; projectId: string; organisationId: string; timeZone: string | null }> {
  if (perimeter.kind === 'participant') {
    const r = (await db.query<{ project_id: string; organisation_id: string; time_zone: string | null }>(
      'select project_id, organisation_id, time_zone from participants where id = $1', [perimeter.id])).rows[0];
    if (!r) throw new Error(`participant_not_found: ${perimeter.id}`);
    return { participantId: perimeter.id, projectId: r.project_id, organisationId: r.organisation_id, timeZone: r.time_zone };
  }
  if (perimeter.kind === 'project') {
    const r = (await db.query<{ organisation_id: string }>('select organisation_id from projects where id = $1', [perimeter.id])).rows[0];
    if (!r) throw new Error(`project_not_found: ${perimeter.id}`);
    return { participantId: null, projectId: perimeter.id, organisationId: r.organisation_id, timeZone: null };
  }
  throw new Error(`perimeter_invalid: ${String((perimeter as Perimeter).kind)}; a battery sees a participant's place or a project's sharing`);
}

/**
 * The series a quantity of the perimeter is read from, holding values in the
 * period. For a participant, those the core's `participant_series()` gives
 * every reader (the consumption curve, the indicators): measured first, its
 * own, else its meters', else its devices', all of that level added up, and
 * a device's consumption never its participant's whole. For a project, its
 * own holding values in the period: measured first, then the latest.
 */
async function seriesOf(db: Db, perimeter: Perimeter, quantity: string, from: string, to: string): Promise<string[]> {
  const ids = perimeter.kind === 'participant'
    ? (await db.query<{ ids: string[] }>(
        `select array_agg(s order by s)::text[] ids from (values (1, 'measured'), (2, 'simulated')) k(rank, kind)
          cross join lateral participant_series($1, $2, k.kind, $3::timestamptz, $4::timestamptz) s
          group by k.rank order by k.rank limit 1`, [perimeter.id, quantity, from, to])).rows[0]?.ids ?? []
    : (await db.query<{ id: string }>(
        `select se.id from series se
          where se.quantity_code = $2 and se.object_kind = 'project' and se.object_id = $1 and se.kind in ('measured', 'simulated')
            and exists (select 1 from series_values v where v.series_id = se.id and v.at >= $3 and v.at < $4 and v.quality <> 3)
          order by se.kind = 'measured' desc, se.created_at desc
          limit 1`, [perimeter.id, quantity, from, to])).rows.map((r) => r.id);
  if (ids.length === 0) throw new Error(`series_not_found: the ${perimeter.kind} ${perimeter.id} has no ${quantity} series from ${from} to ${to}; name the series to read`);
  return ids;
}

/**
 * An `energy_price` series of the participant, its project or its
 * organisation holding values in the period, a missing one never counted:
 * nearest first, and of one object measured, then simulated, then forecast,
 * the latest of each. Never the price of another bidding zone than the
 * place's; one that names no zone is a price of the place.
 */
async function priceSeriesOf(db: Db, perimeter: Perimeter, objects: string[], from: string, to: string): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `select se.id from series se
      where se.quantity_code = 'energy_price' and se.object_id = any($1::uuid[]) and se.kind in ('measured', 'simulated', 'forecast')
        and exists (select 1 from series_values v where v.series_id = se.id and v.at >= $2 and v.at < $3 and v.quality <> 3)
        and not exists (select 1 from attributes a where a.object_kind = 'series' and a.object_id = se.id and a.attribute_type = 'bidding_zone'
                          and a.value <> (select nullif(battery.parameter_or_null($4, $5, 'bidding_zone', now())->'value', 'null'::jsonb)))
      order by array_position($1::uuid[], se.object_id), array_position(array['measured', 'simulated', 'forecast'], se.kind::text), se.created_at desc, se.id
      limit 1`,
    [objects, from, to, perimeter.kind, perimeter.id],
  );
  return r.rows[0]?.id ?? null;
}

/** The values of the series added up on every bucket of the period, each over its part of it (`seriesParts()`); refuses a bucket without a value, or that one of them misses or holds in part. */
async function onGrid(db: Db, seriesIds: string[], from: string, to: string, step: string, buckets: string[]): Promise<number[]> {
  const grid = buckets.map((b) => Date.parse(b));
  const sum = new Map<number, number>();
  const missed = new Set<number>();
  for (const { seriesId: id, from: starts, to: ends } of await seriesParts(db, seriesIds, from, to)) {
    for (const b of await resample(db, id, starts, ends, step)) if (b.value !== null) sum.set(Date.parse(b.bucket), (sum.get(Date.parse(b.bucket)) ?? 0) + Number(b.value));
    for (const at of await missedSteps(db, id, starts, ends, step, grid)) missed.add(at);
  }
  const missing = grid.filter((at) => missed.has(at) || !sum.has(at)).length;
  if (missing > 0) throw new Error(`series_incomplete: series ${seriesIds.join(', ')} ${seriesIds.length === 1 ? 'has' : 'have'} no value for ${missing} of the ${buckets.length} intervals of the period`);
  return grid.map((at) => sum.get(at)!);
}

/**
 * The price of every bucket of the period. A price holds over its own
 * interval: one kept by the hour, or by the day in the time zone of the
 * place, is that of each shorter bucket within it; one kept at the step of
 * the dispatch or a shorter one is read as any series, by its mean. Refuses a
 * bucket no price holds over whole.
 */
async function pricesOnGrid(db: Db, seriesId: string, from: string, to: string, step: string, buckets: string[], timeZone: string | null): Promise<number[]> {
  const longer = (await db.query<{ longer: boolean | null }>('select step > $2::interval longer from series where id = $1', [seriesId, step])).rows[0]?.longer;
  if (!longer) return onGrid(db, [seriesId], from, to, step, buckets);
  const held = (await db.query<{ starts: number; ends: number; value: number }>(
    `select extract(epoch from w.at)::float8 * 1000 starts, w.value,
            extract(epoch from case when series_step_shape(s.step) = 'time' then w.at + s.step
                                    else ((w.at at time zone z.tz) + s.step) at time zone z.tz end)::float8 * 1000 ends
       from series s
       cross join lateral (select coalesce(series_time_zone(s.id), $4, 'UTC') tz) z
       cross join lateral nexgen.window(s.id, $2::timestamptz - s.step - interval '1 day', $3::timestamptz, 2147483647) w
      where s.id = $1 and w.quality <> 3
      order by w.at`, [seriesId, from, to, timeZone])).rows;
  const width = buckets.length > 1 ? Date.parse(buckets[1]) - Date.parse(buckets[0]) : Date.parse(to) - Date.parse(from);
  let n = -1;
  let missing = 0;
  const prices = buckets.map((b) => {
    const at = Date.parse(b);
    while (n + 1 < held.length && Number(held[n + 1].starts) <= at) n++;
    if (n >= 0 && at + width <= Number(held[n].ends)) return Number(held[n].value);
    missing++;
    return NaN;
  });
  if (missing > 0) throw new Error(`series_incomplete: series ${seriesId} has no price for ${missing} of the ${buckets.length} intervals of the period`);
  return prices;
}

/** The series a figure read, as its inputs keep them: the id, or the ids of those added up. */
const named = (ids: string[]): string | string[] => (ids.length === 1 ? ids[0] : ids);

async function readFlows(db: Db, request: PeriodRequest, place: Awaited<ReturnType<typeof perimeterOf>>): Promise<Read> {
  const fromMs = Date.parse(request.from);
  const toMs = Date.parse(request.to);
  if (!(toMs > fromMs)) throw new Error(`period_empty: ${request.from} to ${request.to}`);
  const project = request.perimeter.kind === 'project';
  const chosen = (stated: string | undefined, quantity: string) =>
    stated === undefined ? seriesOf(db, request.perimeter, quantity, request.from, request.to) : Promise.resolve([stated]);
  const production = await chosen(request.series?.production, project ? 'injection_energy' : 'production_energy');
  const consumption = await chosen(request.series?.consumption, project ? 'offtake_energy' : 'consumption_energy');
  const step = request.step ?? (await db.query<{ step: string }>(
    'select step::text step from series where id = any($1::uuid[]) and step is not null order by series.step desc limit 1', [[...consumption, ...production]])).rows[0]?.step;
  if (!step) throw new Error(`step_required: series ${[...consumption, ...production].join(', ')} has no regular step; name the step of the dispatch`);
  const seconds = Number((await db.query<{ s: number }>('select extract(epoch from $1::interval)::float8 s', [step])).rows[0].s);
  if (!(seconds > 0 && seconds < 86400 && (toMs - fromMs) % (seconds * 1000) === 0)) {
    throw new Error(`step_invalid: ${step}; a dispatch runs on a step under a day that divides the period`);
  }
  const buckets: string[] = [];
  for (let t = fromMs; t < toMs; t += seconds * 1000) buckets.push(new Date(t).toISOString());
  const prices = request.series?.prices
    ?? (await priceSeriesOf(db, request.perimeter, [place.participantId, place.projectId, place.organisationId].filter((x): x is string => !!x), request.from, request.to));
  return {
    flows: {
      production: await onGrid(db, production, request.from, request.to, step, buckets),
      consumption: await onGrid(db, consumption, request.from, request.to, step, buckets),
      stepHours: seconds / 3600,
      // A price is kept per MWh (energy_price): per kWh here.
      prices: prices ? (await pricesOnGrid(db, prices, request.from, request.to, step, buckets, place.timeZone)).map((p) => p / 1000) : null,
    },
    buckets,
    step,
    priceSeries: prices,
    production,
    consumption,
    timeZone: place.timeZone,
  };
}

/** The local day of each bucket, in a time zone. */
function localDays(buckets: string[], timeZone: string): string[] {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return buckets.map((b) => f.format(new Date(b)));
}

/** What `battery.battery_of()` answers: each figure with where it came from. */
interface BatteryOf {
  usable_capacity_kwh: { value: number | string };
  charge_power_kw: { value: number | string };
  discharge_power_kw: { value: number | string };
  round_trip_efficiency: { value: number | string };
  min_charge_level: number | string;
  max_charge_level: number | string;
  objective: string;
  peak_threshold_kw: number | string | null;
}

/** A battery as `battery.battery_of()` gives it. */
function batteryFrom(of: BatteryOf): Battery {
  return {
    capacityKwh: Number(of.usable_capacity_kwh.value),
    chargePowerKw: Number(of.charge_power_kw.value),
    dischargePowerKw: Number(of.discharge_power_kw.value),
    efficiency: Number(of.round_trip_efficiency.value),
    minLevel: Number(of.min_charge_level) / 100,
    maxLevel: Number(of.max_charge_level) / 100,
    objective: of.objective as Objective,
    peakThresholdKw: of.peak_threshold_kw === null ? null : Number(of.peak_threshold_kw),
  };
}

/** The batteries of a perimeter that are not out of service, in the order they were described. */
async function batteriesOf(db: Db, perimeter: Perimeter, at: string): Promise<Described[]> {
  const r = await db.query<{ id: string; participant_id: string; of: BatteryOf }>(
    `select d.id, d.participant_id, battery.battery_of(d.id, $3::timestamptz) "of"
       from devices d
       join battery.devices s on s.id = d.id
       join participants p on p.id = d.participant_id
      where d.status not in ('out_of_service', 'removed')
        and case $2 when 'participant' then d.participant_id = $1 and s.perimeter = 'site'
                    else p.project_id = $1 and s.perimeter = 'project' end
      order by s.created_at, d.id`,
    [perimeter.id, perimeter.kind, at],
  );
  return r.rows.map((row) => ({ deviceId: row.id, participantId: row.participant_id, battery: batteryFrom(row.of), of: row.of }));
}

// ---------------------------------------------------------------------------
// Prices and savings
// ---------------------------------------------------------------------------

interface Prices {
  /** Of each interval, per kWh, in the currency of the perimeter. */
  offtake: number[] | null;
  /** The grid fees and taxes within `offtake`, 0 where none is avoided or known. */
  fees: number[];
  injection: number[] | null;
  /** Each price read at the start of the period, with where it came from; those that change within it, from when; and the parameters that were missing. */
  read: Record<string, unknown>;
  changes: ({ at: string; property: string } & Record<string, unknown>)[];
  missing: string[];
  currency: string | null;
}

async function parameter(db: Db, kind: string, id: string, property: string, at: string): Promise<{ value: number; from: unknown } | null> {
  const r = (await db.query<{ p: Record<string, unknown> | null }>('select battery.parameter_or_null($1, $2, $3, $4::timestamptz) p', [kind, id, property, at])).rows[0].p;
  return r ? { value: Number(r.value), from: r } : null;
}

/**
 * The prices a saving is valued at, per kWh: energy taken from the grid at
 * the energy price of the participant's segment (`energy_price_household`
 * for a residential one, `energy_price_business` for a professional one),
 * plus `grid_fees_and_taxes` on a participant's place — on a project's
 * sharing, the energy goes through the grid and its fees are not avoided —
 * and energy injected at `injection_price_reference`, each as
 * `parameter_of()` resolves it at the start of the period and from each
 * moment it changes within it (`parameter_changes()`).
 */
async function pricesOf(db: Db, perimeter: Perimeter, participantId: string | null, request: PeriodRequest, buckets: string[]): Promise<Prices> {
  const segment = (await db.query<{ residential: boolean | null; professional: boolean | null }>(
    `select is_a('segments', segment, 'residential') residential, is_a('segments', segment, 'professional') professional
       from participants where id = $1`, [participantId])).rows[0];
  const missing: string[] = [];
  const read: Record<string, unknown> = {};
  const changes: Prices['changes'] = [];
  const energyProperty = request.offtakePrice ?? (segment?.residential ? 'energy_price_household' : segment?.professional ? 'energy_price_business' : null);
  if (!energyProperty) missing.push('segment_required: the segment of the participant decides which energy price applies; or name the property of the offtake price');
  const take = async (property: string): Promise<number[] | null> => {
    const moments = (await db.query<{ at: Date | string }>('select parameter_changes($1, $2, array[$3::text], $4::timestamptz, $5::timestamptz) at',
      [perimeter.kind, perimeter.id, property, request.from, request.to])).rows.map((m) => new Date(m.at).toISOString());
    const values: { since: number; value: number }[] = [];
    for (const at of [request.from, ...moments]) {
      const p = await parameter(db, perimeter.kind, perimeter.id, property, at);
      if (!p) {
        missing.push(`parameter_missing: ${property}${at === request.from ? '' : ` from ${at}`}`);
        return null;
      }
      if (values.length === 0) read[property] = p.from;
      else if (p.value !== values.at(-1)!.value) changes.push({ at, property, ...(p.from as Record<string, unknown>) });
      values.push({ since: Date.parse(at), value: p.value });
    }
    let n = 0;
    return buckets.map((b) => {
      while (n + 1 < values.length && values[n + 1].since <= Date.parse(b)) n++;
      return values[n].value / 1000;
    });
  };
  const energy = energyProperty ? await take(energyProperty) : null;
  const none = buckets.map(() => 0);
  const fees = perimeter.kind === 'participant' ? await take('grid_fees_and_taxes') : none;
  const injection = await take('injection_price_reference');
  const currency = (await db.query<{ c: string | null }>('select currency_of($1, $2) c', [perimeter.kind, perimeter.id])).rows[0].c;
  return { offtake: energy === null || fees === null ? null : energy.map((e, i) => e + fees[i]), fees: fees ?? none, injection, read, changes, missing, currency };
}

/** The years until the gains of each year cover the capex, within the years given; null past them. */
function paybackOf(capex: number, yearly: number[]): number | null {
  let cumulated = 0;
  for (let y = 0; y < yearly.length; y++) {
    if (yearly[y] > 0 && cumulated + yearly[y] >= capex) return round(y + (capex - cumulated) / yearly[y], 3);
    cumulated += yearly[y];
  }
  return null;
}

/**
 * What a dispatch saves over its period: the offtake it avoided at the
 * price of each interval (the price series, else the offtake price), less
 * the injection it avoided at the injection price of the interval. Null when
 * a price is missing.
 */
function savingsOf(flows: Flows, d: Dispatch, prices: Prices): number | null {
  if (prices.injection === null) return null;
  let saved = 0;
  for (let i = 0; i < d.offtake.length; i++) {
    const without = Math.max(flows.consumption[i] - flows.production[i], 0);
    const injected = Math.max(flows.production[i] - flows.consumption[i], 0);
    const price = flows.prices ? (flows.prices[i] as number) + prices.fees[i] : prices.offtake?.[i];
    if (price === undefined) return null;
    saved += (without - d.offtake[i]) * price - (injected - d.injection[i]) * prices.injection[i];
  }
  return saved;
}

// ---------------------------------------------------------------------------
// dispatch()
// ---------------------------------------------------------------------------

export interface DispatchedBattery {
  estimateId: string;
  deviceId: string;
  indicators: Indicators;
  savings: number | null;
  series: { charge: string; discharge: string; level: string };
}

/**
 * Runs the batteries of a perimeter over a period, chained, and records one
 * estimate per battery with its series. Refuses by name: the perimeter not
 * found, `no_battery`, the series not found or incomplete, a step that
 * does not divide the period, what `battery.battery_of()` and the rule
 * refuse; `time_zone_required` for arbitrage on a participant without one.
 */
export async function dispatch(db: Db, request: PeriodRequest): Promise<DispatchedBattery[]> {
  const place = await perimeterOf(db, request.perimeter);
  const described = await batteriesOf(db, request.perimeter, request.from);
  if (described.length === 0) throw new Error(`no_battery: the ${request.perimeter.kind} ${request.perimeter.id} has no battery in service on its ${request.perimeter.kind === 'participant' ? 'site' : 'sharing'}`);
  const read = await readFlows(db, request, place);
  const needsDays = described.some((b) => b.battery.objective === 'arbitrage');
  if (needsDays) {
    const tz = read.timeZone ?? (await db.query<{ time_zone: string | null }>('select time_zone from participants where id = $1', [described[0].participantId])).rows[0]?.time_zone;
    if (!tz) throw new Error('time_zone_required: arbitrage is decided by local day, and the participant has no time zone');
    read.flows.days = localDays(read.buckets, tz);
  }
  const results = dispatchChain(read.flows, described.map((b) => b.battery));
  const prices = await pricesOf(db, request.perimeter, place.participantId ?? described[0].participantId, request, read.buckets);

  const out: DispatchedBattery[] = [];
  let seen: Flows = read.flows;
  for (const [n, b] of described.entries()) {
    const d = results[n];
    const k = indicators(seen, b.battery, d);
    const saved = savingsOf(seen, d, prices);
    const savings = saved === null ? null : round(saved, 2);
    const inputs = {
      period: { from: request.from, to: request.to, step: read.step, intervals: read.buckets.length },
      perimeter: request.perimeter,
      series: { production: named(read.production), consumption: named(read.consumption), prices: read.priceSeries },
      battery: b.of,
      chain: { position: n + 1, of: described.length, after: described.slice(0, n).map((x) => x.deviceId) },
      prices: { read: prices.read, changes: prices.changes, missing: prices.missing, currency: prices.currency },
      conventions: {
        time: 'interval start, UTC', energy: 'kWh per interval', efficiency: 'round trip, its square root on charge and on discharge',
        start_level: 'the level the period ends with, within 1e-4 kWh, twenty passes at most',
      },
    };
    const row = (await db.query<{ id: string }>(
      `insert into battery.estimates (device_id, provenance, inputs, results)
       values ($1, $2, $3::jsonb, '{}') returning id`,
      [b.deviceId, BATTERY_ENGINE_VERSION, JSON.stringify(inputs)])).rows[0];
    const source = `battery.estimates:${row.id}`;
    const write = (quantity: string, values: number[], valueKind: 'interval' | 'instant') =>
      store(db, {
        object_kind: 'device', object_id: b.deviceId, device_id: b.deviceId, quantity_code: quantity, kind: 'simulated', value_kind: valueKind,
        step: read.step, name: `${quantity} ${request.from} to ${request.to}`, source,
      }, values.map((value, i) => ({ at: read.buckets[i], value: round(value) })));
    const series = {
      charge: (await write('battery_charge_energy', d.charge, 'interval')).seriesId,
      discharge: (await write('battery_discharge_energy', d.discharge, 'interval')).seriesId,
      // The state of charge at the start of each interval, in percent of the usable capacity.
      level: (await write('charge_level', d.level.map((l) => (l / b.battery.capacityKwh) * 100), 'instant')).seriesId,
    };
    const results_ = {
      ...k, savings, currency: prices.currency, start_level_kwh: round(d.startLevelKwh), iterations: d.iterations, converged: d.converged, series,
    };
    await db.query('update battery.estimates set results = $2::jsonb where id = $1', [row.id, JSON.stringify(results_)]);
    out.push({ estimateId: row.id, deviceId: b.deviceId, indicators: k, savings, series });
    seen = { ...read.flows, production: d.injection, consumption: d.offtake };
  }
  return out;
}

// ---------------------------------------------------------------------------
// size()
// ---------------------------------------------------------------------------

export interface SizeRequest extends PeriodRequest {
  criterion: Criterion;
  /** The capacities swept, kWh: from `minKwh` to `maxKwh` by `stepKwh`, or `points` points. */
  bounds?: { minKwh?: number; maxKwh?: number; stepKwh?: number; points?: number };
  /** What the battery sized is run for: self-consumption, or peak shaving under a threshold for `max_power`. */
  objective?: Objective;
  peakThresholdKw?: number;
}

export interface SizePoint {
  capacity_kwh: number;
  discharge_kwh: number;
  /** Of the perimeter with this battery and those it already has, over all it produces and all it consumes. */
  self_consumption_rate: number | null;
  self_sufficiency: number | null;
  peak_kw: number;
  savings_per_year: number | null;
  /** The operating cost of a year at `battery_opex`; null when nobody says it, and none is counted. */
  opex_per_year: number | null;
  capex: number | null;
  payback_years: number | null;
  net_present_value: number | null;
}

export interface SizeResult {
  estimateId: string;
  curve: SizePoint[];
  recommended: SizePoint | null;
  reason: string | null;
  /** What the caller should know before relying on the recommendation, each starting with a name. */
  warnings: string[];
}

/** How many capacities a sweep has when the request says neither its step nor its points, as the reference rule swept. */
const SWEEP_POINTS = 40;
/** Two values of a rate within this are the same point of the curve; two peaks within this, in kW. */
const SAME_RATE = 1e-3;
const SAME_POWER_KW = 1e-3;

/**
 * Sizes one more battery for a participant or a project, after the
 * batteries it already has: sweeps its capacity, its power from
 * `battery_c_rate` and its efficiency from `round_trip_efficiency` as
 * `parameter_of()` resolves them for the perimeter, and recommends:
 *
 *   self_consumption_rate, self_sufficiency  the smallest capacity within
 *       0.1 point of the best rate of the sweep (past it, a bigger battery
 *       adds less than 0.1 point);
 *   payback            the shortest simple payback, capex over yearly savings;
 *   net_present_value  the greatest net present value over `battery_lifetime`
 *       years at `discount_rate`, none when no capacity pays back;
 *
 * When `battery_end_of_life_capacity` and `battery_lifetime` are said, the
 * capacity fades linearly from full to that share over the lifetime, each
 * year dispatched again at what is left: the payback is then the years its
 * savings take to cover the capex within the lifetime, and the net present
 * value discounts each year's own savings.
 *   max_power          the smallest capacity giving the lowest peak of
 *       offtake, the battery run for peak shaving under `peakThresholdKw`.
 *
 * The capex is the capacity at `battery_cost`. Without bounds the sweep
 * goes up to the mean over the days of the period of the smaller of the
 * day's surplus and residual — what one cycle a day can move — in 40 steps;
 * for peak shaving, up to what holds the most any 24 hours take above the
 * threshold and gives, at `battery_c_rate`, the highest power above it.
 */
export async function size(db: Db, request: SizeRequest): Promise<SizeResult> {
  const known = (await db.query<{ code: string }>('select code from sizing_criteria where code = $1', [request.criterion])).rows[0];
  if (!known) throw new Error(`sizing_criterion_unknown: ${String(request.criterion)} is not a sizing_criteria code`);
  if (!RECOMMENDED_FOR.includes(request.criterion)) {
    throw new Error(`criterion_unsupported: a battery is sized for ${RECOMMENDED_FOR.join(', ')}, not ${String(request.criterion)}`);
  }
  const objective: Objective = request.objective ?? (request.criterion === 'max_power' ? 'peak_shaving' : 'self_consumption');
  if (!OBJECTIVES.includes(objective) || objective === 'arbitrage') throw new Error(`objective_unsupported: a sizing runs self_consumption or peak_shaving, not ${objective}`);
  const place = await perimeterOf(db, request.perimeter);
  const read = await readFlows(db, request, place);
  const existing = await batteriesOf(db, request.perimeter, request.from);
  if (existing.some((b) => b.battery.objective === 'arbitrage')) {
    const tz = read.timeZone ?? (await db.query<{ time_zone: string | null }>('select time_zone from participants where id = $1', [existing[0].participantId])).rows[0]?.time_zone;
    if (!tz) throw new Error('time_zone_required: arbitrage is decided by local day, and the participant has no time zone');
    read.flows.days = localDays(read.buckets, tz);
  }
  // What the batteries already there leave.
  const chain = dispatchChain(read.flows, existing.map((b) => b.battery));
  const left: Flows = chain.length ? { ...read.flows, production: chain.at(-1)!.injection, consumption: chain.at(-1)!.offtake } : read.flows;
  // The rates of a point are those of the perimeter with every battery it has: what the ones already
  // there keep of its production counts, over the whole of what it produces and consumes.
  const total = (values: number[]) => values.reduce((s, v) => s + v, 0);
  const produced = total(read.flows.production);
  const consumed = total(read.flows.consumption);
  const kept = total(chain.map((d, n) => {
    const seen = n === 0 ? read.flows : { ...read.flows, production: chain[n - 1].injection, consumption: chain[n - 1].offtake };
    return indicators(seen, existing[n].battery, d).self_consumed_with_kwh;
  }));
  const rate = (k: Indicators, of: number) => (of > 0 ? round(Math.min((kept + k.self_consumed_with_kwh) / of, 1), 9) : null);

  const { kind, id } = request.perimeter;
  const need = async (property: string) => {
    const r = (await db.query<{ p: Record<string, unknown> }>('select parameter_of($1, $2, $3, $4::timestamptz) p', [kind, id, property, request.from])).rows[0].p;
    return { value: Number(r.value), from: r };
  };
  const cRate = await need('battery_c_rate');
  const efficiency = await need('round_trip_efficiency');
  const economic = request.criterion === 'payback' || request.criterion === 'net_present_value';
  const optional = async (property: string) => (economic ? need(property) : await parameter(db, kind, id, property, request.from));
  const cost = await optional('battery_cost');
  const opex = await parameter(db, kind, id, 'battery_opex', request.from);
  // The share of its capacity a battery keeps at the end of its lifetime:
  // with the lifetime, the capacity fades linearly year after year.
  const endOfLife = await parameter(db, kind, id, 'battery_end_of_life_capacity', request.from);
  const lifetime = request.criterion === 'net_present_value' ? await need('battery_lifetime') : await parameter(db, kind, id, 'battery_lifetime', request.from);
  const discount = request.criterion === 'net_present_value' ? await need('discount_rate') : await parameter(db, kind, id, 'discount_rate', request.from);
  const prices = await pricesOf(db, request.perimeter, place.participantId ?? existing[0]?.participantId ?? null, request, read.buckets);
  if (economic && ((prices.offtake === null && !read.flows.prices) || prices.injection === null)) {
    throw new Error(`prices_required: ${prices.missing.join('; ')}`);
  }

  if (objective === 'peak_shaving' && !(request.peakThresholdKw != null && request.peakThresholdKw >= 0)) {
    throw new Error('peak_threshold_required: a battery sized for peak shaving needs the power the offtake is kept under');
  }

  // The bounds of the sweep: by blocks of 24 hours from the start, what one
  // cycle a day can move — the smaller of the day's surplus and residual,
  // on average — or, for peak shaving, what holds the most any 24 hours take
  // above the threshold once the efficiency is lost, and gives the highest
  // power above it: the power of a battery comes with its capacity.
  const perDay = Math.round(24 / left.stepHours);
  const above = (request.peakThresholdKw ?? 0) * left.stepHours;
  let movable = 0;
  let days = 0;
  for (let start = 0; start < left.production.length; start += perDay) {
    let surplus = 0;
    let residual = 0;
    for (let i = start; i < Math.min(start + perDay, left.production.length); i++) {
      const net = left.consumption[i] - left.production[i];
      surplus += Math.max(-net, 0);
      residual += Math.max(net, 0);
    }
    movable += Math.min(surplus, residual);
    days++;
  }
  const over = left.consumption.map((c, i) => Math.max(c - left.production[i] - above, 0));
  let within = 0;
  let most = 0;
  let highest = 0;
  over.forEach((v, i) => {
    within += v - (i >= perDay ? over[i - perDay] : 0);
    most = Math.max(most, within);
    highest = Math.max(highest, v);
  });
  const shaving = Math.max(most / Math.sqrt(efficiency.value), highest / left.stepHours / cRate.value);
  const maxKwh = request.bounds?.maxKwh ?? (objective === 'peak_shaving' ? shaving : movable / days);
  const points = request.bounds?.points ?? SWEEP_POINTS;
  const stepKwh = request.bounds?.stepKwh ?? maxKwh / points;
  const minKwh = request.bounds?.minKwh ?? stepKwh;
  if (!(maxKwh > 0 && stepKwh > 0 && minKwh > 0 && minKwh <= maxKwh)) {
    throw new Error(`bounds_invalid: from ${minKwh} to ${maxKwh} kWh by ${stepKwh}; nothing to store over the period when the upper bound is 0`);
  }

  const years = (read.buckets.length * read.flows.stepHours) / YEAR_HOURS;
  // The savings of the period are scaled to a year: on a period under a year,
  // the season it covers weighs on every figure of the curve.
  const periodDays = round((read.buckets.length * read.flows.stepHours) / 24, 3);
  const warnings = periodDays < 365
    ? [`period_under_a_year: ${periodDays} day${periodDays === 1 ? '' : 's'}, scaled to a year of 365.25; the season of the period weighs on the savings, the payback, the net present value and the rates`]
    : [];
  const annuity = lifetime ? Array.from({ length: lifetime.value }, (_, y) => (1 + (discount?.value ?? 0)) ** -(y + 1)).reduce((s, v) => s + v, 0) : null;
  // The share of the capacity left in each year of the lifetime, counted at
  // the start of the year: full the first, end_of_life after the last.
  const fade = endOfLife && lifetime && endOfLife.value < 1
    ? Array.from({ length: lifetime.value }, (_, y) => 1 - ((1 - endOfLife.value) * y) / lifetime.value)
    : null;
  const curve: SizePoint[] = [];
  for (let capacity = minKwh; capacity <= maxKwh + 1e-9; capacity += stepKwh) {
    const battery: Battery = {
      capacityKwh: capacity, chargePowerKw: capacity * cRate.value, dischargePowerKw: capacity * cRate.value, efficiency: efficiency.value,
      minLevel: 0, maxLevel: 1, objective, peakThresholdKw: request.peakThresholdKw ?? null,
    };
    const [d] = dispatchChain(left, [battery]);
    const k = indicators(left, battery, d);
    const saved = savingsOf(left, d, prices);
    const perYear = saved === null ? null : round(saved / years, 2);
    const capex = cost ? round((capacity * cost.value) / 1000, 2) : null;
    const opexPerYear = opex ? round((capacity * opex.value) / 1000, 2) : null;
    // What a year brings once the battery is kept running.
    const net = perYear === null ? null : round(perYear - (opexPerYear ?? 0), 2);
    // With a capacity that fades, each year of the lifetime is dispatched
    // again at what is left of it: what a year saves is not proportional
    // to the capacity.
    const yearly = net !== null && fade
      ? fade.map((f, y) => {
          if (y === 0) return net;
          const aged: Battery = { ...battery, capacityKwh: capacity * f };
          const s = savingsOf(left, dispatchChain(left, [aged])[0], prices);
          return s === null ? 0 : s / years - (opexPerYear ?? 0);
        })
      : null;
    curve.push({
      capacity_kwh: round(capacity, 3),
      discharge_kwh: k.discharge_kwh,
      self_consumption_rate: rate(k, produced),
      self_sufficiency: rate(k, consumed),
      peak_kw: k.peak_with_kw,
      savings_per_year: perYear,
      opex_per_year: opexPerYear,
      capex,
      payback_years: capex === null || net === null ? null : yearly ? paybackOf(capex, yearly) : net > 0 ? round(capex / net, 3) : null,
      net_present_value: capex === null || net === null || annuity === null ? null
        : yearly ? round(yearly.reduce((sum, g, y) => sum + g * (1 + (discount?.value ?? 0)) ** -(y + 1), -capex), 2)
        : round(net * annuity - capex, 2),
    });
  }

  let recommended: SizePoint | null = null;
  let reason: string | null = null;
  if (request.criterion === 'self_consumption_rate' || request.criterion === 'self_sufficiency') {
    const key = request.criterion;
    const best = Math.max(...curve.map((p) => p[key] ?? 0));
    recommended = curve.find((p) => (p[key] ?? 0) >= best - SAME_RATE) ?? null;
  } else if (request.criterion === 'payback') {
    const paying = curve.filter((p) => p.payback_years !== null);
    recommended = paying.reduce<SizePoint | null>((b, p) => (!b || (p.payback_years as number) < (b.payback_years as number) ? p : b), null);
    if (!recommended) reason = 'no_capacity_pays_back: no capacity of the sweep saves anything';
  } else if (request.criterion === 'net_present_value') {
    const best = curve.reduce<SizePoint | null>((b, p) => (!b || (p.net_present_value as number) > (b.net_present_value as number) ? p : b), null);
    if (best && (best.net_present_value as number) > 0) recommended = best;
    else reason = 'no_capacity_pays_back: no capacity of the sweep has a positive net present value';
  } else {
    const lowest = Math.min(...curve.map((p) => p.peak_kw));
    recommended = curve.find((p) => p.peak_kw <= lowest + SAME_POWER_KW) ?? null;
  }

  const inputs = {
    period: { from: request.from, to: request.to, step: read.step, intervals: read.buckets.length },
    perimeter: request.perimeter,
    series: { production: named(read.production), consumption: named(read.consumption), prices: read.priceSeries },
    after: existing.map((b) => b.deviceId),
    objective,
    peak_threshold_kw: request.peakThresholdKw ?? null,
    bounds: { min_kwh: round(minKwh, 3), max_kwh: round(maxKwh, 3), step_kwh: round(stepKwh, 3) },
    parameters: {
      battery_c_rate: cRate.from, round_trip_efficiency: efficiency.from,
      battery_cost: cost?.from ?? null, battery_opex: opex?.from ?? null, battery_lifetime: lifetime?.from ?? null, discount_rate: discount?.from ?? null,
      battery_end_of_life_capacity: endOfLife?.from ?? null,
    },
    prices: { read: prices.read, changes: prices.changes, missing: prices.missing, currency: prices.currency },
  };
  const results = { criterion: request.criterion, recommended, reason, warnings, curve, currency: prices.currency };
  const row = (await db.query<{ id: string }>(
    `insert into battery.estimates (participant_id, project_id, criterion, provenance, inputs, results)
     values ($1, $2, $3, $4, $5::jsonb, $6::jsonb) returning id`,
    [kind === 'participant' ? id : null, kind === 'project' ? id : null, request.criterion, BATTERY_ENGINE_VERSION, JSON.stringify(inputs), JSON.stringify(results)])).rows[0];
  return { estimateId: row.id, curve, recommended, reason, warnings };
}
