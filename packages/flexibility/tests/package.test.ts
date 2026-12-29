// `@nexgen-os/flexibility` is MIT so that an application embeds the
// indicators of the activations of a flexible device without taking the AGPL
// of the core (decision 0063 for the PV yield, the same line here). These
// tests hold the boundary — the package's code imports nothing but itself,
// and nothing it depends on is a workspace under the AGPL — and hold every
// function equal to the column of `flexibility.monthly()` it reproduces, on
// the same rows of an installation in memory: a value is written once
// (decision 0065), and the package says it the way the SQL does.
import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import * as flexibility from '@nexgen-os/flexibility';
import { store } from '@nexgen-os/core';
import {
  capacityKw,
  monthlyFigures,
  operatingKw,
  powerDownAvailable,
  realisation,
  realisationAtRamp,
  remunerationPerMw,
  total,
  type Direction,
  type SettlementResults,
} from '@nexgen-os/flexibility';
import { freshDatabase, one, organisation, participant } from '../../../tests/helpers/db.js';

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
type Manifest = { name: string; license: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
const manifest = JSON.parse(read('packages/flexibility/package.json')) as Manifest;
const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, Manifest> };
const sources = readdirSync(new URL('packages/flexibility/src/', root)).filter((name) => name.endsWith('.ts'));

describe('the MIT boundary of @nexgen-os/flexibility', () => {
  it('is MIT, with its own licence file', () => {
    expect(manifest.license).toBe('MIT');
    expect(lock.packages['packages/flexibility'].license).toBe('MIT');
    expect(read('packages/flexibility/LICENSE')).toMatch(/^MIT License\n/);
  });

  it('depends on nothing', () => {
    expect(manifest.dependencies ?? {}).toEqual({});
    expect(manifest.peerDependencies ?? {}).toEqual({});
    expect(manifest.optionalDependencies ?? {}).toEqual({});
    expect(lock.packages['packages/flexibility'].dependencies ?? {}).toEqual({});
  });

  it('imports nothing but its own files', () => {
    for (const name of sources) {
      for (const [, specifier] of read(`packages/flexibility/src/${name}`).matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)) {
        expect(specifier, `${name} imports ${specifier}`).toMatch(/^\.\//);
      }
    }
  });

  it('exports the indicators', () => {
    for (const name of ['capacityKw', 'realisation', 'realisationAtRamp', 'remunerationPerMw', 'total', 'monthlyFigures', 'operatingKw', 'powerDownAvailable']) {
      expect(typeof (flexibility as Record<string, unknown>)[name], name).toBe('function');
    }
  });

  it('quotes the SQL of flexibility.monthly() it reproduces, as the migration still writes it', () => {
    // Each function says the expression it reproduces; the expression is
    // still the migration's, so a reviewer reads one beside the other.
    const sql = read('modules/flexibility/supabase/migrations/0007_monthly.sql').replace(/\s+/g, ' ');
    const code = read('packages/flexibility/src/indicators.ts');
    for (const expression of [
      "sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'requested_kwh')::double precision), 0)",
      "sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'ramped_kwh')::double precision), 0)",
      "(case a.direction when 'up' then d.power_up_kw else d.power_down_kw end)::double precision",
      "/ nullif((case a.direction when 'up' then d.power_up_kw else d.power_down_kw end)::double precision / 1000.0, 0)",
    ]) {
      expect(sql, expression).toContain(expression);
    }
    for (const expression of [
      "sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'requested_kwh')::double precision), 0)",
      "sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'ramped_kwh')::double precision), 0)",
      "(case a.direction when 'up' then d.power_up_kw else d.power_down_kw end)::double precision",
      "sum((s.results->>'remuneration')::double precision) / nullif(<capacity_kw> / 1000.0, 0)",
    ]) {
      expect(code, expression).toContain(expression);
    }
  });

  it('quotes the SQL of flexibility.power_down_available() it reproduces, as the migration still writes it', () => {
    const sql = read('modules/flexibility/supabase/migrations/0042_a_register_that_falls_silent.sql').replace(/\s+/g, ' ');
    const code = read('packages/flexibility/src/indicators.ts');
    for (const expression of [
      "case when q.aggregation = 'sum' then x.value / (extract(epoch from p_step) / 3600.0) else x.value end",
      'greatest(0, least(r.op, coalesce(v_cap, r.op)))',
    ]) {
      expect(sql, expression).toContain(expression);
      expect(code, expression).toContain(expression);
    }
  });
});

describe('the indicators, worked by hand', () => {
  // A month of three activations downwards of a device that can give up
  // 4 kW: 1 kWh asked and 0.8 adjusted, 2 asked and 1.5 adjusted, and one
  // not settled.
  const month: (SettlementResults | null)[] = [
    { requested_kwh: 1, adjusted_kwh: 0.8, ramped_kwh: 0.9, remuneration: 0.096 },
    { requested_kwh: 2, adjusted_kwh: 1.5, ramped_kwh: 1.9, remuneration: 0.18 },
    null,
  ];
  const device = { power_up_kw: 3, power_down_kw: 4 };

  it('sums a figure as SQL does, leaving out what is not settled, and a sum of nothing is null', () => {
    expect(total(month, 'requested_kwh')).toBe(3);
    expect(total(month, 'adjusted_kwh')).toBeCloseTo(2.3, 12);
    expect(total([null, {}], 'remuneration')).toBeNull();
    expect(total([], 'adjusted_kwh')).toBeNull();
  });

  it('gives the realisation rate as a ratio of the sums, never a mean of the rates', () => {
    // 2.3 / 3 = 0.766667; the mean of 0.8 and 0.75 would be 0.775.
    expect(realisation(month)).toBeCloseTo(2.3 / 3, 12);
    expect(realisationAtRamp(month)).toBeCloseTo(2.3 / 2.8, 12);
    expect(realisation([null])).toBeNull();
    expect(realisation([{ requested_kwh: 0, adjusted_kwh: 0 }])).toBeNull();
    expect(realisationAtRamp([{ requested_kwh: 1, adjusted_kwh: 1 }])).toBeNull();
  });

  it('reads the dispatchable capacity in the direction asked', () => {
    expect(capacityKw(device, 'up')).toBe(3);
    expect(capacityKw(device, 'down')).toBe(4);
    expect(capacityKw({ power_up_kw: 3 }, 'down')).toBeNull();
  });

  it('gives the remuneration per MW of the capacity, null without a capacity', () => {
    // 0.276 for 4 kW: 0.276 / 0.004 = 69 per MW.
    expect(remunerationPerMw(0.276, 4)).toBeCloseTo(69, 9);
    expect(remunerationPerMw(0.276, 0)).toBeNull();
    expect(remunerationPerMw(0.276, null)).toBeNull();
    expect(remunerationPerMw(null, 4)).toBeNull();
  });

  it('turns an energy of a bucket into its mean power, and reads a power as it is', () => {
    // 1.25 kWh in a quarter hour is 5 kW on average.
    expect(operatingKw(1.25, 'sum', 900)).toBeCloseTo(5, 12);
    expect(operatingKw(5, 'mean', 900)).toBe(5);
  });

  it('gives the power a generator can give up: its operating point, capped by what it declares, never below zero', () => {
    expect(powerDownAvailable(3, device)).toBe(3);
    expect(powerDownAvailable(6, device)).toBe(4);
    expect(powerDownAvailable(6, { power_up_kw: 3 })).toBe(6);
    expect(powerDownAvailable(6, { power_down_kw: null })).toBe(6);
    expect(powerDownAvailable(-0.2, device)).toBe(0);
    expect(powerDownAvailable(6, { power_down_kw: 0 })).toBe(0);
  });

  it('gives a row of monthly()', () => {
    const row = monthlyFigures(device, 'down', month);
    expect(row.activations).toBe(3);
    expect(row.settled).toBe(2);
    expect(row.capacity_kw).toBe(4);
    expect(row.remuneration).toBeCloseTo(0.276, 12);
    expect(row.remuneration_per_mw).toBeCloseTo(69, 9);
  });
});

describe('parity with flexibility.monthly()', () => {
  // An installation in memory with the `flexibility` module: two devices of
  // a participant in Brussels, two hours ahead of UTC in summer, their
  // activations up and down under an offer and outside one, settled or not,
  // and settlements whose figures cover what SQL treats apart — an energy
  // adjusted below zero, no ramp, nothing asked, no remuneration.
  // monthly() gives its rows; the package, given the same device and the
  // settlements of the same activations, must give the same figures.
  let db: PGlite;
  const tz = 'Europe/Brussels';
  const devices: Record<'a' | 'b', string> = { a: '', b: '' };

  type Row = { month: string; direction: Direction; currency: string | null } & Record<string, unknown>;

  const monthlySql = async (device: string) =>
    (await db.query<Row>(
      `select month::text, direction, currency, activations, settled, requested_kwh, adjusted_kwh, realisation,
              realisation_at_ramp, remuneration, capacity_kw, remuneration_per_mw
         from flexibility.monthly($1, '2026-04-01T00:00:00Z', '2026-09-01T00:00:00Z')`, [device])).rows;

  /** The same rows by the package: the activations grouped by the key monthly() groups by, the device as it is stored. */
  const monthlyPackage = async (device: string) => {
    const row = await one<{ power_up_kw: number | null; power_down_kw: number | null }>(db,
      `select power_up_kw::double precision power_up_kw, power_down_kw::double precision power_down_kw
         from flexibility.devices where id = $1`, [device]);
    const activations = (await db.query<{ month: string; direction: Direction; currency: string | null; results: SettlementResults | null }>(
      `select (date_trunc('month', a.start_at at time zone $2))::date::text as month, a.direction, c.currency::text as currency, s.results
         from flexibility.activations a
         left join flexibility.settlements s on s.activation_id = a.id and s.method = 'meter_before_meter_after'
         left join flexibility.offers o on o.id = a.offer_id
         left join flexibility.products f on f.code = o.product_code
         left join countries c on c.code = f.country
        where a.device_id = $1 and a.start_at >= '2026-04-01T00:00:00Z' and a.start_at < '2026-09-01T00:00:00Z'`,
      [device, tz])).rows;
    const groups = new Map<string, { month: string; direction: Direction; currency: string | null; settlements: (SettlementResults | null)[] }>();
    for (const a of activations) {
      const key = JSON.stringify([a.month, a.direction, a.currency]);
      if (!groups.has(key)) groups.set(key, { month: a.month, direction: a.direction, currency: a.currency, settlements: [] });
      groups.get(key)!.settlements.push(a.results);
    }
    return [...groups.values()].map(({ month, direction, currency, settlements }) => ({ month, direction, currency, ...monthlyFigures(row, direction, settlements) }));
  };

  const sortRows = <T extends { month: string; direction: string; currency: string | null }>(rows: T[]) =>
    [...rows].sort((x, y) => JSON.stringify([x.month, x.direction, x.currency ?? '']).localeCompare(JSON.stringify([y.month, y.direction, y.currency ?? ''])));

  beforeAll(async () => {
    db = await freshDatabase(['actions', 'flexibility']);
    const org = await organisation(db, 'A flexibility aggregator');
    await db.query(`insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing`);
    await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                    values ('ZZ', 'Testland', 'ZZZ', '{Europe/Brussels}', 'region', '0.1.0', 'pack:zz')`);
    await db.query(`insert into sources (code, name) values ('zz_tso', 'The grid operator of Testland') on conflict do nothing`);
    await db.query(`insert into flexibility.products (code, country, name, direction, min_volume_kw, source_code, reference, published_by)
                    values ('zz_reserve', 'ZZ', 'Reserve', null, null, 'zz_tso', 'Rules of the reserve', 'pack:zz')`);
    const site = await participant(db, { organisation_id: org, name: 'Brussels roof', country: 'ZZ', time_zone: 'Europe/Brussels' });
    const install = async (name: string) =>
      (await one<{ id: string }>(db, `select install_device($1, 'solar', $2, null, 10, '2025-01-01') id`, [site, name])).id;
    devices.a = await install('Roof PV');
    devices.b = await install('Carport PV');
    // A declares both powers; B declares nothing yet, and once asked can be asked
    // nothing more upwards (below) and declares nothing downwards.
    await db.query(`insert into flexibility.devices (id, power_up_kw, power_down_kw) values ($1, 3, 4.5), ($2, null, null)`, [devices.a, devices.b]);
    // One offer each way, both devices pooled, accepted.
    const offers: Record<Direction, string> = { up: '', down: '' };
    for (const direction of ['up', 'down'] as const) {
      offers[direction] = (await one<{ id: string }>(db,
        `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh)
         values ($1, 'zz_reserve', $2, '2026-04-01T00:00:00Z', '2026-09-01T00:00:00Z', 2, 120) returning id`, [site, direction])).id;
      await db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2), ($1, $3)`, [offers[direction], devices.a, devices.b]);
      await db.query(`update flexibility.offers set status = 'accepted' where id = $1`, [offers[direction]]);
    }

    // Each activation — its device, direction, start, whether it is asked under the offer of its direction — and what its settlement says, or null, not settled.
    const rows: [keyof typeof devices, Direction, string, boolean, SettlementResults | null][] = [
      // 22:30 UTC on 31 May is 00:30 on 1 June in Brussels: it counts in June.
      ['a', 'down', '2026-05-31T22:30:00Z', true, { requested_kwh: 1, adjusted_kwh: 0.8, ramped_kwh: 0.9, remuneration: 0.096 }],
      ['a', 'down', '2026-05-31T21:00:00Z', true, { requested_kwh: 1, adjusted_kwh: 1, ramped_kwh: 1, remuneration: 0.12 }],
      ['a', 'down', '2026-06-10T08:00:00Z', true, { requested_kwh: 2, adjusted_kwh: -0.2, ramped_kwh: 1.7, remuneration: 0 }],
      ['a', 'down', '2026-06-12T08:00:00Z', true, { requested_kwh: 2, adjusted_kwh: 1.5, ramped_kwh: null, remuneration: 0.18 }],
      ['a', 'down', '2026-06-14T08:00:00Z', true, null],
      // Outside an offer: no currency, no remuneration.
      ['a', 'up', '2026-06-15T08:00:00Z', false, { requested_kwh: 1.5, adjusted_kwh: 1.2, ramped_kwh: 1.5, remuneration: null }],
      ['a', 'up', '2026-06-16T08:00:00Z', false, { requested_kwh: 0.75, adjusted_kwh: 0.75, ramped_kwh: 0.6 }],
      // The same month and direction under the offer: a row of its own, by its currency.
      ['a', 'up', '2026-06-17T08:00:00Z', true, { requested_kwh: 1, adjusted_kwh: 0.5, ramped_kwh: 1, remuneration: 0.06 }],
      // Settled with nothing asked: the rates are null.
      ['a', 'up', '2026-07-03T08:00:00Z', true, { requested_kwh: 0, adjusted_kwh: 0, ramped_kwh: 0, remuneration: 0 }],
      // Asked and not settled: every sum is null.
      ['a', 'down', '2026-08-01T08:00:00Z', true, null],
      ['a', 'down', '2026-08-02T08:00:00Z', true, null],
      // B: a capacity of zero upwards, none downwards.
      ['b', 'up', '2026-06-20T08:00:00Z', true, { requested_kwh: 1, adjusted_kwh: 0.9, ramped_kwh: 1, remuneration: 0.108 }],
      ['b', 'down', '2026-06-21T08:00:00Z', true, { requested_kwh: 1, adjusted_kwh: 0.95, ramped_kwh: 1, remuneration: 0.114 }],
    ];
    for (const [device, direction, start, underOffer, results] of rows) {
      const id = (await one<{ id: string }>(db,
        `insert into flexibility.activations (device_id, direction, start_at, end_at, requested_kw, offer_id)
         values ($1, $2, $3, $3::timestamptz + interval '30 minutes', 2, $4) returning id`,
        [devices[device], direction, start, underOffer ? offers[direction] : null])).id;
      if (results) {
        await db.query(`insert into flexibility.settlements (activation_id, method, provenance, inputs, results)
                        values ($1, 'meter_before_meter_after', 'parity test', '{}', $2)`, [id, JSON.stringify(results)]);
      }
    }
    // An activation is never asked past what its device declares: B says its capacity of zero upwards afterwards.
    await db.query(`update flexibility.devices set power_up_kw = 0 where id = $1`, [devices.b]);
  });

  afterAll(async () => {
    await db?.close();
  });

  for (const name of ['a', 'b'] as const) {
    it(`gives every column of every row of device ${name.toUpperCase()} as the SQL does`, async () => {
      const sql = sortRows(await monthlySql(devices[name]));
      const pkg = sortRows(await monthlyPackage(devices[name]));
      expect(pkg.map((r) => [r.month, r.direction, r.currency])).toEqual(sql.map((r) => [r.month, r.direction, r.currency]));
      expect(sql.length).toBeGreaterThan(0);
      sql.forEach((expected, i) => {
        for (const column of ['activations', 'settled', 'requested_kwh', 'adjusted_kwh', 'realisation', 'realisation_at_ramp',
          'remuneration', 'capacity_kw', 'remuneration_per_mw'] as const) {
          const label = `${expected.month} ${expected.direction} ${expected.currency} ${column}`;
          const want = expected[column] as number | null;
          const got = pkg[i][column];
          if (want === null) expect(got, label).toBeNull();
          else {
            expect(typeof got, label).toBe('number');
            expect(got, label).toBeCloseTo(want, 12);
          }
        }
      });
    });
  }

  it('covers what SQL treats apart: a month across midnight, no settlement, nothing asked, no currency, no capacity', async () => {
    const a = sortRows(await monthlySql(devices.a));
    const b = sortRows(await monthlySql(devices.b));
    const at = (rows: Row[], month: string, direction: string, currency: string | null) =>
      rows.find((r) => r.month === month && r.direction === direction && r.currency === currency)!;
    // May: the one activation at 23:00 in Brussels; June: the one at 00:30 and three more.
    expect(at(a, '2026-05-01', 'down', 'ZZZ').activations).toBe(1);
    expect(at(a, '2026-06-01', 'down', 'ZZZ')).toMatchObject({ activations: 4, settled: 3 });
    // June down: 2.1 of 5 kWh, 0.276 for 4.5 kW = 61.333… per MW; the ramp is read where a settlement has one.
    expect(Number(at(a, '2026-06-01', 'down', 'ZZZ').realisation)).toBeCloseTo(2.1 / 5, 12);
    expect(Number(at(a, '2026-06-01', 'down', 'ZZZ').realisation_at_ramp)).toBeCloseTo(2.1 / 2.6, 12);
    expect(Number(at(a, '2026-06-01', 'down', 'ZZZ').remuneration_per_mw)).toBeCloseTo(0.276 / 0.0045, 9);
    expect(at(a, '2026-06-01', 'up', null)).toMatchObject({ remuneration: null, remuneration_per_mw: null, capacity_kw: 3 });
    // June up under the offer: 0.06 for 3 kW, 20 per MW, apart from the June up outside one.
    expect(at(a, '2026-06-01', 'up', 'ZZZ').activations).toBe(1);
    expect(Number(at(a, '2026-06-01', 'up', 'ZZZ').remuneration_per_mw)).toBeCloseTo(20, 9);
    expect(at(a, '2026-07-01', 'up', 'ZZZ')).toMatchObject({ realisation: null, realisation_at_ramp: null, remuneration_per_mw: 0 });
    expect(at(a, '2026-08-01', 'down', 'ZZZ')).toMatchObject({ activations: 2, settled: 0, requested_kwh: null, realisation: null, remuneration_per_mw: null });
    expect(at(b, '2026-06-01', 'up', 'ZZZ')).toMatchObject({ capacity_kw: 0, remuneration_per_mw: null });
    expect(at(b, '2026-06-01', 'down', 'ZZZ')).toMatchObject({ capacity_kw: null, remuneration_per_mw: null });
  });
});

describe('parity with flexibility.power_down_available()', () => {
  // Two PV systems of a participant, one declaring 4.5 kW downwards and one
  // declaring nothing, their production every quarter hour as a power and as
  // an energy — a bucket below zero, one at zero, one above the cap, one
  // missing. power_down_available() gives its rows; the package, given the
  // same device and the same values, must give the same figures.
  let db: PGlite;
  const START = Date.parse('2026-06-01T06:00:00Z');
  const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();
  /** The production power of each system, kW, every 15 minutes from 06:00; null is a bucket without a value. */
  const POWER = [-0.2, 0, 1.5, 4.5, null, 6.25, 8];
  const series: { device: string; power: string; energy: string }[] = [];
  const caps: (number | null)[] = [4.5, null];

  beforeAll(async () => {
    db = await freshDatabase(['actions', 'flexibility']);
    const org = await organisation(db, 'A flexibility aggregator');
    await db.query(`insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing`);
    await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                    values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz')`);
    const site = await participant(db, { organisation_id: org, name: 'Barn roof', country: 'ZZ', time_zone: 'UTC' });
    for (const [i, cap] of caps.entries()) {
      const device = (await one<{ id: string }>(db, `select install_device($1, 'solar', $2, null, 10, '2025-01-01') id`, [site, `PV ${i}`])).id;
      await db.query(`insert into flexibility.devices (id, power_down_kw) values ($1, $2)`, [device, cap]);
      const values = POWER.flatMap((value, k) => (value === null ? [] : [{ at: at(15 * k), value }]));
      const { seriesId: power } = await store(db, { object_kind: 'device', object_id: device, quantity_code: 'production_power', step: '15 minutes' }, values);
      const { seriesId: energy } = await store(db, { object_kind: 'device', object_id: device, quantity_code: 'production_energy', step: '15 minutes' },
        values.map(({ at, value }) => ({ at, value: value * 0.25 })));
      series.push({ device, power, energy });
    }
  });

  afterAll(async () => {
    await db?.close();
  });

  const sqlRows = async (seriesId: string) =>
    (await db.query<{ bucket: Date; operating_kw: number; available_kw: number }>(
      `select bucket, operating_kw, available_kw from flexibility.power_down_available($1, $2, $3, '15 minutes')`,
      [seriesId, at(0), at(15 * POWER.length)])).rows;

  for (const [i, cap] of caps.entries()) {
    for (const kind of ['power', 'energy'] as const) {
      it(`gives every bucket of the ${kind} of the device ${cap === null ? 'declaring nothing' : `declaring ${cap} kW`} as the SQL does`, async () => {
        const { device, [kind]: seriesId } = series[i];
        const stored = await one<{ power_down_kw: number | null }>(db,
          `select power_down_kw::double precision power_down_kw from flexibility.devices where id = $1`, [device]);
        const { aggregation } = await one<{ aggregation: string }>(db,
          `select q.aggregation from series s join quantities q on q.code = s.quantity_code where s.id = $1`, [seriesId]);
        const values = (await db.query<{ bucket: Date; value: number }>(
          `select bucket, value from resample($1, $2, $3, '15 minutes') where value is not null order by bucket`,
          [seriesId, at(0), at(15 * POWER.length)])).rows;
        const rows = await sqlRows(seriesId);
        expect(rows.length).toBe(POWER.filter((p) => p !== null).length);
        expect(rows.map((r) => r.bucket.toISOString())).toEqual(values.map((v) => v.bucket.toISOString()));
        rows.forEach((row, k) => {
          const operating = operatingKw(values[k].value, aggregation, 900);
          expect(operating, `${row.bucket.toISOString()} operating_kw`).toBeCloseTo(row.operating_kw, 12);
          expect(powerDownAvailable(operating, stored), `${row.bucket.toISOString()} available_kw`).toBeCloseTo(row.available_kw, 12);
        });
      });
    }
  }

  it('covers what SQL treats apart: below zero, zero, above the cap, no cap', async () => {
    const capped = (await sqlRows(series[0].power)).map((r) => Number(r.available_kw.toFixed(6)));
    const free = (await sqlRows(series[1].power)).map((r) => Number(r.available_kw.toFixed(6)));
    expect(capped).toEqual([0, 0, 1.5, 4.5, 4.5, 4.5]);
    expect(free).toEqual([0, 0, 1.5, 4.5, 6.25, 8]);
  });
});
