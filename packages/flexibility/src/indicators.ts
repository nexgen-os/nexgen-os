// The indicators of the activations of a flexible device, as the `flexibility`
// module reads them month by month: `flexibility.monthly()`, in
// `modules/flexibility/supabase/migrations/0007_monthly.sql`. Each function
// below is one column of that read, with the SQL expression it reproduces
// quoted above it, and the same answer where the SQL gives null: a sum of no
// value is null, a division by zero or by null is null.
//
// A settlement is read as the database keeps it: the `results` of a row of
// `flexibility.settlements`, written by `flexibility.settle()`, keys in snake
// case. An activation not settled under the method read is `null` in the list,
// as the left join of `monthly()` gives it. A device is a row of
// `flexibility.devices`, its powers in kW. A row read from an installation
// passes as it is.

/** The direction of an activation, as the grid sees the device: `up` is more injection or less offtake, `down` the reverse. */
export type Direction = 'up' | 'down';

/** What a flexible device declares, a row of `flexibility.devices`: the power it can be asked above and below its operating point, kW; null when it declares none. */
export interface FlexibleDevice {
  power_up_kw?: number | null;
  power_down_kw?: number | null;
}

/** The figures of a settlement `monthly()` reads, from the `results` of a row of `flexibility.settlements`: kWh, and the remuneration in the currency of the product of its offer. */
export interface SettlementResults {
  requested_kwh?: number | null;
  adjusted_kwh?: number | null;
  ramped_kwh?: number | null;
  remuneration?: number | null;
}

/** The settlement of each activation of a month and a direction, `null` (or `undefined`) for an activation not settled under the method read. */
export type Settlements = ReadonlyArray<SettlementResults | null | undefined>;

/** A key of the results `monthly()` sums. */
export type SettlementFigure = keyof SettlementResults;

/** One row of `flexibility.monthly()` without its month, direction and currency: what the activations of a device gave in that month and direction. */
export interface MonthlyFigures {
  activations: number;
  settled: number;
  requested_kwh: number | null;
  adjusted_kwh: number | null;
  realisation: number | null;
  realisation_at_ramp: number | null;
  remuneration: number | null;
  capacity_kw: number | null;
  remuneration_per_mw: number | null;
}

const value = (x: number | null | undefined): number | null => (x === null || x === undefined ? null : x);

/** `a / nullif(b, 0)`: null when either is null or the divisor is zero. */
function divide(a: number | null, b: number | null): number | null {
  return a === null || b === null || b === 0 ? null : a / b;
}

/**
 * The sum of one figure over the settlements of a month and a direction, as
 * SQL sums: the activations not settled and the figures absent are left out,
 * and a sum of no value is null.
 *
 * SQL: `sum((s.results->>'<figure>')::double precision)`, the columns
 * `requested_kwh`, `adjusted_kwh` and `remuneration` of `monthly()`.
 */
export function total(settlements: Settlements, figure: SettlementFigure): number | null {
  let sum: number | null = null;
  for (const s of settlements) {
    const x = value(s?.[figure]);
    if (x !== null) sum = (sum ?? 0) + x;
  }
  return sum;
}

/**
 * The realisation rate of the activations of a month and a direction: the
 * energy adjusted over the energy asked, of the settled activations — a
 * ratio of the sums, never a mean of the rates. Null when nothing settled was
 * asked.
 *
 * SQL, the column `realisation` of `monthly()`:
 * `sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'requested_kwh')::double precision), 0)`.
 */
export function realisation(settlements: Settlements): number | null {
  return divide(total(settlements, 'adjusted_kwh'), total(settlements, 'requested_kwh'));
}

/**
 * The realisation against the ramp the device declares: the energy adjusted
 * over the energy the device could reach at its ramp, of the settled
 * activations. Null when no settlement read a ramp.
 *
 * SQL, the column `realisation_at_ramp` of `monthly()`:
 * `sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'ramped_kwh')::double precision), 0)`.
 */
export function realisationAtRamp(settlements: Settlements): number | null {
  return divide(total(settlements, 'adjusted_kwh'), total(settlements, 'ramped_kwh'));
}

/**
 * The dispatchable capacity of a device in a direction: the power it
 * declares it can be asked upwards for `up`, downwards otherwise, kW. Null
 * when it declares none.
 *
 * SQL, the column `capacity_kw` of `monthly()`:
 * `(case a.direction when 'up' then d.power_up_kw else d.power_down_kw end)::double precision`.
 */
export function capacityKw(device: FlexibleDevice, direction: Direction): number | null {
  return value(direction === 'up' ? device.power_up_kw : device.power_down_kw);
}

/**
 * The revenue intensity: a remuneration per MW of the power the device can
 * be asked, in the currency of the remuneration. `monthly()` divides the
 * remuneration of the month, `total(settlements, 'remuneration')`, by the
 * capacity of the device in the direction, `capacityKw()`: a figure per MW
 * and per month. Null when either is unknown or the capacity is zero.
 *
 * SQL, the column `remuneration_per_mw` of `monthly()`:
 * `sum((s.results->>'remuneration')::double precision) / nullif(<capacity_kw> / 1000.0, 0)`.
 */
export function remunerationPerMw(remuneration: number | null | undefined, capacity: number | null | undefined): number | null {
  const kw = value(capacity);
  return divide(value(remuneration), kw === null ? null : kw / 1000.0);
}

/**
 * A row of `flexibility.monthly()` for one month, one direction and one
 * currency, from the device and the settlement of each activation that starts
 * in that month (`null` for one not settled): every column but the month,
 * the direction and the currency, which are its key.
 *
 * SQL: `count(*)`, `count(s.id)`, then the columns above.
 */
export function monthlyFigures(device: FlexibleDevice, direction: Direction, settlements: Settlements): MonthlyFigures {
  const capacity = capacityKw(device, direction);
  const remuneration = total(settlements, 'remuneration');
  return {
    activations: settlements.length,
    settled: settlements.filter((s) => s !== null && s !== undefined).length,
    requested_kwh: total(settlements, 'requested_kwh'),
    adjusted_kwh: total(settlements, 'adjusted_kwh'),
    realisation: realisation(settlements),
    realisation_at_ramp: realisationAtRamp(settlements),
    remuneration,
    capacity_kw: capacity,
    remuneration_per_mw: remunerationPerMw(remuneration, capacity),
  };
}

/** How a quantity sums over time, the `aggregation` of its row of `quantities`: an energy per interval is a `sum`, a power a `mean`. */
export type Aggregation = 'sum' | 'mean' | string;

/**
 * The operating point of a generator in a bucket: the mean power of the
 * bucket, kW. A production power is read as it is; a production energy of the
 * bucket, kWh, is turned into its mean power over the length of the bucket.
 *
 * SQL, the column `operating_kw` of `flexibility.power_down_available()`:
 * `case when q.aggregation = 'sum' then x.value / (extract(epoch from p_step) / 3600.0) else x.value end`.
 */
export function operatingKw(value: number, aggregation: Aggregation, stepSeconds: number): number {
  return aggregation === 'sum' ? value / (stepSeconds / 3600.0) : value;
}

/**
 * The power a generator can give up in a bucket, kW: its operating point,
 * capped by the power downwards the device declares when it declares one,
 * never below zero. Computed each time it is read, stored nowhere: the
 * production is written once, in its series.
 *
 * SQL, the column `available_kw` of `flexibility.power_down_available()`:
 * `greatest(0, least(r.op, coalesce(v_cap, r.op)))`.
 */
export function powerDownAvailable(operating: number, device: FlexibleDevice): number {
  const cap = value(device.power_down_kw);
  return Math.max(0, Math.min(operating, cap ?? operating));
}
