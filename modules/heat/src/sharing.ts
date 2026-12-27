// Heat shared on a network, computed by an engine and recorded as a settlement.
//
// Heat shared is settled as electricity shared is (decision 0060): the
// module reads, it does not share. It gathers the participants a network
// joins over the period, what each one gave to the network (the measured
// `heat_energy` of its sources) and took from it (that of its sinks) on one
// grid of steps, the key the network's project holds as its attribute
// `heat_allocation_key`, what each participant carries for a key (its
// attributes) and the rules the caller passes; it hands them to an engine of
// the `energy_sharing` kind (packages/core/src/connectors/sharing.ts), the
// heat given as the injection of the contract and the heat taken as its
// offtake, checks the answer against physics and keeps it in
// `heat.settlements`: for each participant, what it gave, took, shared and
// had left, totals over the period.
//
// A tank is neither given nor taken: it is named in the inputs, not
// modelled. Conventions: every stamp dates the start of its step, in UTC;
// heat in kWh thermal per step. A participant with no source sends zeros as
// heat given, one with no sink zeros as heat taken; a step where one of its
// series has no value is refused by name, never filled.

import {
  ENGINE_CONTRACT,
  aggregate,
  assertPhysical,
  describeEngine,
  missedSteps,
  runEngine,
  type Db,
  type EnergySharingRequest,
  type EnergySharingResult,
  type EngineSpec,
  type SharingParticipant,
} from '@nexgen-os/core';

export interface HeatSettlementRequest {
  networkId: string;
  /** The period, `[from, to)`, as instants; `from` on the grid of `step`. */
  from: string;
  to: string;
  /** A Postgres interval: `1 hour`, `1 day`. */
  step: string;
  /** What a country's pack or the project sets, passed to the engine as it is. */
  rules?: Record<string, unknown>;
  engine: EngineSpec;
  /** A settlement this computation replaces: it keeps its id and takes the new period, inputs, provenance and results. */
  replaces?: string;
}

export interface HeatSettlementResult {
  settlementId: string;
  /** What the engine said it is: the string the settlement records. */
  engine: string;
  /** The heat shared over the period, kWh thermal. */
  sharedKwh: number;
  /** Per participant: heat given, taken, shared given, shared taken, kWh thermal. */
  participants: Record<string, HeatShare>;
}

export interface HeatShare {
  given_kwh: number;
  taken_kwh: number;
  shared_given_kwh: number;
  shared_taken_kwh: number;
}

interface KeyRow {
  value: { method?: unknown; parameters?: unknown };
  valid_from: string | null;
  valid_to: string | null;
  source: string | null;
  source_code: string | null;
  covers: boolean;
}

interface DeviceRow {
  device_id: string;
  participant_id: string;
  name: string;
  role: 'source' | 'sink' | 'storage';
}

const iso = (at: string | Date) => new Date(at).toISOString().replace('.000Z', 'Z');

/** The direction of the energy_sharing contract each role of a heat device feeds. */
const DIRECTION = { source: 'injection_energy', sink: 'offtake_energy' } as const;

export async function settleHeat(db: Db, request: HeatSettlementRequest): Promise<HeatSettlementResult> {
  const network = (await db.query<{ id: string; project_id: string }>(
    'select id, project_id from heat.networks where id = $1', [request.networkId])).rows[0];
  if (!network) throw new Error(`network_not_found: ${request.networkId}`);

  const grid = (
    await db.query<{ at: Date; aligned: boolean }>(
      `select g at, date_bin($3::interval, $1::timestamptz, timestamptz '2000-01-01 00:00:00+00') = $1::timestamptz aligned
         from generate_series($1::timestamptz, $2::timestamptz - $3::interval, $3::interval) g`,
      [request.from, request.to, request.step],
    )
  ).rows.map((g) => ({ at: iso(g.at), aligned: g.aligned }));
  if (grid.length === 0) throw new Error(`period_empty: ${request.from} to ${request.to} holds no step of ${request.step}`);
  if (!grid[0].aligned) throw new Error(`period_misaligned: ${request.from} is not on the grid of ${request.step}`);
  const from = grid[0].at;
  const to = iso(request.to);

  // The key the project holds over the whole period: one value, no change inside.
  const keys = (
    await db.query<KeyRow>(
      `select value, valid_from, valid_to, source, source_code,
              (valid_from is null or valid_from <= $2::timestamptz) and (valid_to is null or valid_to >= $3::timestamptz) covers
         from attributes
        where object_id = $1 and attribute_type = 'heat_allocation_key'
          and (valid_from is null or valid_from < $3::timestamptz) and (valid_to is null or valid_to > $2::timestamptz)
        order by valid_from nulls first`,
      [network.project_id, from, to],
    )
  ).rows;
  if (keys.length === 0) throw new Error(`key_required: the project of the network has no heat_allocation_key from ${from} to ${to}`);
  if (keys.length > 1) throw new Error(`key_changes_in_period: the heat_allocation_key changes between ${from} and ${to}; settle each period apart`);
  const key = keys[0];
  if (!key.covers) throw new Error(`key_outside_period: the heat_allocation_key holds from ${key.valid_from ? iso(key.valid_from) : 'ever'} to ${key.valid_to ? iso(key.valid_to) : 'ever'}`);
  if (typeof key.value?.method !== 'string') throw new Error('key_invalid: a heat_allocation_key is {"method": "...", "parameters": {...}}');
  const parameters = (key.value.parameters ?? {}) as Record<string, unknown>;

  const described = await describeEngine(request.engine);
  if (!described.kinds.includes('energy_sharing')) {
    throw new Error(`engine_kind_unsupported: ${request.engine.name} accepts ${described.kinds.join(', ')}, not energy_sharing`);
  }

  // The participants the network joins, taking part in the project over the period.
  // Their days are those of their place, the leave day included.
  const participants = (
    await db.query<{ id: string; name: string; category: SharingParticipant['category']; attributes: Record<string, unknown> }>(
      `select p.id, p.name, p.category, attributes_of(p.id, $2::timestamptz) attributes
         from heat.network_participants np
         join participants p on p.id = np.participant_id
        where np.network_id = $1
          and (p.join_date is null or p.join_date::timestamp at time zone coalesce(p.time_zone, 'UTC') < $3::timestamptz)
          and (p.leave_date is null or (p.leave_date + 1)::timestamp at time zone coalesce(p.time_zone, 'UTC') > $2::timestamptz)
        order by p.name, p.id`,
      [network.id, from, to],
    )
  ).rows;
  if (participants.length === 0) throw new Error(`participants_missing: the network joins no participant taking part from ${from} to ${to}`);

  const devices = (await db.query<DeviceRow>(
    'select device_id, participant_id, name, role from heat.network_devices($1)', [network.id])).rows;

  const sent: SharingParticipant[] = [];
  const read: Record<string, unknown> = {};
  for (const p of participants) {
    const values: Record<string, number[]> = {};
    const ids: Record<string, string[]> = {};
    for (const role of ['source', 'sink'] as const) {
      const own = devices.filter((d) => d.participant_id === p.id && d.role === role);
      ids[role] = [];
      for (const d of own) {
        const series = (await db.query<{ id: string }>(
          `select s.id from series s
            where s.object_kind = 'device' and s.object_id = $1 and s.quantity_code = 'heat_energy' and s.kind = 'measured'
              and exists (select 1 from series_values v where v.series_id = s.id and v.at >= $2 and v.at < $3 and v.quality <> 3)`,
          [d.device_id, from, to])).rows;
        if (series.length !== 1) {
          throw new Error(`series_incomplete: ${d.name} of ${p.name} carries ${series.length} measured heat_energy series from ${from} to ${to}, not one`);
        }
        ids[role].push(series[0].id);
      }
      const sum = new Map<number, number>();
      if (ids[role].length > 0) {
        for (const b of await aggregate(db, ids[role], from, to, request.step)) {
          if (b.value !== null && b.series === ids[role].length) sum.set(Date.parse(b.bucket), Number(b.value));
        }
        // Meter by meter: a register beside them says nothing of what the others miss.
        for (const id of ids[role]) for (const at of await missedSteps(db, id, from, to, request.step, [...sum.keys()])) sum.delete(at);
        const missing = grid.filter((g) => !sum.has(Date.parse(g.at))).length;
        if (missing > 0) throw new Error(`series_incomplete: the heat ${role === 'source' ? 'given' : 'taken'} by ${p.name} misses ${missing} of ${grid.length} steps from ${from} to ${to}`);
      }
      values[DIRECTION[role]] = grid.map((g) => sum.get(Date.parse(g.at)) ?? 0);
    }
    read[p.id] = { sources: ids.source, sinks: ids.sink };
    sent.push({
      id: p.id, name: p.name, category: p.category, attributes: p.attributes,
      series: (['offtake_energy', 'injection_energy'] as const).map((quantity) => ({
        quantity_code: quantity, value_kind: 'interval' as const, step: request.step, unit: 'kWh',
        values: grid.map((g, i) => ({ at: g.at, value: values[quantity][i] })),
      })),
    });
  }

  const inputs = {
    engine: { name: request.engine.name, version: described.version, contract: ENGINE_CONTRACT, dependencies: described.dependencies },
    key: { attribute: 'heat_allocation_key', method: key.value.method, parameters, valid_from: key.valid_from && iso(key.valid_from), valid_to: key.valid_to && iso(key.valid_to), source: key.source, source_code: key.source_code },
    rules: request.rules ?? {},
    period: { from, to, step: request.step },
    participants: participants.map((p) => ({ id: p.id, name: p.name, category: p.category, attributes: p.attributes, series: read[p.id] })),
    not_modelled: devices.filter((d) => d.role === 'storage').map((d) => ({ device_id: d.device_id, name: d.name, role: d.role })),
    conventions: { time: 'interval start, UTC', energy: 'kWh thermal per step', given: 'injection_energy of the contract', taken: 'offtake_energy of the contract', missing_role: 'zeros' },
  };

  const engineRequest: EnergySharingRequest = {
    kind: 'energy_sharing', from, to, step: request.step, participants: sent,
    key: { method: key.value.method, parameters }, rules: request.rules ?? {},
  };
  const answer = await runEngine<EnergySharingRequest, EnergySharingResult>(request.engine, engineRequest);
  if (answer.version !== described.version) throw new Error(`engine_contract_mismatch: ${request.engine.name} described itself as ${described.version} and answered as ${answer.version}`);

  // At every step a participant takes from the sharing at most the heat it
  // took and gives at most the heat it gave, and the network shares no more
  // than was given nor more than was taken.
  assertPhysical(sent, answer.result, grid.map((g) => g.at), request.engine.name);

  const total = (series: SharingParticipant['series'], quantity: string) =>
    series.find((s) => s.quantity_code === quantity)!.values.reduce((a, v) => a + Number(v.value), 0);
  const shares: Record<string, HeatShare> = {};
  for (const p of sent) {
    const answered = answer.result.participants?.find((r) => r.id === p.id);
    if (!answered) throw new Error(`engine_contract_mismatch: ${request.engine.name} answered nothing for participant ${p.name}`);
    for (const quantity of ['shared_offtake_energy', 'shared_injection_energy']) {
      const s = answered.series.find((x) => x.quantity_code === quantity);
      if (!s || s.values.length !== grid.length || s.values.some((v, i) => Date.parse(v.at) !== Date.parse(grid[i].at))) {
        throw new Error(`engine_contract_mismatch: ${request.engine.name} answered no ${quantity} on the grid for participant ${p.name}`);
      }
    }
    const round = (x: number) => Math.round(x * 1e6) / 1e6;
    shares[p.id] = {
      given_kwh: round(total(p.series, 'injection_energy')),
      taken_kwh: round(total(p.series, 'offtake_energy')),
      shared_given_kwh: round(total(answered.series, 'shared_injection_energy')),
      shared_taken_kwh: round(total(answered.series, 'shared_offtake_energy')),
    };
  }

  const results = {
    totals: answer.result.totals,
    meta: answer.result.meta,
    participants: sent.map((p) => ({ id: p.id, name: p.name, ...shares[p.id] })),
  };
  const row = request.replaces
    ? (await db.query<{ id: string }>(
        `update heat.settlements set network_id = $2, period_from = $3, period_to = $4, provenance = $5, inputs = $6::jsonb, results = $7::jsonb
          where id = $1 returning id`,
        [request.replaces, network.id, from, to, described.version, JSON.stringify(inputs), JSON.stringify(results)])).rows[0]
    : (await db.query<{ id: string }>(
        `insert into heat.settlements (network_id, period_from, period_to, provenance, inputs, results)
         values ($1, $2, $3, $4, $5::jsonb, $6::jsonb) returning id`,
        [network.id, from, to, described.version, JSON.stringify(inputs), JSON.stringify(results)])).rows[0];
  if (!row) throw new Error(`settlement_not_found: ${request.replaces}`);

  return { settlementId: row.id, engine: answer.version, sharedKwh: Number(answer.result.totals?.shared_energy ?? 0), participants: shares };
}
