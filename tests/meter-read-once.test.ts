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
  objectKind?: 'meter' | 'participant' | 'device';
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

describe('a device read by two sources', () => {
  const production = 'production_energy';
  const pvOf = (home: string, name: string) => insert(db, 'devices', { organisation_id: org, participant_id: home, name, device_type: 'solar', rated_power_kw: 5 });
  const produced = async (kind: string, id: string) =>
    (await one<{ v: number }>(db, `select sum(r.value)::float8 v from resample_once(array(select kpis.series_of($1, $2, $3, 'measured', $4, $5)), $4, $5, '1 hour') r`, [kind, id, production, FROM, TO])).v;

  it('counts once for its place, its project and itself, and two devices still add up', async () => {
    const home = await participant();
    const [roof, shed] = [await pvOf(home, 'Roof'), await pvOf(home, 'Shed')];
    const both = { quantity: production, objectKind: 'device' } as const;
    await read(roof, 'dongle', 0.5, [0, 24], both);
    await read(shed, 'dongle', 0.25, [0, 24], both);
    expect(await produced('participant', home)).toBeCloseTo(72, 6);
    await read(roof, 'operator', 0.5, [0, 24], both);
    expect(await produced('participant', home)).toBeCloseTo(72, 6);
    expect(await produced('device', roof)).toBeCloseTo(48, 6);
  });

  it('is refused by name where each source lacks steps the other holds', async () => {
    const home = await participant();
    const roof = await pvOf(home, 'Roof');
    await read(roof, 'dongle', 0.5, [0, 18], { quantity: production, objectKind: 'device' });
    await read(roof, 'operator', 0.5, [6, 24], { quantity: production, objectKind: 'device' });
    await expect(seriesOf(home, production)).rejects.toThrow(/^series_sources_overlap/);
  });

  it('counts once the energy one source gives by quarter hour and by day', async () => {
    const home = await participant();
    const roof = await pvOf(home, 'Roof');
    await read(roof, 'dongle', 0.5, [0, 24], { quantity: production, objectKind: 'device' });
    // The day of the place starts at 22:00 UTC the evening before: this value is dated within the period, on its day.
    await storeSeries(db as unknown as Db, { organisationId: org, objectKind: 'device', objectId: roof, kind: 'measured', sourceCode: 'dongle' },
      { quantity_code: production, name: 'by day', value_kind: 'interval', step: '1 day', values: [{ at: FROM, value: 48 }] } as never);
    expect(await produced('participant', home)).toBeCloseTo(48, 6);
    expect(await produced('device', roof)).toBeCloseTo(48, 6);
  });
});

describe('a meter one source gives at several steps', () => {
  const kept = async (objectId: string, step: string, values: [string, number | null][], name: string | null = null) =>
    storeSeries(
      db as unknown as Db,
      { organisationId: org, objectKind: 'meter', objectId, kind: 'measured', sourceCode: 'operator' },
      { quantity_code: 'offtake_energy', name: name ?? step, value_kind: 'interval', step, values: values.map(([at, value]) => ({ at: new Date(at).toISOString(), value, quality: value === null ? 3 : 0 })) } as never,
    );
  /** One value a day from a local day of the year to another, excluded. */
  const days = (from: string, to: string, kwh: number): [string, number][] => {
    const out: [string, number][] = [];
    for (let d = Date.parse(`${from}T00:00:00Z`); d < Date.parse(`${to}T00:00:00Z`); d += 86_400_000) {
      const day = new Date(d).toISOString().slice(0, 10);
      out.push([local(day), kwh]);
    }
    return out;
  };
  /** Midnight in Paris. */
  const local = (day: string) => `${day}T00:00:00${day >= '2026-03-30' && day <= '2026-10-25' ? '+02:00' : '+01:00'}`;
  const months = (from: number, to: number, kwh: number): [string, number][] =>
    Array.from({ length: to - from + 1 }, (_, i) => [local(`2026-${String(from + i).padStart(2, '0')}-01`), kwh]);
  const curve = async (home: string, from: string, to: string, step: string) =>
    (await db.query<{ v: number }>(
      `select sum(value) v from resample_once(array(select participant_series($1, 'offtake_energy', 'measured', $2, $3)), $2, $3, $4) group by bucket order by bucket`,
      [home, local(from), local(to), step])).rows.map((r) => Number(r.v));

  it('counts a year held by day and by month once, the registers of a tariff added up', async () => {
    const home = await participant();
    const meter = await meterOf(home);
    for (const register of ['high', 'low']) {
      await kept(meter, '1 day', days('2026-01-01', '2027-01-01', 1), `${register} by day`);
      await kept(meter, '1 month', months(1, 12, 30), `${register} by month`);
    }
    expect((await curve(home, '2026-01-01', '2027-01-01', '1 month'))).toEqual([62, 56, 62, 60, 62, 60, 62, 62, 60, 62, 60, 62]);
    expect(await db.query(`select participant_series($1, 'offtake_energy', 'measured', $2, $3)`, [home, local('2026-01-01'), local('2027-01-01')]).then((r) => r.rows)).toHaveLength(2);
    // Asked of the meter itself, and as an indicator reads the place.
    const own = await one<{ n: number }>(db, `select count(*)::int n from kpis.series_of('meter', $1, 'offtake_energy', 'measured', $2, $3)`, [meter, local('2026-01-01'), local('2027-01-01')]);
    expect(own.n).toBe(2);
  });

  it('keeps the months held before the days began, and the days before the quarter hours', async () => {
    const home = await participant();
    const meter = await meterOf(home);
    await kept(meter, '1 month', months(1, 12, 300));
    await kept(meter, '1 day', days('2026-10-01', '2027-01-01', 10));
    const quarters = days('2026-12-01', '2027-01-01', 0).flatMap(([at]) => Array.from({ length: 96 }, (_, i): [string, number] => [new Date(Date.parse(at) + i * QUARTER).toISOString(), 0.1]));
    await kept(meter, '15 minutes', quarters);
    const read = await curve(home, '2026-01-01', '2027-01-01', '1 month');
    expect(read.slice(0, 11)).toEqual([...Array.from({ length: 9 }, () => 300), 310, 300]);
    expect(read[11]).toBeCloseTo(297.6, 6);
    // A month cut by the end of the period is read as it was.
    expect(await curve(home, '2026-02-01', '2026-05-15', '1 month')).toEqual([300, 300, 300, 300]);
  });

  it('reads the day where the quarter hours are missing, and leaves out the month they are a part of', async () => {
    const home = await participant();
    const meter = await meterOf(home);
    await kept(meter, '1 month', months(6, 6, 300));
    await kept(meter, '1 day', days('2026-06-01', '2026-07-01', 10));
    const quarters = days('2026-06-01', '2026-07-01', 0).flatMap(([at], day) =>
      Array.from({ length: 96 }, (_, i): [string, number | null] => [new Date(Date.parse(at) + i * QUARTER).toISOString(), day >= 9 && day < 12 ? null : 0.1]));
    await kept(meter, '15 minutes', quarters);
    const read = await curve(home, '2026-06-01', '2026-07-01', '1 day');
    expect(read).toHaveLength(30);
    expect(read.reduce((sum, v) => sum + v, 0)).toBeCloseTo(27 * 9.6 + 3 * 10, 6);
    expect(read[10]).toBeCloseTo(10, 6);
  });

  it('is still told apart from another source, which reads it once', async () => {
    const home = await participant();
    const meter = await meterOf(home);
    await kept(meter, '1 month', months(6, 6, 300));
    await kept(meter, '1 day', days('2026-06-01', '2026-07-01', 10));
    await storeSeries(
      db as unknown as Db,
      { organisationId: org, objectKind: 'meter', objectId: meter, kind: 'measured', sourceCode: 'dongle' },
      { quantity_code: 'offtake_energy', name: null, value_kind: 'interval', step: '1 day', values: days('2026-06-01', '2026-06-20', 10).map(([at, value]) => ({ at, value, quality: 0 })) } as never,
    );
    expect((await curve(home, '2026-06-01', '2026-07-01', '1 month'))[0]).toBeCloseTo(300, 6);
  });
});

describe('a participant with a gas meter', () => {
  const gasMeter = (home: string) => insert(db, 'meters', { organisation_id: org, participant_id: home, scheme: 'gs1_gsrn', identifier: gsrn(++meters), resource: 'gas' });
  const peak = async (kind: string, id: string) => {
    const figure = (await one<{ id: string }>(db, `select kpis.compute($1, $2, 'peak_offtake_power', $3, $4, '1 day') id`, [kind, id, FROM, TO])).id;
    return (await one<{ v: number }>(db, `select (results->'total'->>'value')::float8 v from kpis.figures where id = $1`, [figure])).v;
  };

  it('takes and consumes its electricity alone; the gas is read on its meter', async () => {
    const home = await participant();
    const gas = await gasMeter(home);
    for (const quantity of ['offtake_energy', 'consumption_energy']) await read(gas, 'operator', 1, [0, 24], { quantity });
    // No electricity meter said anything yet: nothing, rather than the gas.
    expect(await seriesOf(home)).toEqual([]);
    const electricity = await meterOf(home);
    for (const quantity of ['offtake_energy', 'consumption_energy']) await read(electricity, 'operator', 0.5, [0, 24], { quantity });
    expect(await total(home)).toBeCloseTo(48, 6);
    expect(await seriesOf(home, 'consumption_energy')).toHaveLength(1);
    expect([await peak('participant', home), await peak('meter', electricity), await peak('meter', gas)]).toEqual([2, 2, 4]);
  });

  it('keeps the other quantities of every meter', async () => {
    const home = await participant();
    await read(await gasMeter(home), 'operator', 1, [0, 24], { quantity: 'volume' });
    expect(await seriesOf(home, 'volume')).toHaveLength(1);
  });
});
