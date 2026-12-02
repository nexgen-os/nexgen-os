// The `building_thermal_demand` request kind (packages/connectors/README.md): a
// building as the `building` module describes it — its transmission heat
// transfer coefficient H_T (building.transmission_heat_loss), what else the
// caller knows of it, passed as it is — the outdoor temperature on one grid
// of steps and the set points of the caller; back, the heat the building
// needs to stay above its heating set point and the cold it needs to stay
// below its cooling set point, kWh thermal per step. Any engine that accepts
// `building_thermal_demand` answers in this shape: a quasi-steady balance, an
// hourly method of EN ISO 52016-1, an EnergyPlus or a Modelica Buildings
// model; how it computes is its own and says so in `meta`. The example engine
// (packages/connectors/thermal-demand-example) is the transmission term alone,
// step by step, and is meant to be copied and replaced.

import type { EngineSpec } from './runner.js';
import type { EngineSeries } from './pvlib.js';

/** What `runEngine` needs to start the example engine; the command comes from the caller or `NEXGEN_ENGINE_THERMAL_DEMAND_EXAMPLE`. */
export const THERMAL_DEMAND_EXAMPLE_ENGINE: Pick<EngineSpec, 'name' | 'install'> = {
  name: 'thermal_demand_example',
  install: 'pip install -e packages/connectors/thermal-demand-example, NEXGEN_ENGINE_THERMAL_DEMAND_EXAMPLE="python3 -m nexgen_thermal_demand_example"',
};

/** The quantity the request sends: the outdoor `temperature`, °C, the mean over each step. */
export const THERMAL_DEMAND_INPUTS = ['temperature'] as const;

/** The quantities an engine answers, kWh thermal per step: the heat to bring and the heat to take out, each only when its set point is given. */
export const THERMAL_DEMAND_OUTPUTS = ['heating_need', 'cooling_need'] as const;

export interface ThermalDemandBuilding {
  /** The building's id in the `building` module. */
  id: string;
  name?: string;
  /** H_T, W/K, as `building.transmission_heat_loss()` reads it from the envelope. */
  h_t_w_per_k: number;
  /** What else the caller knows (floor area, faces, gains, ventilation…), passed as it is; the engine says in `meta` what it read. */
  attributes?: Record<string, unknown>;
}

export interface BuildingThermalDemandRequest {
  kind: 'building_thermal_demand';
  /** The grid every series is on: `[from, to)` by `step`, stamps at the start of each step, UTC. */
  from: string;
  to: string;
  step: string;
  building: ThermalDemandBuilding;
  /** The outdoor `temperature`, °C, with a value at every step. */
  weather: EngineSeries[];
  /** The set points the caller gives, °C; never assumed. A missing one is a need the engine does not compute. */
  setpoints: { heating_c?: number | null; cooling_c?: number | null };
  /** What a country's pack or the project sets, passed as it is; the engine says in `meta` what it applied. */
  rules: Record<string, unknown>;
}

export interface BuildingThermalDemandResult {
  /** `heating_need` when a heating set point is given, `cooling_need` when a cooling one is, kWh thermal, each with a value at every step. */
  series: EngineSeries[];
  /** Each output summed over the period, kWh thermal. */
  totals: Record<string, number>;
  /** What the engine did: its method, what it read of the building, what it did not model. */
  meta: Record<string, unknown>;
}

// An engine writes its values to the micro-kWh: each one may be off by its
// rounding, and a sum of n of them by n roundings.
const TOLERANCE_KWH = 1e-6;

/**
 * The shape of an engine's answer, checked before anything is kept: the
 * output of each set point given (and no other) on the grid of the request, a value at every step, none negative
 * (a need is brought or taken out, never both signs in one series), and
 * each total the sum of its series. Refuses `demand_invalid`.
 */
export function assertThermalDemand(
  request: Pick<BuildingThermalDemandRequest, 'setpoints'>,
  steps: string[],
  result: BuildingThermalDemandResult,
  engine: string,
): void {
  const asked = THERMAL_DEMAND_OUTPUTS.filter((q) => (q === 'heating_need' ? request.setpoints.heating_c : request.setpoints.cooling_c) != null);
  for (const s of result.series ?? []) {
    if (!(asked as readonly string[]).includes(s.quantity_code)) throw new Error(`demand_invalid: ${engine} answers ${s.quantity_code}, which the request did not ask`);
  }
  for (const quantity of asked) {
    const series = result.series?.find((s) => s.quantity_code === quantity);
    if (!series) throw new Error(`demand_invalid: ${engine} answers no ${quantity} series`);
    const values = series.values ?? [];
    if (values.length !== steps.length || values.some((v, i) => v.at !== steps[i])) {
      throw new Error(`demand_invalid: the ${quantity} of ${engine} is not on the grid of the request`);
    }
    let sum = 0;
    for (const v of values) {
      const x = Number(v.value);
      if (!Number.isFinite(x) || x < -TOLERANCE_KWH) {
        throw new Error(`demand_invalid: ${engine} answers ${v.value} kWh of ${quantity} at ${v.at}`);
      }
      sum += x;
    }
    const total = Number(result.totals?.[quantity]);
    if (!Number.isFinite(total) || Math.abs(total - sum) > TOLERANCE_KWH * Math.max(1, values.length)) {
      throw new Error(`demand_invalid: ${engine} totals ${result.totals?.[quantity]} kWh of ${quantity}, its steps sum to ${sum}`);
    }
  }
}
