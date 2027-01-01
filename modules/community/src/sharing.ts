// Energy sharing in a project, computed by an engine and recorded as a settlement.
//
// The module reads, it does not share: it gathers the participants of a
// project taking part over the period, the offtake and injection metered
// behind each one by its electricity meters, on one grid of steps, the
// allocation key the project holds as its attribute, what each participant
// carries for a key (its attributes) and the rules the caller passes (a country's pack, the
// project's statutes); it hands them to an engine of the `energy_sharing`
// kind (packages/core/src/connectors/sharing.ts) and stores what the engine
// answers — for each participant, what it received from the sharing and
// gave to it, and what is left for its supplier and the grid — as
// simulated series of the settlement, on the participant.
//
// The perimeter of the operation is applied, not only checked: where the
// rules of the participants' places say one (`sharing_perimeter`), a
// participant `community.check_perimeter()` finds outside it on the first
// day of the period is left out of the sharing and named in the warnings
// (`outside_perimeter`) — a producer or a prosumer is kept, the operation
// standing around its production, and named (`producer_outside_perimeter`):
// under a distance between the members furthest apart both ends of the
// pair are out, and the consumer is the one that goes — one it cannot
// decide is kept and named (`perimeter_undecided`); where the rules cap the installed power of the
// operation (`sharing_max_power_kw`), a power above it is named
// (`power_over_cap`, `community.check_power()`).
//
// Conventions: every stamp dates the start of its step, in UTC; energy in
// kWh per step. A participant with no series of a direction (a producer's
// offtake) sends zeros for it; one whose series misses steps of the period
// is refused by name, never filled, over the days it takes part, outside which
// it shares nothing (`stepsTakingPart()`): each of its meters over the days it is
// open, and each series of a curve read in place of a meter. Two sources that
// measured the same steps of one meter (a dongle and the operator) counted one
// energy twice over: refused by name, `series_sources_overlap`, never added up.

import {
  ENGINE_CONTRACT,
  SHARING_INPUTS,
  SHARING_OUTPUTS,
  aggregate,
  assertPhysical,
  atomically,
  describeEngine,
  isWhole,
  missedSteps,
  runEngine,
  stepsOf,
  stepsTakingPart,
  seriesParts,
  store,
  type Db,
  type EnergySharingRequest,
  type EnergySharingResult,
  type EngineSpec,
  type SharingParticipant,
} from '@nexgen-os/core';

export interface SettlementRequest {
  projectId: string;
  /** The period, `[from, to)`, as instants; `from` on the grid of `step`. */
  from: string;
  to: string;
  /** A Postgres interval: `15 minutes`, `1 hour`. */
  step: string;
  /** What a country's pack or the project sets, passed to the engine as it is. */
  rules?: Record<string, unknown>;
  engine: EngineSpec;
  /** A settlement this computation replaces: it keeps its id and takes the new inputs, provenance, results and series. */
  replaces?: string;
}

export interface SettlementResult {
  settlementId: string;
  /** What the engine said it is: the string the settlement records. */
  engine: string;
  sharedKwh: number;
  /** For each participant, the series of each output. */
  series: Record<string, Record<string, string>>;
  /** What the settlement left out or could not decide, each starting with its name. */
  warnings: string[];
}

interface PerimeterRow {
  participant_id: string;
  name: string;
  in_perimeter: boolean | null;
  criteria: unknown;
  rule: unknown;
}

interface KeyRow {
  value: { method?: unknown; parameters?: unknown };
  valid_from: string | null;
  valid_to: string | null;
  source: string | null;
  source_code: string | null;
  covers: boolean;
}

interface ParticipantRow {
  id: string;
  name: string;
  category: SharingParticipant['category'];
  attributes: Record<string, unknown>;
  /** The first day of the period, where the participant is. */
  first_day: string;
  /** The instants its join day starts and its leave day ends, where it is; null for no bound. */
  joins: string | Date | null;
  leaves: string | Date | null;
}

/** A measured series of a participant or of one of its meters, with the instants that meter opens and closes. */
interface SeriesRow {
  id: string;
  object_id: string;
  source_code: string | null;
  value_kind: string;
  /** Its step and the one the sharing is read at, in seconds; null when it has no regular one. */
  step: number | null;
  asked: number;
  opens: string | Date | null;
  closes: string | Date | null;
}

/** The part of the period a participant takes part in. */
const partOf = (p: ParticipantRow, from: string, to: string) => ({
  from: p.joins !== null && Date.parse(iso(p.joins)) > Date.parse(from) ? iso(p.joins) : from,
  to: p.leaves !== null && Date.parse(iso(p.leaves)) < Date.parse(to) ? iso(p.leaves) : to,
});

const iso = (at: string | Date) => new Date(at).toISOString().replace('.000Z', 'Z');

export async function settleSharing(db: Db, request: SettlementRequest): Promise<SettlementResult> {
  const project = (await db.query<{ id: string }>('select id from projects where id = $1', [request.projectId])).rows[0];
  if (!project) throw new Error(`project_not_found: ${request.projectId}`);

  const grid = (await stepsOf(db, { kind: 'project', id: request.projectId }, request.from, request.to, request.step)).map((at) => ({ at: iso(at) }));
  const from = grid[0].at;
  const to = iso(request.to);

  // The key the project holds over the whole period: one value, no change inside.
  const keys = (
    await db.query<KeyRow>(
      `select value, valid_from, valid_to, source, source_code,
              (valid_from is null or valid_from <= $2::timestamptz) and (valid_to is null or valid_to >= $3::timestamptz) covers
         from attributes
        where object_id = $1 and attribute_type = 'allocation_key'
          and (valid_from is null or valid_from < $3::timestamptz) and (valid_to is null or valid_to > $2::timestamptz)
        order by valid_from nulls first`,
      [request.projectId, from, to],
    )
  ).rows;
  if (keys.length === 0) throw new Error(`key_required: the project has no allocation_key from ${from} to ${to}`);
  if (keys.length > 1) throw new Error(`key_changes_in_period: the project's allocation_key changes between ${from} and ${to}; share each period apart`);
  const key = keys[0];
  if (!key.covers) throw new Error(`key_outside_period: the project's allocation_key holds from ${key.valid_from ? iso(key.valid_from) : 'ever'} to ${key.valid_to ? iso(key.valid_to) : 'ever'}`);
  if (typeof key.value?.method !== 'string') throw new Error('key_invalid: an allocation_key is {"method": "...", "parameters": {...}}');
  const parameters = (key.value.parameters ?? {}) as Record<string, unknown>;

  // Where the pack (or the project, the organisation) says a consent to
  // sharing is required, a participant without one over the whole period is refused.
  const unconsented = (
    await db.query<{ name: string }>(
      `select m.name from community.consents_missing($1, 'sharing', $2::timestamptz, $3::timestamptz) m
        where community.parameter_if_decided('participant', m.participant_id, 'sharing_consent_required', $2::timestamptz)->'value' = 'true'::jsonb`,
      [request.projectId, from, to],
    )
  ).rows;
  if (unconsented.length > 0) {
    throw new Error(`consent_missing: ${unconsented.map((u) => u.name).join(', ')} hold no consent to sharing from ${from} to ${to}, which the rules of their place require`);
  }

  const described = await describeEngine(request.engine);
  if (!described.kinds.includes('energy_sharing')) {
    throw new Error(`engine_kind_unsupported: ${request.engine.name} accepts ${described.kinds.join(', ')}, not energy_sharing`);
  }

  // The participants taking part over the period, groups left out: a group carries no meter of its own.
  // Their days are those of their place, the leave day included.
  const participants = (
    await db.query<ParticipantRow>(
      `select p.id, p.name, p.category, attributes_of(p.id, $2::timestamptz) attributes,
              to_char($2::timestamptz at time zone coalesce(p.time_zone, 'UTC'), 'YYYY-MM-DD') first_day,
              day_start('participant', p.id, p.join_date) joins, day_start('participant', p.id, p.leave_date + 1) leaves
         from participants p
        where p.project_id = $1 and p.country is not null
          and (p.join_date is null or p.join_date::timestamp at time zone coalesce(p.time_zone, 'UTC') < $3::timestamptz)
          and (p.leave_date is null or (p.leave_date + 1)::timestamp at time zone coalesce(p.time_zone, 'UTC') > $2::timestamptz)
        order by p.name, p.id`,
      [request.projectId, from, to],
    )
  ).rows;
  if (participants.length === 0) throw new Error(`participants_missing: the project has no participant taking part from ${from} to ${to}`);

  // The perimeter and the power of the operation on the first day of the period, a day of its place.
  const day = participants.map((p) => p.first_day).sort().at(-1)!;
  const warnings: string[] = [];
  const perimeter = await perimeterOf(db, request.projectId, day);
  const producing = new Set(participants.filter((p) => p.category === 'producer' || p.category === 'prosumer').map((p) => p.id));
  const out = perimeter?.filter((r) => r.in_perimeter === false) ?? [];
  const outside = new Set(out.filter((r) => !producing.has(r.participant_id)).map((r) => r.participant_id));
  const kept = out.filter((r) => producing.has(r.participant_id));
  const undecided = perimeter?.filter((r) => r.in_perimeter === null) ?? [];
  if (outside.size > 0) {
    warnings.push(`outside_perimeter: ${participants.filter((p) => outside.has(p.id)).map((p) => p.name).join(', ')} outside the perimeter of the operation on ${day}, left out of the sharing`);
  }
  if (kept.length > 0) {
    warnings.push(`producer_outside_perimeter: ${kept.map((r) => r.name).join(', ')} outside the perimeter of the operation on ${day}, kept as the production the operation stands around`);
  }
  const absent = perimeter === null ? [] : participants.filter((p) => !perimeter.some((r) => r.participant_id === p.id));
  if (absent.length > 0) {
    warnings.push(`perimeter_undecided: ${absent.map((p) => p.name).join(', ')} not taking part on ${day}, the day the perimeter of the operation is read; kept`);
  }
  if (undecided.length > 0) {
    warnings.push(`perimeter_undecided: whether ${undecided.map((r) => r.name).join(', ')} are within the perimeter cannot be decided on ${day} (a place, a municipality or a substation not said); kept`);
  }
  const power = (await db.query<{ p: { max_kw: number | null; installed_kw: number | null; within: boolean | null } }>(
    'select community.check_power($1, $2::date) p', [request.projectId, day])).rows[0].p;
  if (power.within === false) {
    warnings.push(`power_over_cap: the producers of the operation carry ${power.installed_kw} kW on ${day}, above the ${power.max_kw} kW the rules allow`);
  }
  const sharing = participants.filter((p) => !outside.has(p.id));
  if (sharing.length === 0) throw new Error(`participants_missing: no participant of the project is within the perimeter of the operation on ${day}`);


  // The curves of the modules that hold them, when installed: what a
  // participant with no metered series of its own is read from.
  const curves = (
    await db.query<{ production: boolean; consumption: boolean }>(
      `select to_regprocedure('solar.curve(uuid, timestamptz, timestamptz, interval)') is not null production,
              to_regprocedure('consumption.curve(uuid, timestamptz, timestamptz, interval)') is not null consumption`,
    )
  ).rows[0];

  const sent: SharingParticipant[] = [];
  const read: Record<string, Record<string, unknown>> = {};
  const starts = grid.map((g) => Date.parse(g.at));
  // The steps each participant takes part in: before it joins and after it leaves it shares nothing.
  const taking = new Map(sharing.map((p) => [p.id, stepsTakingPart(p, starts, Date.parse(to))]));
  for (const p of sharing) {
    const its = starts.filter((at) => taking.get(p.id)!.has(at));
    const metered: Record<string, Map<number, number>> = {};
    const ids: Record<string, string[]> = {};
    for (const quantity of SHARING_INPUTS) {
      const series = (
        await db.query<SeriesRow>(
          `select se.id, se.object_id, se.source_code, se.value_kind, extract(epoch from se.step)::float8 step, extract(epoch from $3::interval)::float8 asked, day_start('meter', m.id, m.valid_from) opens, day_start('meter', m.id, m.valid_to) closes
             from series se left join meters m on se.object_kind = 'meter' and m.id = se.object_id
            where se.quantity_code = $2 and se.kind = 'measured'
              and (se.object_id = $1 or (m.resource = 'electricity' and m.id in (select meter_id from participant_meters($1))))
            order by se.id`,
          [p.id, quantity, request.step],
        )
      ).rows;
      // Its own series say the whole of the participant; its meters', added up, otherwise.
      const own = series.filter((s) => s.object_id === p.id);
      const chosen = own.length > 0 ? own : series;
      const sum = new Map<number, number>();
      const silent = new Set<number>();
      const spoke = new Set<string>();
      // Meter by meter: one that is open and says nothing is never hidden by another that speaks.
      for (const object of new Set(chosen.map((s) => s.object_id))) {
        const of = chosen.filter((s) => s.object_id === object);
        const values = new Map<number, number>();
        // Source by source: the registers of one add up, two sources are two readings of one energy.
        const sources = new Set(of.map((s) => s.source_code));
        let twice = 0;
        for (const source of sources) {
          const its = of.filter((s) => s.source_code === source);
          const kind = its.some((s) => s.value_kind === 'cumulative') ? 'cumulative' : 'interval';
          // Two steps of a source are one energy of the meter: the shortest that says the whole of a
          // bucket gives it, and one longer than the step asked says nothing of it.
          const stepped = object !== p.id && its.every((s) => s.value_kind === 'interval' && s.step !== null);
          const steps = stepped ? [...new Set(its.map((s) => s.step!))].filter((step) => step <= its[0].asked).sort((a, b) => a - b) : [null];
          const once = new Map<number, number>();
          for (const step of steps) {
            const registers = its.filter((s) => step === null || s.step === step);
            // A cumulative register puts the energy of a silence in the step it falls silent in.
            const silence = new Set<number>();
            for (const s of registers.filter((s) => s.value_kind === 'cumulative')) {
              for (const at of await missedSteps(db, s.id, from, to, request.step, grid.map((g) => Date.parse(g.at)))) silence.add(at);
            }
            for (const b of await aggregate(db, registers.map((s) => s.id), from, to, request.step)) {
              const at = Date.parse(b.bucket);
              if (b.value === null || !isWhole(b, kind) || silence.has(at) || once.has(at)) continue;
              once.set(at, Number(b.value));
              for (const s of registers) spoke.add(s.id);
            }
          }
          for (const [at, value] of once) {
            if (values.has(at)) twice += 1;
            values.set(at, value);
          }
        }
        if (twice > 0) {
          const names = [...sources].map((s) => s ?? 'no source').join(', ');
          throw new Error(`series_sources_overlap: ${quantity} of ${p.name} is measured on ${twice} of ${grid.length} steps from ${from} to ${to} by more than one of ${names}; keep one of them for these steps`);
        }
        const opens = of[0].opens === null ? -Infinity : Date.parse(iso(of[0].opens));
        const closes = of[0].closes === null ? Infinity : Date.parse(iso(of[0].closes));
        for (const g of grid) {
          const at = Date.parse(g.at);
          const value = values.get(at);
          if (value !== undefined) sum.set(at, (sum.get(at) ?? 0) + value);
          else if (opens <= at && at < closes) silent.add(at);
        }
      }
      const missing = chosen.length === 0 ? 0 : its.filter((at) => silent.has(at) || !sum.has(at)).length;
      if (missing > 0) throw new Error(`series_incomplete: ${quantity} of ${p.name} misses ${missing} of ${its.length} steps from ${from} to ${to}`);
      ids[quantity] = chosen.map((s) => s.id).filter((id) => spoke.has(id));
      metered[quantity] = sum;
    }
    read[p.id] = { ...ids };

    // No meter read: the participant's production (measured first) and
    // consumption curves, netted step by step — what it consumes of its own
    // production is min(production, consumption), never more.
    if (SHARING_INPUTS.every((q) => ids[q].length === 0) && (curves.production || curves.consumption)) {
      const curve = async (sql: string) => {
        const rows = (await db.query<{ bucket: string | Date; value: number | null; series: Record<string, string> }>(sql, [p.id, from, to, request.step])).rows;
        const values = new Map(rows.filter((r) => r.value !== null).map((r) => [Date.parse(iso(r.bucket)), Number(r.value)]));
        const series = rows.length === 0 ? null : Object.assign({}, ...rows.map((r) => r.series)) as Record<string, string>;
        // The curve adds its series up: a step one of them misses is no smaller step.
        for (const part of await seriesParts(db, Object.keys(series ?? {}), from, to)) {
          for (const at of await missedSteps(db, part.seriesId, part.from, part.to, request.step, [...values.keys()])) values.delete(at);
        }
        return { values, series };
      };
      const production = curves.production ? await curve('select bucket, value, series from solar.curve($1, $2, $3, $4::interval)') : null;
      const consumption = curves.consumption
        ? await curve('select bucket, value, series from consumption.curve($1, $2, $3, $4::interval)')
        : null;
      if ((production?.values.size ?? 0) + (consumption?.values.size ?? 0) > 0) {
        for (const [name, c] of [['production', production], ['consumption', consumption]] as const) {
          const missing = c && c.values.size > 0 ? its.filter((at) => !c.values.has(at)).length : 0;
          if (missing > 0) throw new Error(`series_incomplete: the ${name} curve of ${p.name} misses ${missing} of ${its.length} steps from ${from} to ${to}`);
        }
        const off = new Map<number, number>();
        const inj = new Map<number, number>();
        for (const g of grid) {
          const at = Date.parse(g.at);
          const prod = production?.values.get(at) ?? 0;
          const cons = consumption?.values.get(at) ?? 0;
          const self = Math.min(prod, cons);
          off.set(at, cons - self);
          inj.set(at, prod - self);
        }
        metered.offtake_energy = off;
        metered.injection_energy = inj;
        read[p.id] = { ...ids, curves: { production: production?.series ?? null, consumption: consumption?.series ?? null, netted: 'offtake = consumption − min(production, consumption), injection = production − min(production, consumption)' } };
      }
    }
    sent.push({
      id: p.id, name: p.name, category: p.category, attributes: p.attributes,
      series: SHARING_INPUTS.map((quantity) => ({
        quantity_code: quantity, value_kind: 'interval' as const, step: request.step, unit: 'kWh',
        values: grid.map((g) => ({ at: g.at, value: (taking.get(p.id)!.has(Date.parse(g.at)) ? metered[quantity].get(Date.parse(g.at)) : 0) ?? 0 })),
      })),
    });
  }

  const inputs = {
    engine: { name: request.engine.name, version: described.version, contract: ENGINE_CONTRACT, dependencies: described.dependencies },
    key: { method: key.value.method, parameters, valid_from: key.valid_from && iso(key.valid_from), valid_to: key.valid_to && iso(key.valid_to), source: key.source, source_code: key.source_code },
    rules: request.rules ?? {},
    period: { from, to, step: request.step },
    participants: sharing.map((p) => ({ id: p.id, name: p.name, category: p.category, attributes: p.attributes, takes_part: partOf(p, from, to), series: read[p.id] })),
    perimeter: { on: day, participants: perimeter, left_out: [...outside] },
    power,
    conventions: { time: 'interval start, UTC', energy: 'kWh per step', missing_direction: 'zeros' },
  };

  const engineRequest: EnergySharingRequest = {
    kind: 'energy_sharing', from, to, step: request.step, participants: sent,
    key: { method: key.value.method, parameters }, rules: request.rules ?? {},
  };
  const answer = await runEngine<EnergySharingRequest, EnergySharingResult>(request.engine, engineRequest);
  if (answer.version !== described.version) throw new Error(`engine_contract_mismatch: ${request.engine.name} described itself as ${described.version} and answered as ${answer.version}`);

  // What was shared cannot exceed what crossed the meters: at every step a
  // participant receives at most its offtake and gives at most its
  // injection, and the project shares no more than it injected nor more than
  // it took — the energy received is energy given.
  assertPhysical(sent, answer.result, grid.map((g) => g.at), request.engine.name);

  // The settlement is written, or the one it replaces takes the new inputs;
  // the answer is stored as it comes, once checked against the request.
  const settlementId = await writeSettlement(db, request, described.version, inputs);
  const stored: Record<string, Record<string, string>> = {};
  for (const p of sharing) {
    const answered = answer.result.participants?.find((r) => r.id === p.id);
    if (!answered) throw new Error(`engine_contract_mismatch: ${request.engine.name} answered nothing for participant ${p.name}`);
    stored[p.id] = {};
    for (const quantity of SHARING_OUTPUTS) {
      const s = answered.series.find((x) => x.quantity_code === quantity);
      if (!s || s.values.length !== grid.length || s.values.some((v, i) => Date.parse(v.at) !== Date.parse(grid[i].at))) {
        throw new Error(`engine_contract_mismatch: ${request.engine.name} answered no ${quantity} on the grid for participant ${p.name}`);
      }
      const { seriesId } = await store(db, {
        object_kind: 'participant', object_id: p.id, quantity_code: quantity, kind: 'simulated', value_kind: 'interval', step: request.step, source: `community.settlements:${settlementId}`,
      }, s.values.filter((v) => taking.get(p.id)!.has(Date.parse(v.at))), { unit: s.unit ?? null });
      stored[p.id][quantity] = seriesId;
    }
  }

  const results = {
    totals: answer.result.totals,
    meta: answer.result.meta,
    warnings,
    participants: sharing.map((p) => ({ id: p.id, totals: answer.result.participants.find((r) => r.id === p.id)!.totals, series: stored[p.id] })),
  };
  await db.query('update community.settlements set results = $2::jsonb where id = $1', [settlementId, JSON.stringify(results)]);
  return { settlementId, engine: answer.version, sharedKwh: Number(answer.result.totals?.shared_energy ?? 0), series: stored, warnings };
}

/**
 * Each participant within the perimeter of the operation on a day, as
 * `community.check_perimeter()` decides it; null where the rules of the
 * places say no perimeter (`sharing_perimeter` decided nowhere).
 */
async function perimeterOf(db: Db, projectId: string, day: string): Promise<PerimeterRow[] | null> {
  try {
    // Under a savepoint: a refusal read here as « no perimeter » leaves the caller's transaction going.
    return (await atomically(db, () => db.query<PerimeterRow>(
      'select participant_id, name, in_perimeter, criteria, rule from community.check_perimeter($1, $2::date)', [projectId, day]))).rows;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/^(parameter_missing|parameter_not_decided): sharing_perimeter\b/.test(message)) return null;
    throw e;
  }
}

/**
 * A new row of `community.settlements` with its inputs and provenance, or the
 * one the request replaces with the new ones, its series removed to be
 * written again. Its results follow once the series are stored.
 */
async function writeSettlement(db: Db, request: SettlementRequest, provenance: string, inputs: unknown): Promise<string> {
  const row = request.replaces
    ? (await db.query<{ id: string }>(
        'update community.settlements set project_id = $2, provenance = $3, inputs = $4::jsonb where id = $1 returning id',
        [request.replaces, request.projectId, provenance, JSON.stringify(inputs)])).rows[0]
    : (await db.query<{ id: string }>(
        `insert into community.settlements (organisation_id, project_id, provenance, inputs, results)
         values (object_organisation('project', $1), $1, $2, $3::jsonb, '{}') returning id`,
        [request.projectId, provenance, JSON.stringify(inputs)])).rows[0];
  if (!row) throw new Error(`settlement_not_found: ${request.replaces}`);
  if (request.replaces) await db.query('delete from series where source = $1', [`community.settlements:${row.id}`]);
  return row.id;
}
