// The `heat` module: the balance of a district heat network over three
// winter days, worked by hand. A heat pump fed by the waste heat of a data
// centre supplies the loop; a school and a block of flats take the heat;
// a tank sits on the loop. Supplied minus delivered is what the loop lost.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { store } from '@nexgen-os/core';
import { USER_A, USER_B, asUser, freshDatabase, insert, one, organisation } from '../../../tests/helpers/db.js';

let db: PGlite;
let org: string;
let network: string;
let pump: string;
let schoolPlant: string;
let flatsSubstation: string;
let flats: string;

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

const install = async (participantId: string, type: string, name: string) =>
  (await one<{ id: string }>(db, `select install_device($1, $2, $3, null, null, '2025-01-01') id`, [participantId, type, name])).id;

/** The heat a device gave or took each day, kWh thermal, from 12 January. */
const heat = (deviceId: string, days: number[]) =>
  store(db, { object_kind: 'device', object_id: deviceId, quantity_code: 'heat_energy', step: '1 day' },
    days.map((value, i) => ({ at: `2026-01-${12 + i}T00:00:00Z`, value })));

const balance = async (from = FROM, to = TO) => {
  const { id } = await one<{ id: string }>(db, `select heat.balance($1, $2, $3) id`, [network, from, to]);
  return (await one<{ results: Record<string, unknown> }>(db, `select results from heat.balances where id = $1`, [id])).results;
};

beforeAll(async () => {
  db = await freshDatabase(['heat']);
  org = await organisation(db, 'A heat cooperative');
  await organisation(db, 'Another company', USER_B);
  // A country is data: Testland, its currency and its time zone, as a pack writes them.
  await db.query(`insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing`);
  await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                  values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz')`);
  const project = await insert(db, 'projects', { organisation_id: org, name: 'District heat', country: 'ZZ' });
  const member = (name: string) => insert(db, 'participants', { organisation_id: org, project_id: project, name, country: 'ZZ', time_zone: 'UTC' });
  const centre = await member('Data centre');
  const school = await member('School');
  flats = await member('Block of flats');
  pump = await install(centre, 'heat_pump', 'Booster heat pump');
  const tank = await install(centre, 'thermal_storage', 'Buffer tank');
  schoolPlant = await install(school, 'boiler', 'School substation');
  flatsSubstation = await install(flats, 'boiler', 'Flats substation');
  await db.query(
    `insert into heat.devices (id, role, carrier, capacity_kwh) values
       ($1, 'source', 'water', null), ($2, 'storage', 'water', 2000), ($3, 'sink', 'water', null), ($4, 'sink', 'water', null)`,
    [pump, tank, schoolPlant, flatsSubstation],
  );
  network = await insert(db, 'heat.networks', { organisation_id: org, project_id: project, name: 'Low temperature loop', carrier: 'water' });
  for (const p of [centre, school, flats]) {
    await db.query(`insert into heat.network_participants (network_id, participant_id) values ($1, $2)`, [network, p]);
  }
  await heat(pump, [3000, 3200, 2800]);
  await heat(schoolPlant, [1500, 1600, 1400]);
});

afterAll(async () => {
  await db.close();
});

describe('the balance of a heat network', () => {
  it('names the sink without a measured series, and leaves the losses unknown', async () => {
    const r = await balance();
    expect(r).toMatchObject({ supplied_kwh: null, delivered_kwh: null, lost_kwh: null, lost_pct: null,
      missing: [{ device_id: flatsSubstation, role: 'sink', lacks: 'heat_energy_series' }] });
  });

  it('is supplied minus delivered, day by day, the tank said as not modelled', async () => {
    await heat(flatsSubstation, [1200, 1300, 1100]);
    // Worked by hand: supplied 3 000 + 3 200 + 2 800 = 9 000 kWh; delivered
    // (1 500 + 1 600 + 1 400) + (1 200 + 1 300 + 1 100) = 4 500 + 3 600 = 8 100 kWh;
    // lost 9 000 − 8 100 = 900 kWh, 900 / 9 000 = 10 % of the supply.
    const r = await balance();
    expect(r).toMatchObject({ supplied_kwh: 9000, delivered_kwh: 8100, lost_kwh: 900, lost_pct: 10, missing: [], not_modelled: ['storage'] });
    expect((r.devices as { device_id: string; kwh: number }[]).map((d) => [d.device_id, d.kwh])).toEqual([
      [flatsSubstation, 3600], [schoolPlant, 4500], [pump, 9000],
    ]);
  });

  it('keeps one balance per period and method, with its provenance and its inputs', async () => {
    await balance();
    const rows = (await db.query<{ method: string; provenance: string; inputs: { series: string[] } }>(
      `select method, provenance, inputs from heat.balances where network_id = $1 and period_from = $2`, [network, FROM])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ method: 'supply_minus_delivery', provenance: 'heat.balance 0.4.0' });
    expect(rows[0]!.inputs.series).toHaveLength(3);
  });

  it('names every device that lacks a day, never counting it as zero', async () => {
    const r = await balance(FROM, '2026-01-16T00:00:00Z');
    expect(r.lost_kwh).toBeNull();
    expect((r.missing as { lacks: string; days: number; days_expected: number }[]).map((m) => [m.lacks, m.days, m.days_expected]))
      .toEqual([['days', 3, 4], ['days', 3, 4], ['days', 3, 4]]);
  });

  it('is refused by name', async () => {
    expect(await refusal(() => db.query(`select heat.balance(gen_random_uuid(), $1, $2)`, [FROM, TO]))).toBe('network_not_found');
    expect(await refusal(() => db.query(`select heat.balance($1, $2, $3, 'guess')`, [network, FROM, TO]))).toBe('method_unknown');
    expect(await refusal(() => db.query(`select heat.balance($1, $2, $2)`, [network, FROM]))).toBe('period_invalid');
  });

  it('is read by its organisation and by nobody else', async () => {
    expect((await asUser(db, USER_A, () => db.query('select id from heat.balances'))).rows.length).toBeGreaterThan(0);
    expect((await asUser(db, USER_B, () => db.query('select id from heat.balances'))).rows).toHaveLength(0);
    expect(await asUser(db, USER_B, () => refusal(() => db.query(`select heat.balance($1, $2, $3)`, [network, FROM, TO])))).toBe('network_not_found');
  });

  it('goes with its network', async () => {
    await db.query(`delete from heat.networks where id = $1`, [network]);
    expect((await db.query(`select id from heat.balances`)).rows).toHaveLength(0);
  });
});
