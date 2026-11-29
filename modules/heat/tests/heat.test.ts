// The `heat` module: the waste heat of a server room lifted by a heat pump
// into a hot water tank, and the school next door that takes it. Each is a
// device with the same id in heat.devices; the heat the pump gave is a
// series of the device, stored in MWh and read back in kWh, summed by hand.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { store } from '@nexgen-os/core';
import { USER_A, USER_B, asUser, freshDatabase, one, organisation, participant } from '../../../tests/helpers/db.js';

let db: PGlite;
let recovery: string;
let pump: string;
let tank: string;
let school: string;

const refusal = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (e) {
    return (e as Error).message.split(':')[0];
  }
  return 'accepted';
};

const install = async (participantId: string, type: string, name: string, ratedKw: number | null = null) =>
  (await one<{ id: string }>(db, `select install_device($1, $2, $3, null, $4, '2025-01-01') id`, [participantId, type, name, ratedKw])).id;

beforeAll(async () => {
  db = await freshDatabase(['heat']);
  const org = await organisation(db, 'A heat cooperative');
  await organisation(db, 'Another company', USER_B);
  // A country is data: Testland, its currency and its time zone, as a pack writes them.
  await db.query(`insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing`);
  await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                  values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz')`);
  const centre = await participant(db, { organisation_id: org, name: 'Server room', country: 'ZZ', time_zone: 'UTC' });
  const neighbour = await participant(db, { organisation_id: org, name: 'School', country: 'ZZ', time_zone: 'UTC' });
  recovery = await install(centre, 'waste_heat', 'Rear-door exchanger');
  // The pump is rated 50 kW of electricity on its nameplate; it gives 200 kW of heat.
  pump = await install(centre, 'heat_pump', 'Booster heat pump', 50);
  tank = await install(centre, 'thermal_storage', 'Buffer tank');
  school = await install(neighbour, 'boiler', 'School heating plant');
});

afterAll(async () => {
  await db.close();
});

describe('the vocabularies of heat', () => {
  it('add the types a source or a tank of heat can be, the quantity of heat and its carriers', async () => {
    expect((await db.query(`select code, module_code, published_by from device_types where published_by = 'heat' order by code`)).rows).toEqual([
      { code: 'solar_thermal', module_code: 'heat', published_by: 'heat' },
      { code: 'thermal_storage', module_code: 'heat', published_by: 'heat' },
      { code: 'waste_heat', module_code: 'heat', published_by: 'heat' },
    ]);
    expect(await one(db, `select unit, aggregation from quantities where code = 'heat_energy'`)).toEqual({ unit: 'KiloW-HR', aggregation: 'sum' });
    expect((await db.query(`select code from heat.carriers order by code`)).rows.map((r) => (r as { code: string }).code)).toEqual(['air', 'steam', 'water']);
  });
});

describe('a heat device', () => {
  it('is a device of any type, with the same id and its organisation', async () => {
    await db.query(
      `insert into heat.devices (id, role, carrier, supply_temperature_c, return_temperature_c, thermal_power_kw, capacity_kwh) values
         ($1, 'source',  'water', 35, 25, 180, null),
         ($2, 'source',  'water', 70, 40, 200, null),
         ($3, 'storage', 'water', 70, 40, null, 600),
         ($4, 'sink',    'water', 70, 40, 150, null)`,
      [recovery, pump, tank, school],
    );
    expect((await one<{ same: number }>(db,
      `select count(*)::int same from heat.devices h join devices d using (id) where h.organisation_id = d.organisation_id`)).same).toBe(4);
    // The thermal power is the heat's; the rated power stays the nameplate's.
    expect(await one(db, `select d.rated_power_kw::float8 rated, h.thermal_power_kw::float8 thermal from devices d join heat.devices h using (id) where d.id = $1`, [pump]))
      .toEqual({ rated: 50, thermal: 200 });
  });

  it('refuses what it cannot be, by name', async () => {
    expect(await refusal(() => db.query(`update heat.devices set role = 'pipe' where id = $1`, [pump]))).toMatch(/devices_role/);
    expect(await refusal(() => db.query(`update heat.devices set capacity_kwh = 10 where id = $1`, [pump]))).toMatch(/devices_capacity_of_storage/);
    expect(await refusal(() => db.query(`update heat.devices set capacity_kwh = -1 where id = $1`, [tank]))).toMatch(/devices_capacity_of_storage/);
    expect(await refusal(() => db.query(`update heat.devices set thermal_power_kw = -1 where id = $1`, [pump]))).toMatch(/devices_thermal_power_non_negative/);
    expect(await refusal(() => db.query(`update heat.devices set supply_temperature_c = -300 where id = $1`, [pump]))).toMatch(/devices_temperatures/);
    expect(await refusal(() => db.query(`update heat.devices set carrier = 'plasma' where id = $1`, [pump]))).toMatch(/foreign key/);
    expect(await refusal(() => db.query(`insert into heat.devices (id, role) values (gen_random_uuid(), 'source')`))).toBe('device_not_found');
  });

  it('is read by its organisation and by nobody else', async () => {
    expect((await asUser(db, USER_A, () => db.query('select id from heat.devices'))).rows).toHaveLength(4);
    expect((await asUser(db, USER_B, () => db.query('select id from heat.devices'))).rows).toHaveLength(0);
  });

  it('goes with its device', async () => {
    const spare = await install((await one<{ id: string }>(db, `select participant_id id from devices where id = $1`, [pump])).id, 'solar_thermal', 'Roof collectors');
    await db.query(`insert into heat.devices (id, role, carrier) values ($1, 'source', 'water')`, [spare]);
    await db.query(`delete from devices where id = $1`, [spare]);
    expect((await db.query(`select id from heat.devices where id = $1`, [spare])).rows).toHaveLength(0);
  });
});

describe('the heat a device gives', () => {
  it('is a heat_energy series of the device, stored in kWh thermal and summed over a period', async () => {
    // Four hours given in MWh: 0.18, 0.2, 0.2, 0.19 MWh = 180 + 200 + 200 + 190 = 770 kWh.
    const { seriesId } = await store(db, { object_kind: 'device', object_id: pump, quantity_code: 'heat_energy', step: '1 hour' },
      [0.18, 0.2, 0.2, 0.19].map((value, i) => ({ at: `2026-01-15T0${i}:00:00Z`, value })), { unit: 'MegaW-HR' });
    const day = await one<{ value: number }>(db, `select value from resample($1, '2026-01-15', '2026-01-16', '1 day')`, [seriesId]);
    expect(Number(day.value.toFixed(6))).toBe(770);
  });
});
