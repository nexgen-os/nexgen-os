// The `heat` module: the energy reuse factor of a data centre over three
// winter days, worked by hand — the heat its recovery handed over a district
// loop, over the energy it drew from its two meters, summed day by day.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { store } from '@nexgen-os/core';
import { USER_B, asUser, freshDatabase, one, organisation, participant } from '../../../tests/helpers/db.js';

let db: PGlite;
let centre: string;
let school: string;
let recovery: string;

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

const daily = (kind: 'device' | 'meter', id: string, quantity: string, days: number[]) =>
  store(db, { object_kind: kind, object_id: id, quantity_code: quantity, step: '1 day' },
    days.map((value, i) => ({ at: `2026-01-${12 + i}T00:00:00Z`, value })));

const erf = async (participantId: string, from = FROM, to = TO) =>
  (await one<{ r: Record<string, unknown> }>(db, `select heat.energy_reuse_factor($1, $2, $3) r`, [participantId, from, to])).r;

const meter = async (participantId: string, identifier: string) =>
  (await one<{ id: string }>(db, `select declare_meter($1, $2, 'gs1_gsrn', p_valid_from => '2025-01-01') id`, [participantId, identifier])).id;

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
  recovery = (await one<{ id: string }>(db, `select install_device($1, 'waste_heat', 'Heat recovery', null, null, '2025-01-01') id`, [centre])).id;
  await db.query(`insert into heat.devices (id, role, carrier) values ($1, 'source', 'water')`, [recovery]);
});

afterAll(async () => {
  await db.close();
});

describe('the energy reuse factor of a data centre', () => {
  it('names what it lacks, and stays unknown', async () => {
    expect(await erf(school)).toMatchObject({ erf: null, reused_kwh: null, consumed_kwh: null,
      missing: [{ quantity_code: 'heat_energy', lacks: 'waste_heat_device' },
                { quantity_code: 'consumption_energy', lacks: 'consumption_energy_series' }] });
    expect(await erf(centre)).toMatchObject({ erf: null,
      missing: [{ quantity_code: 'heat_energy', device_id: recovery, lacks: 'heat_energy_series' },
                { quantity_code: 'consumption_energy', lacks: 'consumption_energy_series' }] });
  });

  it('is the heat it handed over, over the energy it consumed', async () => {
    await daily('device', recovery, 'heat_energy', [5000, 5400, 4600]);
    await daily('meter', await meter(centre, '871000000000000001'), 'consumption_energy', [30000, 31000, 29000]);
    await daily('meter', await meter(centre, '871000000000000002'), 'consumption_energy', [20000, 19000, 21000]);
    // Worked by hand: (5 000 + 5 400 + 4 600) / ((30 000 + 31 000 + 29 000) + (20 000 + 19 000 + 21 000))
    // = 15 000 / 150 000 = 0.10.
    const r = await erf(centre);
    expect(r).toMatchObject({ erf: 0.1, reused_kwh: 15000, consumed_kwh: 150000, missing: [] });
    expect((r.consumption as unknown[]).length).toBe(2);
    // One day: 5 400 / (31 000 + 19 000) = 0.108, rounded to 0.11.
    expect((await erf(centre, '2026-01-13T00:00:00Z', '2026-01-14T00:00:00Z')).erf).toBe(0.11);
  });

  it('never counts a sub-metered device as the whole consumption', async () => {
    // The recovery's own pump, sub-metered: a part of what the centre drew, already in its meters.
    await daily('device', recovery, 'consumption_energy', [100, 100, 100]);
    expect(await erf(centre)).toMatchObject({ erf: 0.1, consumed_kwh: 150000 });
  });

  it('names every series a day lacks, never counting it as zero', async () => {
    const r = await erf(centre, FROM, '2026-01-16T00:00:00Z');
    expect(r.erf).toBeNull();
    expect((r.missing as { quantity_code: string; lacks: string; days: number; days_expected: number }[])
      .map((m) => [m.quantity_code, m.lacks, m.days, m.days_expected]))
      .toEqual([['heat_energy', 'days', 3, 4], ['consumption_energy', 'days', 3, 4], ['consumption_energy', 'days', 3, 4]]);
  });

  it('is refused by name', async () => {
    expect(await refusal(() => erf(centre, TO, FROM))).toBe('period_invalid');
    expect(await asUser(db, USER_B, () => refusal(() => erf(centre)))).toBe('participant_not_found');
  });
});
