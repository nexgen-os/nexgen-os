// Series: the SQL functions of the core, typed for TypeScript.
//
// One way to write (`store()`), one family of reads (`resample()`,
// `aggregate()`, `window()`, `latest()`, `fill()`, `coverage()`, `forecastAt()`,
// `exportRows()`), each a thin call of the function of the same name in
// schema `nexgen` (decision 0031). Nothing here computes a bucket, converts
// a unit or fills a gap: the database does, so that a page, a module, the
// Python client and an agent read the same figures. Instants come back as
// ISO 8601 strings in UTC; a page localises them, with the `Temporal` API
// or its polyfill, never by resampling again.

import type { SeriesPoint } from '@nexgen-os/solar';
import type { Db } from './db.js';
import { MAX_VALUES } from './limits.js';

/** One value at one instant: the type the computations of `@nexgen-os/solar` read, one definition for both. */
export type { SeriesPoint };

/** What names a series when it may not exist yet: the keys of `series_ensure()`. */
export interface SeriesIdentity {
  /** The kind of the object observed: `organisation`, `project`, `participant`, `meter`, `device` or `series`. */
  object_kind: string;
  object_id: string;
  quantity_code: string;
  kind?: 'measured' | 'simulated' | 'forecast' | 'setpoint' | 'command';
  value_kind?: 'interval' | 'instant' | 'cumulative';
  /** A Postgres interval (`15 minutes`, `1 hour`), null when irregular. */
  step?: string | null;
  source_code?: string | null;
  name?: string | null;
  /** A free note of where the values come from; a calculation of a module names itself here, `<module>.<table>:<id>`. */
  source?: string | null;
  device_id?: string | null;
  external_ref?: string | null;
  metadata?: Record<string, unknown>;
}

export interface Bucket {
  bucket: string;
  value: number | null;
  samples: number;
  /** The count of values a regular series should have in the bucket; null for an irregular one. */
  expected: number | null;
  quality: number | null;
}

/** One bucket of several series added up (`aggregate()`): `series` is how many of them held a value in it. */
export interface AggregateBucket extends Bucket {
  series: number;
}

export interface Reading {
  at: string;
  value: number;
  quality: number;
}

export interface Gap {
  gap_from: string;
  gap_to: string;
  missing: number;
}

export interface ForecastValue {
  at: string;
  value: number;
  issued_at: string;
}

export interface ExportRow extends Reading {
  series_id: string;
}

const iso = (t: string | Date) => new Date(t).toISOString();

/** The series of an identity, created once. Refuses by name a different value kind or step. */
export async function seriesEnsure(db: Db, identity: SeriesIdentity): Promise<string> {
  const r = await db.query<{ id: string }>(
    `select series_ensure($1, $2, $3, $4, $5, $6::interval, $7, $8, $9, $10, $11::jsonb, $12) id`,
    [identity.object_kind, identity.object_id, identity.quantity_code, identity.kind ?? 'measured', identity.value_kind ?? 'interval', identity.step ?? null,
     identity.device_id ?? null, identity.external_ref ?? null, identity.source_code ?? null, identity.name ?? null,
     JSON.stringify(identity.metadata ?? {}), identity.source ?? null],
  );
  return r.rows[0].id;
}

/**
 * Writes values through `store()`: the series by id or by identity, the
 * values in `unit` (the quantity's when absent), a forecast with the time
 * it was issued. Returns the series and the rows that changed.
 */
export async function store(
  db: Db,
  series: string | SeriesIdentity,
  values: SeriesPoint[],
  options: { unit?: string | null; issuedAt?: string | null } = {},
): Promise<{ seriesId: string; changed: number }> {
  const withQuality = values.some((v) => v.quality !== undefined);
  const r = await db.query<{ series_id: string; changed: number }>(
    `select series_id, changed from store($1::uuid, $2::timestamptz[], $3::float8[], $4::smallint[], $5, $6::timestamptz, $7::jsonb)`,
    [typeof series === 'string' ? series : null, values.map((v) => v.at), values.map((v) => v.value),
     withQuality ? values.map((v) => v.quality ?? 0) : null, options.unit ?? null, options.issuedAt ?? null,
     typeof series === 'string' ? null : JSON.stringify(series)],
  );
  return { seriesId: r.rows[0].series_id, changed: r.rows[0].changed };
}

/** The amount of each bucket of a regular step (`resample()`): a cumulative register gives its consumption per bucket. */
export async function resample(
  db: Db,
  seriesId: string,
  from: string,
  to: string,
  step: string,
  options: { timeZone?: string | null; issuedBefore?: string | null } = {},
): Promise<Bucket[]> {
  const r = await db.query<Omit<Bucket, 'bucket'> & { bucket: string | Date }>(
    `select bucket, value, samples, expected, quality from resample($1, $2::timestamptz, $3::timestamptz, $4::interval, $5, $6::timestamptz)`,
    [seriesId, from, to, step, options.timeZone ?? null, options.issuedBefore ?? null],
  );
  return r.rows.map((b) => ({ ...b, bucket: iso(b.bucket) }));
}

/** A part of a period a series is read for. */
export interface SeriesPart {
  seriesId: string;
  /** Included. */
  from: string;
  /** Excluded. */
  to: string;
}

/**
 * The parts of a period each series of a set is read for (`series_parts()`):
 * an estimate that is not alone over what it covers, where no later one of the
 * same object covers the time, a measured energy of a meter where its source holds
 * it at no shorter step, any other series the whole period. Read so, what `participant_series()` gives
 * adds up without counting a time twice.
 */
export async function seriesParts(db: Db, seriesIds: string[], from: string, to: string): Promise<SeriesPart[]> {
  const r = await db.query<{ series_id: string; starts: string | Date; ends: string | Date }>(
    'select series_id, starts, ends from series_parts($1::uuid[], $2::timestamptz, $3::timestamptz) order by series_id, starts', [seriesIds, from, to]);
  return r.rows.map((p) => ({ seriesId: p.series_id, from: iso(p.starts), to: iso(p.ends) }));
}

/**
 * Whether a bucket holds every value its series expect: one measured in part
 * gives a part of its energy. A cumulative register counts what passed between
 * two readings, and a series without a regular step expects nothing.
 */
export function isWhole(bucket: Pick<Bucket, 'samples' | 'expected'>, valueKind: string): boolean {
  return valueKind === 'cumulative' || bucket.expected === null || bucket.samples >= bucket.expected;
}

/**
 * The steps, among those given (milliseconds), at which a series says less
 * than it should: silent between its first and its last value of the period,
 * or measured in part. A sum it takes part in is a part of a sum there.
 * Before its first value and after its last it says nothing, and misses
 * nothing; a series without a regular step expects nothing. A cumulative
 * register misses the step it falls silent in too, whose increment is that of
 * the whole silence: any step an edge of which falls within one.
 */
export async function missedSteps(db: Db, seriesId: string, from: string, to: string, step: string, steps: Iterable<number>): Promise<number[]> {
  const s = (await db.query<{ value_kind: string; regular: boolean }>('select value_kind, step is not null regular from series where id = $1', [seriesId])).rows[0];
  if (!s?.regular) return [];
  const read = (await resample(db, seriesId, from, to, step)).filter((b) => b.value !== null).map((b) => ({ at: Date.parse(b.bucket), whole: isWhole(b, s.value_kind) }));
  if (read.length === 0) return [];
  const whole = new Set(read.filter((b) => b.whole).map((b) => b.at));
  if (s.value_kind === 'cumulative') for (const at of await silentSteps(db, seriesId, from, to, step)) whole.delete(at);
  return [...steps].filter((at) => at >= read[0].at && at <= read.at(-1)!.at && !whole.has(at));
}

/**
 * The steps (milliseconds) of a regular cumulative register an edge of which
 * falls within a silence: two readings that follow each other by more than
 * one and a half of its steps, the last before the period and the first after
 * it included.
 */
async function silentSteps(db: Db, seriesId: string, from: string, to: string, step: string): Promise<number[]> {
  const r = await db.query<{ bucket: string | Date }>(
    `with readings as (
       (select v.at from series_values v where v.series_id = $1 and v.quality <> 3 and v.at < $2::timestamptz order by v.at desc limit 1)
       union all
       select v.at from series_values v where v.series_id = $1 and v.quality <> 3 and v.at >= $2::timestamptz and v.at < $3::timestamptz
       union all
       (select v.at from series_values v where v.series_id = $1 and v.quality <> 3 and v.at >= $3::timestamptz order by v.at limit 1)
     ), silences as materialized (
       select r.at, r.next from (select at, lead(at) over (order by at) as next from readings) r join series s on s.id = $1
        where r.next > r.at + s.step * 1.5
     )
     select b.bucket
       from (select x.bucket, case when series_step_shape($4::interval) = 'time' then x.bucket + $4::interval
                                   else ((x.bucket at time zone series_time_zone($1)) + $4::interval) at time zone series_time_zone($1) end ends
               from resample($1, $2::timestamptz, $3::timestamptz, $4::interval) x
              where exists (select 1 from silences)) b
      where exists (select 1 from silences g where g.at < b.bucket and g.next > b.bucket or g.at < b.ends and g.next > b.ends)`,
    [seriesId, from, to, step]);
  return r.rows.map((b) => Date.parse(iso(b.bucket)));
}

/** Several series of one summable quantity added up on a regular step (`aggregate()`), each read as `resample()` reads it. */
export async function aggregate(
  db: Db,
  seriesIds: string[],
  from: string,
  to: string,
  step: string,
  options: { timeZone?: string | null } = {},
): Promise<AggregateBucket[]> {
  const r = await db.query<Omit<AggregateBucket, 'bucket'> & { bucket: string | Date }>(
    `select bucket, value, series, samples, expected, quality from aggregate($1::uuid[], $2::timestamptz, $3::timestamptz, $4::interval, $5)`,
    [seriesIds, from, to, step, options.timeZone ?? null],
  );
  return r.rows.map((b) => ({ ...b, bucket: iso(b.bucket) }));
}

/** The stored values themselves, in time order (`window()`): how a register's index is read. */
export async function window(db: Db, seriesId: string, from: string, to: string, limit = MAX_VALUES): Promise<Reading[]> {
  const r = await db.query<Omit<Reading, 'at'> & { at: string | Date }>(
    `select at, value, quality from nexgen.window($1, $2::timestamptz, $3::timestamptz, $4)`, [seriesId, from, to, limit]);
  return r.rows.map((v) => ({ ...v, at: iso(v.at) }));
}

/** The latest value that is not missing of each series (`latest()`). */
export async function latest(db: Db, seriesIds: string[]): Promise<ExportRow[]> {
  const r = await db.query<Omit<ExportRow, 'at'> & { at: string | Date }>(
    `select series_id, at, value, quality from latest($1::uuid[])`, [seriesIds]);
  return r.rows.map((v) => ({ ...v, at: iso(v.at) }));
}

/** Every bucket of the period, empty ones filled on the fly and flagged estimated (`fill()`); nothing is written. */
export async function fill(
  db: Db,
  seriesId: string,
  from: string,
  to: string,
  step: string,
  method: 'none' | 'zero' | 'previous' | 'linear' = 'linear',
  options: { timeZone?: string | null } = {},
): Promise<Bucket[]> {
  const r = await db.query<Omit<Bucket, 'bucket'> & { bucket: string | Date }>(
    `select bucket, value, samples, expected, quality from fill($1, $2::timestamptz, $3::timestamptz, $4::interval, $5, $6)`,
    [seriesId, from, to, step, method, options.timeZone ?? null],
  );
  return r.rows.map((b) => ({ ...b, bucket: iso(b.bucket) }));
}

/** The gaps of a regular series (`coverage()`). */
export async function coverage(db: Db, seriesId: string, from: string, to: string): Promise<Gap[]> {
  const r = await db.query<{ gap_from: string | Date; gap_to: string | Date; missing: number }>(
    `select gap_from, gap_to, missing from coverage($1, $2::timestamptz, $3::timestamptz)`, [seriesId, from, to]);
  return r.rows.map((g) => ({ gap_from: iso(g.gap_from), gap_to: iso(g.gap_to), missing: g.missing }));
}

/** A forecast as known at `asOf`, or issued `horizon` before each instant, or its latest issue (`forecast_at()`). */
export async function forecastAt(
  db: Db,
  seriesId: string,
  from: string,
  to: string,
  options: { asOf?: string | null; horizon?: string | null } = {},
): Promise<ForecastValue[]> {
  const r = await db.query<{ at: string | Date; value: number; issued_at: string | Date }>(
    `select at, value, issued_at from forecast_at($1, $2::timestamptz, $3::timestamptz, $4::timestamptz, $5::interval)`,
    [seriesId, from, to, options.asOf ?? null, options.horizon ?? null],
  );
  return r.rows.map((f) => ({ at: iso(f.at), value: f.value, issued_at: iso(f.issued_at) }));
}

/** The rows of the files door, sorted by series and time (`export_rows()`). */
export async function exportRows(db: Db, seriesIds: string[], from: string, to: string): Promise<ExportRow[]> {
  const r = await db.query<Omit<ExportRow, 'at'> & { at: string | Date }>(
    `select series_id, at, value, quality from export_rows($1::uuid[], $2::timestamptz, $3::timestamptz)`, [seriesIds, from, to]);
  return r.rows.map((v) => ({ ...v, at: iso(v.at) }));
}

/** A value converted between two units of the vocabulary, by code or symbol (`convert_unit()`). */
export async function convertUnit(db: Db, value: number, from: string, to: string): Promise<number> {
  const r = await db.query<{ value: number }>(`select convert_unit($1, $2, $3) as value`, [value, from, to]);
  return r.rows[0].value;
}
