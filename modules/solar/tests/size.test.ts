// To size is one gesture: solar.size(participant, criterion, bounds). A
// participant with no PV yet consumes 1 kWh an hour; one kWp produces
// 0.5 kWh an hour from 8 to 16. The sweep finds the power each criterion of
// the core's vocabulary asks for, within a stated maximum or the roof of the
// building module, and writes it as an estimate about the participant.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { freshDatabase, insert, one, organisation } from '../../../tests/helpers/db.js';
import { size, type SizingRequest } from '../src/size.js';

let db: PGlite;
let org: string;
let home: string;
let consumptionSeries: string;
let shapeSeries: string;
const hours = Array.from({ length: 48 }, (_, h) => new Date(Date.UTC(2026, 5, 1, h)).toISOString());
let base: Omit<SizingRequest, 'criterion'>;
const economics = { offtakePricePerKwh: 0.25, injectionPricePerKwh: 0.05, costPerKwp: 1000, horizonYears: 20, discountRate: 0.04, currency: 'EUR' };

beforeAll(async () => {
  db = await freshDatabase(['solar', 'actions', 'consumption', 'building']);
  org = await organisation(db, 'A sizing office');
  const project = await insert(db, 'projects', { organisation_id: org, name: 'Roof study', kind: 'pv_roof', country: 'BE' });
  home = (await one<{ id: string }>(db, `select join_project($1, 'House', '{"country": "BE"}') id`, [project])).id;
  const reference = (await one<{ id: string }>(db, `select join_project($1, 'Reference', '{"country": "BE"}', 'producer') id`, [project])).id;
  const pv = (await one<{ id: string }>(db, `select install_device($1, 'solar', 'Reference array', p_rated_power_kw => 1) id`, [reference])).id;
  const store = (object: Record<string, unknown>, values: number[]) =>
    one<{ series_id: string }>(db, `select series_id from store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`, [hours, values, JSON.stringify(object)]);
  shapeSeries = (await store({ object_kind: 'device', object_id: pv, quantity_code: 'production_energy', step: '1 hour' },
    hours.map((_, h) => (h % 24 >= 8 && h % 24 < 16 ? 0.5 : 0)))).series_id;
  consumptionSeries = (await store({ object_kind: 'participant', object_id: home, quantity_code: 'consumption_energy', step: '1 hour' }, hours.map(() => 1))).series_id;
  base = { participantId: home, from: hours[0], to: '2026-06-03T00:00:00.000Z', step: '1 hour', shape: { seriesId: shapeSeries, kwp: 1 }, bounds: { maxKwp: 10, source: 'the owner' } };
});

afterAll(async () => {
  await db.close();
});

describe('solar.size()', () => {
  it('meets a target self-consumption rate, and writes the sizing as an estimate about the participant', async () => {
    const r = await size(db, { ...base, criterion: 'self_consumption_rate', target: 0.8 });
    expect(r.recommended!.kwp).toBeCloseTo(2.5, 6);
    expect(r.recommended!.selfConsumptionRate).toBeCloseTo(0.8, 4);
    expect(r.curve).toHaveLength(100);
    expect(r.limit).toEqual({ maxKwp: 10, by: 'stated', source: 'the owner' });
    const row = await one<{ kind: string; participant_id: string; device_id: string | null; provenance: string; inputs: Record<string, any> }>(db,
      'select kind, participant_id, device_id, provenance, inputs from solar.estimates where id = $1', [r.estimateId]);
    expect(row).toMatchObject({ kind: 'sizing', participant_id: home, device_id: null, provenance: 'solar-size-0.6.0' });
    expect(row.inputs).toMatchObject({ criterion: { code: 'self_consumption_rate', aim: 'target', target: 0.8 }, production_shape: { series_id: shapeSeries, kwp: 1 }, consumption: { series: { [consumptionSeries]: 'measured' }, kwh: 48 } });
  });

  it('meets a target self-sufficiency, the largest power the limit allows, and the best net present value', async () => {
    expect((await size(db, { ...base, criterion: 'self_sufficiency', target: 0.25 })).recommended!.kwp).toBeCloseTo(1.5, 6);
    expect((await size(db, { ...base, criterion: 'max_power' })).recommended!.kwp).toBe(10);
    // Each kWp self-consumed earns more than it costs, each kWp injected less: 2 kWp.
    const npv = await size(db, { ...base, criterion: 'net_present_value', economics });
    expect(npv.recommended!.kwp).toBeCloseTo(2, 6);
    expect(npv.recommended!.netPresentValue).toBeGreaterThan(0);
    const payback = await size(db, { ...base, criterion: 'payback', economics });
    expect(payback.recommended!.paybackYears).toBeCloseTo(2.74, 2);
  });

  it('recommends no power when none is worth building, and says why', async () => {
    // A kWp all consumed on the spot saves 365.25 a year: 20 000 are not covered in 20 years.
    const dear = { ...economics, costPerKwp: 20_000 };
    const npv = await size(db, { ...base, criterion: 'net_present_value', economics: dear });
    expect(npv.recommended).toBeNull();
    expect(npv.reason).toMatch(/^no_power_pays_back: .* positive net present value/);
    expect(npv.curve).toHaveLength(100);
    expect(npv.curve.every((p) => p.netPresentValue! < 0)).toBe(true);
    const row = await one<{ results: Record<string, any> }>(db, 'select results from solar.estimates where id = $1', [npv.estimateId]);
    expect(row.results).toMatchObject({ recommended: null, reason: npv.reason });
    // They are in 55 years, which the payback says; an energy worth nothing never covers them.
    const slow = await size(db, { ...base, criterion: 'payback', economics: dear });
    expect(slow.reason).toBeNull();
    expect(slow.recommended!.paybackYears).toBeCloseTo(54.76, 1);
    const never = await size(db, { ...base, criterion: 'payback', economics: { ...economics, offtakePricePerKwh: 0, injectionPricePerKwh: 0 } });
    expect(never.recommended).toBeNull();
    expect(never.reason).toMatch(/^no_power_pays_back: .* within 100 years/);
    // Any other criterion recommends the power it asks for, whatever it costs.
    expect(await size(db, { ...base, criterion: 'max_power', economics: dear })).toMatchObject({ reason: null, recommended: { kwp: 10 } });
  });

  it('finds a power worth building below the first of the sweep', async () => {
    // Up to 1000 kWp the sweep starts at 10, which loses money when what is injected earns nothing; 2 kWp does not.
    const r = await size(db, { ...base, bounds: { maxKwp: 1000 }, criterion: 'net_present_value', economics: { ...economics, injectionPricePerKwh: 0 } });
    expect(r.curve[0]!.netPresentValue).toBeLessThan(0);
    expect(r.recommended!.kwp).toBe(2);
    expect(r.recommended!.netPresentValue).toBeGreaterThan(0);
  });

  it('reads the limit from the roof faces of the participant, the power a square metre carries a parameter', async () => {
    const building = await insert(db, 'building.buildings', { organisation_id: org, participant_id: home, name: 'House' });
    await insert(db, 'building.surfaces', { organisation_id: org, building_id: building, name: 'South roof', kind: 'roof', area_m2: 40 });
    await expect(size(db, { ...base, bounds: undefined, criterion: 'max_power' })).rejects.toThrow(/parameter_missing: pv_power_per_area/);
    await db.query(`select set_attribute('organisation', $1, 'pv_power_per_area', '0.2'::jsonb, null, null, 'installer datasheets')`, [org]);
    const r = await size(db, { ...base, bounds: undefined, criterion: 'max_power' });
    expect(r.limit).toMatchObject({ maxKwp: 8, by: 'roof', roof_m2: 40, per_area: { value: 0.2, level: 'organisation' } });
    expect(r.recommended!.kwp).toBe(8);
  });

  it('counts the ageing of the modules in the payback and the net present value, year after year', async () => {
    // 2 kWp produce 1 kWh an hour from 8 to 16, all consumed on the spot:
    // 16 kWh over two days at 0.25, 730.5 a year, falling 0.5 % a year.
    const capped = { ...base, bounds: { maxKwp: 2, source: 'the owner' }, criterion: 'max_power' };
    const aged = await size(db, { ...capped, economics: { ...economics, degradationPctPerYear: 0.5 } });
    const first = (16 * 0.25 * 365.25) / 2;
    const npv = Array.from({ length: 20 }, (_, i) => (first * 0.995 ** i) / 1.04 ** (i + 1)).reduce((a, b) => a + b, -2000);
    expect(aged.recommended!.kwp).toBe(2);
    expect(aged.recommended!.netPresentValue).toBeCloseTo(npv, 1);
    // Two years bring 1457.35, the third 723.2 of which 542.65 are still owed.
    expect(aged.recommended!.paybackYears).toBeCloseTo(2.75, 2);
    expect(aged.warnings).toEqual([]);

    const flat = await size(db, { ...capped, economics });
    expect(flat.recommended!.paybackYears).toBeCloseTo(2.74, 2);
    expect(flat.recommended!.netPresentValue!).toBeGreaterThan(aged.recommended!.netPresentValue!);
    expect(flat.warnings).toEqual([expect.stringMatching(/^degradation_not_counted/)]);
    const row = await one<{ inputs: Record<string, any>; results: Record<string, any> }>(db, 'select inputs, results from solar.estimates where id = $1', [aged.estimateId]);
    expect(row.inputs.economics).toMatchObject({ degradationPctPerYear: 0.5 });
    expect(row.results.warnings).toEqual([]);

    // Past 2 kWp, the share consumed on the spot grows as the output falls:
    // the best net present value moves up, never down.
    const best = await size(db, { ...base, criterion: 'net_present_value', economics: { ...economics, degradationPctPerYear: 2 } });
    expect(best.recommended!.kwp).toBeGreaterThanOrEqual(2);
    await expect(size(db, { ...capped, economics: { ...economics, degradationPctPerYear: 50 } })).rejects.toThrow(/^degradation_out_of_range/);
  });

  it('scales the gains to a year by the steps it reads, and says how many it did without', async () => {
    // The same house, its meter silent on the second day: the day that is
    // read earns what each of the two days earned.
    const silent = (await one<{ id: string }>(db, `select join_project((select project_id from participants where id = $1), 'Silent a day', '{"country": "BE"}') id`, [home])).id;
    await one(db, `select series_id from store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`,
      [hours.slice(0, 24), Array(24).fill(1), JSON.stringify({ object_kind: 'participant', object_id: silent, quantity_code: 'consumption_energy', step: '1 hour' })]);
    const asked = { ...base, criterion: 'net_present_value', economics: { ...economics, degradationPctPerYear: 0.5 } };
    const whole = await size(db, asked);
    const half = await size(db, { ...asked, participantId: silent });
    expect(half.recommended!.kwp).toBe(whole.recommended!.kwp);
    expect(half.recommended!.netPresentValue).toBeCloseTo(whole.recommended!.netPresentValue!, 2);
    expect(half.recommended!.paybackYears).toBe(whole.recommended!.paybackYears);
    expect(half.recommended!.productionKwh).toBeCloseTo(whole.recommended!.productionKwh / 2, 3);
    expect(whole.warnings).toEqual([]);
    expect(half.warnings).toEqual([expect.stringMatching(/^steps_missing: 24 of the 48 steps/)]);
    const row = await one<{ inputs: Record<string, any> }>(db, 'select inputs from solar.estimates where id = $1', [half.estimateId]);
    expect(row.inputs.period).toMatchObject({ steps: 24, steps_missing: 24 });
  });

  it('counts the days and the months of the place, and misses none where none is missing', async () => {
    // Every hour of 2026 in Brussels, 1 kWh consumed and 0.1 kWh a kWp produced.
    const project = (await one<{ id: string }>(db, 'select project_id id from participants where id = $1', [home])).id;
    const place = (name: string) => insert(db, 'participants', { organisation_id: org, project_id: project, name, country: 'BE', time_zone: 'Europe/Brussels' });
    const year = await place('A year');
    const pv = (await one<{ id: string }>(db, `select install_device($1, 'solar', 'A year of sun', p_rated_power_kw => 1) id`, [await place('A reference year')])).id;
    const at = Array.from({ length: 8760 }, (_, h) => new Date(Date.parse('2025-12-31T23:00:00Z') + h * 3_600_000).toISOString());
    const keep = async (object: Record<string, unknown>, value: number) => (await one<{ id: string }>(db, `select series_id id from store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`,
      [at, at.map(() => value), JSON.stringify({ ...object, step: '1 hour' })])).id;
    await keep({ object_kind: 'participant', object_id: year, quantity_code: 'consumption_energy' }, 1);
    const shape = { seriesId: await keep({ object_kind: 'device', object_id: pv, quantity_code: 'production_energy' }, 0.1), kwp: 1 };
    const sized = (step: string, from: string, to: string) => size(db, { ...base, participantId: year, shape, step, from, to, bounds: { maxKwp: 2 }, criterion: 'max_power', economics: { ...economics, degradationPctPerYear: 0.5 } });
    const hourly = await sized('1 hour', '2025-12-31T23:00:00Z', '2026-12-31T23:00:00Z');
    const monthly = await sized('1 month', '2025-12-31T23:00:00Z', '2026-12-31T23:00:00Z');
    expect(monthly.warnings).toEqual([]);
    expect(monthly.recommended!.netPresentValue).toBeCloseTo(hourly.recommended!.netPresentValue!, 1);
    // October has 31 days, one of them of 25 hours.
    expect((await sized('1 day', '2026-09-30T22:00:00Z', '2026-10-31T23:00:00Z')).warnings).toEqual([]);
  });

  it('leaves out a step one of its series misses or holds in part, never taken for a smaller one', async () => {
    // Two meters of 0.5 kWh an hour, in quarter hours: one lacks a quarter of
    // the first hour, the other is silent over the third.
    const two = (await one<{ id: string }>(db, `select join_project((select project_id from participants where id = $1), 'Two meters', '{"country": "BE"}') id`, [home])).id;
    const quarters = Array.from({ length: 96 }, (_, q) => new Date(Date.UTC(2026, 5, 1, 0, 15 * q)).toISOString());
    for (const [n, lost] of [[1, [2]], [2, [8, 9, 10, 11]]] as const) {
      const meter = (await one<{ id: string }>(db, `select declare_meter($1, $2, 'gs1_gsrn') id`, [two, `54144800000000050${n}`])).id;
      const kept = quarters.filter((_, q) => !(lost as readonly number[]).includes(q));
      await one(db, `select series_id from store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`,
        [kept, kept.map(() => 0.125), JSON.stringify({ object_kind: 'meter', object_id: meter, quantity_code: 'consumption_energy', step: '15 minutes' })]);
    }
    const r = await size(db, { ...base, to: hours[24], participantId: two, criterion: 'max_power' });
    const row = await one<{ inputs: Record<string, any> }>(db, 'select inputs from solar.estimates where id = $1', [r.estimateId]);
    expect(row.inputs.period).toMatchObject({ steps: 22, steps_missing: 2 });
    expect(row.inputs.consumption.kwh).toBe(22);
    expect(Object.keys(row.inputs.consumption.series)).toHaveLength(2);
  });

  it('leaves out the step a register falls silent in, whose increment is that of the whole silence', async () => {
    // 1 kWh an hour on a register read every quarter hour, silent from 09:45 to 13:00.
    const place = (await one<{ id: string }>(db, `select join_project((select project_id from participants where id = $1), 'A register', '{"country": "BE"}') id`, [home])).id;
    const meter = (await one<{ id: string }>(db, `select declare_meter($1, '541448000000000503', 'gs1_gsrn') id`, [place])).id;
    const read = Array.from({ length: 97 }, (_, q) => q).filter((q) => q <= 39 || q >= 52);
    await one(db, `select series_id from store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`,
      [read.map((q) => new Date(Date.UTC(2026, 5, 1, 0, 15 * q)).toISOString()), read.map((q) => 500 + q / 4),
        JSON.stringify({ object_kind: 'meter', object_id: meter, quantity_code: 'consumption_energy', value_kind: 'cumulative', step: '15 minutes' })]);
    const r = await size(db, { ...base, to: hours[24], participantId: place, criterion: 'max_power' });
    const row = await one<{ inputs: Record<string, any> }>(db, 'select inputs from solar.estimates where id = $1', [r.estimateId]);
    // 09:00 held the 4 kWh of 09:00 to 13:00; it is left out with 10:00, 11:00 and 12:00.
    expect(row.inputs.period).toMatchObject({ steps: 20, steps_missing: 4 });
    expect(row.inputs.consumption.kwh).toBe(20);
  });

  it('refuses a curve kept by a longer step than the one asked, which says nothing of what is within', async () => {
    const asked = { ...base, criterion: 'payback', economics };
    // Hourly curves by the quarter hour: one step in four would be read, and its gains scaled to a year four times over.
    await expect(size(db, { ...asked, step: '15 minutes' })).rejects.toThrow(/^series_step_too_long: .* is kept by 01:00:00/);
    // A consumption kept by day, by the hour: the day would stand whole at midnight, against no sun.
    const daily = (await one<{ id: string }>(db, `select join_project((select project_id from participants where id = $1), 'Read by day', '{"country": "BE"}') id`, [home])).id;
    await one(db, `select series_id from store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`,
      [[hours[0], hours[24]], [24, 24], JSON.stringify({ object_kind: 'participant', object_id: daily, quantity_code: 'consumption_energy', step: '1 day' })]);
    await expect(size(db, { ...asked, participantId: daily })).rejects.toThrow(/^series_step_too_long: the consumption series .* is kept by 1 day/);
    // By a longer step than its series, a sizing reads the whole of each.
    expect((await size(db, { ...asked, step: '2 hours' })).recommended!.paybackYears).toBeCloseTo(2.74, 2);
  });

  it('refuses by name what it cannot size', async () => {
    await expect(size(db, { ...base, criterion: 'cheapest' })).rejects.toThrow(/^sizing_criterion_unknown/);
    await expect(size(db, { ...base, criterion: 'self_consumption_rate' })).rejects.toThrow(/^target_required/);
    await expect(size(db, { ...base, criterion: 'payback' })).rejects.toThrow(/^economics_required/);
    const other = (await one<{ id: string }>(db, `select join_project((select project_id from participants where id = $1), 'Shed', '{"country": "BE"}') id`, [home])).id;
    await expect(size(db, { ...base, participantId: other, criterion: 'max_power' })).rejects.toThrow(/^consumption_curve_missing/);
    await expect(db.query(`insert into solar.estimates (participant_id, kind, provenance, inputs, results) values ($1, 'yield', 'x', '{}', '{}')`, [home]))
      .rejects.toThrow(/estimates_kind_of_subject/);
  });

  it('reads the same criteria as every module that sizes, from the core', async () => {
    const codes = await db.query<{ code: string }>('select code from sizing_criteria order by code');
    expect(codes.rows.map((r) => r.code)).toEqual(['max_power', 'net_present_value', 'payback', 'self_consumption_rate', 'self_sufficiency']);
  });
});
