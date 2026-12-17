// An order on an offer split over the devices asked least so far first. A
// supplier groups three households of Testland, each with a battery of 3 kW;
// two of them were already asked before the offer. Every figure below is
// worked out by hand from the activations of the test.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { USER_A, asUser, freshDatabase, one, organisation } from '../../../tests/helpers/db.js';

const DAY = Date.parse('2026-06-01T00:00:00Z');
const at = (minutes: number) => new Date(DAY + minutes * 60_000).toISOString();

let db: PGlite;
let org: string;
let group: string;
let batteries: string[];
let offer: string;

const refusal = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (e) {
    return (e as Error).message.split(':')[0];
  }
  return 'accepted';
};

/** The shares of an order, as [battery 1, 2 or 3, kW], in the order of the batteries. */
const order = async (from: string, to: string, kw: number, split = 'least_asked') =>
  (await db.query<{ device_id: string; requested_kw: string }>(
    `select device_id, requested_kw from flexibility.activate_offer($1, $2, $3, $4, null, 'balance_responsible', null, 'person', $5)`,
    [offer, from, to, kw, split])).rows
    .map((r) => [batteries.indexOf(r.device_id) + 1, Number(r.requested_kw)])
    .sort((a, b) => a[0]! - b[0]!);

/** The energy already asked of each battery downwards, kWh. */
const asked = async () =>
  Promise.all(batteries.map(async (b) =>
    Number((await one<{ kwh: string }>(db, `select flexibility.device_asked_kwh($1, 'down') kwh`, [b])).kwh)));

beforeAll(async () => {
  db = await freshDatabase(['actions', 'flexibility']);
  org = await organisation(db, 'A supplier');
  // A country is data: Testland, its currency and its time zone, as a pack writes them.
  await db.query(`insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing`);
  await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                  values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz')`);
  await db.query(`insert into sources (code, name) values ('zz_tso', 'The grid operator of Testland') on conflict do nothing`);
  await db.query(`insert into flexibility.products (code, country, name, direction, min_volume_kw, source_code, reference, published_by)
                  values ('zz_reserve', 'ZZ', 'Reserve', null, null, 'zz_tso', 'Rules of the reserve', 'pack:zz')`);
  const project = (await one<{ id: string }>(db,
    `insert into projects (organisation_id, name, country) values ($1, 'Households of a supplier', 'ZZ') returning id`, [org])).id;
  group = (await one<{ id: string }>(db,
    `insert into participants (organisation_id, project_id, name) values ($1, $2, 'Virtual battery') returning id`, [org, project])).id;
  batteries = [];
  for (const name of ['House 1', 'House 2', 'House 3']) {
    const house = (await one<{ id: string }>(db,
      `insert into participants (organisation_id, project_id, parent_id, name, country, time_zone) values ($1, $2, $3, $4, 'ZZ', 'UTC') returning id`,
      [org, project, group, name])).id;
    const battery = (await one<{ id: string }>(db,
      `select install_device($1, 'battery', $2, null, 5, '2025-01-01') id`, [house, `Battery of ${name}`])).id;
    await db.query(`insert into flexibility.devices (id, power_up_kw, power_down_kw) values ($1, 3, 3)`, [battery]);
    batteries.push(battery);
  }
  // Before the offer, outside any offer: battery 1 asked 2.5 kW for an hour,
  // battery 3 1 kW for an hour, battery 2 nothing; and battery 2 asked up,
  // which a split downwards does not count.
  const activate = (device: string, direction: string, from: number, to: number, kw: number) =>
    db.query(`select flexibility.activate($1, $2, $3, $4, $5, null, 'aggregator', 'BEFORE')`, [device, direction, at(from), at(to), kw]);
  await activate(batteries[0]!, 'down', 4 * 60, 5 * 60, 2.5);
  await activate(batteries[2]!, 'down', 4 * 60, 5 * 60, 1);
  await activate(batteries[1]!, 'up', 4 * 60, 5 * 60, 3);
  offer = (await one<{ id: string }>(db,
    `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh)
     values ($1, 'zz_reserve', 'down', $2, $3, 4, 120) returning id`, [group, at(6 * 60), at(9 * 60)])).id;
  await db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2), ($1, $3), ($1, $4)`, [offer, ...batteries]);
  await db.query(`update flexibility.offers set status = 'accepted' where id = $1`, [offer]);
});

afterAll(async () => {
  await db.close();
});

describe('the energy already asked of a device', () => {
  it('is the power of each activation times its length, in one direction', async () => {
    expect(await asked()).toEqual([2.5, 0, 1]);
    expect(Number((await one<{ kwh: string }>(db, `select flexibility.device_asked_kwh($1, 'up') kwh`, [batteries[1]])).kwh)).toBe(3);
  });

  it('refuses by name what is not a flexible device or a direction, never read as nothing asked', async () => {
    expect(await refusal(() => db.query(`select flexibility.device_asked_kwh($1, 'sideways')`, [batteries[0]]))).toBe('direction_invalid');
    expect(await refusal(() => db.query(`select flexibility.device_asked_kwh($1, 'down')`, [group]))).toBe('device_not_flexible');
  });
});

describe('an order split least asked first', () => {
  it('asks first the device asked least so far, as much as it can give, and rotates as they are asked', async () => {
    // 0, 1 and 2.5 kWh asked: battery 2 gives all it can, 3 kW, battery 3 the rest.
    expect(await order(at(6 * 60), at(7 * 60), 4)).toEqual([[2, 3], [3, 1]]);
    expect(await asked()).toEqual([2.5, 3, 2]);
    // Now battery 3 has been asked least, then battery 1: battery 2 rests.
    expect(await order(at(7 * 60), at(7 * 60 + 15), 4)).toEqual([[1, 1], [3, 3]]);
  });

  it('counts no activation whose command was dismissed', async () => {
    // The hour asked of battery 1 before the offer was never carried out: it was asked least.
    await db.query(`update actions.actions set status = 'dismissed'
                     where id = (select command_id from flexibility.activations where device_id = $1 and external_ref = 'BEFORE')`, [batteries[0]]);
    expect(await asked()).toEqual([0.25, 3, 2.75]);
    expect(await order(at(7 * 60 + 30), at(7 * 60 + 45), 4)).toEqual([[1, 3], [3, 1]]);
  });

  it('keeps every limit: what is already asked at once, the volume, a way it does not know', async () => {
    // 07:30 to 07:45 is fully asked: the volume of 4 kW holds least asked too.
    expect(await refusal(() => order(at(7 * 60 + 30), at(7 * 60 + 45), 1))).toBe('offer_volume_exceeded');
    // More than the three can give at once.
    expect(await refusal(() => order(at(8 * 60), at(8 * 60 + 15), 10))).toBe('activation_power_invalid');
    expect(await refusal(() => order(at(8 * 60), at(8 * 60 + 15), 1, 'fewest'))).toBe('split_method_unknown');
  });

  it('is asked by the party the offer is made to, whose key reads no series of a household', async () => {
    const key = await asUser(db, USER_A, async () => {
      const k = await one<{ api_key_id: string; secret: string }>(db,
        `select * from create_api_key($1, 'Balance responsible party', '{flexibility.read,flexibility.order}')`, [org]);
      await db.query('select * from delegate_api_key($1, $2)', [k.api_key_id, group]);
      return k;
    });
    await db.exec('begin');
    try {
      await db.query('select use_api_key($1)', [key.secret]);
      await db.exec('set local role authenticated');
      // Asked so far: 1, 3 and 3 kWh. Battery 1 first, and it can give all of it.
      const shares = await order(at(8 * 60 + 30), at(8 * 60 + 45), 3);
      expect(shares).toEqual([[1, 3]]);
      // Merit order reads the prices of the households: the same key is refused it.
      expect(await refusal(() => order(at(8 * 60 + 45), at(9 * 60), 1, 'merit_order'))).toBe('not_allowed');
    } finally {
      await db.exec('rollback');
    }
  });
});
