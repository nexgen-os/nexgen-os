// How a PV system performs against the sun it received and the yield it was
// expected to give: the indicators of IEC 61724-1 (decision 0012).
//
//   final yield Yf      = measured energy / installed DC power (kWh/kWp, hours)
//   reference yield Yr  = in-plane irradiation / 1 kW/m² (hours)
//   performance ratio   = Yf / Yr
//   energy performance index EPI = measured energy / expected energy,
//                         the expected energy being a yield estimate's series
//
// The measured energy is the measured production of the PV system itself, a
// `production_energy` series of the device: a meter's injection is net of
// what was consumed on the spot, and a production rebuilt from it is a
// simulation, so neither is read here (`series_not_found` says so). A system
// whose meter was replaced, or that keeps a series per inverter, is read
// through all of them, as its curve is: an energy two sources measured counts
// once (`meter_series_once()`).
//
// They are computed on the hours where every series read has a value, so
// that a missing reading never counts as a dark hour; an hour of energy
// measured in part is left out too, its irradiance being that of the whole
// hour. A system whose energy is kept by a longer step than an hour, as many
// inverter portals give it, is read by whole days of its participant instead:
// a day of energy against the light of that day. How many hours that is, is part of the answer. Months are cut in the participant's time zone. The
// in-plane irradiance is measured when a sensor on the system (or on its one
// array) gives it, else the yield estimate's simulated irradiance of each array,
// weighted by the arrays' power, and the answer says which. The result is an
// estimate of the `solar` module whose inputs name every series read, and a new
// computation that names it replaces it.

import type { Db } from '@nexgen-os/core';
import { writeEstimate } from './estimates.js';

export const PERFORMANCE_ENGINE_VERSION = 'solar-iec61724-0.6.1';
const G_REF_W_M2 = 1000;

export interface PerformanceRequest {
  deviceId: string;
  /** First and last day included, `YYYY-MM-DD` in the participant's time zone. */
  from: string;
  to: string;
  /** The yield estimate the measurement is compared with: the energy performance index, and the irradiance when no sensor gives it. */
  yieldEstimateId?: string;
  /** An estimate this computation replaces: it keeps its id and takes the new inputs, provenance and results. */
  replaces?: string;
}

export interface PeriodIndicators {
  /** `YYYY-MM` in the participant's time zone, or `total`. */
  period: string;
  /** Hours where every series read has a value: those of its whole days when the energy is kept by day. */
  hours: number;
  energy_kwh: number;
  irradiation_kwh_m2: number;
  final_yield_h: number;
  reference_yield_h: number;
  /** Null when the plane received no light in those hours. */
  performance_ratio: number | null;
  expected_kwh: number | null;
  energy_performance_index: number | null;
}

export interface PerformanceResult {
  estimateId: string;
  irradiance: 'measured' | 'simulated';
  total: PeriodIndicators;
  months: PeriodIndicators[];
}

interface SeriesRead {
  id: string;
  samples: number;
  total: number;
  values: Map<number, number>;
  /** The first and the last hour (or day) it holds anything of, whole or not; null when it holds nothing. */
  spoke: [number, number] | null;
}

/**
 * The IEC 61724-1 indicators of a PV system over whole days, written as an
 * estimate. Named errors: `device_not_found`, `time_zone_required`,
 * `series_not_found` (no measured production), `irradiance_required` (no
 * sensor and no yield estimate to read it from), `estimate_not_of_system`,
 * `period_not_covered` (no hour, or no day, where every series has a value),
 * `series_step_too_long` (an energy kept by more than a day),
 * `series_sources_overlap` (two sources each lack steps the other measured).
 */
export async function performanceIndicators(db: Db, request: PerformanceRequest): Promise<PerformanceResult> {
  const device = (
    await db.query<{ time_zone: string | null; kwp_dc: string; start: string; end: string }>(
      `select s.time_zone, solar.system_kwp(p.id) kwp_dc,
              (($2::date)::timestamp at time zone coalesce(s.time_zone, 'UTC'))::text start,
              (($3::date + 1)::timestamp at time zone coalesce(s.time_zone, 'UTC'))::text "end"
         from solar.devices p
         join devices d on d.id = p.id
         join participants s on s.id = d.participant_id
        where p.id = $1`,
      [request.deviceId, request.from, request.to],
    )
  ).rows[0];
  if (!device) throw new Error(`device_not_found: ${request.deviceId}`);
  if (!device.time_zone) throw new Error('time_zone_required: the participant of the PV system has no time zone; the indicators are given by month in it');
  const timeZone = device.time_zone;
  const kwp = Number(device.kwp_dc);

  // The measured series of a quantity on the system that hold values in the period, the first described first; null when it has none at all.
  const measured = async (quantity: string): Promise<string[] | null> => {
    const all = (await db.query<{ id: string; source: string | null; long: boolean; holds: boolean }>(
      `select s.id, s.source_code source, s.step is not null and s.step > interval '1 hour' long, exists (select 1 from series_values v where v.series_id = s.id and v.at >= $3 and v.at < $4 and v.quality <> 3) holds
         from series s where s.object_kind = 'device' and s.object_id = $1 and s.quantity_code = $2 and s.kind = 'measured'
        order by s.created_at, s.id`,
      [request.deviceId, quantity, device.start, device.end],
    )).rows;
    if (all.length === 0) return null;
    // An energy two sources measured, or one source also gives by day, is read once; a mean quantity comes back as it is.
    const once = (await db.query<{ ids: string[] }>('select meter_series_once($1::uuid[], $2, $3)::text[] ids', [all.filter((s) => s.holds).map((s) => s.id), device.start, device.end])).rows[0].ids;
    const chosen = all.filter((s) => once.includes(s.id));
    return chosen.filter((s) => !s.long || !chosen.some((o) => o.source === s.source && !o.long)).map((s) => s.id);
  };

  const metered = await measured('production_energy');
  if (!metered) throw new Error('series_not_found: no measured production on the PV system; a meter\'s injection is not production, and is not read');
  // An energy kept by a longer step says nothing of its hours: it is then read, and all that is set against it, by day.
  const step = await readStepOf(db, metered);
  const read = (seriesId: string) => readBy(db, seriesId, device.start, device.end, step, timeZone);
  const meters = await Promise.all(metered.map(read));
  const energy = addedUp(meters);

  let estimate: { id: string; results: { series_id?: string; array_series?: Record<string, Record<string, string>> } } | undefined;
  if (request.yieldEstimateId) {
    estimate = (await db.query<typeof estimate & object>(`select id, results from solar.estimates where id = $1 and device_id = $2`, [request.yieldEstimateId, request.deviceId])).rows[0];
    if (!estimate) throw new Error(`estimate_not_of_system: ${request.yieldEstimateId} is not a yield estimate of this PV system`);
  }

  // The plane's irradiance: a sensor on the system, else the estimate's arrays weighted by power.
  const sensed = await measured('poa_irradiance');
  let irradiance: Map<number, number>;
  let irradianceInputs: unknown;
  let source: PerformanceResult['irradiance'];
  if (sensed) {
    const sensors = await Promise.all(sensed.map(read));
    // One sensor an hour, the first described that says it: another takes over where it was replaced.
    irradiance = new Map([...sensors].reverse().flatMap((s) => [...s.values]));
    irradianceInputs = { source: 'measured', series: sensors.map(summaryOf) };
    source = 'measured';
  } else if (estimate?.results.array_series) {
    const arrays = (await db.query<{ name: string; kwp_dc: string }>(`select name, kwp_dc from solar.pv_arrays where device_id = $1 and variant_id is null`, [request.deviceId])).rows;
    const weighted: { read: SeriesRead; kwp: number }[] = [];
    for (const a of arrays) {
      const id = estimate.results.array_series[a.name]?.poa_irradiance;
      if (id) weighted.push({ read: await read(id), kwp: Number(a.kwp_dc) });
    }
    if (weighted.length === 0) throw new Error('irradiance_required: the yield estimate has no in-plane irradiance of the arrays');
    irradiance = weightedMean(weighted);
    irradianceInputs = { source: 'simulated', estimate_id: estimate.id, series: weighted.map((w) => ({ ...summaryOf(w.read), kwp: w.kwp })) };
    source = 'simulated';
  } else {
    throw new Error('irradiance_required: no in-plane irradiance sensor on the system, and no yield estimate to read it from');
  }

  const expected = estimate?.results.series_id ? await read(estimate.results.series_id) : null;

  // The hours every series has; months in the participant's time zone.
  const month = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' });
  const lengths = step === '1 day' ? await dayLengths(db, device.start, device.end, timeZone) : null;
  const sums = new Map<string, { hours: number; e: number; h: number; x: number }>();
  for (const [at, e] of energy) {
    const g = irradiance.get(at);
    const x = expected ? expected.values.get(at) : 0;
    if (g === undefined || x === undefined) continue;
    const key = month.format(new Date(at)).slice(0, 7);
    const s = sums.get(key) ?? { hours: 0, e: 0, h: 0, x: 0 };
    const hours = lengths?.get(at) ?? 1;
    s.hours += hours;
    s.e += e;
    s.h += (g * hours) / 1000;
    s.x += x;
    sums.set(key, s);
  }
  if (sums.size === 0) throw new Error(`period_not_covered: no ${step === '1 day' ? 'day' : 'hour'} of the period has every series it needs`);

  const indicators = (period: string, s: { hours: number; e: number; h: number; x: number }): PeriodIndicators => {
    const yf = s.e / kwp;
    const yr = s.h / (G_REF_W_M2 / 1000);
    return {
      period,
      hours: s.hours,
      energy_kwh: round(s.e),
      irradiation_kwh_m2: round(s.h),
      final_yield_h: round(yf),
      reference_yield_h: round(yr),
      performance_ratio: yr > 0 ? round(yf / yr) : null,
      expected_kwh: expected ? round(s.x) : null,
      energy_performance_index: expected && s.x > 0 ? round(s.e / s.x) : null,
    };
  };
  const months = [...sums.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, s]) => indicators(k, s));
  const all = [...sums.values()].reduce((t, s) => ({ hours: t.hours + s.hours, e: t.e + s.e, h: t.h + s.h, x: t.x + s.x }), { hours: 0, e: 0, h: 0, x: 0 });
  const total = indicators('total', all);

  const inputs = {
    kind: 'performance',
    standard: 'IEC 61724-1',
    period: { from: request.from, to: request.to, time_zone: timeZone },
    kwp,
    measured: meters.map(summaryOf),
    irradiance: irradianceInputs,
    expected: expected ? { estimate_id: estimate!.id, ...summaryOf(expected) } : null,
    conventions: {
      step,
      hours: step === '1 day'
        ? 'hours of the days every series read says whole, the energy being kept by a longer step than an hour'
        : 'hours where every series read has a value, an hour of energy measured in part left out',
      g_ref_w_m2: G_REF_W_M2,
      months: "cut in the participant's time zone",
    },
  };
  const { estimateId } = await writeEstimate(db, {
    provenance: PERFORMANCE_ENGINE_VERSION, kind: 'performance', deviceId: request.deviceId, inputs, results: () => ({ irradiance: source, total, months }), replaces: request.replaces,
  });
  return { estimateId, irradiance: source, total, months };
}

/** The step the series are read by: the hour, or the day when an energy is kept by a longer step than an hour. */
type ReadStep = '1 hour' | '1 day';

async function readStepOf(db: Db, energies: string[]): Promise<ReadStep> {
  const { long, longer } = (await db.query<{ long: boolean; longer: string | null }>(
    `select coalesce(bool_or(step > interval '1 hour'), false) long, (max(step) filter (where step > interval '1 day'))::text longer
       from series where id = any($1::uuid[])`, [energies])).rows[0];
  if (longer) throw new Error(`series_step_too_long: the measured production of the system is kept by ${longer}, which says nothing of the days the light is read over`);
  return long ? '1 day' : '1 hour';
}

/** The length of each day of a period in a time zone, in hours, keyed by its start in milliseconds: 23 or 25 where the clock changes. */
async function dayLengths(db: Db, start: string, end: string, timeZone: string): Promise<Map<number, number>> {
  const days = (await db.query<{ at: string | Date; hours: number }>(
    `select g at time zone $3 at, (extract(epoch from (g + interval '1 day') at time zone $3 - g at time zone $3) / 3600)::float8 hours
       from generate_series($1::timestamptz at time zone $3, ($2::timestamptz at time zone $3) - interval '1 day', interval '1 day') g`,
    [start, end, timeZone])).rows;
  return new Map(days.map((d) => [new Date(d.at).getTime(), d.hours]));
}

/**
 * A series read hour by hour, or day by day in the time zone of the
 * participant, through `resample()`, keyed by the start of each in
 * milliseconds, less those whose energy is not theirs: an energy by interval
 * that lacks a part of its values, and the hour a cumulative register falls
 * silent in, whose increment is that of the whole silence. The mean of a day
 * that lacks a part of its values is not that of the day either.
 */
async function readBy(db: Db, seriesId: string, start: string, end: string, step: ReadStep, timeZone: string): Promise<SeriesRead> {
  const spoken = (await db.query<{ bucket: string | Date; value: number; whole: boolean }>(
    `select r.bucket, r.value,
            case when s.value_kind = 'cumulative' then r.next_bucket is null or r.next_bucket = (r.bucket at time zone $5 + $4::interval) at time zone $5
                 else (q.aggregation <> 'sum' and $4::interval < interval '1 day') or r.expected is null or r.samples >= r.expected end whole
       from (select *, lead(bucket) over (order by bucket) next_bucket from resample($1, $2, $3, $4::interval, $5)) r
       join series s on s.id = $1
       join quantities q on q.code = s.quantity_code
      order by r.bucket`, [seriesId, start, end, step, step === '1 day' ? timeZone : 'UTC'])).rows;
  const rows = spoken.filter((r) => r.whole);
  const at = (r: { bucket: string | Date }) => new Date(r.bucket).getTime();
  const values = new Map(rows.map((r) => [at(r), r.value]));
  return { id: seriesId, samples: rows.length, total: round(rows.reduce((s, r) => s + r.value, 0)), values, spoke: spoken.length === 0 ? null : [at(spoken[0]), at(spoken.at(-1)!)] };
}

/**
 * The energy of several series added up, on the hours (or the days) each of
 * them says whole: before its first and after its last a series says
 * nothing and misses nothing, since a meter is replaced.
 */
function addedUp(series: SeriesRead[]): Map<number, number> {
  const sum = new Map<number, number>();
  for (const s of series) for (const [at, v] of s.values) sum.set(at, (sum.get(at) ?? 0) + v);
  for (const at of [...sum.keys()]) {
    if (series.some((s) => s.spoke !== null && s.spoke[0] <= at && at <= s.spoke[1] && !s.values.has(at))) sum.delete(at);
  }
  return sum;
}

/** What an estimate says of a series it read: enough for a new reading to make a new estimate. */
function summaryOf(s: SeriesRead): { series_id: string; samples: number; total: number } {
  return { series_id: s.id, samples: s.samples, total: s.total };
}

/** The power-weighted mean of several irradiance series, on the hours they all have. */
function weightedMean(series: { read: SeriesRead; kwp: number }[]): Map<number, number> {
  const weight = series.reduce((s, x) => s + x.kwp, 0);
  const out = new Map<number, number>();
  for (const [at] of series[0].read.values) {
    let sum = 0;
    let complete = true;
    for (const s of series) {
      const v = s.read.values.get(at);
      if (v === undefined) {
        complete = false;
        break;
      }
      sum += v * s.kwp;
    }
    if (complete) out.set(at, sum / weight);
  }
  return out;
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
