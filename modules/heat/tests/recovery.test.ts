// The `heat` module: the heat a data centre recovered over three winter
// days against the heat its two recoveries could give at their design
// thermal power, worked by hand.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { store } from '@nexgen-os/core';
import { USER_B, asUser, freshDatabase, one, organisation, participant } from '../../../tests/helpers/db.js';

let db: PGlite;
let centre: string;
let school: string;
let liquid: string;
let rearDoor: string;

const FROM = '2026-01-12T00:00:00Z';
const TO = '2026-01-15T00:00:00Z';

const refusal = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (e) {
    return (e as Error).message.split(':')[0];
  }
  return 'accepted';
};

const daily = (id: string, quantity: string, days: number[]) =>
  store(db, { object_kind: 'device', object_id: id, quantity_code: quantity, step: '1 day' },
    days.map((value, i) => ({ at: `2026-01-${12 + i}T00:00:00Z`, value })));

const recovered = async (participantId: string, from = FROM, to = TO) =>
  (await one<{ r: Record<string, unknown> }>(db, `select heat.recovered_heat($1, $2, $3) r`, [participantId, from, to])).r;

const recovery = async (participantId: string, name: string) => {
  const id = (await one<{ id: string }>(db, `select install_device($1, 'waste_heat', $2, null, null, '2025-01-01') id`, [participantId, name])).id;
  await db.query(`insert into heat.devices (id, role, carrier) values ($1, 'source', 'water')`, [id]);
  return id;
};

beforeAll(async () => {
  db = await freshDatabase(['heat']);
  const org = await organisation(db, 'A heat cooperative');
  await organisation(db, 'Another company', USER_B);
  // A country is data: Testland, its currency and its time zone, as a pack writes them.
  await db.query(`insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing`);
  await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                  values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz')`);
  centre = await participant(db, { organisation_id: org, name: 'Data centre', country: 'ZZ', time_zone: 'UTC' });
  school = await participant(db, { organisation_id: org, name: 'School', country: 'ZZ', time_zone: 'UTC' });
  liquid = await recovery(centre, 'Liquid cooling recovery');
  rearDoor = await recovery(centre, 'Rear door recovery');
});

afterAll(async () => {
  await db.close();
});

describe('the heat a site recovered against what its recoveries could give', () => {
  it('names what it lacks, and stays unknown', async () => {
    expect(await recovered(school)).toMatchObject({ recovered_kwh: null, recoverable_kwh: null, capacity_factor: null,
      devices: [], missing: [{ lacks: 'waste_heat_device' }] });
    const r = await recovered(centre);
    expect(r).toMatchObject({ recovered_kwh: null, recoverable_kwh: null, capacity_factor: null, hours: 72 });
    expect((r.missing as { device_id: string; lacks: string }[]).map((m) => [m.device_id, m.lacks])).toEqual([
      [liquid, 'heat_energy_series'], [liquid, 'thermal_power_kw'],
      [rearDoor, 'heat_energy_series'], [rearDoor, 'thermal_power_kw'],
    ]);
  });

  it('is the heat measured over the design thermal power for the whole period', async () => {
    // The thermal power is the one already written on the device.
    await db.query(`update heat.devices set thermal_power_kw = 250 where id = $1`, [liquid]);
    await db.query(`update heat.devices set thermal_power_kw = 100 where id = $1`, [rearDoor]);
    await daily(liquid, 'heat_energy', [5000, 5400, 4600]);
    await daily(rearDoor, 'heat_energy', [1200, 1200, 1200]);
    // Worked by hand over 72 hours:
    //   liquid cooling: 15 000 kWh of 250 × 72 = 18 000, 0.8333, 15 000 / 250 = 60 full load hours;
    //   rear door:       3 600 kWh of 100 × 72 =  7 200, 0.5,     3 600 / 100 = 36 full load hours;
    //   the site:       18 600 kWh of 25 200, 0.7381.
    const r = await recovered(centre);
    expect(r).toMatchObject({ recovered_kwh: 18600, recoverable_kwh: 25200, capacity_factor: 0.7381, hours: 72, missing: [] });
    expect((r.devices as Record<string, unknown>[]).map((d) => [d.device_id, d.recovered_kwh, d.recoverable_kwh, d.capacity_factor, d.full_load_hours]))
      .toEqual([[liquid, 15000, 18000, 0.8333, 60], [rearDoor, 3600, 7200, 0.5, 36]]);
    // One day: (5 400 + 1 200) / (350 × 24) = 6 600 / 8 400 = 0.7857.
    expect(await recovered(centre, '2026-01-13T00:00:00Z', '2026-01-14T00:00:00Z'))
      .toMatchObject({ recovered_kwh: 6600, recoverable_kwh: 8400, capacity_factor: 0.7857, hours: 24 });
  });

  it('leaves a removed recovery out, as the energy reuse factor does', async () => {
    await db.query(`update devices set status = 'removed', removal_date = '2026-01-01' where id = $1`, [rearDoor]);
    expect(await recovered(centre)).toMatchObject({ recovered_kwh: 15000, recoverable_kwh: 18000, capacity_factor: 0.8333 });
    expect(await one<{ r: Record<string, unknown> }>(db, `select heat.energy_reuse_factor($1, $2, $3) r`, [centre, FROM, TO]))
      .toMatchObject({ r: { reused_kwh: 15000, heat: [{ device_id: liquid, kwh: 15000 }] } });
    // Removed once the period was over, it recovered what it measured in it.
    await db.query(`update devices set removal_date = '2026-01-15' where id = $1`, [rearDoor]);
    expect(await recovered(centre)).toMatchObject({ recovered_kwh: 18600, recoverable_kwh: 25200, capacity_factor: 0.7381 });
    expect(await one<{ r: Record<string, unknown> }>(db, `select heat.energy_reuse_factor($1, $2, $3) r`, [centre, FROM, TO]))
      .toMatchObject({ r: { reused_kwh: 18600 } });
    await db.query(`update devices set status = 'in_service', removal_date = null where id = $1`, [rearDoor]);
  });

  it('names every series a day lacks, never counting it as zero', async () => {
    const r = await recovered(centre, FROM, '2026-01-16T00:00:00Z');
    expect(r).toMatchObject({ recovered_kwh: null, capacity_factor: null, hours: 96 });
    expect((r.missing as { device_id: string; lacks: string; days: number; days_expected: number }[])
      .map((m) => [m.device_id, m.lacks, m.days, m.days_expected]))
      .toEqual([[liquid, 'days', 3, 4], [rearDoor, 'days', 3, 4]]);
  });

  it('is refused by name', async () => {
    expect(await refusal(() => recovered(centre, TO, FROM))).toBe('period_invalid');
    expect(await asUser(db, USER_B, () => refusal(() => recovered(centre)))).toBe('participant_not_found');
  });
});
