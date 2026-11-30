// The `heat` module: the coefficient of performance of a heat pump as a
// function of its temperatures, by the Carnot method, worked by hand.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { freshDatabase, insert, one, organisation } from '../../../tests/helpers/db.js';

let db: PGlite;

const refusal = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (e) {
    return (e as Error).message.split(':')[0];
  }
  return 'accepted';
};

const cop = async (sink: number, source: number, efficiency: number | null) =>
  (await one<{ cop: number }>(db, `select heat.carnot_cop($1, $2, $3) cop`, [sink, source, efficiency])).cop;

beforeAll(async () => {
  db = await freshDatabase(['heat']);
});

afterAll(async () => {
  await db.close();
});

describe('the coefficient of performance of a heat pump, by the Carnot method', () => {
  it('is the efficiency times the sink over the lift, in kelvin', async () => {
    // Worked by hand: from 30 °C to 60 °C, T_sink = 333.15 K and the lift is
    // 30 K; the Carnot coefficient is 333.15 / 30 = 11.105, and at a
    // second-law efficiency of 0.5 the heat pump works at 5.5525.
    expect(await cop(60, 30, 0.5)).toBeCloseTo(5.5525, 10);
    // To 70 °C: 343.15 / 40 × 0.5 = 4.289375; to 80 °C: 353.15 / 50 × 0.5 = 3.5315.
    expect(await cop(70, 30, 0.5)).toBeCloseTo(4.289375, 10);
    expect(await cop(80, 30, 0.5)).toBeCloseTo(3.5315, 10);
    // The bound itself, at an efficiency of 1.
    expect(await cop(60, 30, 1)).toBeCloseTo(11.105, 10);
  });

  it('falls as the lift grows', async () => {
    expect(await cop(45, 10, 0.45)).toBeGreaterThan(await cop(55, 10, 0.45));
    expect(await cop(55, 25, 0.45)).toBeGreaterThan(await cop(55, 10, 0.45));
  });

  it('reads the temperatures a heat device is designed for', async () => {
    const org = await organisation(db, 'A heat cooperative');
    // A country is data: Testland, its currency and its time zone, as a pack writes them.
    await db.query(`insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing`);
    await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                    values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz')`);
    const project = await insert(db, 'projects', { organisation_id: org, name: 'District heat', country: 'ZZ' });
    const centre = await insert(db, 'participants', { organisation_id: org, project_id: project, name: 'Data centre', country: 'ZZ', time_zone: 'UTC' });
    const install = async (type: string, name: string) =>
      (await one<{ id: string }>(db, `select install_device($1, $2, $3, null, null, '2025-01-01') id`, [centre, type, name])).id;
    const recovery = await install('waste_heat', 'Cooling loop exchanger');
    const pump = await install('heat_pump', 'Booster heat pump');
    await db.query(
      `insert into heat.devices (id, role, carrier, supply_temperature_c, return_temperature_c) values
         ($1, 'source', 'water', 30, 25), ($2, 'source', 'water', 70, 40)`,
      [recovery, pump],
    );
    const r = await one<{ cop: number }>(db,
      `select heat.carnot_cop(p.supply_temperature_c, s.supply_temperature_c, 0.5) cop
         from heat.devices p, heat.devices s where p.id = $1 and s.id = $2`, [pump, recovery]);
    expect(r.cop).toBeCloseTo(4.289375, 10);
  });

  it('is refused by name', async () => {
    expect(await refusal(() => cop(60, 30, null))).toBe('efficiency_invalid');
    expect(await refusal(() => cop(60, 30, 0))).toBe('efficiency_invalid');
    expect(await refusal(() => cop(60, 30, 1.2))).toBe('efficiency_invalid');
    expect(await refusal(() => cop(30, 30, 0.5))).toBe('temperatures_invalid');
    expect(await refusal(() => cop(20, 30, 0.5))).toBe('temperatures_invalid');
    expect(await refusal(() => cop(60, -280, 0.5))).toBe('temperatures_invalid');
  });
});
