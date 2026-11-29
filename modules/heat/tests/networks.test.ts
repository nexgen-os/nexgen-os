// The `heat` module: a district heat network of one project, joining a data
// centre that gives its waste heat through a heat pump, a school and a block
// of flats that take it, and a tank. A participant of another project cannot
// join it; what each participant gives and takes is read from its devices.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { USER_A, USER_B, asUser, freshDatabase, insert, one, organisation } from '../../../tests/helpers/db.js';

let db: PGlite;
let org: string;
let project: string;
let network: string;
let centre: string;
let school: string;
let flats: string;
let outsider: string;
let pump: string;
let recovery: string;
let tank: string;
let schoolPlant: string;
let flatsSubstation: string;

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

const member = (projectId: string, name: string) =>
  insert(db, 'participants', { organisation_id: org, project_id: projectId, name, country: 'ZZ', time_zone: 'UTC' });

beforeAll(async () => {
  db = await freshDatabase(['heat']);
  org = await organisation(db, 'A heat cooperative');
  await organisation(db, 'Another company', USER_B);
  // A country is data: Testland, its currency and its time zone, as a pack writes them.
  await db.query(`insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing`);
  await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                  values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz')`);
  project = await insert(db, 'projects', { organisation_id: org, name: 'District heat', country: 'ZZ' });
  const other = await insert(db, 'projects', { organisation_id: org, name: 'Another district', country: 'ZZ' });
  centre = await member(project, 'Data centre');
  school = await member(project, 'School');
  flats = await member(project, 'Block of flats');
  outsider = await member(other, 'Farm');

  recovery = await install(centre, 'waste_heat', 'Liquid cooling exchanger');
  pump = await install(centre, 'heat_pump', 'Booster heat pump');
  tank = await install(centre, 'thermal_storage', 'Buffer tank');
  schoolPlant = await install(school, 'boiler', 'School substation');
  flatsSubstation = await install(flats, 'boiler', 'Flats substation');
  // A device that is no heat device: it is not read as one.
  await install(flats, 'solar', 'Flats PV');
  // A heat device taken out of service: left out.
  const old = await install(school, 'boiler', 'Old school boiler');
  await db.query(`select retire_device($1, '2026-01-01')`, [old]);
  await db.query(
    `insert into heat.devices (id, role, carrier, supply_temperature_c, return_temperature_c, thermal_power_kw, capacity_kwh) values
       ($1, 'source',  'water', 45, 35, 300, null),
       ($2, 'source',  'water', 75, 45, 400, null),
       ($3, 'storage', 'water', 75, 45, null, 2000),
       ($4, 'sink',    'water', 70, 45, 250, null),
       ($5, 'sink',    'water', 70, 45, 350, null),
       ($6, 'sink',    'water', 80, 60, 300, null)`,
    [recovery, pump, tank, schoolPlant, flatsSubstation, old],
  );
});

afterAll(async () => {
  await db.close();
});

describe('a heat network', () => {
  it('belongs to a project, with its carrier, its design temperatures and its length', async () => {
    network = await insert(db, 'heat.networks', {
      organisation_id: org, project_id: project, name: 'Low temperature loop', carrier: 'water',
      supply_temperature_c: 75, return_temperature_c: 45, length_m: 1200,
    });
    expect(await refusal(() => db.query(`update heat.networks set length_m = -1 where id = $1`, [network]))).toMatch(/networks_length_non_negative/);
    expect(await refusal(() => db.query(`update heat.networks set supply_temperature_c = -300 where id = $1`, [network]))).toMatch(/networks_temperatures/);
    expect(await refusal(() => db.query(`update heat.networks set carrier = 'plasma' where id = $1`, [network]))).toMatch(/foreign key/);
    const elsewhere = await organisation(db, 'A third company');
    expect(await refusal(() => db.query(`update heat.networks set organisation_id = $2 where id = $1`, [network, elsewhere]))).toBe('parent_in_other_organisation');
  });

  it('joins participants of its project, and no other', async () => {
    for (const p of [centre, school, flats]) {
      await db.query(`insert into heat.network_participants (network_id, participant_id) values ($1, $2)`, [network, p]);
    }
    expect((await one<{ n: number }>(db, `select count(*)::int n from heat.network_participants where network_id = $1 and organisation_id = $2`, [network, org])).n).toBe(3);
    expect(await refusal(() => db.query(`insert into heat.network_participants (network_id, participant_id) values ($1, $2)`, [network, outsider]))).toBe('participant_outside_project');
    expect(await refusal(() => db.query(`insert into heat.network_participants (network_id, participant_id) values (gen_random_uuid(), $1)`, [centre]))).toBe('network_not_found');
  });

  it('reads the sources, sinks and tanks of its participants from their devices', async () => {
    const rows = (await db.query<{ device_id: string; role: string; thermal_power_kw: string | null; capacity_kwh: string | null }>(
      `select device_id, role, thermal_power_kw, capacity_kwh from heat.network_devices($1)`, [network])).rows;
    // Sinks then sources then storage, by name: the PV system and the retired boiler are not read.
    expect(rows.map((r) => [r.device_id, r.role])).toEqual([
      [flatsSubstation, 'sink'], [schoolPlant, 'sink'],
      [pump, 'source'], [recovery, 'source'],
      [tank, 'storage'],
    ]);
    // Worked by hand: 300 + 400 = 700 kW of sources for 250 + 350 = 600 kW of sinks, 2 000 kWh stored.
    const power = await one<{ sources: number; sinks: number; stored: number }>(db,
      `select sum(thermal_power_kw) filter (where role = 'source')::float8 sources, sum(thermal_power_kw) filter (where role = 'sink')::float8 sinks,
              sum(capacity_kwh)::float8 stored from heat.network_devices($1)`, [network]);
    expect(power).toEqual({ sources: 700, sinks: 600, stored: 2000 });
  });

  it('is read by its organisation and by nobody else', async () => {
    expect((await asUser(db, USER_A, () => db.query('select id from heat.networks'))).rows).toHaveLength(1);
    expect((await asUser(db, USER_A, () => db.query('select * from heat.network_participants'))).rows).toHaveLength(3);
    expect((await asUser(db, USER_B, () => db.query('select id from heat.networks'))).rows).toHaveLength(0);
    expect((await asUser(db, USER_B, () => db.query('select * from heat.network_participants'))).rows).toHaveLength(0);
    expect(await asUser(db, USER_B, () => refusal(() => db.query(`select * from heat.network_devices($1)`, [network])))).toBe('network_not_found');
  });

  it('lets a participant go with its row, and goes with its project', async () => {
    await db.query(`delete from participants where id = $1`, [flats]);
    expect((await one<{ n: number }>(db, `select count(*)::int n from heat.network_participants where network_id = $1`, [network])).n).toBe(2);
    await db.query(`delete from projects where id = $1`, [project]);
    expect((await db.query(`select id from heat.networks where id = $1`, [network])).rows).toHaveLength(0);
  });
});
