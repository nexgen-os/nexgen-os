// The `heat` module: heat shared on a district heat network over two winter
// days, settled by the example engine of the `energy_sharing` kind and
// worked by hand. The waste heat recovered from a data centre is given to
// the loop; a school and a block of flats take heat from it; a tank sits on
// the loop and is not modelled. The key is the project's
// `heat_allocation_key`: in proportion to the heat taken. Without Python,
// the settlement is skipped and says so; the refusals before an engine
// starts run everywhere.
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { store, type EngineSpec } from '@nexgen-os/core';
import { USER_B, asUser, freshDatabase, insert, one, organisation, repoRoot } from '../../../tests/helpers/db.js';
import { installed as engineInstalled, sharingExample } from '../../../tests/helpers/engines.js';
import { settleHeat } from '../src/sharing.js';

let db: PGlite;
let org: string;
let project: string;
let network: string;
let centre: string;
let school: string;
let flats: string;
let recovery: string;
let tank: string;
let flatsSubstation: string;

const FROM = '2026-01-12T00:00:00Z';
const TO = '2026-01-14T00:00:00Z';

const installed = await engineInstalled(sharingExample);
const skipped = installed ? '' : ' (skipped: python3 is not on the path)';
// An engine that answers more than physics allows: its answer is checked before anything is stored.
const greedy: EngineSpec = { name: 'fake', command: [process.execPath, join(repoRoot, 'tests', 'fixtures', 'connectors', 'fake.mjs'), 'greedy'] };

const refusal = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (e) {
    return (e as Error).message.split(':')[0];
  }
  return 'accepted';
};

const install = async (participantId: string, type: string, name: string) =>
  (await one<{ id: string }>(db, `select install_device($1, $2, $3, null, null, '2025-01-01') id`, [participantId, type, name])).id;

/** The heat a device gave or took each day, kWh thermal, from 12 January. */
const heat = (deviceId: string, days: number[]) =>
  store(db, { object_kind: 'device', object_id: deviceId, quantity_code: 'heat_energy', step: '1 day' },
    days.map((value, i) => ({ at: `2026-01-${12 + i}T00:00:00Z`, value })));

const settle = (engine: EngineSpec = sharingExample, replaces?: string) =>
  settleHeat(db, { networkId: network, from: FROM, to: TO, step: '1 day', engine, replaces });

beforeAll(async () => {
  db = await freshDatabase(['heat']);
  org = await organisation(db, 'A heat cooperative');
  await organisation(db, 'Another company', USER_B);
  // A country is data: Testland, its currency and its time zone, as a pack writes them.
  await db.query(`insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing`);
  await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                  values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz')`);
  project = await insert(db, 'projects', { organisation_id: org, name: 'District heat', country: 'ZZ' });
  const member = (name: string, category: string) =>
    insert(db, 'participants', { organisation_id: org, project_id: project, name, category, country: 'ZZ', time_zone: 'UTC' });
  centre = await member('Data centre', 'producer');
  school = await member('School', 'consumer');
  flats = await member('Block of flats', 'consumer');
  recovery = await install(centre, 'waste_heat', 'Heat recovery');
  tank = await install(centre, 'thermal_storage', 'Buffer tank');
  const schoolPlant = await install(school, 'boiler', 'School substation');
  flatsSubstation = await install(flats, 'boiler', 'Flats substation');
  await db.query(
    `insert into heat.devices (id, role, carrier, capacity_kwh) values
       ($1, 'source', 'water', null), ($2, 'storage', 'water', 2000), ($3, 'sink', 'water', null), ($4, 'sink', 'water', null)`,
    [recovery, tank, schoolPlant, flatsSubstation],
  );
  network = await insert(db, 'heat.networks', { organisation_id: org, project_id: project, name: 'Low temperature loop', carrier: 'water' });
  for (const p of [centre, school, flats]) {
    await db.query(`insert into heat.network_participants (network_id, participant_id) values ($1, $2)`, [network, p]);
  }
  await heat(recovery, [100, 80]);
  await heat(schoolPlant, [60, 50]);
});

afterAll(async () => {
  await db.close();
});

describe('heat shared on a network, before an engine starts', () => {
  it('refuses a network the person cannot read', async () => {
    expect(await asUser(db, USER_B, () => refusal(settle))).toBe('network_not_found');
  });

  it('refuses a project without a heat allocation key', async () => {
    expect(await refusal(settle)).toBe('key_required');
  });

  it('refuses a participant whose sink has no measured heat', async () => {
    await db.query(
      `insert into attributes (object_kind, object_id, attribute_type, value, quality)
       values ('project', $1, 'heat_allocation_key', '{"method": "proportional", "parameters": {}}', 'published')`,
      [project],
    );
    const message = await settle().then(() => 'accepted', (e: Error) => e.message);
    expect(message).toMatch(/^series_incomplete: Flats substation of Block of flats carries 0 measured heat_energy series/);
  });

  it('refuses a step where the heat taken has no value, never filled', async () => {
    await heat(flatsSubstation, [40]);
    expect(await refusal(settle)).toBe('series_incomplete');
    // Read by the hour, the second day silent from 13:00: a day measured in part is not a day.
    const again = () => db.query(`delete from series where object_id = $1`, [flatsSubstation]);
    await again();
    await store(db, { object_kind: 'device', object_id: flatsSubstation, quantity_code: 'heat_energy', step: '1 hour' },
      Array.from({ length: 37 }, (_, h) => ({ at: new Date(Date.parse(FROM) + h * 3_600_000).toISOString(), value: 2 })));
    await expect(settle()).rejects.toThrow(/^series_incomplete: the heat taken by Block of flats misses 1 of 2 steps/);
    // A register on a second substation counts the whole of both days, and hides nothing of the first.
    const second = await install(flats, 'boiler', 'Flats second substation');
    await db.query(`insert into heat.devices (id, role, carrier) values ($1, 'sink', 'water')`, [second]);
    await store(db, { object_kind: 'device', object_id: second, quantity_code: 'heat_energy', value_kind: 'cumulative', step: '1 hour' },
      Array.from({ length: 49 }, (_, h) => ({ at: new Date(Date.parse(FROM) + h * 3_600_000).toISOString(), value: 100 + h })));
    await expect(settle()).rejects.toThrow(/^series_incomplete: the heat taken by Block of flats misses 1 of 2 steps/);
    await db.query('delete from devices where id = $1', [second]);
    await again();
    await heat(flatsSubstation, [40]);
  });

  it('reads the meter of the period, whatever meter came before it', async () => {
    const before = await store(db, { object_kind: 'device', object_id: flatsSubstation, quantity_code: 'heat_energy', name: 'Meter before', step: '1 day' },
      [{ at: '2025-12-01T00:00:00Z', value: 7 }]);
    // The refusal is the one of the meter in place, which lacks the second day.
    await expect(settle()).rejects.toThrow(/^series_incomplete: the heat taken by Block of flats misses 1 of 2 steps/);
    await db.query('delete from series where id = $1', [before.seriesId]);
  });

  it('reads who takes part by the days of their place, the leave day included', async () => {
    const overseas = await insert(db, 'projects', { organisation_id: org, name: 'Overseas', country: 'ZZ' });
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, quality)
                    values ('project', $1, 'heat_allocation_key', '{"method": "proportional", "parameters": {}}', 'published')`, [overseas]);
    const member = await insert(db, 'participants', { organisation_id: org, project_id: overseas, name: 'Member', category: 'consumer', country: 'ZZ',
      time_zone: 'America/Los_Angeles', join_date: '2026-01-10', leave_date: '2026-01-20' });
    const loop = await insert(db, 'heat.networks', { organisation_id: org, project_id: overseas, name: 'Loop', carrier: 'water' });
    await db.query('insert into heat.network_participants (network_id, participant_id) values ($1, $2)', [loop, member]);
    // Midnight of its place is 08:00 UTC in winter.
    const over = (from: string, to: string) => refusal(() => settleHeat(db, { networkId: loop, from, to, step: '1 hour', engine: greedy }));
    expect(await over('2026-01-09T08:00:00Z', '2026-01-10T08:00:00Z')).toBe('participants_missing');
    expect(await over('2026-01-21T08:00:00Z', '2026-01-22T08:00:00Z')).toBe('participants_missing');
    expect(await over('2026-01-10T08:00:00Z', '2026-01-11T08:00:00Z')).not.toBe('participants_missing');
    expect(await over('2026-01-21T06:00:00Z', '2026-01-21T08:00:00Z')).not.toBe('participants_missing');
    await db.query('delete from projects where id = $1', [overseas]);
  });
});

describe.skipIf(!installed)(`a settlement of heat shared${skipped}`, () => {
  let settlementId: string;

  it('shares the heat given in proportion to the heat taken, as worked by hand', async () => {
    await store(db, { object_kind: 'device', object_id: flatsSubstation, quantity_code: 'heat_energy', step: '1 day' },
      [{ at: '2026-01-13T00:00:00Z', value: 40 }]);
    const r = await settle();
    settlementId = r.settlementId;
    // Worked by hand. 12 January: given 100, taken 60 + 40 = 100, shared
    // min(100, 100) = 100; the school 60, the flats 40. 13 January: given 80,
    // taken 50 + 40 = 90, shared min(80, 90) = 80; the school 80 × 50 / 90 =
    // 44.444444, the flats 80 × 40 / 90 = 35.555556. Over both days: 180
    // shared, the data centre gave 180 of its 180; the school took 110 and
    // 104.444444 of it from the sharing, the flats 80 and 75.555556.
    expect(r.engine).toBe('sharing_example 0.3.0');
    expect(r.sharedKwh).toBe(180);
    expect(r.participants[centre]).toEqual({ given_kwh: 180, taken_kwh: 0, shared_given_kwh: 180, shared_taken_kwh: 0 });
    expect(r.participants[school]).toEqual({ given_kwh: 0, taken_kwh: 110, shared_given_kwh: 0, shared_taken_kwh: 104.444444 });
    expect(r.participants[flats]).toEqual({ given_kwh: 0, taken_kwh: 80, shared_given_kwh: 0, shared_taken_kwh: 75.555556 });
  });

  it('shares nothing with a participant before the day it joins', async () => {
    await db.query(`update participants set join_date = '2026-01-13' where id = $1`, [flats]);
    const r = await settle(sharingExample, settlementId);
    // 12 January: given 100, the school alone takes 60. 13 January, as above: 80, the flats 35.555556.
    expect(r.sharedKwh).toBe(140);
    expect(r.participants[flats]).toEqual({ given_kwh: 0, taken_kwh: 40, shared_given_kwh: 0, shared_taken_kwh: 35.555556 });
    await db.query('update participants set join_date = null where id = $1', [flats]);
    await settle(sharingExample, settlementId);
  });

  it('settles by the days of the place, the one of 25 hours too', async () => {
    const away = await insert(db, 'projects', { organisation_id: org, name: 'Heat in Brussels', country: 'ZZ' });
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, quality)
                    values ('project', $1, 'heat_allocation_key', '{"method": "proportional", "parameters": {}}', 'published')`, [away]);
    const loop = await insert(db, 'heat.networks', { organisation_id: org, project_id: away, name: 'Loop', carrier: 'water' });
    const midnights = ['2026-10-23T22:00:00Z', '2026-10-24T22:00:00Z', '2026-10-25T23:00:00Z'];
    const joined: string[] = [];
    for (const [name, category, role, values] of [['Plant', 'producer', 'source', [100, 80, 90]], ['Hall', 'consumer', 'sink', [60, 90, 70]]] as const) {
      const id = await insert(db, 'participants', { organisation_id: org, project_id: away, name, category, country: 'ZZ', time_zone: 'Europe/Brussels' });
      const device = await install(id, 'boiler', `${name} boiler`);
      await db.query(`insert into heat.devices (id, role, carrier) values ($1, $2, 'water')`, [device, role]);
      await db.query('insert into heat.network_participants (network_id, participant_id) values ($1, $2)', [loop, id]);
      await store(db, { object_kind: 'device', object_id: device, quantity_code: 'heat_energy', step: '1 day' }, midnights.map((at, i) => ({ at, value: values[i] })));
      joined.push(id);
    }
    const over = (from: string, to: string) => settleHeat(db, { networkId: loop, from, to, step: '1 day', engine: sharingExample });
    // 24, 25 and 26 October: the least of given and taken, 60 + 80 + 70.
    const r = await over('2026-10-23T22:00:00Z', '2026-10-26T23:00:00Z');
    expect(r.sharedKwh).toBe(210);
    expect(r.participants[joined[1]]).toEqual({ given_kwh: 0, taken_kwh: 220, shared_given_kwh: 0, shared_taken_kwh: 210 });
    // Midnight UTC is not a midnight there; two time zones have no day in common.
    await expect(over('2026-10-24T00:00:00Z', '2026-10-26T00:00:00Z')).rejects.toThrow(/^period_misaligned/);
    await db.query(`update participants set time_zone = 'Europe/Lisbon' where id = $1`, [joined[1]]);
    await expect(over('2026-10-23T22:00:00Z', '2026-10-26T23:00:00Z')).rejects.toThrow(/^time_zone_required/);
    await db.query('delete from projects where id = $1', [away]);
  });

  it('keeps its provenance, its inputs and its results, the tank named as not modelled', async () => {
    const row = await one<{ provenance: string; organisation_id: string; inputs: Record<string, any>; results: Record<string, any> }>(
      db, 'select provenance, organisation_id, inputs, results from heat.settlements where id = $1', [settlementId]);
    expect(row.provenance).toBe('sharing_example 0.3.0');
    expect(row.organisation_id).toBe(org);
    expect(row.inputs.key).toMatchObject({ attribute: 'heat_allocation_key', method: 'proportional' });
    expect(row.inputs.not_modelled).toEqual([{ device_id: tank, name: 'Buffer tank', role: 'storage' }]);
    expect(row.inputs.participants.find((p: { id: string }) => p.id === centre).series.sources).toHaveLength(1);
    expect(row.results.totals).toEqual({ shared_energy: 180, steps: 2 });
    expect(row.results.participants).toHaveLength(3);
  });

  it('replaces the settlement it names, and is read by the organisation only', async () => {
    const again = await settle(sharingExample, settlementId);
    expect(again.settlementId).toBe(settlementId);
    expect((await db.query('select id from heat.settlements')).rows).toHaveLength(1);
    expect((await asUser(db, USER_B, () => db.query('select id from heat.settlements'))).rows).toHaveLength(0);
  });

  it('counts the heat a sink took before it was taken out', async () => {
    const before = await settle(sharingExample, settlementId);
    await db.query(`select retire_device($1, '2026-01-14')`, [flatsSubstation]);
    expect((await settle(sharingExample, settlementId)).participants).toEqual(before.participants);
  });

  it('refuses an answer that shares more than physics allows', async () => {
    expect(await refusal(() => settle(greedy))).toBe('settlement_exceeds_physics');
    expect((await db.query('select id from heat.settlements')).rows).toHaveLength(1);
  });
});
