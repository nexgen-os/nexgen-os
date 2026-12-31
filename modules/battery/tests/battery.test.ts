// The `battery` module on a database: a household with PV and a battery, a
// shared battery of a community on the surplus and residual of its
// sharing, a battery run for arbitrage on a price series, the sizing of a
// battery for a criterion, and what each refuses by name.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { store } from '@nexgen-os/core';
import { USER_A, USER_B, asUser, freshDatabase, insert, one, organisation } from '../../../tests/helpers/db.js';
import { dispatch, size } from '../src/estimates.js';

let db: PGlite;
let org: string;
let home: string;
let battery: string;
let community: string;

const FROM = '2026-06-01T00:00:00.000Z';
const TO = '2026-06-02T00:00:00.000Z';
const hours = (values: Record<number, number>) => Array.from({ length: 24 }, (_, h) => values[h] ?? 0);
const at = (h: number) => new Date(Date.parse(FROM) + h * 3_600_000).toISOString();
const points = (values: number[]) => values.map((value, h) => ({ at: at(h), value }));
/** A sunny day: 4 kWh an hour from 10:00 to 14:00 UTC, 3 kWh an hour of evening load from 18:00 to 22:00. */
const SUN = hours({ 10: 4, 11: 4, 12: 4, 13: 4 });
const EVENING = hours({ 18: 3, 19: 3, 20: 3, 21: 3 });

async function series(objectKind: string, objectId: string, quantity: string, values: number[]): Promise<string> {
  return (await store(db, { object_kind: objectKind, object_id: objectId, quantity_code: quantity, kind: 'measured', value_kind: 'interval', step: '1 hour' }, points(values))).seriesId;
}

async function place(project: string, name: string, fields: Record<string, unknown> = {}): Promise<string> {
  return insert(db, 'participants', { organisation_id: org, project_id: project, name, country: 'BE', time_zone: 'Europe/Brussels', segment: 'individual', ...fields });
}

async function attribute(kind: string, id: string, property: string, value: number): Promise<void> {
  await db.query(`select set_attribute($1, $2, $3, $4::jsonb, null, null, 'assumptions of the study')`, [kind, id, property, JSON.stringify(value)]);
}

async function newBattery(participant: string, name: string, fields: Record<string, unknown>, ratedPowerKw: number | null = 5): Promise<string> {
  const id = (await one<{ id: string }>(db, `select install_device($1, 'battery', $2, null, $3, '2026-01-01') id`, [participant, name, ratedPowerKw])).id;
  await insert(db, 'battery.devices', { id, ...fields });
  return id;
}

beforeAll(async () => {
  db = await freshDatabase(['grid', 'battery'], ['be']);
  await db.query('insert into auth.users (id) values ($1), ($2) on conflict do nothing', [USER_A, USER_B]);
  org = await organisation(db, 'A study office', USER_A);
  await organisation(db, 'Another company', USER_B);
  // The organisation's assumptions: they come before the pack's.
  await attribute('organisation', org, 'battery_c_rate', 0.5);
  await attribute('organisation', org, 'round_trip_efficiency', 0.9);
  await attribute('organisation', org, 'energy_price_household', 200);
  await attribute('organisation', org, 'grid_fees_and_taxes', 100);
  await attribute('organisation', org, 'injection_price_reference', 50);

  const project = await insert(db, 'projects', { organisation_id: org, name: 'A home', kind: 'individual_self_consumption', country: 'BE' });
  home = await place(project, 'Household');
  await series('participant', home, 'production_energy', SUN);
  await series('participant', home, 'consumption_energy', EVENING);
  battery = await newBattery(home, 'Home battery', { usable_capacity_kwh: 10, round_trip_efficiency: 1 });

  community = await insert(db, 'projects', { organisation_id: org, name: 'A street', kind: 'collective_self_consumption', country: 'BE' });
});

afterAll(async () => {
  await db.close();
});

describe('a battery and its figures', () => {
  it('says each figure it reads and where it came from: the device, its rated power', async () => {
    const of = (await one<{ b: Record<string, any> }>(db, 'select battery.battery_of($1) b', [battery])).b;
    expect(of.usable_capacity_kwh).toEqual({ value: 10, level: 'device' });
    expect(of.charge_power_kw).toEqual({ value: 5, level: 'rated_power' });
    expect(of.round_trip_efficiency).toEqual({ value: 1, level: 'device' });
    expect([of.min_charge_level, of.max_charge_level, of.objective, of.perimeter]).toEqual([0, 100, 'self_consumption', 'site']);
  });

  it('reads its product, then the C-rate and the efficiency parameter_of() resolves', async () => {
    const product = await insert(db, 'products', { organisation_id: org, device_type: 'battery', manufacturer: 'Generic', model: 'B5', unit_capacity_kwh: 5 });
    await insert(db, 'battery.products', { id: product, round_trip_efficiency: 0.95, cycle_life: 6000, discharge_power_kw: 2 });
    const id = (await one<{ id: string }>(db, `select install_device($1, 'battery', 'Two units', $2, null, null, null, 2) id`, [home, product])).id;
    await insert(db, 'battery.devices', { id, objective: 'peak_shaving', peak_threshold_kw: 3, perimeter: 'project' });
    const of = (await one<{ b: Record<string, any> }>(db, 'select battery.battery_of($1) b', [id])).b;
    expect(of.usable_capacity_kwh).toMatchObject({ value: 10, level: 'product' });
    expect(of.discharge_power_kw).toMatchObject({ value: 4, level: 'product' });
    // Neither the device, nor its product, nor a rated power gives its charge power: its capacity at its C-rate.
    expect(of.charge_power_kw).toMatchObject({ value: 5, level: 'c_rate', c_rate: { value: 0.5, level: 'organisation' } });
    expect(of.round_trip_efficiency).toMatchObject({ value: 0.95, level: 'product' });
    expect(of.cycle_life).toBe(6000);
    await db.query('delete from devices where id = $1', [id]);

    const bare = await newBattery(home, 'Bare', { usable_capacity_kwh: 8 }, null);
    const b = (await one<{ b: Record<string, any> }>(db, 'select battery.battery_of($1) b', [bare])).b;
    expect(b.charge_power_kw).toMatchObject({ value: 4, level: 'c_rate' });
    expect(b.round_trip_efficiency).toMatchObject({ value: 0.9, level: 'organisation' });
    await db.query('delete from devices where id = $1', [bare]);
  });

  it('refuses by name what it cannot say', async () => {
    const undescribed = (await one<{ id: string }>(db, `select install_device($1, 'battery', 'Undescribed', null, 5) id`, [home])).id;
    await expect(db.query('select battery.battery_of($1)', [undescribed])).rejects.toThrow(/battery_not_described/);
    await insert(db, 'battery.devices', { id: undescribed, perimeter: 'project' });
    await expect(db.query('select battery.battery_of($1)', [undescribed])).rejects.toThrow(/capacity_required/);
    await db.query('delete from devices where id = $1', [undescribed]);
    const pv = (await one<{ id: string }>(db, `select install_device($1, 'solar', 'Roof', null, 6) id`, [home])).id;
    await expect(insert(db, 'battery.devices', { id: pv })).rejects.toThrow(/device_type_mismatch/);
    await expect(db.query(`update battery.devices set objective = 'spot' where id = $1`, [battery])).rejects.toThrow(/foreign key/);
    await expect(db.query('update battery.devices set min_charge_level = 90, max_charge_level = 80 where id = $1', [battery])).rejects.toThrow(/devices_charge_levels/);
    await db.query('delete from devices where id = $1', [pv]);
  });

  it('reads the C-rate and the efficiency the module publishes for every country, cited, unless a level above says otherwise', async () => {
    const other = await organisation(db, 'Without assumptions', USER_A);
    const p = await insert(db, 'projects', { organisation_id: other, name: 'Elsewhere', country: 'BE' });
    const somebody = await insert(db, 'participants', { organisation_id: other, project_id: p, name: 'Somebody', country: 'BE' });
    const id = (await one<{ id: string }>(db, `select install_device($1, 'battery', 'Bare', null, null) id`, [somebody])).id;
    await insert(db, 'battery.devices', { id, usable_capacity_kwh: 10 });
    const b = (await one<{ b: Record<string, any> }>(db, 'select battery.battery_of($1) b', [id])).b;
    expect(b.charge_power_kw).toMatchObject({ value: 4, level: 'c_rate', c_rate: { value: 0.4, level: 'generic', published_by: 'battery', source_code: 'atb_2025_residential_battery' } });
    expect(b.round_trip_efficiency).toMatchObject({ value: 0.85, level: 'generic', source_code: 'atb_2025_residential_battery' });
    // A country whose pack decides nothing of a battery reads the same
    // technology figure; an organisation that says otherwise wins.
    await db.query(`insert into countries (code, name, currency, time_zones, region_level, published_by) values ('ZZ', 'Testland', 'EUR', '{UTC}', 'region', 'pack:zz')`);
    const nowhere = await insert(db, 'participants', { organisation_id: other, project_id: p, name: 'Nowhere', country: 'ZZ' });
    const lost = (await one<{ id: string }>(db, `select install_device($1, 'battery', 'Lost', null, null) id`, [nowhere])).id;
    await insert(db, 'battery.devices', { id: lost, usable_capacity_kwh: 10 });
    expect((await one<{ b: Record<string, any> }>(db, 'select battery.battery_of($1) b', [lost])).b.charge_power_kw).toMatchObject({ value: 4, c_rate: { level: 'generic' } });
    await db.query(`select set_attribute('organisation', $1, 'battery_c_rate', '0.5'::jsonb, null, 'atb_2025_residential_battery')`, [other]);
    expect((await one<{ b: Record<string, any> }>(db, 'select battery.battery_of($1) b', [lost])).b.charge_power_kw).toMatchObject({ value: 5, c_rate: { level: 'organisation' } });
    // What nobody decided stays refused by name.
    await expect(db.query(`select parameter_of('device', $1, 'battery_cost')`, [lost])).rejects.toThrow(/parameter_missing: battery_cost/);
  });
});

describe('dispatch() on a participant\'s place', () => {
  it('records an estimate of the battery with its inputs, its results and its series', async () => {
    const [r] = await dispatch(db, { perimeter: { kind: 'participant', id: home }, from: FROM, to: TO });
    expect(r.deviceId).toBe(battery);
    expect(r.indicators).toMatchObject({ charge_kwh: 10, discharge_kwh: 10, cycles: 1, self_consumption_rate_with: 0.625, offtake_with_kwh: 2, injection_with_kwh: 6 });
    // 10 kWh not taken at 200 + 100 per MWh, 10 kWh not injected at 50: 3 − 0.5.
    expect(r.savings).toBe(2.5);
    const e = await one<{ device_id: string; participant_id: string | null; provenance: string; inputs: any; results: any; organisation_id: string }>(
      db, 'select * from battery.estimates where id = $1', [r.estimateId]);
    expect([e.device_id, e.participant_id, e.organisation_id, e.provenance]).toEqual([battery, null, org, 'battery-dispatch-0.3.6']);
    expect(e.inputs.period).toEqual({ from: FROM, to: TO, step: '01:00:00', intervals: 24 });
    expect(e.inputs.battery.usable_capacity_kwh).toEqual({ value: 10, level: 'device' });
    expect(e.inputs.prices.read.energy_price_household).toMatchObject({ value: 200, level: 'organisation' });
    expect(e.results).toMatchObject({ savings: 2.5, currency: 'EUR', converged: true, start_level_kwh: 0 });
    const written = await db.query<{ quantity_code: string; kind: string; object_id: string; total: number }>(
      `select se.quantity_code, se.kind, se.object_id, sum(v.value) total from series se join series_values v on v.series_id = se.id
        where se.source = $1 group by 1, 2, 3 order by 1`, [`battery.estimates:${r.estimateId}`]);
    expect(written.rows).toEqual([
      { quantity_code: 'battery_charge_energy', kind: 'simulated', object_id: battery, total: 10 },
      { quantity_code: 'battery_discharge_energy', kind: 'simulated', object_id: battery, total: 10 },
      { quantity_code: 'charge_level', kind: 'simulated', object_id: battery, total: expect.any(Number) },
    ]);
    const level = await one<{ value: number }>(db, 'select v.value from series_values v where v.series_id = $1 and v.at = $2', [r.series.level, at(18)]);
    expect(level.value).toBe(100);
  });

  it('chains a second battery after the first, and says so', async () => {
    const second = await newBattery(home, 'Second battery', { usable_capacity_kwh: 10, round_trip_efficiency: 1 });
    const [a, b] = await dispatch(db, { perimeter: { kind: 'participant', id: home }, from: FROM, to: TO });
    expect([a.deviceId, b.deviceId]).toEqual([battery, second]);
    expect(b.indicators).toMatchObject({ production_kwh: 6, consumption_kwh: 2, discharge_kwh: 2 });
    const inputs = (await one<{ inputs: any }>(db, 'select inputs from battery.estimates where id = $1', [b.estimateId])).inputs;
    expect(inputs.chain).toEqual({ position: 2, of: 2, after: [battery] });
    await db.query(`update devices set status = 'out_of_service' where id = $1`, [second]);
  });

  it('reads what the curve and the indicators of a participant read: every PV system, never the sub-meter of a device', async () => {
    const project = await insert(db, 'projects', { organisation_id: org, name: 'Two roofs', country: 'BE' });
    const twoRoofs = await place(project, 'Two roofs');
    const device = async (type: string, name: string) => (await one<{ id: string }>(db, `select install_device($1, $2, $3, null, 5) id`, [twoRoofs, type, name])).id;
    // The sun of the household on two systems, half each; the consumption estimated, a heat pump measured beside it.
    const half = SUN.map((v) => v / 2);
    const east = await series('device', await device('solar', 'East'), 'production_energy', half);
    const west = await series('device', await device('solar', 'West'), 'production_energy', half);
    const bill = (await store(db, { object_kind: 'participant', object_id: twoRoofs, quantity_code: 'consumption_energy', kind: 'simulated', value_kind: 'interval', step: '1 hour', source: `consumption.estimates:${twoRoofs}` }, points(EVENING))).seriesId;
    await series('device', await device('heat_pump', 'Heat pump'), 'consumption_energy', hours({ 18: 0.5 }));
    await newBattery(twoRoofs, 'Its battery', { usable_capacity_kwh: 10, round_trip_efficiency: 1 });

    const [r] = await dispatch(db, { perimeter: { kind: 'participant', id: twoRoofs }, from: FROM, to: TO });
    // The figures of the household with the same sun and the same evening.
    expect(r.indicators).toMatchObject({ production_kwh: 16, consumption_kwh: 12, charge_kwh: 10, discharge_kwh: 10, self_consumption_rate_with: 0.625 });
    expect(r.savings).toBe(2.5);
    const inputs = (await one<{ inputs: any }>(db, 'select inputs from battery.estimates where id = $1', [r.estimateId])).inputs;
    expect(inputs.series).toEqual({ production: [east, west].sort(), consumption: bill, prices: null });

    // One system silent at noon: the other is not the whole.
    await db.query(`delete from series_values where series_id = $1 and at = $2`, [west, at(12)]);
    await expect(dispatch(db, { perimeter: { kind: 'participant', id: twoRoofs }, from: FROM, to: TO })).rejects.toThrow(/^series_incomplete: .* 1 of the 24/);
  });

  it('reads an estimated day around the hours a later estimate covers', async () => {
    const project = await insert(db, 'projects', { organisation_id: org, name: 'A billed home', country: 'BE' });
    const billed = await place(project, 'Billed home');
    await series('participant', billed, 'production_energy', SUN);
    const estimate = async (source: string, values: { at: string; value: number }[]) =>
      (await store(db, { object_kind: 'participant', object_id: billed, quantity_code: 'consumption_energy', kind: 'simulated', value_kind: 'interval', step: '1 hour', source }, values)).seriesId;
    const day = await estimate('the day', points(hours({ 6: 1, 18: 9, 19: 9, 20: 3, 21: 3 })));
    const evening = await estimate('two hours of it', points(EVENING).slice(18, 20));
    await newBattery(billed, 'Its battery', { usable_capacity_kwh: 10, round_trip_efficiency: 1 });
    const [r] = await dispatch(db, { perimeter: { kind: 'participant', id: billed }, from: FROM, to: TO });
    expect(r.indicators).toMatchObject({ production_kwh: 16, consumption_kwh: 13, discharge_kwh: 10 });
    const inputs = (await one<{ inputs: any }>(db, 'select inputs from battery.estimates where id = $1', [r.estimateId])).inputs;
    expect(inputs.series.consumption).toEqual([day, evening].sort());
  });

  it('values each interval at the prices of its day when they change within the period', async () => {
    const project = await insert(db, 'projects', { organisation_id: org, name: 'New contract', country: 'BE' });
    const moved = await place(project, 'New contract');
    const twoDays = (values: number[]) => [...values, ...values].map((value, h) => ({ at: at(h), value }));
    for (const [quantity, values] of [['production_energy', SUN], ['consumption_energy', EVENING]] as const) {
      await store(db, { object_kind: 'participant', object_id: moved, quantity_code: quantity, kind: 'measured', value_kind: 'interval', step: '1 hour' }, twoDays(values));
    }
    await newBattery(moved, 'Its battery', { usable_capacity_kwh: 10, round_trip_efficiency: 1 });
    const from = (property: string, value: number, since: string, to: string | null = null) =>
      db.query(`insert into attributes (object_kind, object_id, attribute_type, value, valid_from, valid_to, source) values ('participant', $1, $2, $3, $4, $5, 'its contract')`,
        [moved, property, String(value), since, to]);
    await from('energy_price_household', 400, TO);
    await from('injection_price_reference', 20, TO);
    const run = () => dispatch(db, { perimeter: { kind: 'participant', id: moved }, from: FROM, to: at(48) });
    const [r] = await run();
    // 10 kWh a day: the first at 200 + 100 less 50 not injected, the second at 400 + 100 less 20.
    expect(r.savings).toBeCloseTo(2.5 + 4.8, 9);
    const prices = async (id: string) => (await one<{ inputs: any }>(db, 'select inputs from battery.estimates where id = $1', [id])).inputs.prices;
    const p = await prices(r.estimateId);
    expect(p.read.energy_price_household).toMatchObject({ value: 200, level: 'organisation' });
    expect(p.changes).toMatchObject([{ at: TO, property: 'energy_price_household', value: 400, level: 'object' }, { at: TO, property: 'injection_price_reference', value: 20 }]);
    // Each day on its own adds up to the two.
    const [first] = await dispatch(db, { perimeter: { kind: 'participant', id: moved }, from: FROM, to: TO });
    const [second] = await dispatch(db, { perimeter: { kind: 'participant', id: moved }, from: TO, to: at(48) });
    expect([first.savings, second.savings]).toEqual([2.5, 4.8]);
    // The size reads them the same way: two days scaled to a year.
    const sized = await size(db, { perimeter: { kind: 'participant', id: moved }, from: FROM, to: at(48), criterion: 'self_consumption_rate', bounds: { minKwh: 1, maxKwh: 1, stepKwh: 1 } });
    // The battery already there leaves 2 kWh to the last hour of the evening: 1 kWh at 0.5 kW serves half a kWh of it, for 0.5 / 0.9 of surplus.
    const perDay = (price: number, injection: number) => 0.5 * price - (0.5 / 0.9) * injection;
    expect(sized.curve[0].savings_per_year).toBeCloseTo(((perDay(0.3, 0.05) + perDay(0.5, 0.02)) / 2) * 365.25, 1);
  });

  it('leaves the savings null, and says from when, where a price ends within the period', async () => {
    const project = await insert(db, 'projects', { organisation_id: org, name: 'Undecided', country: 'BE' });
    const ended = await place(project, 'Undecided', { segment: 'business' });
    const day = Array.from({ length: 24 }, (_, h) => h);
    for (const [quantity, values] of [['production_energy', SUN], ['consumption_energy', EVENING]] as const) {
      await store(db, { object_kind: 'participant', object_id: ended, quantity_code: quantity, kind: 'measured', value_kind: 'interval', step: '1 hour' },
        day.map((h) => ({ at: at(h), value: values[h] })));
    }
    await newBattery(ended, 'Its battery', { usable_capacity_kwh: 10, round_trip_efficiency: 1 });
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, valid_from, valid_to, source) values ('participant', $1, 'electricity_excise', '30', $2, $3, 'an offer')`, [ended, FROM, at(12)]);
    const [r] = await dispatch(db, { perimeter: { kind: 'participant', id: ended }, from: FROM, to: TO, offtakePrice: 'electricity_excise' });
    expect(r.savings).toBeNull();
    const { inputs } = await one<{ inputs: any }>(db, 'select inputs from battery.estimates where id = $1', [r.estimateId]);
    expect(inputs.prices.missing).toEqual([`parameter_missing: electricity_excise from ${at(12)}`]);
  });

  it('refuses by name what it cannot run', async () => {
    const project = await insert(db, 'projects', { organisation_id: org, name: 'Bare', country: 'BE' });
    const nobody = await place(project, 'No battery');
    await expect(dispatch(db, { perimeter: { kind: 'participant', id: nobody }, from: FROM, to: TO })).rejects.toThrow(/no_battery/);
    await newBattery(nobody, 'Its battery', { usable_capacity_kwh: 10 });
    await expect(dispatch(db, { perimeter: { kind: 'participant', id: nobody }, from: FROM, to: TO })).rejects.toThrow(/series_not_found/);
    await series('participant', nobody, 'production_energy', SUN);
    const gappy = await store(db, { object_kind: 'participant', object_id: nobody, quantity_code: 'consumption_energy', kind: 'measured', value_kind: 'interval', step: '1 hour' },
      points(EVENING).filter((_, h) => h !== 5));
    await expect(dispatch(db, { perimeter: { kind: 'participant', id: nobody }, from: FROM, to: TO })).rejects.toThrow(/series_incomplete: .* 1 of the 24/);
    await expect(dispatch(db, { perimeter: { kind: 'participant', id: nobody }, from: FROM, to: TO, step: '7 hours' })).rejects.toThrow(/step_invalid/);
    await expect(dispatch(db, { perimeter: { kind: 'participant', id: nobody }, from: TO, to: FROM })).rejects.toThrow(/period_empty/);
    expect(gappy.seriesId).toBeTruthy();
    // Quarter hours read by the hour: an hour that lacks one of them is not whole.
    const quarters = await store(db, { object_kind: 'participant', object_id: nobody, quantity_code: 'consumption_energy', kind: 'measured', value_kind: 'interval', step: '15 minutes', name: 'by the quarter hour' },
      Array.from({ length: 96 }, (_, q) => ({ at: new Date(Date.parse(FROM) + q * 900_000).toISOString(), value: 0.25 })).filter((_, q) => q !== 21));
    await expect(dispatch(db, { perimeter: { kind: 'participant', id: nobody }, from: FROM, to: TO, step: '1 hour', series: { consumption: quarters.seriesId } })).rejects.toThrow(/series_incomplete: .* 1 of the 24/);
    // A register silent from 23:00 to 05:00 the next day: the last hour would hold the energy of six.
    const register = await store(db, { object_kind: 'participant', object_id: nobody, quantity_code: 'consumption_energy', kind: 'measured', value_kind: 'cumulative', step: '1 hour', name: 'a register' },
      Array.from({ length: 30 }, (_, h) => ({ at: at(h), value: 100 + h })).filter((_, h) => h <= 23 || h === 29));
    await expect(dispatch(db, { perimeter: { kind: 'participant', id: nobody }, from: FROM, to: TO, step: '1 hour', series: { consumption: register.seriesId } })).rejects.toThrow(/series_incomplete: .* 1 of the 24/);
    await expect(dispatch(db, { perimeter: { kind: 'participant', id: '00000000-0000-4000-8000-0000000000ff' }, from: FROM, to: TO })).rejects.toThrow(/participant_not_found/);
  });

  it('refuses a battery run for peak shaving without its threshold', async () => {
    const project = await insert(db, 'projects', { organisation_id: org, name: 'Workshop', country: 'BE' });
    const workshop = await place(project, 'Workshop', { segment: 'business' });
    await series('participant', workshop, 'production_energy', hours({}));
    await series('participant', workshop, 'consumption_energy', hours({ 8: 2, 9: 9, 10: 2 }));
    const b = await newBattery(workshop, 'Peak battery', { usable_capacity_kwh: 10, objective: 'peak_shaving' });
    await expect(dispatch(db, { perimeter: { kind: 'participant', id: workshop }, from: FROM, to: TO })).rejects.toThrow(/peak_threshold_required/);
    await db.query('update battery.devices set peak_threshold_kw = 5 where id = $1', [b]);
    const [r] = await dispatch(db, { perimeter: { kind: 'participant', id: workshop }, from: FROM, to: TO });
    expect([r.indicators.peak_without_kw, r.indicators.peak_with_kw]).toEqual([9, 5]);
    // A business: the business energy price is not set by the organisation, so the pack's answers.
    const read = (await one<{ inputs: any }>(db, 'select inputs from battery.estimates where id = $1', [r.estimateId])).inputs.prices.read;
    expect(read.energy_price_business).toMatchObject({ level: 'country', source_code: 'be_eurostat_business_prices' });
  });
});

describe('dispatch() on a project\'s sharing', () => {
  it('runs a shared battery on the surplus and residual of the project, its grid fees not avoided', async () => {
    const plant = await place(community, 'Shared battery');
    const shared = await newBattery(plant, 'Street battery', { usable_capacity_kwh: 10, round_trip_efficiency: 1, perimeter: 'project' });
    await series('project', community, 'injection_energy', SUN);
    await series('project', community, 'offtake_energy', EVENING);
    const [r] = await dispatch(db, { perimeter: { kind: 'project', id: community }, from: FROM, to: TO });
    expect(r.deviceId).toBe(shared);
    expect(r.indicators.discharge_kwh).toBe(10);
    // 10 kWh at 200 per MWh, less 10 kWh not injected at 50.
    expect(r.savings).toBe(1.5);

    // The sharing of another month, settled since, and a measured one that ended before: neither holds this day.
    const elsewhere = (day: string, kind: 'measured' | 'simulated', quantity: string) => store(db,
      { object_kind: 'project', object_id: community, quantity_code: quantity, kind, name: `${kind} ${day}`, value_kind: 'interval', step: '1 hour', source: `community.settlements:${community}` },
      [{ at: `${day}T00:00:00Z`, value: 1 }]);
    for (const quantity of ['injection_energy', 'offtake_energy']) {
      await elsewhere('2020-01-01', 'measured', quantity);
      await elsewhere('2030-01-01', 'simulated', quantity);
    }
    const [again] = await dispatch(db, { perimeter: { kind: 'project', id: community }, from: FROM, to: TO });
    expect(again.indicators.discharge_kwh).toBe(10);
    await expect(dispatch(db, { perimeter: { kind: 'project', id: community }, from: '2025-01-01T00:00:00Z', to: '2025-01-02T00:00:00Z' })).rejects.toThrow(/^series_not_found/);
  });
});

describe('dispatch() for arbitrage', () => {
  let trader: string;
  beforeAll(async () => {
    const project = await insert(db, 'projects', { organisation_id: org, name: 'Trader', country: 'BE' });
    trader = await place(project, 'Trader');
    await series('participant', trader, 'production_energy', hours({}));
    await series('participant', trader, 'consumption_energy', hours({ 3: 5, 19: 5 }));
    await newBattery(trader, 'Arbitrage battery', { usable_capacity_kwh: 5, round_trip_efficiency: 0.9, objective: 'arbitrage' });
  });

  it('is refused without a price series', async () => {
    await expect(dispatch(db, { perimeter: { kind: 'participant', id: trader }, from: FROM, to: TO })).rejects.toThrow(/prices_required/);
  });

  it('charges at night and serves the evening by the price series of the participant', async () => {
    // 50 per MWh at night, 300 in the evening, 100 otherwise.
    const prices = hours(Object.fromEntries(Array.from({ length: 24 }, (_, h) => [h, h < 6 ? 50 : h >= 17 && h < 21 ? 300 : 100])));
    await store(db, { object_kind: 'participant', object_id: trader, quantity_code: 'energy_price', kind: 'measured', value_kind: 'interval', step: '1 hour' },
      points(prices), { unit: 'EUR-PER-MegaW-HR' });
    const [r] = await dispatch(db, { perimeter: { kind: 'participant', id: trader }, from: FROM, to: TO });
    // 5 kWh held take 5 / √0.9 kWh from the grid in the two cheapest hours and serve 5 × √0.9 kWh.
    expect(r.indicators.charge_from_grid_kwh).toBeCloseTo(5 / Math.sqrt(0.9), 6);
    expect(r.indicators.discharge_kwh).toBeCloseTo(5 * Math.sqrt(0.9), 6);
    const discharge = await db.query<{ at: Date; value: number }>('select at, value from series_values where series_id = $1 and value > 0', [r.series.discharge]);
    expect(discharge.rows.map((v) => v.at.toISOString())).toEqual([at(19)]);

    // Neither a simulated price described since, nor a series whose values are all marked missing, takes the place of the measured one.
    const described = async (kind: 'measured' | 'simulated', quality: number) => {
      await store(db, { object_kind: 'participant', object_id: trader, quantity_code: 'energy_price', kind, value_kind: 'interval', step: '1 hour', name: `${kind} ${quality}`, ...(kind === 'simulated' && { source: 'test.estimates' }) },
        points(hours({})).map((v) => ({ ...v, quality })), { unit: 'EUR-PER-MegaW-HR' });
    };
    await described('simulated', 0);
    await described('measured', 3);
    await db.query(`update series set created_at = '2030-01-01' where object_id = $1 and quantity_code = 'energy_price' and name is not null`, [trader]);
    const [again] = await dispatch(db, { perimeter: { kind: 'participant', id: trader }, from: FROM, to: TO });
    expect(again.indicators.discharge_kwh).toBeCloseTo(5 * Math.sqrt(0.9), 6);
  });

  it('holds an hourly or a daily price over each quarter hour within it', async () => {
    const project = await insert(db, 'projects', { organisation_id: org, name: 'Quarter hours', country: 'BE' });
    const quarters = (values: number[]) => values.flatMap((v, h) => [0, 15, 30, 45].map((m) => ({ at: new Date(Date.parse(at(h)) + m * 60_000).toISOString(), value: v / 4 })));
    const prices = hours(Object.fromEntries(Array.from({ length: 24 }, (_, h) => [h, h < 6 ? 50 : h >= 17 && h < 21 ? 300 : 100])));
    const kept = async (name: string, objective: string, sun = hours({}), load = hours({ 3: 5, 19: 5 })) => {
      const id = await place(project, name);
      for (const [quantity, values] of [['production_energy', sun], ['consumption_energy', load]] as const) {
        await store(db, { object_kind: 'participant', object_id: id, quantity_code: quantity, kind: 'measured', value_kind: 'interval', step: '15 minutes' }, quarters(values));
      }
      await newBattery(id, name, { usable_capacity_kwh: 5, round_trip_efficiency: 0.9, objective });
      return id;
    };
    const price = (id: string, step: string, values: { at: string; value: number; quality?: number }[]) =>
      store(db, { object_kind: 'participant', object_id: id, quantity_code: 'energy_price', kind: 'measured', value_kind: 'interval', step }, values, { unit: 'EUR-PER-MegaW-HR' });
    const run = (id: string, request = {}) => dispatch(db, { perimeter: { kind: 'participant', id }, from: FROM, to: TO, ...request });

    // The same energy at the same prices as by the hour: the same figures, the discharge within the hour of the load.
    const fine = await kept('By the quarter hour', 'arbitrage');
    await price(fine, '1 hour', points(prices));
    const [byHour] = await run(trader);
    const [r] = await run(fine);
    expect(r.indicators.charge_from_grid_kwh).toBeCloseTo(byHour.indicators.charge_from_grid_kwh, 6);
    expect(r.indicators.discharge_kwh).toBeCloseTo(5 * Math.sqrt(0.9), 6);
    expect(r.savings).toBe(byHour.savings);
    const served = await db.query<{ at: Date }>('select at from series_values where series_id = $1 and value > 0', [r.series.discharge]);
    expect(served.rows.every((v) => v.at.toISOString() >= at(19) && v.at.toISOString() < at(20))).toBe(true);

    // An hour without its price is refused, never read at that of the hour before.
    const holed = await kept('An hour without a price', 'arbitrage');
    await price(holed, '1 hour', points(prices).map((v, h) => ({ ...v, quality: h === 9 ? 3 : 0 })));
    await expect(run(holed)).rejects.toThrow(/^series_incomplete: .* no price for 4 of the 96 intervals/);

    // By the day of the place, 22:00 UTC to 22:00 UTC in summer: a day of UTC reads two of them, the first begun the day before.
    const daily = await kept('By the day', 'self_consumption', SUN, hours({ 23: 5 }));
    await price(daily, '1 day', [{ at: '2026-05-31T22:00:00Z', value: 100 }, { at: '2026-06-01T22:00:00Z', value: 200 }]);
    // Served at 23:00 UTC, in the second: 5 × √0.9 kWh at 200 and 100 of fees, less 5 / √0.9 kWh not injected at 50.
    expect((await run(daily))[0].savings).toBeCloseTo((5 * Math.sqrt(0.9) * 300 - (5 / Math.sqrt(0.9)) * 50) / 1000, 2);
  });

  it('runs on the longest step of what it reads', async () => {
    const project = await insert(db, 'projects', { organisation_id: org, name: 'Two steps', country: 'BE' });
    const id = await place(project, 'A meter by the quarter hour, an inverter by the hour');
    await series('participant', id, 'production_energy', SUN);
    await store(db, { object_kind: 'participant', object_id: id, quantity_code: 'consumption_energy', kind: 'measured', value_kind: 'interval', step: '15 minutes' },
      EVENING.flatMap((v, h) => [0, 15, 30, 45].map((m) => ({ at: new Date(Date.parse(at(h)) + m * 60_000).toISOString(), value: v / 4 }))));
    await newBattery(id, 'Battery', { usable_capacity_kwh: 10, round_trip_efficiency: 1 });
    const [r] = await dispatch(db, { perimeter: { kind: 'participant', id }, from: FROM, to: TO });
    const [byHour] = await dispatch(db, { perimeter: { kind: 'participant', id: home }, from: FROM, to: TO });
    expect(r.indicators).toEqual(byHour.indicators);
    expect(r.savings).toBe(byHour.savings);
  });

  it('never runs on the price of another bidding zone', async () => {
    // Described last, the price of the zone next door, flat: nothing to gain by it.
    const { seriesId } = await store(db, { object_kind: 'participant', object_id: trader, quantity_code: 'energy_price', kind: 'measured', value_kind: 'interval', step: '1 hour', name: 'the zone next door' },
      points(hours(Object.fromEntries(Array.from({ length: 24 }, (_, h) => [h, 100])))), { unit: 'EUR-PER-MegaW-HR' });
    await db.query(`update series set created_at = '2031-01-01' where id = $1`, [seriesId]);
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, source) values ('series', $1, 'bidding_zone', '"10YFR-RTE------C"', 'the exchange')`, [seriesId]);
    const [r] = await dispatch(db, { perimeter: { kind: 'participant', id: trader }, from: FROM, to: TO });
    expect(r.indicators.discharge_kwh).toBeCloseTo(5 * Math.sqrt(0.9), 6);
    await db.query('delete from series where id = $1', [seriesId]);
  });

  it('is refused for a participant without a time zone', async () => {
    await db.query('update participants set time_zone = null where id = $1', [trader]);
    await expect(dispatch(db, { perimeter: { kind: 'participant', id: trader }, from: FROM, to: TO })).rejects.toThrow(/time_zone_required/);
    await db.query(`update participants set time_zone = 'Europe/Brussels' where id = $1`, [trader]);
  });
});

describe('size()', () => {
  let roof: string;
  beforeAll(async () => {
    const project = await insert(db, 'projects', { organisation_id: org, name: 'Roof', country: 'BE' });
    roof = await place(project, 'Roof without battery');
    await series('participant', roof, 'production_energy', SUN);
    await series('participant', roof, 'consumption_energy', EVENING);
  });

  it('sweeps capacities up to what one cycle a day moves, and recommends the smallest past which the rate gains under 0.1 point', async () => {
    const r = await size(db, { perimeter: { kind: 'participant', id: roof }, from: FROM, to: TO, criterion: 'self_consumption_rate' });
    // min(16 kWh of surplus, 12 kWh of evening load) = 12 kWh, in 40 steps.
    expect(r.curve).toHaveLength(40);
    expect(r.curve.at(-1)!.capacity_kwh).toBe(12);
    // 12 kWh held take 12 / √0.9 = 12.65 kWh of the surplus and serve 12 × √0.9 = 11.38 kWh of the 16 produced.
    expect(r.recommended).toMatchObject({ capacity_kwh: 12 });
    expect(r.recommended!.self_consumption_rate).toBeCloseTo((12 * Math.sqrt(0.9)) / 16, 6);
    const e = await one<{ participant_id: string; criterion: string; inputs: any }>(db, 'select participant_id, criterion, inputs from battery.estimates where id = $1', [r.estimateId]);
    expect([e.participant_id, e.criterion]).toEqual([roof, 'self_consumption_rate']);
    expect(e.inputs.parameters.battery_c_rate).toMatchObject({ value: 0.5, level: 'organisation' });
  });

  it('refuses payback and net present value without their cost, then recommends by them', async () => {
    await expect(size(db, { perimeter: { kind: 'participant', id: roof }, from: FROM, to: TO, criterion: 'net_present_value' }))
      .rejects.toThrow(/parameter_missing: battery_cost/);
    await attribute('organisation', org, 'battery_cost', 450_000);
    await attribute('organisation', org, 'battery_lifetime', 15);
    await attribute('organisation', org, 'discount_rate', 0.05);
    const npv = await size(db, { perimeter: { kind: 'participant', id: roof }, from: FROM, to: TO, criterion: 'net_present_value' });
    // Per kWh of capacity, a day serves √0.9 kWh at 0.3 and keeps 1 / √0.9 kWh from injection at 0.05:
    // 0.2319, 84.70 a year; 15 years at 5 % make 879.17 against 450.
    const perKwhDay = 0.3 * Math.sqrt(0.9) - 0.05 / Math.sqrt(0.9);
    const last = npv.curve.at(-1)!;
    expect(last.savings_per_year).toBeCloseTo(12 * perKwhDay * 365.25, 1);
    expect(npv.recommended!.capacity_kwh).toBe(12);
    const payback = await size(db, { perimeter: { kind: 'participant', id: roof }, from: FROM, to: TO, criterion: 'payback' });
    expect(payback.recommended!.payback_years).toBeCloseTo(450 / (perKwhDay * 365.25), 2);
  });

  it('counts the operating cost of a year when it is said, and says when it is not', async () => {
    const without = await size(db, { perimeter: { kind: 'participant', id: roof }, from: FROM, to: TO, criterion: 'net_present_value' });
    const e0 = await one<{ inputs: any }>(db, 'select inputs from battery.estimates where id = $1', [without.estimateId]);
    expect(e0.inputs.parameters.battery_opex).toBeNull();
    expect(without.curve.every((p) => p.opex_per_year === null)).toBe(true);
    // 10 per kWh of usable capacity and per year, the organisation's figure.
    await attribute('organisation', org, 'battery_opex', 10_000);
    const withOpex = await size(db, { perimeter: { kind: 'participant', id: roof }, from: FROM, to: TO, criterion: 'net_present_value' });
    const before = without.curve.at(-1)!;
    const after = withOpex.curve.at(-1)!;
    expect(after.opex_per_year).toBe(12 * 10);
    expect(after.savings_per_year).toBe(before.savings_per_year);
    // 15 years at 5 %: an annuity factor of 10.3797; the net present value loses 120 a year over it.
    const annuity = Array.from({ length: 15 }, (_, y) => 1.05 ** -(y + 1)).reduce((s, v) => s + v, 0);
    expect(after.net_present_value!).toBeCloseTo(before.net_present_value! - 120 * annuity, 1);
    expect(after.payback_years!).toBeCloseTo(after.capex! / (after.savings_per_year! - 120), 2);
    const e1 = await one<{ inputs: any }>(db, 'select inputs from battery.estimates where id = $1', [withOpex.estimateId]);
    expect(e1.inputs.parameters.battery_opex).toMatchObject({ value: 10_000, level: 'organisation' });
    await db.query(`delete from attributes where object_kind = 'organisation' and object_id = $1 and attribute_type = 'battery_opex'`, [org]);
  });

  it('fades the capacity over its lifetime when the share it keeps at the end is said, each year dispatched again', async () => {
    const request = { perimeter: { kind: 'participant' as const, id: roof }, from: FROM, to: TO, criterion: 'net_present_value' as const };
    const fresh = await size(db, request);
    expect((await one<{ inputs: any }>(db, 'select inputs from battery.estimates where id = $1', [fresh.estimateId])).inputs.parameters.battery_end_of_life_capacity).toBeNull();
    // 70 % left after 15 years: year y holds 1 - 0.3 × (y - 1) / 15 of its capacity.
    await attribute('organisation', org, 'battery_end_of_life_capacity', 0.7);
    const aged = await size(db, request);
    const before = fresh.curve.at(-1)!;
    const after = aged.curve.at(-1)!;
    // The first year is the same; every later one saves no more than it.
    expect(after.savings_per_year).toBe(before.savings_per_year);
    expect(after.net_present_value!).toBeLessThan(before.net_present_value!);
    // 12 kWh of capacity, all of it cycled once a day: a year saves in proportion to what is left.
    const perKwhDay = 0.3 * Math.sqrt(0.9) - 0.05 / Math.sqrt(0.9);
    const npv = Array.from({ length: 15 }, (_, y) => (12 * (1 - (0.3 * y) / 15) * perKwhDay * 365.25) / 1.05 ** (y + 1)).reduce((a, b) => a + b, -after.capex!);
    expect(after.net_present_value!).toBeCloseTo(npv, 0);
    expect(after.payback_years!).toBeGreaterThan(before.payback_years!);
    const e = await one<{ inputs: any }>(db, 'select inputs from battery.estimates where id = $1', [aged.estimateId]);
    expect(e.inputs.parameters.battery_end_of_life_capacity).toMatchObject({ value: 0.7, level: 'organisation' });
    await expect(attribute('organisation', org, 'battery_end_of_life_capacity', 1.5)).rejects.toThrow();
    await db.query(`delete from attributes where object_kind = 'organisation' and object_id = $1 and attribute_type = 'battery_end_of_life_capacity'`, [org]);
  });

  it('sizes for the peak under a threshold', async () => {
    const r = await size(db, { perimeter: { kind: 'participant', id: roof }, from: FROM, to: TO, criterion: 'max_power', peakThresholdKw: 2 });
    // One kWh an hour above 2 kW for four hours: 4 kWh to serve, 4 / √0.9 = 4.216 kWh to hold.
    expect(r.recommended).toMatchObject({ capacity_kwh: 4.216, peak_kw: 2 });
    expect(r.curve.at(-2)!.peak_kw).toBeGreaterThan(2);
  });

  it('sizes for a short peak on its power, and for one that runs past midnight on the whole of it', async () => {
    const project = await insert(db, 'projects', { organisation_id: org, name: 'Two peaks', country: 'BE' });
    const sized = async (name: string, load: number[]) => {
      const id = await place(project, name);
      await store(db, { object_kind: 'participant', object_id: id, quantity_code: 'production_energy', kind: 'measured', value_kind: 'interval', step: '1 hour' }, points(load.map(() => 0)));
      await store(db, { object_kind: 'participant', object_id: id, quantity_code: 'consumption_energy', kind: 'measured', value_kind: 'interval', step: '1 hour' }, points(load));
      return size(db, { perimeter: { kind: 'participant', id }, from: FROM, to: at(load.length), criterion: 'max_power', peakThresholdKw: 2 });
    };
    const two = (peaks: Record<number, number>) => Array.from({ length: 48 }, (_, h) => peaks[h] ?? 1);
    // One hour at 10 kW: 8 kWh to serve, 8.43 to hold, but 8 kW to give, which a battery of 0.5 kW per kWh has at 16 kWh.
    const short = await sized('An hour of welding', two({ 12: 10 }));
    expect(short.recommended).toMatchObject({ capacity_kwh: 16, peak_kw: 2 });
    // Four hours at 3 kW around midnight UTC, 1 kWh above in each: 4 kWh to serve, 4 / √0.9 to hold, not the half of one day.
    const night = await sized('A night shift', two({ 22: 3, 23: 3, 24: 3, 25: 3 }));
    expect(night.recommended).toMatchObject({ capacity_kwh: 4.216, peak_kw: 2 });
  });

  it('gives the rates of the place with the batteries it already has', async () => {
    const project = await insert(db, 'projects', { organisation_id: org, name: 'One more', country: 'BE' });
    const id = await place(project, 'With a battery');
    await series('participant', id, 'production_energy', SUN);
    await series('participant', id, 'consumption_energy', EVENING);
    await newBattery(id, 'The first one', { usable_capacity_kwh: 10, round_trip_efficiency: 1 });
    // The first battery serves 10 of the 12 kWh of the evening and leaves 2 in its last hour, where 2 kWh more give 1 kW.
    const r = await size(db, { perimeter: { kind: 'participant', id }, from: FROM, to: TO, criterion: 'self_sufficiency' });
    expect(r.recommended!.capacity_kwh).toBe(2);
    expect(r.recommended!.discharge_kwh).toBeCloseTo(1, 6);
    expect(r.recommended!.self_sufficiency).toBeCloseTo(11 / 12, 6);
    expect(r.recommended!.self_consumption_rate).toBeCloseTo(11 / 16, 6);
  });

  it('says when the period is under a year, whose season weighs on what it recommends', async () => {
    // The day of June above: one day scaled to a year.
    const day = await size(db, { perimeter: { kind: 'participant', id: roof }, from: FROM, to: TO, criterion: 'self_consumption_rate' });
    expect(day.warnings).toEqual([expect.stringMatching(/^period_under_a_year: 1 day, scaled to a year of 365\.25/)]);
    const e = await one<{ results: any }>(db, 'select results from battery.estimates where id = $1', [day.estimateId]);
    expect(e.results.warnings).toEqual(day.warnings);
    // The same day every day of a whole year: nothing to say.
    const project = await insert(db, 'projects', { organisation_id: org, name: 'A year', country: 'BE' });
    const year = await place(project, 'A year of days');
    const start = Date.parse('2025-06-01T00:00:00.000Z');
    const hoursOfYear = Array.from({ length: 365 * 24 }, (_, i) => i);
    for (const [quantity, values] of [['production_energy', SUN], ['consumption_energy', EVENING]] as const) {
      await store(db, { object_kind: 'participant', object_id: year, quantity_code: quantity, kind: 'measured', value_kind: 'interval', step: '1 hour' },
        hoursOfYear.map((i) => ({ at: new Date(start + i * 3_600_000).toISOString(), value: values[i % 24] })));
    }
    const whole = await size(db, { perimeter: { kind: 'participant', id: year }, from: '2025-06-01T00:00:00.000Z', to: '2026-06-01T00:00:00.000Z', criterion: 'self_consumption_rate' });
    expect(whole.warnings).toEqual([]);
  });

  it('refuses a criterion it does not know, in the function and in the table', async () => {
    await expect(size(db, { perimeter: { kind: 'participant', id: roof }, from: FROM, to: TO, criterion: 'beauty' as never })).rejects.toThrow(/sizing_criterion_unknown/);
    await expect(size(db, { perimeter: { kind: 'participant', id: roof }, from: FROM, to: TO, criterion: 'max_power' })).rejects.toThrow(/peak_threshold_required/);
    await expect(db.query(`insert into battery.estimates (participant_id, criterion, provenance, inputs, results) values ($1, 'beauty', 'test', '{}', '{}')`, [roof]))
      .rejects.toThrow(/estimates_criterion_fkey/);
    await expect(db.query(`insert into battery.estimates (device_id, criterion, provenance, inputs, results) values ($1, 'payback', 'test', '{}', '{}')`, [battery]))
      .rejects.toThrow(/estimates_criterion_subject/);
    await expect(db.query(`insert into battery.estimates (device_id, participant_id, provenance, inputs, results) values ($1, $2, 'test', '{}', '{}')`, [battery, roof]))
      .rejects.toThrow(/estimates_one_subject/);
  });

  it('recommends what the reference sizing recommends on its own fixtures', async () => {
    // The reference's day in kWh, on a project's sharing (no grid fees):
    // 200 kWh of surplus an hour from 10:00 to 15:00, 150 of residual from
    // 18:00 to 23:00; a shifted MWh worth 100, storage at 450 per kWh over
    // 25 years, not discounted. The reference sweeps up to min(1200, 900)
    // kWh and finds its net benefit growing to the bound: 900 kWh.
    const project = await insert(db, 'projects', { organisation_id: org, name: 'Reference', kind: 'collective_self_consumption', country: 'BE' });
    await attribute('project', project, 'battery_lifetime', 25);
    await attribute('project', project, 'discount_rate', 0);
    await attribute('project', project, 'injection_price_reference', 0);
    await attribute('project', project, 'energy_price_household', 100);
    await series('project', project, 'injection_energy', hours(Object.fromEntries([10, 11, 12, 13, 14, 15].map((h) => [h, 200]))));
    await series('project', project, 'offtake_energy', hours(Object.fromEntries([18, 19, 20, 21, 22, 23].map((h) => [h, 150]))));
    const r = await size(db, { perimeter: { kind: 'project', id: project }, from: FROM, to: TO, criterion: 'net_present_value', offtakePrice: 'energy_price_household' });
    expect(r.recommended!.capacity_kwh).toBe(900);
    expect(r.curve[0].capacity_kwh).toBe(22.5);
  });
});

describe('row level security', () => {
  it('shows the estimates and batteries of an organisation to its members only', async () => {
    const mine = await asUser(db, USER_A, async () => (await db.query('select id from battery.estimates')).rows.length);
    expect(mine).toBeGreaterThan(0);
    await asUser(db, USER_B, async () => {
      expect((await db.query('select id from battery.estimates')).rows).toHaveLength(0);
      expect((await db.query('select id from battery.devices')).rows).toHaveLength(0);
      expect((await db.query('select code from battery.objectives')).rows).toHaveLength(3);
    });
  });

  it('goes with its subject', async () => {
    const before = (await one<{ n: number }>(db, 'select count(*)::int n from battery.estimates where device_id = $1', [battery])).n;
    expect(before).toBeGreaterThan(0);
    const project = await insert(db, 'projects', { organisation_id: org, name: 'Gone', country: 'BE' });
    const gone = await place(project, 'Gone');
    const b = await newBattery(gone, 'Gone battery', { usable_capacity_kwh: 10 });
    await insert(db, 'battery.estimates', { device_id: b, provenance: 'test', inputs: '{}', results: '{}' });
    await db.query('delete from devices where id = $1', [b]);
    expect((await one<{ n: number }>(db, 'select count(*)::int n from battery.estimates where device_id = $1', [b])).n).toBe(0);
  });

  it('lets a member describe a battery and run its dispatch', async () => {
    await asUser(db, USER_A, async () => {
      await db.query('update battery.devices set round_trip_efficiency = 0.95 where id = $1', [battery]);
      const [r] = await dispatch(db, { perimeter: { kind: 'participant', id: home }, from: FROM, to: TO });
      // Full, 10 kWh serve 10 × √0.95 kWh.
      expect(r.indicators.discharge_kwh).toBeCloseTo(10 * Math.sqrt(0.95), 6);
    });
  });
});
