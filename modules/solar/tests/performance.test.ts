// The IEC 61724-1 indicators of a PV system: final and reference yields,
// performance ratio and energy performance index, on the hours every series
// has, by month in the time zone of the participant, recorded as an estimate that a new
// reading renews.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { storeSeries, type SeriesPoint } from '@nexgen-os/core';
import { PERFORMANCE_ENGINE_VERSION, performanceIndicators } from '../src/performance.js';
import { USER_A, freshDatabase, insert, one, organisation, participant } from '../../../tests/helpers/db.js';

const HOUR = 3_600_000;

/** Hourly values from `start` (UTC) for `hours` hours: a clear-sky-like day shape. */
const hourly = (start: string, hours: number, value: (h: number) => number): SeriesPoint[] =>
  Array.from({ length: hours }, (_, i) => ({ at: new Date(Date.parse(start) + i * HOUR).toISOString(), value: value(i) }));
const sun = (i: number) => Math.max(0, Math.sin(((i % 24) - 6) / 12 * Math.PI)) * 800; // W/m², light from 06:00 to 18:00 UTC

let db: PGlite;
let org: string;
let home: string;
let system: string;


beforeAll(async () => {
  db = await freshDatabase(['solar']);
  org = await organisation(db, 'A cooperative', USER_A);
  home = await participant(db, { organisation_id: org, name: 'Hall', country: 'BE', time_zone: 'Europe/Brussels', geometry: { type: 'Point', coordinates: [4.35, 50.85] } });
  system = await insert(db, 'devices', { organisation_id: org, participant_id: home, name: 'Roof PV', device_type: 'solar', rated_power_kw: 10 });
  await db.query('insert into solar.devices (id, kwp_dc) values ($1, 10)', [system]);
  await db.query(`insert into solar.pv_arrays (organisation_id, device_id, name, azimuth_deg, tilt_deg, mounting, kwp_dc) values ($1, $2, 'South', 180, 30, 'roof_parallel', 10)`, [org, system]);
});

afterAll(async () => {
  await db.close();
});

const target = (objectKind: string, objectId: string, kind: 'measured' | 'simulated', name: string | null = null) => ({ organisationId: org, objectKind, objectId, sourceCode: 'pvgis', kind, name });

describe('the IEC 61724-1 indicators', () => {
  it('refuses by name what it cannot compute', async () => {
    await expect(performanceIndicators(db, { deviceId: home, from: '2025-06-01', to: '2025-06-30' })).rejects.toThrow(/^device_not_found/);
    await expect(performanceIndicators(db, { deviceId: system, from: '2025-06-01', to: '2025-06-30' })).rejects.toThrow(/^series_not_found: no measured production/);
    // Ten days of production at a performance ratio of 0.8, from 25 June to 4 July 2025 (UTC days, Brussels is UTC+2).
    await storeSeries(db, target('device', system, 'measured'), { quantity_code: 'production_energy', value_kind: 'interval', step: '1 hour', values: hourly('2025-06-25T00:00:00Z', 240, (i) => (sun(i) / 1000) * 10 * 0.8) });
    await expect(performanceIndicators(db, { deviceId: system, from: '2025-06-25', to: '2025-07-04' })).rejects.toThrow(/^irradiance_required/);
  });

  it('gives the final and reference yields and the performance ratio from a sensor, by month in the time zone of the participant, on the hours both have', async () => {
    const sensor = await storeSeries(db, target('device', system, 'measured'), { quantity_code: 'poa_irradiance', value_kind: 'interval', step: '1 hour', values: hourly('2025-06-25T00:00:00Z', 240, sun).filter((_, i) => i !== 36) });
    const got = await performanceIndicators(db, { deviceId: system, from: '2025-06-26', to: '2025-07-03' });
    expect(got.irradiance).toBe('measured');
    // 26 June 00:00 to 4 July 00:00 in Brussels: 8 days of 24 hours, less the hour without irradiance (26 June 12:00 UTC).
    expect(got.total.hours).toBe(8 * 24 - 1);
    expect(got.total.performance_ratio).toBeCloseTo(0.8, 6);
    expect(got.total.final_yield_h).toBeCloseTo(got.total.energy_kwh / 10, 6);
    expect(got.total.reference_yield_h).toBeCloseTo(got.total.irradiation_kwh_m2, 6);
    expect([got.total.expected_kwh, got.total.energy_performance_index]).toEqual([null, null]);
    // June ends at 22:00 UTC on the 30th in Brussels: 5 days of June less the missing hour, 3 days of July.
    expect(got.months.map((m) => [m.period, m.hours])).toEqual([['2025-06', 5 * 24 - 1], ['2025-07', 3 * 24]]);
    expect(got.months.reduce((s, m) => s + m.energy_kwh, 0)).toBeCloseTo(got.total.energy_kwh, 5);

    const estimate = await one<{ provenance: string; device_id: string; inputs: Record<string, any> }>(db, 'select provenance, device_id, inputs from solar.estimates where id = $1', [got.estimateId]);
    expect(estimate).toMatchObject({ provenance: PERFORMANCE_ENGINE_VERSION, device_id: system });
    expect(estimate.inputs).toMatchObject({ kind: 'performance', standard: 'IEC 61724-1', kwp: 10, period: { from: '2025-06-26', to: '2025-07-03', time_zone: 'Europe/Brussels' }, irradiance: { source: 'measured', series: [{ series_id: sensor.seriesId }] } });

    // A new reading, a new computation: it replaces the estimate it names.
    await storeSeries(db, target('device', system, 'measured'), { quantity_code: 'poa_irradiance', value_kind: 'interval', step: '1 hour', values: [{ at: '2025-06-26T12:00:00.000Z', value: 800 }] });
    const renewed = await performanceIndicators(db, { deviceId: system, from: '2025-06-26', to: '2025-07-03', replaces: got.estimateId });
    expect(renewed.estimateId).toBe(got.estimateId);
    expect(renewed.total.hours).toBe(8 * 24);
    const replaced = await one<{ results: { total: { hours: number } } }>(db, 'select results from solar.estimates where id = $1', [got.estimateId]);
    expect(replaced.results.total.hours).toBe(8 * 24);
  });

  it('compares with a yield estimate: the energy performance index, and the estimate\'s irradiance when no sensor is there', async () => {
    const expected = await storeSeries(db, target('device', system, 'simulated', 'fake 2025-2025'), { quantity_code: 'production_energy', value_kind: 'interval', step: '1 hour', values: hourly('2025-06-25T00:00:00Z', 240, (i) => (sun(i) / 1000) * 10 * 0.8 / 0.95) });
    const poa = await storeSeries(db, target('device', system, 'simulated', 'fake 2025-2025 South'), { quantity_code: 'poa_irradiance', value_kind: 'interval', step: '1 hour', values: hourly('2025-06-25T00:00:00Z', 240, (i) => sun(i) * 1.05) });
    const yieldEstimate = (await db.query<{ id: string }>(`insert into solar.estimates (organisation_id, device_id, provenance, inputs, results) values (object_organisation('device', $1), $1, 'fake 1.0.0', '{"profile": "pvwatts"}', $2::jsonb) returning id`, [system, JSON.stringify({ series_id: expected.seriesId, array_series: { South: { poa_irradiance: poa.seriesId } } })])).rows[0].id;

    const withSensor = await performanceIndicators(db, { deviceId: system, from: '2025-06-26', to: '2025-07-03', yieldEstimateId: yieldEstimate });
    expect(withSensor.irradiance).toBe('measured');
    expect(withSensor.total.energy_performance_index).toBeCloseTo(0.95, 6);

    await db.query(`delete from series where object_id = $1 and kind = 'measured' and quantity_code = 'poa_irradiance'`, [system]);
    const fromEstimate = await performanceIndicators(db, { deviceId: system, from: '2025-06-26', to: '2025-07-03', yieldEstimateId: yieldEstimate });
    expect(fromEstimate.irradiance).toBe('simulated');
    expect(fromEstimate.total.performance_ratio).toBeCloseTo(0.8 / 1.05, 6);
    expect(fromEstimate.total.energy_performance_index).toBeCloseTo(0.95, 6);
    const estimate = await one<{ inputs: Record<string, any> }>(db, 'select inputs from solar.estimates where id = $1', [fromEstimate.estimateId]);
    expect(estimate.inputs.irradiance).toMatchObject({ source: 'simulated', estimate_id: yieldEstimate, series: [{ series_id: poa.seriesId, kwp: 10 }] });
    expect(estimate.inputs.expected).toMatchObject({ estimate_id: yieldEstimate, series_id: expected.seriesId });

    await expect(performanceIndicators(db, { deviceId: system, from: '2025-06-26', to: '2025-07-03', yieldEstimateId: home })).rejects.toThrow(/^estimate_not_of_system/);
    await expect(performanceIndicators(db, { deviceId: system, from: '2024-06-26', to: '2024-07-03', yieldEstimateId: yieldEstimate })).rejects.toThrow(/^period_not_covered/);
  });

  it('weighs the light of the arrays that are built, not of those a design variant adds', async () => {
    const p = await participant(db, { organisation_id: org, name: 'Two roofs', country: 'BE', time_zone: 'UTC', geometry: { type: 'Point', coordinates: [4.35, 50.85] } });
    const id = await insert(db, 'devices', { organisation_id: org, participant_id: p, name: 'Two roofs', device_type: 'solar', rated_power_kw: 10 });
    await db.query('insert into solar.devices (id, kwp_dc) values ($1, 10)', [id]);
    const array = (name: string, kwp: number, variant: string | null = null) => db.query(
      `insert into solar.pv_arrays (organisation_id, device_id, name, azimuth_deg, tilt_deg, mounting, kwp_dc, variant_id) values ($1, $2, $3, 180, 30, 'roof_parallel', $4, $5)`, [org, id, name, kwp, variant]);
    await array('North', 5);
    await array('South', 5);
    // 400 W/m² on the north roof and 800 on the south one: 600 on the system, and 4.8 kWh an hour is a performance ratio of 0.8.
    const light = async (name: string, value: number) => ({ poa_irradiance: (await storeSeries(db, target('device', id, 'simulated', name), { quantity_code: 'poa_irradiance', value_kind: 'interval', step: '1 hour', values: hourly('2025-06-01T00:00:00Z', 24, () => value) })).seriesId });
    const array_series = { North: await light('North', 400), South: await light('South', 800) };
    await storeSeries(db, target('device', id, 'measured'), { quantity_code: 'production_energy', value_kind: 'interval', step: '1 hour', values: hourly('2025-06-01T00:00:00Z', 24, () => 4.8) });
    const yieldEstimateId = await insert(db, 'solar.estimates', { device_id: id, provenance: 'fake 1.0.0', inputs: '{"profile": "pvwatts"}', results: JSON.stringify({ array_series }) });
    const ratio = async () => (await performanceIndicators(db, { deviceId: id, from: '2025-06-01', to: '2025-06-01', yieldEstimateId })).total.performance_ratio;
    expect(await ratio()).toBeCloseTo(0.8, 6);

    // A variant draws a south roof of 40 kWp: nothing on the roof has changed.
    const variant = (await one<{ id: string }>(db, `select solar.create_variant($1, 'A larger south roof') id`, [p])).id;
    await array('South', 40, variant);
    expect(await ratio()).toBeCloseTo(0.8, 6);
  });

  it('leaves out an hour of energy measured in part, and the hour a register falls silent in', async () => {
    // 1 to 3 June 2025 (UTC), 800 W/m² at every hour and 2 kWh a quarter hour: 8 kWh an hour for 10 kWp, a performance ratio of 1.
    const plant = async (name: string, series: Parameters<typeof storeSeries>[2]) => {
      const p = await participant(db, { organisation_id: org, name, country: 'BE', time_zone: 'UTC', geometry: { type: 'Point', coordinates: [4.35, 50.85] } });
      const id = await insert(db, 'devices', { organisation_id: org, participant_id: p, name, device_type: 'solar', rated_power_kw: 10 });
      await db.query('insert into solar.devices (id, kwp_dc) values ($1, 10)', [id]);
      await db.query(`insert into solar.pv_arrays (organisation_id, device_id, name, azimuth_deg, tilt_deg, mounting, kwp_dc) values ($1, $2, 'South', 180, 30, 'roof_parallel', 10)`, [org, id]);
      await storeSeries(db, target('device', id, 'measured'), series);
      await storeSeries(db, target('device', id, 'measured'), { quantity_code: 'poa_irradiance', value_kind: 'interval', step: '1 hour', values: hourly('2025-06-01T00:00:00Z', 72, () => 800) });
      return (await performanceIndicators(db, { deviceId: id, from: '2025-06-01', to: '2025-06-03' })).total;
    };
    const quarters = (n: number, value: (i: number) => number): SeriesPoint[] =>
      Array.from({ length: n }, (_, i) => ({ at: new Date(Date.parse('2025-06-01T00:00:00Z') + i * HOUR / 4).toISOString(), value: value(i) }));

    // One quarter hour missing in each of the first ten hours: 62 whole hours left, never 72 of which ten are short.
    const holes = await plant('Quarter hours', { quantity_code: 'production_energy', value_kind: 'interval', step: '15 minutes', values: quarters(288, () => 2).filter((_, i) => i >= 40 || i % 4 !== 1) });
    expect(holes).toMatchObject({ hours: 62, energy_kwh: 62 * 8, performance_ratio: 1 });

    // A register silent from 10:00 to 15:00 on the first day: its 09:00 hour holds the energy of six, and is left out with the five.
    const register = await plant('Register', { quantity_code: 'production_energy', value_kind: 'cumulative', step: '15 minutes', values: quarters(289, (i) => 1000 + 2 * i).filter((_, i) => i < 40 || i >= 60) });
    expect(register).toMatchObject({ hours: 72 - 6, energy_kwh: 66 * 8, performance_ratio: 1 });
  });

  it('reads the meter and the sensor of the period, when both were replaced', async () => {
    const p = await participant(db, { organisation_id: org, name: 'Replaced', country: 'BE', time_zone: 'UTC', geometry: { type: 'Point', coordinates: [4.35, 50.85] } });
    const id = await insert(db, 'devices', { organisation_id: org, participant_id: p, name: 'Replaced', device_type: 'solar', rated_power_kw: 10 });
    await db.query('insert into solar.devices (id, kwp_dc) values ($1, 10)', [id]);
    // The first meter and sensor speak in May, the ones that replaced them in June: a performance ratio of 0.5, then of 1.
    for (const [name, start, kwh] of [['first', '2025-05-01T00:00:00Z', 4], ['second', '2025-06-01T00:00:00Z', 8]] as const) {
      await storeSeries(db, target('device', id, 'measured', name), { quantity_code: 'production_energy', value_kind: 'interval', step: '1 hour', values: hourly(start, 72, () => kwh) });
      await storeSeries(db, target('device', id, 'measured', name), { quantity_code: 'poa_irradiance', value_kind: 'interval', step: '1 hour', values: hourly(start, 72, () => 800) });
    }
    const ratio = async (from: string, to: string) => (await performanceIndicators(db, { deviceId: id, from, to })).total;
    expect(await ratio('2025-05-01', '2025-05-03')).toMatchObject({ hours: 72, performance_ratio: 0.5 });
    expect(await ratio('2025-06-01', '2025-06-03')).toMatchObject({ hours: 72, performance_ratio: 1 });
    // Over both, each is read for its days: 72 hours at 0.5 and 72 at 1.
    expect(await ratio('2025-05-01', '2025-06-03')).toMatchObject({ hours: 144, energy_kwh: 72 * 12, performance_ratio: 0.75 });
  });

  it('adds up the inverters of a system, and leaves out an hour one of them misses', async () => {
    const p = await participant(db, { organisation_id: org, name: 'Two inverters', country: 'BE', time_zone: 'UTC', geometry: { type: 'Point', coordinates: [4.35, 50.85] } });
    const id = await insert(db, 'devices', { organisation_id: org, participant_id: p, name: 'Two inverters', device_type: 'solar', rated_power_kw: 10 });
    await db.query('insert into solar.devices (id, kwp_dc) values ($1, 10)', [id]);
    const store = (name: string, quantity_code: string, value: number, missing = -1, sourceCode = 'pvgis') =>
      storeSeries(db, { ...target('device', id, 'measured', name), sourceCode }, { quantity_code, value_kind: 'interval', step: '1 hour', values: hourly('2025-06-01T00:00:00Z', 72, () => value).filter((_, i) => i !== missing) });
    const east = await store('east', 'production_energy', 4);
    const west = await store('west', 'production_energy', 4, 30);
    await store('sensor', 'poa_irradiance', 800);
    const both = await performanceIndicators(db, { deviceId: id, from: '2025-06-01', to: '2025-06-03' });
    expect(both.total).toMatchObject({ hours: 71, energy_kwh: 71 * 8, performance_ratio: 1 });
    const { inputs } = await one<{ inputs: Record<string, any> }>(db, 'select inputs from solar.estimates where id = $1', [both.estimateId]);
    expect(inputs.measured.map((s: { series_id: string }) => s.series_id)).toEqual([east.seriesId, west.seriesId]);
    // Another source measures the whole of it: the energy counts once, and nothing is missing.
    await db.query(`insert into sources (code, name) values ('a_portal', 'A portal') on conflict do nothing`);
    await store('whole', 'production_energy', 8, -1, 'a_portal');
    expect((await performanceIndicators(db, { deviceId: id, from: '2025-06-01', to: '2025-06-03' })).total).toMatchObject({ hours: 72, energy_kwh: 72 * 8, performance_ratio: 1 });
  });

  it('reads a system kept by day against the light of its days, in the time zone of the participant', async () => {
    const p = await participant(db, { organisation_id: org, name: 'By day', country: 'BE', time_zone: 'Europe/Brussels', geometry: { type: 'Point', coordinates: [4.35, 50.85] } });
    const plant = async (name: string) => {
      const id = await insert(db, 'devices', { organisation_id: org, participant_id: p, name, device_type: 'solar', rated_power_kw: 10 });
      await db.query('insert into solar.devices (id, kwp_dc) values ($1, 10)', [id]);
      return id;
    };
    const [byDay, byHour, byMonth] = [await plant('Portal'), await plant('Meter'), await plant('Bill')];
    // 28 to 31 March 2025 in Brussels, where the clock changes on the 30th: 24 + 24 + 23 + 24 hours from 27 March 23:00 UTC.
    const light = hourly('2025-03-27T23:00:00Z', 95, (i) => sun(i + 23));
    const energy = light.map(({ at, value }) => ({ at, value: (value / 1000) * 10 * 0.8 }));
    const starts = ['2025-03-27T23:00:00.000Z', '2025-03-28T23:00:00.000Z', '2025-03-29T23:00:00.000Z', '2025-03-30T22:00:00.000Z', '2025-03-31T22:00:00.000Z'];
    const days = starts.slice(0, 4).map((at, d) => ({ at, value: energy.filter((e) => e.at >= at && e.at < starts[d + 1]).reduce((s, e) => s + e.value, 0) }));
    const keep = (id: string, quantity_code: string, step: string, values: SeriesPoint[]) => storeSeries(db, target('device', id, 'measured'), { quantity_code, value_kind: 'interval', step, values });
    await keep(byDay, 'production_energy', '1 day', days);
    await keep(byHour, 'production_energy', '1 hour', energy);
    await keep(byDay, 'poa_irradiance', '1 hour', light);
    await keep(byHour, 'poa_irradiance', '1 hour', light);
    const of = (deviceId: string) => performanceIndicators(db, { deviceId, from: '2025-03-28', to: '2025-03-31' });

    const read = await of(byDay);
    expect(read.total.performance_ratio).toBeCloseTo(0.8, 6);
    // The same figures as the same system kept by the hour.
    const same = (await of(byHour)).total;
    expect(read.total.hours).toBe(95);
    expect(same.hours).toBe(95);
    for (const k of ['energy_kwh', 'irradiation_kwh_m2', 'final_yield_h', 'reference_yield_h'] as const) expect(read.total[k]).toBeCloseTo(same[k], 5);
    const { inputs } = await one<{ inputs: Record<string, any> }>(db, 'select inputs from solar.estimates where id = $1', [read.estimateId]);
    expect(inputs.conventions.step).toBe('1 day');

    // An hour of light missing on the 29th: the day is left out, its energy with it.
    await db.query(`delete from series_values where at = '2025-03-29T12:00:00Z' and series_id in (select id from series where object_id = $1 and quantity_code = 'poa_irradiance')`, [byDay]);
    const holed = (await of(byDay)).total;
    expect(holed.hours).toBe(71);
    expect(holed.performance_ratio).toBeCloseTo(0.8, 6);

    // The source of the hours gives the days as well: one energy, read by the hour.
    await storeSeries(db, target('device', byHour, 'measured', 'by day'), { quantity_code: 'production_energy', value_kind: 'interval', step: '1 day', values: days });
    expect((await of(byHour)).total).toEqual(same);

    await keep(byMonth, 'production_energy', '1 month', [{ at: '2025-02-28T23:00:00.000Z', value: 900 }]);
    await keep(byMonth, 'poa_irradiance', '1 hour', light);
    await expect(performanceIndicators(db, { deviceId: byMonth, from: '2025-03-01', to: '2025-03-31' })).rejects.toThrow(/^series_step_too_long/);
  });

  it('needs the time zone of the participant', async () => {
    const other = await participant(db, { organisation_id: org, name: 'No zone', country: 'BE', geometry: { type: 'Point', coordinates: [4.35, 50.85] } });
    const device = await insert(db, 'devices', { organisation_id: org, participant_id: other, name: 'PV', device_type: 'solar', rated_power_kw: 3 });
    await db.query('insert into solar.devices (id, kwp_dc) values ($1, 3)', [device]);
    await expect(performanceIndicators(db, { deviceId: device, from: '2025-06-01', to: '2025-06-30' })).rejects.toThrow(/^time_zone_required/);
  });
});
