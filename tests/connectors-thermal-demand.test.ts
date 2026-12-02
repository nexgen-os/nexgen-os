// The `building_thermal_demand` engine contract: the example engine
// (packages/connectors/thermal-demand-example, pure Python) on four hours of a
// building whose needs are written by hand, its named refusals, and the check
// of an answer's shape the core makes before anything is kept. Without Python,
// the engine's tests are skipped and say so.
import { describe, expect, it } from 'vitest';
import {
  assertThermalDemand,
  runEngine,
  type BuildingThermalDemandRequest,
  type BuildingThermalDemandResult,
} from '@nexgen-os/core';
import { installed as engineInstalled, thermalDemandExample } from './helpers/engines.js';

const installed = await engineInstalled(thermalDemandExample);
const skipped = installed ? '' : ' (skipped: python3 is not on the path)';

const STEPS = ['2026-01-15T00:00:00Z', '2026-01-15T01:00:00Z', '2026-01-15T02:00:00Z', '2026-01-15T03:00:00Z'];
// H_T 250 W/K; set points 20 °C and 26 °C.
// Heating, kWh: 250 x (20 - t) / 1000 → -2 °C 5.5, 4 °C 4, 21 °C 0, 28 °C 0; total 9.5.
// Cooling, kWh: 250 x (t - 26) / 1000 → 0, 0, 0, 28 °C 0.5; total 0.5.
const request: BuildingThermalDemandRequest = {
  kind: 'building_thermal_demand',
  from: STEPS[0],
  to: '2026-01-15T04:00:00Z',
  step: '1 hour',
  building: { id: '00000000-0000-4000-8000-000000000b01', name: 'School', h_t_w_per_k: 250 },
  weather: [{ quantity_code: 'temperature', value_kind: 'interval', step: '1 hour', unit: '°C', values: [-2, 4, 21, 28].map((value, i) => ({ at: STEPS[i], value })) }],
  setpoints: { heating_c: 20, cooling_c: 26 },
  rules: {},
};
const changed = (f: (r: BuildingThermalDemandRequest) => void): BuildingThermalDemandRequest => {
  const r = structuredClone(request);
  f(r);
  return r;
};
const demand = (r: BuildingThermalDemandRequest) => runEngine<BuildingThermalDemandRequest, BuildingThermalDemandResult>(thermalDemandExample, r);
const values = (result: BuildingThermalDemandResult, quantity: string) => result.series.find((s) => s.quantity_code === quantity)?.values.map((v) => v.value);

describe.skipIf(!installed)(`the example thermal demand engine${skipped}`, () => {
  it('describes itself: pure Python, the building_thermal_demand kind', () => {
    expect(installed).toMatchObject({ engine: 'thermal_demand_example', version: 'thermal_demand_example 0.1.0', kinds: ['building_thermal_demand'] });
    expect(Object.keys(installed!.dependencies)).toEqual(['nexgen_thermal_demand_example', 'python']);
  });

  it('gives the heating and cooling needs of four hours, as written by hand', async () => {
    const { version, result } = await demand(request);
    expect(version).toBe('thermal_demand_example 0.1.0');
    expect(values(result, 'heating_need')).toEqual([5.5, 4, 0, 0]);
    expect(values(result, 'cooling_need')).toEqual([0, 0, 0, 0.5]);
    expect(result.totals).toEqual({ heating_need: 9.5, cooling_need: 0.5 });
    expect(result.meta).toMatchObject({ setpoints: { heating_c: 20, cooling_c: 26 }, not_modelled: ['solar_gains', 'internal_gains', 'ventilation', 'thermal_mass', 'ground'] });
    expect(() => assertThermalDemand(request, STEPS, result, version)).not.toThrow();
  });

  it('reads the length of a step: a quarter of an hour needs a quarter of the energy', async () => {
    const quarter = changed((r) => {
      r.step = '15 minutes';
      r.weather[0].step = '15 minutes';
    });
    const { result } = await demand(quarter);
    expect(values(result, 'heating_need')).toEqual([1.375, 1, 0, 0]);
  });

  it('computes only the need whose set point is given, never a zero for the other', async () => {
    const { result } = await demand(changed((r) => { r.setpoints = { heating_c: 20 }; }));
    expect(result.series.map((s) => s.quantity_code)).toEqual(['heating_need']);
    expect(result.totals).toEqual({ heating_need: 9.5 });
  });

  it('refuses by name what it cannot compute', async () => {
    const refusal = (r: BuildingThermalDemandRequest) => demand(r).then(() => 'answered', (e: Error) => e.message);
    expect(await refusal(changed((r) => { r.setpoints = {}; }))).toMatch(/^setpoint_required/);
    expect(await refusal(changed((r) => { r.setpoints = { heating_c: 22, cooling_c: 20 }; }))).toMatch(/^setpoint_invalid/);
    expect(await refusal(changed((r) => { (r.building as { h_t_w_per_k: unknown }).h_t_w_per_k = null; }))).toMatch(/^building_invalid/);
    expect(await refusal(changed((r) => { r.weather = []; }))).toMatch(/^series_missing/);
    expect(await refusal(changed((r) => { (r.weather[0].values[1] as { value: unknown }).value = null; }))).toMatch(/^series_incomplete/);
    expect(await refusal(changed((r) => { r.step = '1 month'; }))).toMatch(/^step_invalid/);
    expect(await refusal(changed((r) => { r.rules = { cap: 1 }; }))).toMatch(/^rule_unknown/);
  });
});

describe('the shape of a thermal demand answer', () => {
  const answer = (heating: number[], total = heating.reduce((a, b) => a + b, 0)): BuildingThermalDemandResult => ({
    series: [{ quantity_code: 'heating_need', value_kind: 'interval', step: '1 hour', values: heating.map((value, i) => ({ at: STEPS[i], value })) }],
    totals: { heating_need: total },
    meta: {},
  });
  const heatingOnly = { setpoints: { heating_c: 20 } };

  it('is kept when every step of each need asked has a value, none negative, and each total sums its steps', () => {
    expect(() => assertThermalDemand(heatingOnly, STEPS, answer([5.5, 4, 0, 0]), 'fake')).not.toThrow();
  });

  it('refuses demand_invalid otherwise', () => {
    expect(() => assertThermalDemand(heatingOnly, STEPS, answer([5.5, 4, 0]), 'fake')).toThrow(/^demand_invalid: the heating_need of fake is not on the grid/);
    expect(() => assertThermalDemand(heatingOnly, STEPS, answer([5.5, -4, 0, 0]), 'fake')).toThrow(/^demand_invalid: fake answers -4 kWh/);
    expect(() => assertThermalDemand(heatingOnly, STEPS, answer([5.5, 4, 0, 0], 10), 'fake')).toThrow(/^demand_invalid: fake totals 10/);
    expect(() => assertThermalDemand(request, STEPS, answer([5.5, 4, 0, 0]), 'fake')).toThrow(/^demand_invalid: fake answers no cooling_need/);
    expect(() => assertThermalDemand({ setpoints: {} }, STEPS, answer([5.5, 4, 0, 0]), 'fake')).toThrow(/^demand_invalid: fake answers heating_need, which the request did not ask/);
  });
});
