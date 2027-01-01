// The `energy_sharing` engine contract: the example engine
// (packages/connectors/sharing-example, pure Python) on a day of three participants
// whose result is written by hand in JSON, its named refusals, and a settlement of
// the `community` module on the energy community of example 3, its key an
// attribute of the project, recorded with the engine's version and stored
// as series of the settlement on the participants. Without Python, the engine's
// tests are skipped and say so.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { personSession, runEngine, type EnergySharingRequest, type EnergySharingResult, type EngineSpec } from '@nexgen-os/core';
import { settleSharing } from '../modules/community/src/sharing.js';
import { USER_A, USER_B, asUser, freshDatabase, one, organisation, repoRoot } from './helpers/db.js';
import { installed as engineInstalled, sharingExample } from './helpers/engines.js';

const PROJECT = '00000000-0000-4000-8000-000300000020';
const VAN_DIJK = '00000000-0000-4000-8000-000300000051';
const PLANT = '00000000-0000-4000-8000-000300000054';
const GROUP = '00000000-0000-4000-8000-000300000055';

// The engine from its folder, with the Python on the path: no installation needed.
const spec: EngineSpec = sharingExample;
const installed = await engineInstalled(spec);
const skipped = installed ? '' : ' (skipped: python3 is not on the path)';
const fake: EngineSpec = { name: 'fake', command: [process.execPath, join(repoRoot, 'tests', 'fixtures', 'connectors', 'fake.mjs'), 'echo'] };

interface Fixture {
  request: EnergySharingRequest;
  expected: {
    totals: Record<string, number>;
    participants: Record<string, Record<string, number>>;
    steps: Record<string, Record<string, Record<string, number>>>;
  };
}
const fixture = JSON.parse(await readFile(join(repoRoot, 'tests', 'fixtures', 'connectors', 'sharing-day.json'), 'utf8')) as Fixture;
const share = (request: EnergySharingRequest) => runEngine<EnergySharingRequest, EnergySharingResult>(spec, request);
const changed = (f: (r: EnergySharingRequest) => void): EnergySharingRequest => {
  const r = structuredClone(fixture.request);
  f(r);
  return r;
};

describe.skipIf(!installed)(`the example sharing engine${skipped}`, () => {
  it('describes itself: pure Python, the energy_sharing kind', () => {
    expect(installed).toMatchObject({ engine: 'sharing_example', version: 'sharing_example 0.3.0', kinds: ['energy_sharing'] });
    expect(Object.keys(installed!.dependencies)).toEqual(['nexgen_sharing_example', 'python']);
  });

  it('shares a day of three participants in proportion to offtake, as written by hand', async () => {
    const { version, result } = await share(fixture.request);
    expect(version).toBe('sharing_example 0.3.0');
    expect(result.totals).toEqual(fixture.expected.totals);
    for (const p of result.participants) expect(p.totals).toEqual(fixture.expected.participants[p.id]);
    for (const [at, byParticipant] of Object.entries(fixture.expected.steps)) {
      for (const [id, quantities] of Object.entries(byParticipant)) {
        const answered = result.participants.find((p) => p.id === id)!;
        for (const [quantity, value] of Object.entries(quantities)) {
          expect(answered.series.find((s) => s.quantity_code === quantity)!.values.find((v) => v.at === at)!.value, `${id} ${quantity} at ${at}`).toBe(value);
        }
      }
    }
    expect(result.meta).toEqual({ key: { method: 'proportional', basis: 'offtake' }, rules: {} });
  });

  it('answers series a caller stores without translation, on the grid of the request', async () => {
    const { result } = await share(fixture.request);
    for (const p of result.participants) {
      expect(p.series.map((s) => s.quantity_code)).toEqual(['shared_offtake_energy', 'shared_injection_energy', 'offtake_energy', 'injection_energy']);
      for (const s of p.series) {
        expect(s).toMatchObject({ value_kind: 'interval', step: '1 hour', unit: 'kWh' });
        expect(s.values.map((v) => v.at)).toEqual(fixture.request.participants[0].series[0].values.map((v) => v.at));
      }
    }
  });

  it('refuses by name what it cannot share', async () => {
    await expect(share(changed((r) => { r.key.method = 'fixed'; }))).rejects.toThrow(/^key_unknown: 'fixed'; this engine shares by proportional$/);
    await expect(share(changed((r) => { r.rules = { max_hours: 1100 }; }))).rejects.toThrow(/^rule_unknown: max_hours; this engine applies no rule$/);
    await expect(share(changed((r) => { r.participants = []; }))).rejects.toThrow(/^participants_missing/);
    await expect(share(changed((r) => { r.participants[1].series[0].values[3].at = '2026-05-02T03:30:00Z'; }))).rejects.toThrow(/^series_misaligned: offtake_energy of participant b/);
    await expect(share(changed((r) => { r.participants[2].series.pop(); }))).rejects.toThrow(/^series_missing: participant p has no injection_energy series$/);
  });
});

describe('energy sharing in a project, as a settlement', () => {
  let db: PGlite;
  const day = { from: '2026-05-02T00:00:00+02:00', to: '2026-05-03T00:00:00+02:00', step: '15 minutes' };

  beforeAll(async () => {
    db = await freshDatabase(['billing', 'community', 'grid']);
    await db.exec(await readFile(join(repoRoot, 'docs', 'demo', '03-energy-community.sql'), 'utf8'));
    await db.query(
      `insert into attributes (object_kind, object_id, attribute_type, value, valid_from, valid_to, source)
       values ('project', $1, 'allocation_key', '{"method": "proportional", "parameters": {}}', '2026-01-01T00:00:00+01:00', '2027-01-01T00:00:00+01:00', 'general assembly 2025')`,
      [PROJECT],
    );
  });

  afterAll(async () => {
    await db.close();
  });

  it.skipIf(!installed)('hands the participants\' metered offtake and injection to the engine and stores its answer on each participant', async () => {
    const r = await settleSharing(db, { projectId: PROJECT, ...day, engine: spec });
    expect(r.engine).toBe('sharing_example 0.3.0');
    // Four participants behind a meter; the group's meters are its members'.
    expect(Object.keys(r.series).sort()).toEqual(['00000000-0000-4000-8000-000300000051', '00000000-0000-4000-8000-000300000052', '00000000-0000-4000-8000-000300000053', PLANT]);
    expect(r.series[GROUP]).toBeUndefined();

    // Step by step, what the consumers received is what the plant gave, and what is left adds back to the meters.
    const read = async (series: string) =>
      (await db.query<{ value: number }>('select value from resample($1, $2, $3, $4)', [series, day.from, day.to, day.step])).rows.map((v) => v.value);
    const received = await Promise.all(Object.keys(r.series).map((p) => read(r.series[p].shared_offtake_energy)));
    const given = await read(r.series[PLANT].shared_injection_energy);
    expect(given).toHaveLength(96);
    given.forEach((g, i) => expect(received.reduce((sum, p) => sum + p[i], 0)).toBeCloseTo(g, 4));
    const injected = await read('00000000-0000-4000-8000-000300000074');
    const left = await read(r.series[PLANT].injection_energy);
    injected.forEach((v, i) => expect(left[i] + given[i]).toBeCloseTo(v, 5));
    const vanDijkMetered = await read('00000000-0000-4000-8000-000300000071');
    const vanDijkLeft = await read(r.series[VAN_DIJK].offtake_energy);
    const vanDijkReceived = await read(r.series[VAN_DIJK].shared_offtake_energy);
    vanDijkMetered.forEach((v, i) => expect(vanDijkLeft[i] + vanDijkReceived[i]).toBeCloseTo(v, 5));
    expect(r.sharedKwh).toBeCloseTo(given.reduce((a, b) => a + b, 0), 3);

    const series = await one<{ kind: string; object_id: string; source: string }>(db, 'select kind, object_id, source from series where id = $1', [r.series[VAN_DIJK].shared_offtake_energy]);
    expect(series).toEqual({ kind: 'simulated', object_id: VAN_DIJK, source: `community.settlements:${r.settlementId}` });
  });

  it.skipIf(!installed)('shares electricity alone: what the gas meter of a participant measures takes no part', async () => {
    const before = await settleSharing(db, { projectId: PROJECT, ...day, engine: spec });
    const gas = (await one<{ id: string }>(db, `select declare_meter($1, '871000000000000900', 'gs1_gsrn', 'gas', 'offtake', '2025-01-01') id`, [VAN_DIJK])).id;
    await db.query(
      `select store(null, array_agg(t), array_agg(1::float8), p_series => jsonb_build_object('object_kind', 'meter', 'object_id', $1::uuid, 'quantity_code', 'offtake_energy', 'kind', 'measured', 'step', '15 minutes'))
         from generate_series($2::timestamptz, $3::timestamptz - interval '15 minutes', '15 minutes') t`, [gas, day.from, day.to]);
    const after = await settleSharing(db, { projectId: PROJECT, ...day, engine: spec });
    const received = async (r: typeof before) => (await one<{ v: number }>(db, `select sum(value)::float8 v from series_values where series_id = $1`, [r.series[VAN_DIJK].shared_offtake_energy])).v;
    expect(await received(after)).toBeCloseTo(await received(before), 6);
    await db.query('delete from community.settlements where id = any ($1)', [[before.settlementId, after.settlementId]]);
    await db.query('delete from series where object_id = $1', [gas]);
    await db.query('delete from meters where id = $1', [gas]);
  });

  it.skipIf(!installed)('settles within the transaction of a person where no rule says a perimeter, as the surfaces do', async () => {
    await db.query(`insert into auth.users (id) values ($1) on conflict do nothing`, [USER_A]);
    await db.query(`insert into organisation_members (organisation_id, user_id, role) select organisation_id, $2, 'owner' from projects where id = $1 on conflict do nothing`, [PROJECT, USER_A]);
    const client = { exec: (sql: string) => db.exec(sql).then(() => undefined), query: async (sql: string, params?: unknown[]) => (await db.query(sql, params)).rows, close: async () => undefined };
    const session = personSession(client as never, { kind: 'user', userId: USER_A }, { writable: true });
    const r = await session.run((as) => settleSharing(as, { projectId: PROJECT, ...day, engine: spec }));
    expect(await one(db, `select inputs->'perimeter'->'participants' p from community.settlements where id = $1`, [r.settlementId])).toEqual({ p: null });
    await db.query('delete from community.settlements where id = $1', [r.settlementId]);
  });

  it('refuses by name an answer no grid could deliver, and stores nothing of it', async () => {
    const greedy: EngineSpec = { name: 'fake', command: [process.execPath, join(repoRoot, 'tests', 'fixtures', 'connectors', 'fake.mjs'), 'greedy'] };
    const before = await one<{ n: number }>(db, 'select count(*)::int n from community.settlements');
    await expect(settleSharing(db, { projectId: PROJECT, ...day, engine: greedy })).rejects.toThrow(/^settlement_exceeds_physics: /);
    expect(await one<{ n: number }>(db, 'select count(*)::int n from community.settlements')).toEqual(before);
  });

  it.skipIf(!installed)('is a settlement that names its engine, its key, its period and the series it read; a new computation replaces the one it names', async () => {
    const earlier = await settleSharing(db, { projectId: PROJECT, ...day, engine: spec });
    const first = await settleSharing(db, { projectId: PROJECT, ...day, engine: spec, replaces: earlier.settlementId });
    expect(first.settlementId).toBe(earlier.settlementId);
    expect(first.sharedKwh).toBeCloseTo(earlier.sharedKwh, 9);
    const settlement = await one<{ provenance: string; project_id: string; inputs: Record<string, any>; results: Record<string, any> }>(
      db, 'select provenance, project_id, inputs, results from community.settlements where id = $1', [first.settlementId],
    );
    expect(settlement).toMatchObject({ provenance: 'sharing_example 0.3.0', project_id: PROJECT });
    expect(settlement.inputs.engine).toMatchObject({ name: 'sharing_example', version: 'sharing_example 0.3.0', contract: 1 });
    expect(settlement.inputs.key).toEqual({
      method: 'proportional', parameters: {}, valid_from: '2025-12-31T23:00:00Z', valid_to: '2026-12-31T23:00:00Z', source: 'general assembly 2025', source_code: null,
    });
    expect(settlement.inputs.period).toEqual({ from: '2026-05-01T22:00:00Z', to: '2026-05-02T22:00:00Z', step: '15 minutes' });
    const plant = settlement.inputs.participants.find((p: { id: string }) => p.id === PLANT);
    expect(plant.series).toEqual({ offtake_energy: [], injection_energy: ['00000000-0000-4000-8000-000300000074'] });
    expect(settlement.results.totals.steps).toBe(96);
    expect(settlement.results.meta.key).toEqual({ method: 'proportional', basis: 'offtake' });
    // The series of the settlement it replaced were written again.
    expect((await db.query('select id from series where id = $1', [earlier.series[PLANT].injection_energy])).rows).toEqual([]);
  });

  it.skipIf(!installed)('hands each participant its attributes, for a key that reads them', async () => {
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, source) values ('participant', $1, 'allocation_share', '0.4', 'general assembly 2025')`, [VAN_DIJK]);
    const r = await settleSharing(db, { projectId: PROJECT, ...day, engine: spec });
    const settlement = await one<{ inputs: Record<string, any> }>(db, 'select inputs from community.settlements where id = $1', [r.settlementId]);
    expect(settlement.inputs.participants.find((p: { id: string }) => p.id === VAN_DIJK).attributes).toEqual({ allocation_share: 0.4 });
    await expect(db.query(`insert into attributes (object_kind, object_id, attribute_type, value) values ('participant', $1, 'allocation_share', '1.5')`, ['00000000-0000-4000-8000-000300000052']))
      .rejects.toThrow(/allocation_share/);
  });

  it.skipIf(!installed)('refuses a period its meters do not cover, and passes on the engine\'s own refusals', async () => {
    await expect(settleSharing(db, { projectId: PROJECT, from: '2026-05-31T21:00:00Z', to: '2026-06-01T01:00:00Z', step: '15 minutes', engine: spec }))
      .rejects.toThrow(/^series_incomplete: offtake_energy of .* misses 12 of 16 steps/);
    await expect(settleSharing(db, { projectId: PROJECT, ...day, rules: { max_hours: 1100 }, engine: spec })).rejects.toThrow(/^rule_unknown: max_hours/);
  });

  it('refuses what it cannot hand to an engine, before starting one', async () => {
    await expect(settleSharing(db, { projectId: VAN_DIJK, ...day, engine: spec })).rejects.toThrow(/^project_not_found/);
    await expect(settleSharing(db, { projectId: PROJECT, ...day, from: '2026-05-02T00:07:00Z', engine: spec })).rejects.toThrow(/^period_misaligned/);
    await expect(settleSharing(db, { projectId: PROJECT, from: '2025-05-02T00:00:00Z', to: '2025-05-03T00:00:00Z', step: '1 hour', engine: spec })).rejects.toThrow(/^key_required/);
    await expect(settleSharing(db, { projectId: PROJECT, from: '2026-12-31T00:00:00Z', to: '2027-01-02T00:00:00Z', step: '1 hour', engine: spec })).rejects.toThrow(/^key_outside_period/);
    await expect(settleSharing(db, { projectId: PROJECT, ...day, engine: fake })).rejects.toThrow(/^engine_kind_unsupported: fake accepts echo, pv_yield, not energy_sharing$/);
    await db.query(
      `insert into attributes (object_kind, object_id, attribute_type, value, valid_from, source) values ('project', $1, 'allocation_key', '{"method": "fixed", "parameters": {}}', '2027-01-01T00:00:00+01:00', 'general assembly 2026')`,
      [PROJECT],
    );
    await expect(settleSharing(db, { projectId: PROJECT, from: '2026-12-31T00:00:00Z', to: '2027-01-02T00:00:00Z', step: '1 hour', engine: spec })).rejects.toThrow(/^key_changes_in_period/);
  });

  it('keeps the key and the settlement to the organisation of the project', async () => {
    await organisation(db, 'Another cooperative', USER_B);
    await asUser(db, USER_B, async () => {
      expect((await db.query(`select id from attributes where attribute_type = 'allocation_key'`)).rows).toEqual([]);
      await expect(settleSharing(db, { projectId: PROJECT, ...day, engine: spec })).rejects.toThrow(/^project_not_found/);
    });
  });
});

describe('a settlement where the rules require a consent to sharing', () => {
  let db: PGlite;
  const day = { from: '2026-05-02T00:00:00+02:00', to: '2026-05-03T00:00:00+02:00', step: '15 minutes' };

  beforeAll(async () => {
    db = await freshDatabase(['billing', 'community', 'grid']);
    await db.exec(await readFile(join(repoRoot, 'docs', 'demo', '03-energy-community.sql'), 'utf8'));
    await db.query(
      `insert into attributes (object_kind, object_id, attribute_type, value, valid_from, source)
       values ('project', $1, 'allocation_key', '{"method": "proportional", "parameters": {}}', '2026-01-01T00:00:00+01:00', 'general assembly 2025'),
              ('project', $1, 'sharing_consent_required', 'true', null, 'statutes, article 7')`,
      [PROJECT],
    );
  });

  afterAll(async () => {
    await db.close();
  });

  it('refuses by name the participants without a valid consent, and settles once each holds one', async () => {
    await expect(settleSharing(db, { projectId: PROJECT, ...day, engine: fake })).rejects.toThrow(/^consent_missing: .* hold no consent to sharing/);
    const members = (await db.query<{ id: string }>(`select id from participants where project_id = $1 and country is not null`, [PROJECT])).rows;
    for (const m of members) await db.query(`select community.give_consent($1, 'sharing', '2026-01-01T00:00:00Z', 'the member')`, [m.id]);
    // One revoked before the day: refused again, naming it alone.
    const c = (await one<{ id: string }>(db, `select id from community.consents where participant_id = $1`, [VAN_DIJK])).id;
    await db.query(`select community.revoke_consent($1, '2026-04-01T00:00:00Z', 'Moved out', 'the member')`, [c]);
    const name = (await one<{ name: string }>(db, 'select name from participants where id = $1', [VAN_DIJK])).name;
    await expect(settleSharing(db, { projectId: PROJECT, ...day, engine: fake })).rejects.toThrow(new RegExp(`^consent_missing: ${name} hold`));
    await db.query(`select community.give_consent($1, 'sharing', '2026-04-15T00:00:00Z', 'the member')`, [VAN_DIJK]);
    await expect(settleSharing(db, { projectId: PROJECT, ...day, engine: fake })).rejects.not.toThrow(/consent_missing/);
  });

  it('refuses the step a register falls silent in, its energy that of the whole silence', async () => {
    const greedy: EngineSpec = { name: 'fake', command: [process.execPath, join(repoRoot, 'tests', 'fixtures', 'connectors', 'fake.mjs'), 'greedy'] };
    const { organisation_id } = await one<{ organisation_id: string }>(db, 'select organisation_id from projects where id = $1', [PROJECT]);
    const project = (await one<{ id: string }>(db, `insert into projects (organisation_id, name, kind, country) values ($1, 'Registers', 'energy_community', 'NL') returning id`, [organisation_id])).id;
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, source) values ('project', $1, 'allocation_key', '{"method": "proportional", "parameters": {}}', 'statutes')`, [project]);
    const member = (await one<{ id: string }>(db, `select join_project($1, 'Member', '{"country": "NL"}', 'producer', p_time_zone => 'Europe/Brussels') id`, [project])).id;
    const meter = (await one<{ id: string }>(db, `select declare_meter($1, '541448000000000901', 'gs1_gsrn') id`, [member])).id;
    // 1 kWh an hour from midnight UTC, read every hour; the index of 04:00 is the end of the period.
    const read = (hours: number[]) => db.query(`select store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`,
      [hours.map((h) => new Date(Date.UTC(2026, 5, 1, h)).toISOString()), hours.map((h) => 100 + h),
        JSON.stringify({ object_kind: 'meter', object_id: meter, quantity_code: 'offtake_energy', value_kind: 'cumulative', step: '1 hour' })]);
    const settle = () => settleSharing(db, { projectId: project, from: '2026-06-01T00:00:00Z', to: '2026-06-01T04:00:00Z', step: '1 hour', engine: greedy })
      .then(() => 'settled', (e: Error) => e.message);
    // Silent from 03:00 to 09:00: the last hour would take the 6 kWh of six.
    await read([0, 1, 2, 3, 9]);
    expect(await settle()).toMatch(/^series_incomplete: offtake_energy of Member misses 1 of 4 steps/);
    await read([4]);
    expect(await settle()).not.toMatch(/^series_incomplete/);
  });

  it('reads who takes part by the days of their place, the leave day included', async () => {
    const greedy: EngineSpec = { name: 'fake', command: [process.execPath, join(repoRoot, 'tests', 'fixtures', 'connectors', 'fake.mjs'), 'greedy'] };
    const { organisation_id } = await one<{ organisation_id: string }>(db, 'select organisation_id from projects where id = $1', [PROJECT]);
    const project = (await one<{ id: string }>(db, `insert into projects (organisation_id, name, kind, country) values ($1, 'Overseas', 'energy_community', 'NL') returning id`, [organisation_id])).id;
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, source) values ('project', $1, 'allocation_key', '{"method": "proportional", "parameters": {}}', 'statutes')`, [project]);
    const member = (await one<{ id: string }>(db,
      `select join_project($1, 'Member', '{"country": "NL"}', 'producer', p_join_date => '2026-06-10', p_time_zone => 'America/Los_Angeles') id`, [project])).id;
    await db.query(`update participants set leave_date = '2026-06-20' where id = $1`, [member]);
    // Midnight of its place is 07:00 UTC: the day before it joins and the day after it leaves have nobody.
    const settle = (from: string, to: string) => settleSharing(db, { projectId: project, from, to, step: '1 hour', engine: greedy });
    await expect(settle('2026-06-09T07:00:00Z', '2026-06-10T07:00:00Z')).rejects.toThrow(/^participants_missing/);
    await expect(settle('2026-06-21T07:00:00Z', '2026-06-22T07:00:00Z')).rejects.toThrow(/^participants_missing/);
    // On its first day and in the last hours of its last one it takes part, and the perimeter is read on that day of its place.
    for (const [from, to, on] of [['2026-06-10T07:00:00Z', '2026-06-11T07:00:00Z', '2026-06-10'], ['2026-06-21T05:00:00Z', '2026-06-21T07:00:00Z', '2026-06-20']] as const) {
      const r = await settle(from, to);
      expect(Object.keys(r.series)).toEqual([member]);
      expect((await one<{ d: string }>(db, `select inputs->'perimeter'->>'on' d from community.settlements where id = $1`, [r.settlementId])).d).toBe(on);
    }
    // Midnight in Brussels is the day before in UTC: a producer that joins on 1 July is there on 1 July.
    await db.query(`update participants set time_zone = 'Europe/Brussels', join_date = '2026-07-01', leave_date = null where id = $1`, [member]);
    const r = await settle('2026-07-01T00:00:00+02:00', '2026-07-02T00:00:00+02:00');
    expect((await one<{ d: string }>(db, `select inputs->'perimeter'->>'on' d from community.settlements where id = $1`, [r.settlementId])).d).toBe('2026-07-01');
  });
});

describe.skipIf(!installed)(`a settlement of a member that joins within the period${skipped}`, () => {
  let db: PGlite;
  let project: string;
  const members: Record<string, string> = {};
  const settle = (from = '2026-06-01T00:00:00Z', to = '2026-06-03T00:00:00Z') => settleSharing(db, { projectId: project, from, to, step: '1 hour', engine: spec });

  beforeAll(async () => {
    db = await freshDatabase(['community']);
    const org = await organisation(db, 'A cooperative');
    project = (await one<{ id: string }>(db, `insert into projects (organisation_id, name, kind, country) values ($1, 'Harbour', 'energy_community', 'NL') returning id`, [org])).id;
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, source) values ('project', $1, 'allocation_key', '{"method": "proportional", "parameters": {}}', 'statutes')`, [project]);
    // Two days read by the hour: the plant injects 3 kWh, Ann and Ben take 2 kWh each. Ben's meter was read before he joined.
    for (const [n, name, category, quantity, value] of [[1, 'Plant', 'producer', 'injection_energy', 3], [2, 'Ann', 'consumer', 'offtake_energy', 2], [3, 'Ben', 'consumer', 'offtake_energy', 2]] as const) {
      members[name] = (await one<{ id: string }>(db, `select join_project($1, $2, '{"country": "NL"}', $3, p_time_zone => 'UTC') id`, [project, name, category])).id;
      const meter = (await one<{ id: string }>(db, `select declare_meter($1, $2, 'gs1_gsrn') id`, [members[name], `87100000000000000${n}`])).id;
      await db.query(`select store(null, array(select generate_series('2026-06-01 00:00+00'::timestamptz, '2026-06-02 23:00+00', '1 hour')), array_fill($1::float8, array[48]), p_series => $2::jsonb)`,
        [value, JSON.stringify({ object_kind: 'meter', object_id: meter, quantity_code: quantity, value_kind: 'interval', step: '1 hour' })]);
    }
  });

  afterAll(async () => {
    await db.close();
  });

  const total = async (series: string) => one<{ n: number; kwh: number }>(db, 'select count(*)::int n, sum(value)::float8 kwh from series_values where series_id = $1', [series]);

  it('shares nothing with it before the day it joins', async () => {
    // Worked by hand. Both there for two days: 3 kWh an hour for 4 asked, 144 shared.
    expect((await settle()).sharedKwh).toBeCloseTo(144, 6);
    // Ben joins on the second day. The first, Ann alone takes 2 of the 3 kWh: 48;
    // the second, 3 shared an hour, 1.5 each: 72. In all 120, Ann 48 + 36, Ben 36.
    await db.query(`update participants set join_date = '2026-06-02' where id = $1`, [members.Ben]);
    const r = await settle();
    expect(r.sharedKwh).toBeCloseTo(120, 6);
    expect((await total(r.series[members.Ann].shared_offtake_energy)).kwh).toBeCloseTo(84, 4);
    const ben = await total(r.series[members.Ben].shared_offtake_energy);
    // Nothing is said of the day he was not there: his offtake then is no part of the settlement.
    expect(ben.n).toBe(24);
    expect(ben.kwh).toBeCloseTo(36, 4);
    const { part } = await one<{ part: unknown }>(db, `select jsonb_path_query_first(inputs, '$.participants[*] ? (@.name == "Ben").takes_part') part from community.settlements where id = $1`, [r.settlementId]);
    expect(part).toEqual({ from: '2026-06-02T00:00:00Z', to: '2026-06-03T00:00:00Z' });
  });

  it('nor after the day it leaves, and asks nothing of its meters then', async () => {
    await db.query(`update participants set join_date = null, leave_date = '2026-06-01' where id = $1`, [members.Ben]);
    // The first day 72, 36 each; the second, Ann alone, 48.
    expect((await settle()).sharedKwh).toBeCloseTo(120, 6);
    await db.query(`delete from series_values v using series s, meters m where v.series_id = s.id and m.id = s.object_id and m.participant_id = $1 and v.at >= '2026-06-02 00:00+00'`, [members.Ben]);
    expect((await settle()).sharedKwh).toBeCloseTo(120, 6);
  });

  it('refuses a step it joins or leaves within', async () => {
    // Midnight in Kolkata is 18:30 UTC.
    await db.query(`update participants set time_zone = 'Asia/Kolkata' where id = $1`, [members.Ben]);
    await expect(settle()).rejects.toThrow(/^participation_changes_in_step: Ben leaves at 2026-06-01T18:30:00.000Z, within the step of 2026-06-01T18:00:00.000Z/);
  });
});

describe('a settlement of a participant with several meters', () => {
  let db: PGlite;
  let project: string;
  let farm: string;
  const hours = Array.from({ length: 48 }, (_, h) => new Date(Date.UTC(2026, 5, 1, h)).toISOString());
  const day = (d: 1 | 2) => ({ from: `2026-06-0${d}T00:00:00Z`, to: `2026-06-0${d + 1}T00:00:00Z`, step: '1 hour' });
  const measure = (kind: string, id: string, quantity: string, at: string[], kwh: number, step = '1 hour') =>
    db.query(`select store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`,
      [at, at.map(() => kwh), JSON.stringify({ object_kind: kind, object_id: id, quantity_code: quantity, step })]);
  const offtakeOf = async (d: 1 | 2) => {
    const r = await settleSharing(db, { projectId: project, ...day(d), engine: spec });
    const read = async (id: string) => (await one<{ kwh: number }>(db, 'select sum(value) kwh from resample($1, $2, $3, $4)', [id, day(d).from, day(d).to, '1 hour'])).kwh;
    return (await read(r.series[farm].offtake_energy)) + (await read(r.series[farm].shared_offtake_energy));
  };

  beforeAll(async () => {
    db = await freshDatabase(['community']);
    const org = await organisation(db, 'A cooperative of farms', USER_B);
    project = (await one<{ id: string }>(db, `insert into projects (organisation_id, name, kind, country) values ($1, 'Farms', 'energy_community', 'BE') returning id`, [org])).id;
    const plant = (await one<{ id: string }>(db, `select join_project($1, 'Plant', '{"country": "BE"}', 'producer') id`, [project])).id;
    farm = (await one<{ id: string }>(db, `select join_project($1, 'Farm', '{"country": "BE"}', 'consumer') id`, [project])).id;
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, source) values ('project', $1, 'allocation_key', '{"method": "proportional", "parameters": {}}', 'statutes')`, [project]);
    const meter = async (participant: string, number: string) => (await one<{ id: string }>(db, `select declare_meter($1, $2, 'gs1_gsrn') id`, [participant, number])).id;
    await measure('meter', await meter(plant, '541448000000000077'), 'injection_energy', hours, 1);
    // The stable says 3 kWh an hour for two days; the dairy 2 kWh an hour, and nothing on the afternoon of the second.
    await measure('meter', await meter(farm, '541448000000000084'), 'offtake_energy', hours, 3);
    await measure('meter', await meter(farm, '541448000000000091'), 'offtake_energy', hours.slice(0, 36), 2);
  });

  afterAll(async () => {
    await db.close();
  });

  it.skipIf(!installed)('adds its meters up, and refuses the steps one of them misses, whatever the other says', async () => {
    expect(await offtakeOf(1)).toBeCloseTo(24 * 5, 6);
    await expect(offtakeOf(2)).rejects.toThrow(/^series_incomplete: offtake_energy of Farm misses 12 of 24 steps/);
  });

  it.skipIf(!installed)('asks a meter nothing outside the days it is open', async () => {
    await db.query(`update meters set valid_to = '2026-06-02' where identifier = '541448000000000091'`);
    await db.query(`delete from series_values where series_id = (select s.id from series s join meters m on m.id = s.object_id where m.identifier = '541448000000000091') and at >= '2026-06-02T00:00:00Z'`);
    expect(await offtakeOf(1)).toBeCloseTo(24 * 5, 6);
    expect(await offtakeOf(2)).toBeCloseTo(24 * 3, 6);
  });

  it.skipIf(!installed)('reads the whole the participant says of itself once, never with its meters beside it', async () => {
    await measure('participant', farm, 'offtake_energy', hours, 5);
    expect(await offtakeOf(1)).toBeCloseTo(24 * 5, 6);
  });

  it.skipIf(!installed)('takes an hour that lacks one of its quarter hours for a missing one, never for a smaller one', async () => {
    const quarters = Array.from({ length: 192 }, (_, q) => new Date(Date.UTC(2026, 5, 1) + q * 900_000).toISOString());
    await db.query(`delete from series where object_id = $1 and quantity_code = 'offtake_energy' and kind = 'measured'`, [farm]);
    // 1 kWh a quarter hour, whole on the first day; three quarter hours of three hours missing on the second.
    await measure('participant', farm, 'offtake_energy', quarters.filter((_, q) => ![100, 121, 150].includes(q)), 1, '15 minutes');
    expect(await offtakeOf(1)).toBeCloseTo(24 * 4, 6);
    await expect(offtakeOf(2)).rejects.toThrow(/^series_incomplete: offtake_energy of Farm misses 3 of 24 steps/);
  });

  it.skipIf(!installed)('takes the steps of a meter from the source that measured them, and refuses those two sources did', async () => {
    await db.query(`delete from series where kind = 'measured' and quantity_code = 'offtake_energy'`);
    await db.query(`insert into sources (code, name) values ('a_dongle', 'A dongle'), ('an_operator', 'An operator')`);
    const stable = (await one<{ id: string }>(db, `select id from meters where identifier = '541448000000000084'`)).id;
    const read = (source_code: string, name: string, at: string[], kwh: number) =>
      db.query(`select store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`,
        [at, at.map(() => kwh), JSON.stringify({ object_kind: 'meter', object_id: stable, quantity_code: 'offtake_energy', step: '1 hour', source_code, name })]);
    // The dongle reads two tariffs until 18:00 of the first day; the operator gives the hours after it.
    await read('a_dongle', 'tariff 1', hours.slice(0, 18), 2);
    await read('a_dongle', 'tariff 2', hours.slice(0, 18), 1);
    await read('an_operator', 'whole', hours.slice(18), 3);
    expect(await offtakeOf(1)).toBeCloseTo(24 * 3, 6);
    expect(await offtakeOf(2)).toBeCloseTo(24 * 3, 6);
    // The operator also gives its days: the same energy, read once, and a day says nothing of its hours.
    const day = (at: string, kwh: number) =>
      db.query(`select store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`,
        [[at], [kwh], JSON.stringify({ object_kind: 'meter', object_id: stable, quantity_code: 'offtake_energy', step: '1 day', source_code: 'an_operator', name: 'whole by day' })]);
    await day(hours[24], 72);
    expect(await offtakeOf(2)).toBeCloseTo(24 * 3, 6);
    // The operator then gives six of the hours the dongle had read.
    await read('an_operator', 'whole', hours.slice(12, 18), 3);
    await expect(offtakeOf(1)).rejects.toThrow(/^series_sources_overlap: offtake_energy of Farm is measured on 6 of 24 steps .* by more than one of (a_dongle, an_operator|an_operator, a_dongle); keep one/);
    expect(await offtakeOf(2)).toBeCloseTo(24 * 3, 6);
  });
});

describe('a settlement of participants without meters, read from their curves', () => {
  let db: PGlite;
  let project: string;
  let plant: string;
  let school: string;
  const hours = Array.from({ length: 24 }, (_, h) => `2026-06-01T${String(h).padStart(2, '0')}:00:00Z`);

  beforeAll(async () => {
    db = await freshDatabase(['community', 'actions', 'consumption', 'solar']);
    const org = await organisation(db, 'A study office', USER_B);
    project = (await one<{ id: string }>(db, `insert into projects (organisation_id, name, kind, country) values ($1, 'A study', 'energy_community', 'BE') returning id`, [org])).id;
    plant = (await one<{ id: string }>(db, `select join_project($1, 'Plant', '{"country": "BE"}', 'producer') id`, [project])).id;
    school = (await one<{ id: string }>(db, `select join_project($1, 'School', '{"country": "BE"}', 'consumer') id`, [project])).id;
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, source) values ('project', $1, 'allocation_key', '{"method": "proportional", "parameters": {}}', 'statutes')`, [project]);
    // The plant's yield, an estimate of the solar module: 2 kWh an hour from 8 to 16 UTC.
    const pv = (await one<{ id: string }>(db, `select install_device($1, 'solar', 'Roof array') id`, [plant])).id;
    const estimate = (await one<{ id: string }>(db, `insert into solar.estimates (device_id, provenance, inputs, results) values ($1, 'a yield engine 1.0', '{}', '{}') returning id`, [pv])).id;
    await db.query(`select store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`, [
      hours, hours.map((_, h) => (h >= 8 && h < 16 ? 2 : 0)),
      JSON.stringify({ object_kind: 'device', object_id: pv, quantity_code: 'production_energy', kind: 'simulated', step: '1 hour', source: `solar.estimates:${estimate}` }),
    ]);
    // The school's measured consumption, 1 kWh an hour.
    await db.query(`select store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`, [
      hours, hours.map(() => 1), JSON.stringify({ object_kind: 'participant', object_id: school, quantity_code: 'consumption_energy', step: '1 hour' }),
    ]);
  });

  afterAll(async () => {
    await db.close();
  });

  it('refuses a production series on a meter: a meter measures offtake and injection', async () => {
    const meter = (await one<{ id: string }>(db, `select declare_meter($1, '541448000000000077', 'gs1_gsrn') id`, [plant])).id;
    await expect(db.query(`select series_ensure('meter', $1, 'production_energy', 'measured', 'interval', '1 hour')`, [meter])).rejects.toThrow(/^production_on_meter/);
  });

  it('reads production measured first, else the estimate, through solar.curve_series()', async () => {
    const chosen = await db.query<{ kind: string }>(`select kind from solar.curve_series($1, '2026-06-01', '2026-06-02')`, [plant]);
    expect(chosen.rows).toEqual([{ kind: 'simulated' }]);
  });

  it.skipIf(!installed)('nets production and consumption step by step, and shares what is left within the caps', async () => {
    const r = await settleSharing(db, { projectId: project, from: hours[0], to: '2026-06-02T00:00:00Z', step: '1 hour', engine: spec });
    expect(r.sharedKwh).toBeCloseTo(8, 6);
    const inputs = (await one<{ inputs: { participants: { name: string; series: Record<string, unknown> }[] } }>(db, 'select inputs from community.settlements where id = $1', [r.settlementId])).inputs;
    expect(inputs.participants.find((p) => p.name === 'Plant')!.series).toMatchObject({ offtake_energy: [], injection_energy: [], curves: { production: expect.any(Object) } });
  });

  it.skipIf(!installed)('reads an estimate for the hours a later one leaves it, within an hour too', async () => {
    // The day by the hour, then half past 10:00 to 12:00 by the quarter hour: each says its own part, and neither misses anything of the other's.
    const study = (await one<{ id: string }>(db, `select join_project($1, 'Billed school', '{"country": "BE"}', 'consumer') id`, [project])).id;
    const estimate = (at: string[], kwh: number, step: string, source: string) =>
      db.query(`select store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`,
        [at, at.map(() => kwh), JSON.stringify({ object_kind: 'participant', object_id: study, quantity_code: 'consumption_energy', kind: 'simulated', step, source })]);
    const quarters = (from: number, to: number) => Array.from({ length: (to - from) * 4 }, (_, q) => new Date(Date.UTC(2026, 5, 1) + from * 3_600_000 + q * 900_000).toISOString());
    await estimate(quarters(0, 24), 0.25, '15 minutes', 'the day');
    await estimate(quarters(10.5, 12), 0.5, '15 minutes', 'an hour and a half of it');
    const r = await settleSharing(db, { projectId: project, from: hours[0], to: '2026-06-02T00:00:00Z', step: '1 hour', engine: spec });
    const settled = await one<{ v: number }>(db, `select sum(v.value) v from series se join series_values v on v.series_id = se.id where se.source = $1 and se.object_id = $2 and se.quantity_code in ('shared_offtake_energy', 'offtake_energy')`, [`community.settlements:${r.settlementId}`, study]);
    expect(settled.v).toBeCloseTo(24 - 1.5 + 3, 6);
    await db.query('delete from participants where id = $1', [study]);
  });

  it.skipIf(!installed)('refuses a curve that misses steps, never taken for zero', async () => {
    // Hourly curves on a grid of quarter hours hold one step in four.
    await expect(settleSharing(db, { projectId: project, from: hours[0], to: '2026-06-02T00:00:00Z', step: '15 minutes', engine: spec }))
      .rejects.toThrow(/^series_incomplete: the production curve of Plant misses 72 of 96 steps/);
  });

  it('reads a system whose source changed whole, and one two sources measured once', async () => {
    const roof = (await one<{ id: string }>(db, `select join_project($1, 'Monitored roof', '{"country": "BE"}', 'producer') id`, [project])).id;
    const pv = (await one<{ id: string }>(db, `select install_device($1, 'solar', 'Its array') id`, [roof])).id;
    await db.query(`insert into sources (code, name) values ('first_portal', 'First portal'), ('second_portal', 'Second portal')`);
    const write = async (fields: Record<string, unknown>, at: string[], kwh: number) =>
      (await one<{ series_id: string }>(db, `select series_id from store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`,
        [at, at.map(() => kwh), JSON.stringify({ object_kind: 'device', object_id: pv, quantity_code: 'production_energy', step: '1 hour', ...fields })])).series_id;
    const curve = async () => {
      const rows = (await db.query<{ value: number; series: Record<string, string> }>(`select value, series from solar.curve($1, '2026-06-01T00:00:00Z', '2026-06-02T00:00:00Z', '1 hour')`, [roof])).rows;
      return { kwh: rows.reduce((sum, r) => sum + r.value, 0), hours: rows.length, series: Object.assign({}, ...rows.map((r) => r.series)) as Record<string, string> };
    };
    // Estimated: the day at 1 kWh an hour, then its afternoon at 2.
    const estimated: string[] = [];
    for (const [at, kwh] of [[hours, 1], [hours.slice(12), 2]] as const) {
      const estimate = (await one<{ id: string }>(db, `insert into solar.estimates (device_id, provenance, inputs, results) values ($1, 'a yield engine 1.0', '{}', '{}') returning id`, [pv])).id;
      estimated.push(await write({ kind: 'simulated', source: `solar.estimates:${estimate}` }, [...at], kwh));
    }
    expect(await curve()).toEqual({ kwh: 36, hours: 24, series: Object.fromEntries(estimated.map((id) => [id, 'simulated'])) });
    // Measured by one portal until noon, by another after it: the whole day, and no estimate.
    const first = await write({ source_code: 'first_portal' }, hours.slice(0, 12), 3);
    const second = await write({ source_code: 'second_portal' }, hours.slice(12), 5);
    expect(await curve()).toEqual({ kwh: 96, hours: 24, series: { [first]: 'measured', [second]: 'measured' } });
    // Each measured hours the other lacks and some of the same: neither is the whole.
    await write({ source_code: 'second_portal' }, hours.slice(10, 12), 3);
    await expect(curve()).rejects.toThrow(new RegExp(`^series_sources_overlap: production_energy of device ${pv} is measured on 2 steps .* first_portal, second_portal`));
    // The second then gives the whole day: it is read alone.
    await write({ source_code: 'second_portal' }, hours.slice(0, 10), 3);
    expect(await curve()).toEqual({ kwh: 96, hours: 24, series: { [second]: 'measured' } });
    await db.query('delete from participants where id = $1', [roof]);
  });

  it.skipIf(!installed)('refuses a curve one system of which falls silent or is measured in part, never settled on what is left', async () => {
    // A second array of the plant, measured by the quarter hour: 1 kWh from 8 to 16 UTC.
    const second = (await one<{ id: string }>(db, `select install_device($1, 'solar', 'Second array') id`, [plant])).id;
    const quarters = Array.from({ length: 96 }, (_, q) => new Date(Date.UTC(2026, 5, 1, 0, 15 * q)).toISOString());
    const write = (lost: number[]) => {
      const kept = quarters.map((at, q) => ({ at, q })).filter(({ q }) => !lost.includes(q));
      return db.query(`select store(null, $1::timestamptz[], $2::float8[], p_series => $3::jsonb)`, [
        kept.map(({ at }) => at), kept.map(({ q }) => (q >= 32 && q < 64 ? 0.25 : 0)),
        JSON.stringify({ object_kind: 'device', object_id: second, quantity_code: 'production_energy', kind: 'measured', step: '15 minutes' })]);
    };
    const settle = () => settleSharing(db, { projectId: project, from: hours[0], to: '2026-06-02T00:00:00Z', step: '1 hour', engine: spec });
    // Noon lacks a quarter hour, 14:00 is silent.
    await write([49, 56, 57, 58, 59]);
    await expect(settle()).rejects.toThrow(/^series_incomplete: the production curve of Plant misses 2 of 24 steps/);
    await write([]);
    const r = await settle();
    const { inputs } = await one<{ inputs: { participants: { name: string; series: { curves?: { production: object } } }[] } }>(db, 'select inputs from community.settlements where id = $1', [r.settlementId]);
    expect(Object.values(inputs.participants.find((p) => p.name === 'Plant')!.series.curves!.production).sort()).toEqual(['measured', 'simulated']);
    expect(r.sharedKwh).toBeCloseTo(8, 6);
  });
});
