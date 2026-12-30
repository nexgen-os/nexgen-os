// The `energy_sharing` request kind (packages/connectors/README.md): the participants of
// a sharing with their offtake and injection on one grid of steps, an
// allocation key as data, and the rules a country or a project sets, passed
// as they are; back, what each participant received from the sharing and
// gave to it, step by step, and what is left for the grid. Any engine that
// accepts `energy_sharing` answers in this shape; how it shares is its own:
// the example engine (packages/connectors/sharing-example) shares in proportion to
// offtake, and is meant to be copied and replaced.

import type { EngineSpec } from './runner.js';
import type { EngineSeries } from './pvlib.js';

export type { EngineSeries };

/** What `runEngine` needs to start the example engine; the command comes from the caller or `NEXGEN_ENGINE_SHARING_EXAMPLE`. */
export const SHARING_EXAMPLE_ENGINE: Pick<EngineSpec, 'name' | 'install'> = {
  name: 'sharing_example',
  install: 'pip install -e packages/connectors/sharing-example, NEXGEN_ENGINE_SHARING_EXAMPLE="python3 -m nexgen_sharing_example"',
};

/** The quantities a participant sends: its metered `offtake_energy` and `injection_energy`, kWh per step. */
export const SHARING_INPUTS = ['offtake_energy', 'injection_energy'] as const;

/**
 * The quantities an engine answers for each participant, kWh per step:
 * what it received from the sharing and gave to it, and what is left —
 * offtake from its supplier, injection to the grid.
 */
export const SHARING_OUTPUTS = ['shared_offtake_energy', 'shared_injection_energy', 'offtake_energy', 'injection_energy'] as const;

export interface SharingParticipant {
  /** The participant's id in the core. */
  id: string;
  name: string;
  category: 'producer' | 'consumer' | 'prosumer';
  /** What the participant carries for a key (`allocation_share`, `allocation_rank`…), its attributes over the period as the core holds them. */
  attributes?: Record<string, unknown>;
  /** `offtake_energy` and `injection_energy`, each with a value at every step of the request. */
  series: EngineSeries[];
}

export interface EnergySharingRequest {
  kind: 'energy_sharing';
  /** The grid every series is on: `[from, to)` by `step`, stamps at the start of each step, UTC. */
  from: string;
  to: string;
  step: string;
  participants: SharingParticipant[];
  /** The allocation key: a method the engine knows (`proportional`…) and its parameters, as the project's `allocation_key` attribute holds them. */
  key: { method: string; parameters: Record<string, unknown> };
  /** What a country's pack or the project sets (a cap, an order of priority), passed as it is; the engine says in `meta` what it applied. */
  rules: Record<string, unknown>;
}

export interface SharingParticipantResult {
  id: string;
  /** The four `SHARING_OUTPUTS`, each with a value at every step. */
  series: EngineSeries[];
  /** Each output summed over the period, kWh. */
  totals: Record<string, number>;
}

export interface EnergySharingResult {
  participants: SharingParticipantResult[];
  /** Over every participant and the period, kWh: at least `shared_energy`. */
  totals: Record<string, number>;
  /** What the engine did: the key and the rules it applied, the defaults it took. */
  meta: Record<string, unknown>;
}

// An engine writes its values to the micro-kWh: each one may be off by its
// rounding, and a sum of n of them by n roundings.
const TOLERANCE_KWH = 1e-6;

/**
 * The steps of a sharing a participant takes part in, among `steps`, the
 * start of each in milliseconds, the last one ending at `to`: from the start
 * of its join day to the end of its leave day, instants, null for no bound.
 * Outside them it gives nothing and takes nothing, whatever its meters say.
 * Refuses `participation_changes_in_step` when it joins or leaves within a
 * step, whose energy would be in part that of days it takes no part in.
 */
export function stepsTakingPart(
  participant: { name: string; joins: string | Date | null; leaves: string | Date | null }, steps: number[], to: number,
): Set<number> {
  const joins = participant.joins === null ? -Infinity : new Date(participant.joins).getTime();
  const leaves = participant.leaves === null ? Infinity : new Date(participant.leaves).getTime();
  for (const [verb, at] of [['joins', joins], ['leaves', leaves]] as const) {
    const within = steps.findIndex((start, i) => start < at && at < (steps[i + 1] ?? to));
    if (within >= 0) {
      throw new Error(`participation_changes_in_step: ${participant.name} ${verb} at ${new Date(at).toISOString()}, within the step of ${new Date(steps[within]).toISOString()}; share by a shorter step`);
    }
  }
  return new Set(steps.filter((start) => start >= joins && start < leaves));
}

/**
 * The physical caps of a sharing, checked on an engine's answer before
 * anything is stored, whatever the energy shared (electricity in a
 * community, heat on a network): per participant and step, what it received is at most
 * its offtake and what it gave at most its injection; per step, what all
 * received is at most what all gave, and at most the smaller of the total
 * injection and the total offtake. Refuses `settlement_exceeds_physics`.
 */
export function assertPhysical(sent: SharingParticipant[], result: EnergySharingResult, steps: string[], engine: string): void {
  const valueAt = (series: { quantity_code: string; values: { at: string; value: number }[] }[] | undefined, quantity: string, i: number) =>
    Number(series?.find((x) => x.quantity_code === quantity)?.values[i]?.value ?? 0);
  for (let i = 0; i < steps.length; i += 1) {
    let received = 0;
    let given = 0;
    let injected = 0;
    let taken = 0;
    for (const p of sent) {
      const answered = result.participants?.find((r) => r.id === p.id)?.series;
      const r = valueAt(answered, 'shared_offtake_energy', i);
      const g = valueAt(answered, 'shared_injection_energy', i);
      const off = valueAt(p.series, 'offtake_energy', i);
      const inj = valueAt(p.series, 'injection_energy', i);
      if (r < -TOLERANCE_KWH || g < -TOLERANCE_KWH) {
        throw new Error(`settlement_exceeds_physics: ${engine} shares a negative energy with ${p.name} at ${steps[i]}`);
      }
      if (r > off + TOLERANCE_KWH) {
        throw new Error(`settlement_exceeds_physics: ${p.name} receives ${r} kWh at ${steps[i]} and took ${off} kWh from the grid`);
      }
      if (g > inj + TOLERANCE_KWH) {
        throw new Error(`settlement_exceeds_physics: ${p.name} gives ${g} kWh at ${steps[i]} and injected ${inj} kWh`);
      }
      received += r;
      given += g;
      injected += inj;
      taken += off;
    }
    const summed = TOLERANCE_KWH * Math.max(1, sent.length);
    if (received > given + summed) {
      throw new Error(`settlement_exceeds_physics: ${received} kWh received and ${given} kWh given at ${steps[i]}`);
    }
    if (received > Math.min(injected, taken) + summed) {
      throw new Error(`settlement_exceeds_physics: ${received} kWh shared at ${steps[i]}, more than min(${injected} injected, ${taken} taken)`);
    }
  }
}
