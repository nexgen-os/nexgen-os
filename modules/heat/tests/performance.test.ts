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

  it('is refused by name', async () => {
    expect(await refusal(() => spf(boiler))).toBe('device_not_found');
    expect(await refusal(() => spf(pump, TO, FROM))).toBe('period_invalid');
    expect(await asUser(db, USER_B, () => refusal(() => spf(pump)))).toBe('device_not_found');
  });
});
