// A meter read by a dongle and by its operator carries one energy under two
// sources: whatever adds up the series of its participant finds it once, on
// the source that lacks nothing, or is told by name that neither has it all.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { aggregate, registerSource, storeSeries, type Db } from '@nexgen-os/core';
import { USER_A, asUser, freshDatabase, insert, one, organisation } from './helpers/db.js';

const DAY = Date.parse('2026-06-01T00:00:00Z');
const FROM = '2026-06-01T00:00:00Z';
const TO = '2026-06-02T00:00:00Z';
const QUARTER = 900_000;

let db: PGlite;
let org: string;
let project: string;
let meters = 0;

beforeAll(async () => {
  db = await freshDatabase(['building', 'grid', 'actions', 'consumption', 'kpis']);
  await db.query('insert into auth.users (id) values ($1) on conflict do nothing', [USER_A]);
  org = await organisation(db, 'Community', USER_A);
  project = await insert(db, 'projects', { organisation_id: org, name: 'Community', kind: 'energy_community', country: 'FR' });
  for (const code of ['dongle', 'operator']) await registerSource(db as unknown as Db, { code, name: code, published_by: 'tests' });
});
afterAll(async () => {
  await db.close();
});

const participant = async () =>
  (await one<{ id: string }>(db, `select join_project($1, 'Home', $2, 'consumer', null, null, 'simulation', 'Europe/Paris') id`, [project, { country: 'FR' }])).id;
/** A GS1 number with its check digit. */
const gsrn = (n: number) => {
  const body = `5414488${String(n).padStart(10, '0')}`;
  const sum = [...body].reduce((total, digit, i) => total + Number(digit) * (i % 2 === 0 ? 3 : 1), 0);
  return body + String((10 - (sum % 10)) % 10);
};
const meterOf = (home: string) => insert(db, 'meters', { organisation_id: org, participant_id: home, scheme: 'gs1_gsrn', identifier: gsrn(++meters) });

interface Reading {
  name?: string;
  quantity?: string;
  objectKind?: 'meter' | 'participant';
  /** Hours of the day kept as missing. */
  missing?: [number, number];
}
/** Quarter hours of `kwh` each, from one hour of the day to another. */
const read = (objectId: string, sourceCode: string, kwh: number, [from, to]: [number, number], options: Reading = {}) => {
  const values = Array.from({ length: (to - from) * 4 }, (_, i) => {
    const hour = from + i / 4;
    const gone = options.missing !== undefined && hour >= options.missing[0] && hour < options.missing[1];
    return { at: new Date(DAY + from * 3_600_000 + i * QUARTER).toISOString(), value: gone ? null : kwh, quality: gone ? 3 : 0 };
  });
  return storeSeries(
    db as unknown as Db,
    { organisationId: org, objectKind: options.objectKind ?? 'meter', objectId, kind: 'measured', sourceCode },
    { quantity_code: options.quantity ?? 'offtake_energy', name: options.name ?? null, value_kind: 'interval', step: '15 minutes', values } as never,
  );
};
const seriesOf = async (home: string, quantity = 'offtake_energy', to = TO) =>
  (await db.query<{ id: string }>(`select participant_series($1, $2, 'measured', $3, $4) id`, [home, quantity, FROM, to])).rows.map((r) => r.id);
const total = async (home: string) =>
  (await aggregate(db as unknown as Db, await seriesOf(home), FROM, TO, '1 hour')).reduce((sum, b) => sum + (b.value ?? 0), 0);

describe('a meter read by two sources', () => {
  it('is read through one of them where both have the whole day', async () => {
    const home = await participant();
    const meter = await meterOf(home);
    await read(meter, 'dongle', 0.25, [0, 24], { name: 'peak' });
    await read(meter, 'dongle', 0.25, [0, 24], { name: 'off-peak' });
    expect(await total(home)).toBeCloseTo(48, 6);
    await read(meter, 'operator', 0.5, [0, 24]);
    expect(await seriesOf(home)).toHaveLength(1);
    expect(await total(home)).toBeCloseTo(48, 6);
  });

  it('is read through the one that lacks nothing the other holds, whichever came last', async () => {
    const home = await participant();
    const meter = await meterOf(home);
    await read(meter, 'dongle', 0.25, [0, 24], { name: 'peak' });
    await read(meter, 'dongle', 0.25, [0, 24], { name: 'off-peak' });
    await read(meter, 'operator', 0.5, [6, 20]);
    expect(await seriesOf(home)).toHaveLength(2);
    expect(await total(home)).toBeCloseTo(48, 6);
  });

  it('adds up two sources that follow each other, within an hour too', async () => {
    const home = await participant();
    const meter = await meterOf(home);
    await read(meter, 'dongle', 0.5, [0, 18.25]);
    await read(meter, 'operator', 0.5, [18.25, 24]);
    expect(await total(home)).toBeCloseTo(48, 6);
    // Both hold a part of the one hour they share, and neither is dropped for it.
    const short = await participant();
    const other = await meterOf(short);
    await read(other, 'dongle', 0.5, [0, 18.25]);
    await read(other, 'operator', 0.5, [18.25, 19]);
    expect(await total(short)).toBeCloseTo(38, 6);
  });

  it('is refused by name where each lacks steps the other holds, until one is kept for them', async () => {
    const home = await participant();
    const meter = await meterOf(home);
    await read(meter, 'dongle', 0.5, [0, 18]);
    await read(meter, 'operator', 0.5, [12, 24]);
    await expect(seriesOf(home)).rejects.toThrow(/^series_sources_overlap: offtake_energy of meter .* is measured on 24 steps .* more than one of dongle, operator/);
    // Another energy of the same meter, and a period one source covers, are read.
    expect(await seriesOf(home, 'injection_energy')).toEqual([]);
    expect(await seriesOf(home, 'offtake_energy', '2026-06-01T12:00:00Z')).toHaveLength(1);
    // The dongle's afternoon marked missing, the operator's stands.
    await read(meter, 'dongle', 0.5, [0, 18], { missing: [12, 18] });
    expect(await total(home)).toBeCloseTo(48, 6);
  });

  it('leaves alone two meters, and the series a participant holds itself', async () => {
    const home = await participant();
    await read(await meterOf(home), 'dongle', 0.5, [0, 24]);
    await read(await meterOf(home), 'operator', 0.5, [0, 24]);
    expect(await total(home)).toBeCloseTo(96, 6);
    // Its own series come before its meters': an overlap nobody reads refuses nothing.
    const other = await participant();
    const meter = await meterOf(other);
    await read(meter, 'dongle', 0.5, [0, 18]);
    await read(meter, 'operator', 0.5, [12, 24]);
    await read(other, 'dongle', 0.25, [0, 24], { objectKind: 'participant' });
    await read(other, 'operator', 0.25, [0, 24], { objectKind: 'participant' });
    expect(await total(other)).toBeCloseTo(48, 6);
  });

  it('counts once in the consumption curve and in an indicator, for whoever reads the place', async () => {
    const home = await participant();
    const meter = await meterOf(home);
    for (const quantity of ['offtake_energy', 'consumption_energy']) {
      await read(meter, 'dongle', 0.5, [0, 24], { quantity });
      await read(meter, 'operator', 0.5, [0, 23], { quantity });
    }
    await asUser(db, USER_A, async () => {
      const curve = await db.query<{ value: number }>(`select value from consumption.curve($1, $2, $3, '1 hour')`, [home, FROM, TO]);
      expect(curve.rows.reduce((sum, r) => sum + r.value, 0)).toBeCloseTo(48, 6);
      const peak = await one<{ m: { total: { value: number }; series: { offtake: string[] } } }>(db, `select kpis.measure('participant', $1, 'peak_offtake_power', $2, $3) m`, [home, FROM, TO]);
      expect(peak.m.total.value).toBeCloseTo(2, 6);
      expect(peak.m.series.offtake).toHaveLength(1);
      // Asked of the meter itself, the same.
      const own = await one<{ v: number }>(db, `select (kpis.measure('meter', $1, 'peak_offtake_power', $2, $3)->'total'->>'value')::float8 v`, [meter, FROM, TO]);
      expect(own.v).toBeCloseTo(2, 6);
    });
  });
});
