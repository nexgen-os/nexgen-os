// The `heat` module: the balance of a district heat network over three
// winter days, worked by hand. A heat pump fed by the waste heat of a data
// centre supplies the loop; a school and a block of flats take the heat;
// a tank sits on the loop. Supplied minus delivered minus what the tank
// stored is what the loop lost.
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
let tank: string;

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

/** The state of charge of the tank, percent of its 2 000 kWh, read at an instant. */
const level = (at: string, value: number) =>
  store(db, { object_kind: 'device', object_id: tank, quantity_code: 'charge_level', value_kind: 'instant' }, [{ at, value }]);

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
  tank = await install(centre, 'thermal_storage', 'Buffer tank');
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
      missing: [{ device_id: flatsSubstation, role: 'sink', lacks: 'heat_energy_series' }, { device_id: tank, role: 'storage', lacks: 'charge_level_series' }] });
  });

  it('names the tank without a measured level, and leaves the losses unknown', async () => {
    await heat(flatsSubstation, [1200, 1300, 1100]);
    const r = await balance();
    expect(r).toMatchObject({ supplied_kwh: null, stored_kwh: null, lost_kwh: null,
      missing: [{ device_id: tank, role: 'storage', lacks: 'charge_level_series' }] });
  });

  it('names the tank without a level at the end of the period', async () => {
    await level(FROM, 60);
    const r = await balance();
    expect(r.lost_kwh).toBeNull();
    expect(r.missing).toMatchObject([{ device_id: tank, lacks: 'charge_level_at' }]);
    expect(Date.parse((r.missing as { at: string }[])[0]!.at)).toBe(Date.parse(TO));
  });

  it('is supplied minus delivered minus stored, the tank filling', async () => {
    await level(TO, 75);
    // Worked by hand: supplied 3 000 + 3 200 + 2 800 = 9 000 kWh; delivered
    // (1 500 + 1 600 + 1 400) + (1 200 + 1 300 + 1 100) = 4 500 + 3 600 = 8 100 kWh;
    // stored (75 % − 60 %) × 2 000 kWh = 300 kWh; lost 9 000 − 8 100 − 300 =
    // 600 kWh, 600 / 9 000 = 6.67 % of the supply.
    const r = await balance();
    expect(r).toMatchObject({ supplied_kwh: 9000, delivered_kwh: 8100, stored_kwh: 300, lost_kwh: 600, lost_pct: 6.67, missing: [], not_modelled: [] });
    expect((r.devices as { device_id: string; kwh: number }[]).map((d) => [d.device_id, d.kwh])).toEqual([
      [flatsSubstation, 3600], [schoolPlant, 4500], [pump, 9000], [tank, 300],
    ]);
  });

  it('counts what the tank released as heat delivered that no source supplied', async () => {
    await level('2026-01-13T00:00:00Z', 50);
    // Worked by hand over the first day: supplied 3 000 kWh; delivered
    // 1 500 + 1 200 = 2 700 kWh; stored (50 % − 60 %) × 2 000 kWh = −200 kWh;
    // lost 3 000 − 2 700 + 200 = 500 kWh, 16.67 % of the supply.
    const r = await balance(FROM, '2026-01-13T00:00:00Z');
    expect(r).toMatchObject({ supplied_kwh: 3000, delivered_kwh: 2700, stored_kwh: -200, lost_kwh: 500, lost_pct: 16.67, missing: [] });
  });

  it('reads the level stamped at the instant itself, never one beside it', async () => {
    const v = await one<{ c: Record<string, unknown> }>(db, `select heat.storage_change($1, $2, '2026-01-12T12:00:00Z') c`, [tank, FROM]);
    expect(v.c).toMatchObject({ lacks: 'charge_level_at' });
    const w = await one<{ c: Record<string, unknown> }>(db, `select heat.storage_change($1, $2, $3) c`, [tank, FROM, TO]);
    expect(w.c).toMatchObject({ capacity_kwh: 2000, level_from_pct: 60, level_to_pct: 75, kwh: 300 });
  });

  it('keeps one balance per period and method, with its provenance and its inputs', async () => {
    await balance();
    const rows = (await db.query<{ method: string; provenance: string; inputs: { series: string[] } }>(
      `select method, provenance, inputs from heat.balances where network_id = $1 and period_from = $2 and period_to = $3`, [network, FROM, TO])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ method: 'supply_minus_delivery', provenance: 'heat.balance 0.14.0' });
    expect(rows[0]!.inputs.series).toHaveLength(4);
  });

  it('names every device that lacks a day, never counting it as zero', async () => {
    const r = await balance(FROM, '2026-01-16T00:00:00Z');
    expect(r.lost_kwh).toBeNull();
    expect((r.missing as { lacks: string; days: number; days_expected: number }[]).map((m) => [m.lacks, m.days, m.days_expected]))
      .toEqual([['days', 3, 4], ['days', 3, 4], ['days', 3, 4], ['charge_level_at', undefined, undefined]]);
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

  it('reads the devices that were there in the period, whatever became of them since', async () => {
    const read = async (from: string | null, to: string | null) =>
      (await db.query<{ id: string }>('select device_id id from heat.network_devices($1, $2, $3)', [network, from, to])).rows.map((r) => r.id);
    const before = await balance();
    // The substation of the flats and the tank are taken out on 15 January; the successor of the first starts that day.
    const successor = (await one<{ id: string }>(db, `select replace_device($1, '2026-01-15', null, 'Flats new substation') id`, [flatsSubstation])).id;
    await db.query(`insert into heat.devices (id, role, carrier) values ($1, 'sink', 'water')`, [successor]);
    await db.query(`select retire_device($1, '2026-01-15')`, [tank]);
    // The three days before are the ones worked by hand above, not 9 000 − 4 500 kWh lost.
    expect(await balance()).toEqual(before);
    expect(before).toMatchObject({ delivered_kwh: 8100, stored_kwh: 300, lost_kwh: 600 });
    // From the day of the change, the successor alone: the level stamped at its midnight closes the days before.
    expect(await read(TO, '2026-01-16T00:00:00Z')).toEqual([successor, schoolPlant, pump]);
    expect(await read(null, null)).toEqual([successor, schoolPlant, pump]);
    // Across the change both are read, and each lacks the days it was not there.
    expect(await read(FROM, '2026-01-16T00:00:00Z')).toEqual([successor, flatsSubstation, schoolPlant, pump, tank]);
    expect(await balance(FROM, '2026-01-16T00:00:00Z')).toMatchObject({ delivered_kwh: null, lost_kwh: null });
    // Heat measured before the day a device was said installed, or on the day it was removed, is not left out.
    await store(db, { object_kind: 'device', object_id: successor, quantity_code: 'heat_energy', step: '1 day' }, [{ at: '2026-01-14T00:00:00Z', value: 5 }]);
    expect(await read(FROM, TO)).toContain(successor);
    await store(db, { object_kind: 'device', object_id: flatsSubstation, quantity_code: 'heat_energy', step: '1 day' }, [{ at: TO, value: 5 }]);
    expect(await read(TO, '2026-01-16T00:00:00Z')).toContain(flatsSubstation);
    expect(await read('2026-01-16T00:00:00Z', '2026-01-17T00:00:00Z')).not.toContain(flatsSubstation);
  });

  it('goes with its network', async () => {
    await db.query(`delete from heat.networks where id = $1`, [network]);
    expect((await db.query(`select id from heat.balances`)).rows).toHaveLength(0);
  });
});
