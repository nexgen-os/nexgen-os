// A price, a tax or a factor that changes within a period holds from the day
// it changes: an additive figure of the whole period is the one its months
// add up to, whoever asks it, and says the parts it is made of. What does not
// change, a rate, and a term no amount carries are read as they were.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { USER_A, asUser, freshDatabase, insert, one, organisation } from '../../../tests/helpers/db.js';
import { measure, portfolio, type Measure } from '../src/kpis.js';

let db: PGlite;
let org: string;
let project: string;
let home: string;

/** The year 2025 in Brussels, one value an hour, in the hours of summer and winter time. */
const YEAR = { from: '2024-12-31T23:00:00Z', to: '2025-12-31T23:00:00Z' };
const JULY = '2025-06-30T22:00:00Z';
const HOURS = 8760;
const TO_JULY = (Date.parse(JULY) - Date.parse(YEAR.from)) / 3_600_000;

const decide = (type: string, value: number, from: string | null, to: string | null, condition = {}) =>
  db.query(`insert into defaults (attribute_type, country, value, valid_from, valid_to, condition, source_code, published_by) values ($1, 'ZZ', $2, $3, $4, $5, 'zz_law', 'pack:zz')`,
    [type, String(value), from, to, JSON.stringify(condition)]);
const hourly = (id: string, quantity: string, value: number, from = YEAR.from, to = YEAR.to) =>
  db.query(`select store(null, array(select generate_series($2::timestamptz, $3::timestamptz - interval '1 hour', '1 hour')),
                         array(select $4::float8 from generate_series($2::timestamptz, $3::timestamptz - interval '1 hour', '1 hour')), null, null, null,
                         jsonb_build_object('object_kind', 'participant', 'object_id', $1::uuid, 'quantity_code', $5::text, 'step', '1 hour'))`,
    [id, from, to, value, quantity]);
const place = (name: string, fields: Record<string, unknown> = {}) =>
  insert(db, 'participants', { organisation_id: org, project_id: project, name, country: 'ZZ', time_zone: 'Europe/Brussels', ...fields });
const partsOf = (m: Measure, bucket = 0) => m.buckets[bucket].parts;

beforeAll(async () => {
  db = await freshDatabase(['kpis']);
  org = await organisation(db, 'A cooperative', USER_A);
  await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                  values ('ZZ', 'Testland', 'EUR', '{Europe/Brussels}', 'region', '0.1.0', 'pack:zz')`);
  await db.query(`insert into sources (code, name, kind, published_by) values ('zz_law', 'Testland law', 'text', 'pack:zz')`);
  await decide('energy_price_household', 100, '2025-01-01', '2025-07-01');
  await decide('energy_price_household', 200, '2025-07-01', null);
  // Published again on 1 April at the same value, and changed that day for another segment.
  await decide('grid_fees_and_taxes', 50, '2025-01-01', '2025-04-01');
  await decide('grid_fees_and_taxes', 50, '2025-04-01', null);
  await decide('grid_fees_and_taxes', 20, '2025-04-01', null, { segment: 'professional' });
  await decide('grid_co2_factor', 0.2, '2025-01-01', '2025-07-01');
  await decide('grid_co2_factor', 0.1, '2025-07-01', null);
  await decide('electricity_excise', 30, '2025-01-01', '2025-10-01');
  project = await insert(db, 'projects', { organisation_id: org, name: 'A street', country: 'ZZ' });
  home = await place('Home');
  await hourly(home, 'offtake_energy', 2);
  await hourly(home, 'self_consumption_energy', 1);
});

afterAll(async () => {
  await db?.close();
});

describe('a price that changes within the period', () => {
  const cost = (2 * (TO_JULY * 150 + (HOURS - TO_JULY) * 250)) / 1000;

  it('gives in one figure what its months add up to, and lists its parts', async () => {
    const year = await measure(db, 'participant', home, 'offtake_cost', YEAR);
    const months = await measure(db, 'participant', home, 'offtake_cost', { ...YEAR, granularity: '1 month' });
    expect(year.total.value).toBeCloseTo(cost, 6);
    expect(months.total.value).toBeCloseTo(cost, 6);
    expect(year.buckets).toHaveLength(1);
    const TO_APRIL = 2159; // 90 days, less the hour summer time takes
    expect(partsOf(year)!.map((p) => [Date.parse(p.at), p.variables.offtake, p.variables.energy_price, p.variables.grid_fees])).toEqual([
      [Date.parse(YEAR.from), 2 * TO_APRIL, 100, 50],
      // The fees published again at the same value cut the amounts, and weigh the same.
      [Date.parse('2025-03-31T22:00:00Z'), 2 * (TO_JULY - TO_APRIL), 100, 50],
      [Date.parse(JULY), 2 * (HOURS - TO_JULY), 200, 50],
    ]);
    expect(year.parameters.energy_price.map((a) => a.value)).toEqual([100, 200]);
    expect(year.total.variables.offtake).toBeCloseTo(2 * HOURS, 6);
  });

  it('gives the same day by day and hour by hour, each hour at the price of its day', async () => {
    const period = { from: '2025-06-29T22:00:00Z', to: '2025-07-01T22:00:00Z' };
    for (const granularity of ['1 day', '1 hour']) {
      const m = await measure(db, 'participant', home, 'offtake_cost', { ...period, granularity });
      expect(m.total.value).toBeCloseTo((2 * 24 * (150 + 250)) / 1000, 9);
      expect(m.buckets.map((b) => b.variables.energy_price)).toEqual(m.buckets.map((b) => (Date.parse(b.at) < Date.parse(JULY) ? 100 : 200)));
      expect(m.buckets.map((b) => Date.parse(b.at))).toEqual([...m.buckets.map((b) => Date.parse(b.at))].sort((x, y) => x - y));
      expect(m.buckets).toHaveLength(granularity === '1 day' ? 2 : 48);
      expect(m.parameters.energy_price.map((a) => a.value)).toEqual([100, 200]);
    }
  });

  it('weighs each part of a month at its own price when it changes on the 11th', async () => {
    const shop = await place('Shop');
    await hourly(shop, 'offtake_energy', 1, '2025-02-28T23:00:00Z', '2025-04-30T22:00:00Z');
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, valid_from, valid_to, source) values
                      ('participant', $1, 'energy_price_household', '300', '2025-03-10T23:00:00Z', null, 'its contract')`, [shop]);
    const m = await measure(db, 'participant', shop, 'offtake_energy_cost', { from: '2025-02-28T23:00:00Z', to: '2025-04-30T22:00:00Z', granularity: '1 month' });
    // Ten days at 100, then 21 days less the hour of summer time at 300; April at 300.
    expect(m.buckets.map((b) => b.value)).toEqual([expect.closeTo((240 * 100 + 503 * 300) / 1000, 9), expect.closeTo(720 * 0.3, 9)]);
    expect(partsOf(m, 0)).toHaveLength(2);
    expect(partsOf(m, 1)).toBeUndefined();
  });

  it('is what a portfolio adds up, and what a kept figure holds, computed by the version installed', async () => {
    const rows = await asUser(db, USER_A, () => portfolio(db, 'offtake_energy_cost', JULY, YEAR.to));
    const whole = await asUser(db, USER_A, () => portfolio(db, 'offtake_energy_cost', YEAR.from, YEAR.to));
    const months = await measure(db, 'project', project, 'offtake_energy_cost', { ...YEAR, granularity: '1 month' });
    expect(rows[0].value).toBeLessThan(whole[0].value!);
    expect(whole[0].value).toBeCloseTo(months.total.value!, 6);
    const kept = await asUser(db, USER_A, async () => {
      const { id } = await one<{ id: string }>(db, `select kpis.compute('participant', $1, 'offtake_cost', $2, $3) id`, [home, YEAR.from, YEAR.to]);
      return one<{ v: number; provenance: string; version: string }>(db,
        `select (f.results->'total'->>'value')::float8 v, f.provenance, (select version from modules where code = 'kpis') version from kpis.figures f where f.id = $1`, [id]);
    });
    expect(kept.v).toBeCloseTo(cost, 6);
    expect(kept.provenance).toBe(`kpis-${kept.version}`);
  });

  it('weighs an emission at the factor of its day when no hourly intensity is known', async () => {
    const m = await measure(db, 'participant', home, 'scope2_location_based', YEAR);
    expect(m.total.value).toBeCloseTo(2 * (TO_JULY * 0.2 + (HOURS - TO_JULY) * 0.1), 6);
  });

  it('is refused past the last day the country decides it, as month by month', async () => {
    for (const granularity of [null, '1 month']) {
      await expect(measure(db, 'participant', home, 'offtake_excise', { ...YEAR, granularity })).rejects.toThrow(/^parameter_missing/);
    }
    expect((await measure(db, 'participant', home, 'offtake_excise', { from: YEAR.from, to: '2025-09-30T22:00:00Z' })).total.value).toBeGreaterThan(0);
  });
});

describe('what no price changes', () => {
  it('has no parts when the value is published again unchanged, or changes for another segment', async () => {
    const m = await measure(db, 'participant', home, 'offtake_grid_fees_and_taxes', YEAR);
    expect(m.total.value).toBeCloseTo((2 * HOURS * 50) / 1000, 6);
    expect(partsOf(m)).toBeUndefined();
  });

  it('a rate stays the formula over the amounts of the period', async () => {
    const m = await measure(db, 'participant', home, 'self_sufficiency_rate', YEAR);
    expect(m.total.value).toBeCloseTo(1 / 3, 9);
    expect(partsOf(m)).toBeUndefined();
  });

  it('an amount dated once in the period, before the change, is weighed at the price of its date', async () => {
    const billed = await place('Billed once a year');
    await db.query(`select store(null, array[$2::timestamptz], '{1000}', null, null, null,
                      jsonb_build_object('object_kind', 'participant', 'object_id', $1::uuid, 'quantity_code', 'offtake_energy', 'step', '1 hour'))`, [billed, YEAR.from]);
    const m = await measure(db, 'participant', billed, 'offtake_energy_cost', YEAR);
    expect(m.total.value).toBeCloseTo(100, 9);
    expect(partsOf(m)!.map((p) => p.value)).toEqual([100, 0]);
  });

  it('a term no amount carries counts once per bucket, at the values of its start', async () => {
    await db.query(`insert into kpis.indicators (code, name, quantity_code, applies_to, formula, variables, published_by)
                    values ('cost_with_a_subscription', 'Cost and subscription', 'amount', '{participant}', 'offtake * price / 1000 + 60',
                            '{"offtake": {"quantity": "offtake_energy"}, "price": {"parameter": "energy_price_household"}}', 'test')`);
    const m = await measure(db, 'participant', home, 'cost_with_a_subscription', YEAR);
    expect(m.total.value).toBeCloseTo((2 * HOURS * 100) / 1000 + 60, 6);
    expect(partsOf(m)).toBeUndefined();
  });
});
