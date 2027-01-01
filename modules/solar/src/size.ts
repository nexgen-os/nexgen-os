// To size is one gesture: `size(subject, criterion, bounds)` (decision 0045).
//
// `size()` answers the PV power that best meets a named criterion for a
// participant, within the limit of its roof — the roof faces of the
// `building` module times the power a square metre carries
// (`pv_power_per_area`, read by parameter_of()), or a maximum the caller
// states. It sweeps the powers from nothing to that limit and, for each,
// splits the production of the period step by step: what is consumed on the
// spot is min(production, consumption), the rest is injected. The
// consumption is the participant's curve, measured first
// (`consumption.curve()`); the production of one kWp is a production series
// the caller names with the power it was computed for (a yield of this
// module, a reference system), so that every figure says what it read.
//
// The rule is the one of the platform this core was taken from
// (`utils/solarSizing.ts`): a target self-consumption rate is met by the
// power closest to it, an economic criterion by the best value over a sweep
// bounded by the roof, and the step is refined around the best point.
// The criteria are the core's vocabulary `sizing_criteria`; money is the
// caller's, in the currency of the place: the price of the energy taken
// from the grid, the price of the energy injected, the cost of a kWp, the
// horizon and the discount rate — and the yearly loss of output from
// ageing, in percent a year as a PV system keeps it
// (`solar.devices.degradation_pct_per_year`, 0 to 5): year t produces the
// first year's curve times (1 - d/100)^(t-1), and what it saves is split
// again step by step, so that the payback and the net present value count
// the years the modules lose. A sizing that is not told the rate counts no
// ageing and says so in its warnings.
//
// Only the steps where every series of both curves has its whole value are
// read: one measured in part would pass for a smaller one. A gain is scaled
// to a year by the time those steps cover, never by the whole period: a
// curve that misses a quarter of the year does not earn a quarter less. The
// sizing says how many steps it did without (`steps_missing`). A curve kept by
// a longer step than the one asked says nothing of what is within: a day of
// consumption would stand whole at midnight, against no sun. It is refused.
//
// The answer is a row of `solar.estimates` about the participant, kind
// `sizing`: its inputs (the criterion, the bounds and where the limit came
// from, the series read, the economics), its provenance, and its results —
// the curve of the sweep and the recommended point. Nothing else is written.
//
// Not building is worth zero (decision 0045): when no power has a positive net
// present value, or none pays its cost back, no power is recommended and the
// sizing says why; the curve stays.

import type { Db } from '@nexgen-os/core';
import { missedSteps, resample } from '@nexgen-os/core';
import { writeEstimate } from './estimates.js';

export const SIZING_ENGINE_VERSION = 'solar-size-0.6.0';
const SWEEP_POINTS = 100;
const YEAR_MS = 365.25 * 86_400_000;
/** The longest payback a sweep looks for, in years: beyond it, a power does not pay back. */
const PAYBACK_MAX_YEARS = 100;

export interface SizingEconomics {
  /** The price of a kWh taken from the grid, saved by each kWh consumed on the spot. */
  offtakePricePerKwh: number;
  /** The price a kWh injected earns. */
  injectionPricePerKwh: number;
  /** What one kWp costs installed. */
  costPerKwp: number;
  /** The years the investment is counted over. */
  horizonYears: number;
  /** The yearly discount rate, 0.04 for 4 %. */
  discountRate: number;
  /** The currency of these figures, ISO 4217. */
  currency: string;
  /**
   * The yearly loss of output from ageing, in percent a year (0 to 5), the
   * unit of `solar.devices.degradation_pct_per_year`: 0.5 for 0.5 %/year.
   * Not given: no ageing is counted, and the sizing says so.
   */
  degradationPctPerYear?: number;
}

export interface SizingRequest {
  participantId: string;
  /** A code of `sizing_criteria`. */
  criterion: string;
  /** For a criterion that aims at a target (`self_consumption_rate`, `self_sufficiency`): 0 to 1. */
  target?: number;
  /** The period the curves are read over, `[from, to)`; a whole year is the usual one. */
  from: string;
  to: string;
  /** A Postgres interval: `1 hour`, `15 minutes`. */
  step: string;
  /** The production of `kwp` kWp over the period: a production series and the power it was computed for. */
  shape: { seriesId: string; kwp: number };
  /** The limit of the power: a stated maximum, else the roof faces of the participant (`building`). */
  bounds?: { maxKwp?: number; source?: string };
  economics?: SizingEconomics;
}

export interface SizingPoint {
  kwp: number;
  productionKwh: number;
  selfConsumedKwh: number;
  injectedKwh: number;
  selfConsumptionRate: number;
  selfSufficiency: number;
  netPresentValue?: number;
  paybackYears?: number | null;
}

export interface SizingResult {
  estimateId: string;
  /** Null when an economic criterion finds no power worth building; `reason` says why. */
  recommended: SizingPoint | null;
  reason: string | null;
  curve: SizingPoint[];
  limit: { maxKwp: number; by: string };
  /** What the figures do not count, each starting with its name. */
  warnings: string[];
}

interface Criterion {
  code: string;
  aim: 'maximise' | 'minimise' | 'target';
}

export async function size(db: Db, request: SizingRequest): Promise<SizingResult> {
  const participant = (await db.query<{ id: string }>('select id from participants where id = $1', [request.participantId])).rows[0];
  if (!participant) throw new Error(`participant_not_found: ${request.participantId}`);
  const criterion = (await db.query<Criterion>('select code, aim from sizing_criteria where code = $1', [request.criterion])).rows[0];
  if (!criterion) throw new Error(`sizing_criterion_unknown: ${request.criterion} is not a sizing_criteria code`);
  if (criterion.aim === 'target' && !(request.target !== undefined && request.target > 0 && request.target <= 1)) {
    throw new Error(`target_required: ${criterion.code} aims at a target between 0 and 1`);
  }
  if ((criterion.code === 'payback' || criterion.code === 'net_present_value') && !request.economics) {
    throw new Error(`economics_required: ${criterion.code} reads the prices, the cost of a kWp, the horizon and the discount rate`);
  }
  const degradation = request.economics?.degradationPctPerYear;
  if (degradation !== undefined && !(degradation >= 0 && degradation <= 5)) {
    throw new Error(`degradation_out_of_range: ${degradation} %/year; the yearly loss of output from ageing is between 0 and 5 percent a year`);
  }
  if (!(request.shape.kwp > 0)) throw new Error('shape_invalid: the production series is given with the power it was computed for');

  const limit = await limitOf(db, request);

  // The curves on one grid of steps: consumption measured first, production of one kWp.
  const hasConsumption = (
    await db.query<{ ok: boolean }>(`select to_regprocedure('consumption.curve(uuid, timestamptz, timestamptz, interval)') is not null ok`)
  ).rows[0].ok;
  if (!hasConsumption) throw new Error('consumption_curve_missing: the consumption module reads the curve a sizing is made against');
  const consumptionRows = (
    await db.query<{ bucket: string | Date; value: number | null; series: Record<string, string> }>(
      'select bucket, value, series from consumption.curve($1, $2::timestamptz, $3::timestamptz, $4::interval)',
      [request.participantId, request.from, request.to, request.step],
    )
  ).rows;
  if (consumptionRows.length === 0) throw new Error(`consumption_curve_missing: participant ${request.participantId} has no consumption from ${request.from} to ${request.to}`);
  const consumption = new Map(consumptionRows.filter((r) => r.value !== null).map((r) => [Date.parse(new Date(r.bucket).toISOString()), Number(r.value)]));
  const shape = new Map(
    (await resample(db, request.shape.seriesId, request.from, request.to, request.step))
      .filter((b) => b.value !== null && b.samples > 0)
      .map((b) => [Date.parse(b.bucket), Number(b.value) / request.shape.kwp]),
  );
  const consumptionSeries = new Set(consumptionRows.flatMap((r) => Object.keys(r.series)));
  const longer = (
    await db.query<{ id: string; kept: string }>(
      'select id, step::text kept from series where id = any ($1::uuid[]) and step > $2::interval order by step desc, id limit 1',
      [[...consumptionSeries, request.shape.seriesId], request.step],
    )
  ).rows[0];
  if (longer) {
    throw new Error(`series_step_too_long: the ${longer.id === request.shape.seriesId ? 'production' : 'consumption'} series ${longer.id} is kept by ${longer.kept}, which says nothing of what is within; size by a step of ${longer.kept} or more`);
  }
  // A step one of the series misses, or holds in part, is left out: the curve adds up what is there.
  for (const id of consumptionSeries) {
    for (const at of await missedSteps(db, id, request.from, request.to, request.step, [...consumption.keys()])) consumption.delete(at);
  }
  for (const at of await missedSteps(db, request.shape.seriesId, request.from, request.to, request.step, [...shape.keys()])) shape.delete(at);
  const steps = [...consumption.keys()].filter((at) => shape.has(at));
  if (steps.length === 0) throw new Error('series_incomplete: the production and the consumption share no step of the period');
  // The steps of the period, and the years the ones that are read cover.
  const asked = Math.max(steps.length, (
    await db.query<{ n: number }>(
      `select count(*)::int n from series_bucket_starts($1::timestamptz, $2::timestamptz, $3::interval, time_zone_of('participant', $4))`,
      [request.from, request.to, request.step, request.participantId],
    )
  ).rows[0].n);
  const missing = asked - steps.length;
  const years = ((Date.parse(request.to) - Date.parse(request.from)) / YEAR_MS) * (steps.length / asked);
  const consumed = steps.reduce((s, at) => s + consumption.get(at)!, 0);

  const point = (kwp: number): SizingPoint => {
    let production = 0;
    let self = 0;
    for (const at of steps) {
      const p = kwp * shape.get(at)!;
      production += p;
      self += Math.min(p, consumption.get(at)!);
    }
    const pt: SizingPoint = {
      kwp: round(kwp, 3),
      productionKwh: round(production, 3),
      selfConsumedKwh: round(self, 3),
      injectedKwh: round(production - self, 3),
      selfConsumptionRate: production > 0 ? round(self / production, 4) : 1,
      selfSufficiency: consumed > 0 ? round(self / consumed, 4) : 0,
    };
    const e = request.economics;
    if (e) {
      // Year t produces the first year's curve times (1 - d)^(t-1); what it
      // saves is split again, the share consumed on the spot growing as the
      // output falls. Gains over the steps read, scaled to a year.
      const keep = 1 - (e.degradationPctPerYear ?? 0) / 100;
      const gainOf = (factor: number): number => {
        let selfT = 0;
        let productionT = 0;
        for (const at of steps) {
          const p = factor * kwp * shape.get(at)!;
          productionT += p;
          selfT += Math.min(p, consumption.get(at)!);
        }
        return ((selfT * e.offtakePricePerKwh) + ((productionT - selfT) * e.injectionPricePerKwh)) / years;
      };
      const first = gainOf(1);
      const gain = (t: number): number => (keep === 1 || t === 1 ? first : gainOf(keep ** (t - 1)));
      const cost = kwp * e.costPerKwp;
      let npv = -cost;
      let cumulated = 0;
      let payback: number | null = null;
      for (let t = 1; t <= Math.max(e.horizonYears, PAYBACK_MAX_YEARS) && (t <= e.horizonYears || payback === null); t += 1) {
        const g = gain(t);
        if (t <= e.horizonYears) npv += g / (1 + e.discountRate) ** t;
        if (payback === null && kwp > 0 && g > 0 && cumulated + g >= cost) payback = t - 1 + (cost - cumulated) / g;
        cumulated += g;
        // Ageing only lowers the gain: once a year earns nothing, none after it will.
        if (payback === null && g <= 0 && t >= e.horizonYears) break;
      }
      pt.netPresentValue = round(npv, 2);
      pt.paybackYears = payback === null ? null : round(payback, 2);
    }
    return pt;
  };

  const warnings: string[] = [];
  if (request.economics && degradation === undefined) {
    warnings.push('degradation_not_counted: no yearly loss of output from ageing was given (economics.degradationPctPerYear); every year of the payback and the net present value produces as the first');
  }
  if (missing > 0) {
    warnings.push(`steps_missing: ${missing} of the ${asked} steps of the period have no value in the consumption or the production; the energies and the rates are those of the ${steps.length} others, and the gains are scaled to a year by the time they cover, whatever the season of the missing ones`);
  }

  // The sweep, then a finer one around the best point.
  const coarse = limit.maxKwp / SWEEP_POINTS;
  const curve = Array.from({ length: SWEEP_POINTS }, (_, i) => point((i + 1) * coarse));
  let best = pick(curve, criterion, request.target);
  const fine = Array.from({ length: 21 }, (_, i) => best.kwp - coarse + (i * coarse) / 10)
    .filter((k) => k > 0 && k <= limit.maxKwp)
    .map(point);
  best = pick([best, ...fine], criterion, request.target);
  const reason = unpaid(best, criterion);
  const recommended = reason === null ? best : null;

  const { estimateId } = await writeEstimate(db, {
    provenance: SIZING_ENGINE_VERSION,
    kind: 'sizing',
    participantId: request.participantId,
    inputs: {
      criterion: { code: criterion.code, aim: criterion.aim, target: request.target ?? null },
      period: { from: request.from, to: request.to, step: request.step, steps: steps.length, steps_missing: missing },
      limit,
      consumption: { series: Object.assign({}, ...consumptionRows.map((r) => r.series)), kwh: round(consumed, 3) },
      production_shape: { series_id: request.shape.seriesId, kwp: request.shape.kwp },
      economics: request.economics ?? null,
      method: 'a sweep of powers up to the limit; at each step, self-consumed = min(production, consumption), injected = the rest; '
        + 'year t of the economics produces the curve times (1 - degradation)^(t-1), split again step by step',
      conventions: { energy: 'kWh over the steps read', money: 'the currency of the economics, per year, scaled by the time the steps read cover' },
    },
    results: () => ({ recommended, reason, curve, warnings }),
  });
  return { estimateId, recommended, reason, curve, limit, warnings };
}

/** The best point for a criterion: the closest to its target, the largest or the smallest value it reads. */
function pick(points: SizingPoint[], criterion: Criterion, target?: number): SizingPoint {
  const value = (p: SizingPoint): number => {
    switch (criterion.code) {
      case 'self_consumption_rate':
        return -Math.abs(p.selfConsumptionRate - target!);
      case 'self_sufficiency':
        return -Math.abs(p.selfSufficiency - target!);
      case 'net_present_value':
        return p.netPresentValue ?? -Infinity;
      case 'payback':
        return p.paybackYears === null || p.paybackYears === undefined ? -Infinity : -p.paybackYears;
      case 'max_power':
        return p.kwp;
      default:
        throw new Error(`sizing_criterion_unsupported: solar.size() does not size for ${criterion.code}`);
    }
  };
  // Ties go to the smaller power: what costs less for the same answer.
  return points.reduce((a, b) => (value(b) > value(a) + 1e-12 || (Math.abs(value(b) - value(a)) <= 1e-12 && b.kwp < a.kwp) ? b : a));
}

/** Why the best point of an economic criterion is not worth building; null when it is. */
function unpaid(best: SizingPoint, criterion: Criterion): string | null {
  if (criterion.code === 'net_present_value' && !(best.netPresentValue! > 0)) {
    return 'no_power_pays_back: no power of the sweep has a positive net present value';
  }
  if (criterion.code === 'payback' && best.paybackYears === null) {
    return `no_power_pays_back: no power of the sweep covers its cost within ${PAYBACK_MAX_YEARS} years`;
  }
  return null;
}

/** The limit of the power: the stated one, else the roof faces of the participant times the power a square metre carries. */
async function limitOf(db: Db, request: SizingRequest): Promise<{ maxKwp: number; by: string; source?: string; roof_m2?: number; per_area?: unknown }> {
  if (request.bounds?.maxKwp !== undefined) {
    if (!(request.bounds.maxKwp > 0)) throw new Error('bounds_invalid: the maximum power is positive');
    return { maxKwp: request.bounds.maxKwp, by: 'stated', ...(request.bounds.source ? { source: request.bounds.source } : {}) };
  }
  const hasBuilding = (await db.query<{ ok: boolean }>(`select to_regclass('building.surfaces') is not null ok`)).rows[0].ok;
  const roof = hasBuilding
    ? Number((await db.query<{ m2: number | null }>(
        `select sum(s.area_m2) m2 from building.surfaces s
           left join building.buildings b on b.id = s.building_id
           left join building.sites t on t.id = s.site_id
          where s.kind in ('roof', 'carport') and coalesce(b.participant_id, t.participant_id) = $1`,
        [request.participantId],
      )).rows[0].m2 ?? 0)
    : 0;
  if (!(roof > 0)) throw new Error('max_power_required: state a maximum power, or describe the roof faces of the participant with their area (building module)');
  const perArea = (await db.query<{ p: { value: number } }>(`select parameter_of('participant', $1, 'pv_power_per_area') p`, [request.participantId])).rows[0].p;
  return { maxKwp: round(roof * Number(perArea.value), 3), by: 'roof', roof_m2: roof, per_area: perArea };
}

function round(x: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}
