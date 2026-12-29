// The `heat` module: the seasonal performance factor of a heat pump over
// three winter days, worked by hand — the heat it gave over the electricity
// it drew, both measured on the device and summed day by day.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { store } from '@nexgen-os/core';
import { USER_B, asUser, freshDatabase, one, organisation, participant } from '../../../tests/helpers/db.js';

let db: PGlite;
let pump: string;
let boiler: string;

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

const daily = (deviceId: string, quantity: string, days: number[]) =>
  store(db, { object_kind: 'device', object_id: deviceId, quantity_code: quantity, step: '1 day' },
    days.map((value, i) => ({ at: `2026-01-${12 + i}T00:00:00Z`, value })));

const spf = async (deviceId: string, from = FROM, to = TO) =>
  (await one<{ r: Record<string, unknown> }>(db, `select heat.seasonal_performance($1, $2, $3) r`, [deviceId, from, to])).r;

beforeAll(async () => {
  db = await freshDatabase(['heat']);
  const org = await organisation(db, 'A heat cooperative');
  await organisation(db, 'Another company', USER_B);
  // A country is data: Testland, its currency and its time zone, as a pack writes them.
  await db.query(`insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing`);
  await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                  values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz')`);
  const centre = await participant(db, { organisation_id: org, name: 'Data centre', country: 'ZZ', time_zone: 'UTC' });
  pump = (await one<{ id: string }>(db, `select install_device($1, 'heat_pump', 'Booster heat pump', null, 50, '2025-01-01') id`, [centre])).id;
  boiler = (await one<{ id: string }>(db, `select install_device($1, 'boiler', 'Backup boiler', null, null, '2025-01-01') id`, [centre])).id;
  await db.query(`insert into heat.devices (id, role, carrier) values ($1, 'source', 'water')`, [pump]);
  await daily(pump, 'heat_energy', [3000, 3200, 2800]);
});

afterAll(async () => {
  await db.close();
});

describe('the seasonal performance factor of a heat pump', () => {
  it('names the electricity it lacks, and stays unknown', async () => {
    expect(await spf(pump)).toMatchObject({ spf: null, heat_kwh: 9000, electricity_kwh: null,
      missing: [{ quantity_code: 'consumption_energy', lacks: 'consumption_energy_series' }] });
  });

  it('is the heat it gave over the electricity it drew', async () => {
    await daily(pump, 'consumption_energy', [1000, 1100, 900]);
    // Worked by hand: (3 000 + 3 200 + 2 800) / (1 000 + 1 100 + 900) = 9 000 / 3 000 = 3.00.
    expect(await spf(pump)).toMatchObject({ spf: 3, heat_kwh: 9000, electricity_kwh: 3000, missing: [] });
    // One day: 3 200 / 1 100 = 2.909… rounded to 2.91.
    expect((await spf(pump, '2026-01-13T00:00:00Z', '2026-01-14T00:00:00Z')).spf).toBe(2.91);
  });

  it('names both series when a day lacks a value, never counting it as zero', async () => {
    const r = await spf(pump, FROM, '2026-01-16T00:00:00Z');
    expect(r.spf).toBeNull();
    expect((r.missing as { quantity_code: string; lacks: string; days: number; days_expected: number }[])
      .map((m) => [m.quantity_code, m.lacks, m.days, m.days_expected]))
      .toEqual([['heat_energy', 'days', 3, 4], ['consumption_energy', 'days', 3, 4]]);
  });

  it('takes a day measured in part for a missing day, never for a whole one', async () => {
    // 10 kWh of heat and 4 kWh of electricity an hour, over 20 and 21 January; the heat is silent from 1 a.m. on the 21st.
    const hours = (n: number, value: number) =>
      Array.from({ length: n }, (_, i) => ({ at: new Date(Date.parse('2026-01-20T00:00:00Z') + i * 3_600_000).toISOString(), value }));
    const plant = (await one<{ id: string }>(db,
      `select install_device((select participant_id from devices where id = $1), 'heat_pump', 'Hourly heat pump', null, 50, '2025-01-01') id`, [pump])).id;
    await db.query(`insert into heat.devices (id, role, carrier) values ($1, 'source', 'water')`, [plant]);
    const hourly = (quantity: string, values: { at: string; value: number }[]) =>
      store(db, { object_kind: 'device', object_id: plant, quantity_code: quantity, step: '1 hour' }, values);
    await hourly('heat_energy', hours(25, 10));
    await hourly('consumption_energy', hours(48, 4));

    const r = await spf(plant, '2026-01-20T00:00:00Z', '2026-01-22T00:00:00Z');
    expect(r).toMatchObject({ spf: null, heat_kwh: null, electricity_kwh: 192,
      missing: [{ quantity_code: 'heat_energy', lacks: 'days', days: 1, days_expected: 2 }] });

    // Every hour there: 480 / 192 = 2.5. The first day alone was whole all along.
    expect((await spf(plant, '2026-01-20T00:00:00Z', '2026-01-21T00:00:00Z')).spf).toBe(2.5);
    await hourly('heat_energy', hours(48, 10));
    expect(await spf(plant, '2026-01-20T00:00:00Z', '2026-01-22T00:00:00Z')).toMatchObject({ spf: 2.5, heat_kwh: 480, missing: [] });
    // A period that starts and ends within a day expects the hours it holds.
    expect((await spf(plant, '2026-01-20T06:00:00Z', '2026-01-21T12:00:00Z')).heat_kwh).toBe(300);
  });

  it('never counts in a period the energy a register gives of a silence that runs past its edges', async () => {
    // 10 kWh of heat an hour, metered hourly; 4 kWh of electricity an hour, on a register read hourly.
    const plant = (await one<{ id: string }>(db,
      `select install_device((select participant_id from devices where id = $1), 'heat_pump', 'On a register', null, 50, '2025-01-01') id`, [pump])).id;
    await db.query(`insert into heat.devices (id, role, carrier) values ($1, 'source', 'water')`, [plant]);
    const at = (h: number) => new Date(Date.parse('2026-03-02T00:00:00Z') + h * 3_600_000).toISOString();
    await store(db, { object_kind: 'device', object_id: plant, quantity_code: 'heat_energy', step: '1 hour' },
      Array.from({ length: 120 }, (_, h) => ({ at: at(h), value: 10 })));
    const read = (from: number, to: number) => store(db,
      { object_kind: 'device', object_id: plant, quantity_code: 'consumption_energy', value_kind: 'cumulative', step: '1 hour' },
      Array.from({ length: to - from }, (_, i) => ({ at: at(from + i), value: 500 + 4 * (from + i) })));
    // Silent from 22:00 on the 3rd to 10:00 on the 4th: the last reading of the 3rd holds twelve hours.
    await read(0, 47);
    await read(58, 97);
    const lacks = (days: number, expected: number) => ({ spf: null, electricity_kwh: null,
      missing: [{ quantity_code: 'consumption_energy', lacks: 'days', days, days_expected: expected }] });
    expect(await spf(plant, at(0), at(48))).toMatchObject(lacks(1, 2));
    // From the 4th on, ten hours of it are in the reading of the day before.
    expect(await spf(plant, at(48), at(96))).toMatchObject(lacks(1, 2));
    // Over the four days the register forgets nothing: 960 / 384 = 2.5.
    expect(await spf(plant, at(0), at(96))).toMatchObject({ spf: 2.5, heat_kwh: 960, electricity_kwh: 384, missing: [] });
    expect(await spf(plant, at(72), at(96))).toMatchObject({ spf: 2.5, electricity_kwh: 96, missing: [] });
    // The raw readings gone, their rollups say as much.
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, quality) values ('device', $1, 'series_retention', '"P1D"', 'published')`, [plant]);
    await db.query(`select * from series_retain(null, '2027-01-01T00:00:00Z')`);
    expect(await spf(plant, at(0), at(48))).toMatchObject(lacks(1, 2));
    expect(await spf(plant, at(0), at(96))).toMatchObject({ spf: 2.5, electricity_kwh: 384, missing: [] });
  });

  it('reads the meter of its period, once a meter was replaced', async () => {
    // The heat meter gives way to another on 18 February: 30 kWh a day, then 60; 10 kWh of electricity throughout.
    const plant = (await one<{ id: string }>(db,
      `select install_device((select participant_id from devices where id = $1), 'heat_pump', 'Metered twice', null, 50, '2025-01-01') id`, [pump])).id;
    await db.query(`insert into heat.devices (id, role, carrier) values ($1, 'source', 'water')`, [plant]);
    const days = (quantity: string, name: string, first: number, n: number, value: number) =>
      store(db, { object_kind: 'device', object_id: plant, quantity_code: quantity, name, step: '1 day' },
        Array.from({ length: n }, (_, i) => ({ at: `2026-02-${first + i}T00:00:00Z`, value })));
    const old = (await days('heat_energy', 'First meter', 16, 2, 30)).seriesId;
    const next = (await days('heat_energy', 'Second meter', 18, 2, 60)).seriesId;
    await days('consumption_energy', 'Electricity', 16, 4, 10);
    expect(await spf(plant, '2026-02-16T00:00:00Z', '2026-02-18T00:00:00Z')).toMatchObject({ spf: 3, heat_series_id: old, missing: [] });
    expect(await spf(plant, '2026-02-18T00:00:00Z', '2026-02-20T00:00:00Z')).toMatchObject({ spf: 6, heat_series_id: next, missing: [] });
    // Across the change neither is the heat of the period.
    expect(await spf(plant, '2026-02-16T00:00:00Z', '2026-02-20T00:00:00Z')).toMatchObject({ spf: null,
      missing: [{ quantity_code: 'heat_energy', lacks: 'one_heat_energy_series' }] });
  });

  it('is refused by name', async () => {
    expect(await refusal(() => spf(boiler))).toBe('device_not_found');
    expect(await refusal(() => spf(pump, TO, FROM))).toBe('period_invalid');
    expect(await asUser(db, USER_B, () => refusal(() => spf(pump)))).toBe('device_not_found');
  });
});
