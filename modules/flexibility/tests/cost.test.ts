// The cost of flexibility: what a household gives up when its device is
// asked, read at the price the indicators read for it. A supplier groups two
// households of Testland; the first pays a price that changes hour by hour,
// the second the energy price of its segment, the same at every hour. Every
// figure below is worked out by hand from the prices of the day.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { store } from '@nexgen-os/core';
import { USER_A, USER_B, asUser, freshDatabase, one, organisation } from '../../../tests/helpers/db.js';

const DAY = Date.parse('2026-06-01T00:00:00Z');
const hour = (h: number) => new Date(DAY + h * 3_600_000).toISOString();

/**
 * The price of the first household, per MWh, hour by hour over 1 June (UTC):
 * 100 except 180 at 06:00, 30 at 07:00 (the cheapest of the day) and 40 at
 * 03:00 (the cheapest of the others).
 */
const PRICES = Array.from({ length: 24 }, (_, h) => (h === 6 ? 180 : h === 7 ? 30 : h === 3 ? 40 : 100));

let db: PGlite;
let org: string;
let group: string;
let houses: string[];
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

const offerCost = (rows: Record<string, unknown>[]) =>
  rows.map((r) => [(r.bucket as Date).toISOString().slice(11, 16), r.devices, r.min_cost_per_mwh, r.max_cost_per_mwh, r.currency]);

const costOf = async (offerId: string, step = '1 hour') =>
  offerCost((await db.query<Record<string, unknown>>(
    `select bucket, devices, min_cost_per_mwh, max_cost_per_mwh, currency from flexibility.offer_cost($1, $2::interval)`,
    [offerId, step])).rows);

const deviceCost = async (device: string, direction: string, from = hour(6), to = hour(8), step = '1 hour') =>
  (await db.query<{ bucket: Date; cost_per_mwh: number | null }>(
    `select bucket, cost_per_mwh from flexibility.device_cost($1, $2, $3, $4, $5::interval)`,
    [device, direction, from, to, step])).rows.map((r) => [r.bucket.toISOString().slice(11, 16), r.cost_per_mwh]);

beforeAll(async () => {
  db = await freshDatabase(['actions', 'flexibility', 'kpis']);
  org = await organisation(db, 'A supplier');
  await organisation(db, 'Another company', USER_B);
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
  houses = [];
  batteries = [];
  for (const name of ['House 1', 'House 2']) {
    const house = (await one<{ id: string }>(db,
      `insert into participants (organisation_id, project_id, parent_id, name, country, time_zone) values ($1, $2, $3, $4, 'ZZ', 'UTC') returning id`,
      [org, project, group, name])).id;
    const battery = (await one<{ id: string }>(db,
      `select install_device($1, 'battery', $2, null, 5, '2025-01-01') id`, [house, `Battery of ${name}`])).id;
    await db.query(`insert into flexibility.devices (id, power_up_kw, power_down_kw) values ($1, 3, 3)`, [battery]);
    houses.push(house);
    batteries.push(battery);
  }
  // House 1: its price hour by hour, a series of its own.
  await store(db, { object_kind: 'participant', object_id: houses[0], quantity_code: 'energy_price', step: '1 hour' },
    PRICES.map((value, h) => ({ at: hour(h), value })));
  // House 2: the energy price of its segment, the same at every hour.
  await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, valid_from, source)
                  values ('participant', $1, 'energy_price_household', '250', '2026-01-01T00:00:00Z', 'its contract')`, [houses[1]]);
  offer = (await one<{ id: string }>(db,
    `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh)
     values ($1, 'zz_reserve', 'down', $2, $3, 4, 120) returning id`, [group, hour(6), hour(8)])).id;
  await db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2), ($1, $3)`, [offer, ...batteries]);
});

afterAll(async () => {
  await db.close();
});

describe('the cost of flexibility of a device', () => {
  it('is the spread to the cheapest other hour of the day, at the price its household pays hour by hour', async () => {
    // Down, more offtake now: 180 - 30 at 06:00; at 07:00, 30 against 40, nothing lost.
    expect(await deviceCost(batteries[0], 'down')).toEqual([['06:00', 150], ['07:00', 0]]);
    // Up, less offtake now: at 06:00 the energy moves to 07:00, cheaper; at 07:00, the
    // cheapest hour, it moves to 03:00, 40 - 30.
    expect(await deviceCost(batteries[0], 'up')).toEqual([['06:00', 0], ['07:00', 10]]);
  });

  it('holds an hourly price over each quarter hour of the hour', async () => {
    expect(await deviceCost(batteries[0], 'down', hour(6), hour(8), '15 minutes')).toEqual([
      ['06:00', 150], ['06:15', 150], ['06:30', 150], ['06:45', 150],
      ['07:00', 0], ['07:15', 0], ['07:30', 0], ['07:45', 0],
    ]);
    // The grid of the forecast, quarter hour by quarter hour, by default.
    expect((await costOf(offer, '15 minutes')).slice(3, 5)).toEqual([['06:45', 2, 0, 150, 'ZZZ'], ['07:00', 2, 0, 0, 'ZZZ']]);
  });

  it('is zero at a price that does not change in the day, and undecided without a price', async () => {
    expect(await deviceCost(batteries[1], 'down')).toEqual([['06:00', 0], ['07:00', 0]]);
    await db.query(`update attributes set attribute_type = 'electricity_excise' where object_id = $1 and attribute_type = 'energy_price_household'`, [houses[1]]);
    expect(await deviceCost(batteries[1], 'down')).toEqual([['06:00', null], ['07:00', null]]);
    await db.query(`update attributes set attribute_type = 'energy_price_household' where object_id = $1 and attribute_type = 'electricity_excise'`, [houses[1]]);
  });

  it('reads the energy price of the segment when the price series of the household holds nothing that day', async () => {
    const own = await store(db, { object_kind: 'participant', object_id: houses[1], quantity_code: 'energy_price', step: '1 hour' },
      [{ at: hour(-30), value: 90 }, { at: hour(6), value: 0, quality: 3 }]);
    expect(await deviceCost(batteries[1], 'down')).toEqual([['06:00', 0], ['07:00', 0]]);
    await db.query('delete from series where id = $1', [own.seriesId]);
  });

  it('reads one price where the household keeps two, the latest described, never their average', async () => {
    // Described before the price of its day, flat at 400: averaged with it, every spread would be halved.
    const old = await store(db, { object_kind: 'participant', object_id: houses[0], quantity_code: 'energy_price', step: '1 hour', name: 'the old tariff' },
      Array.from({ length: 24 }, (_, i) => ({ at: hour(i), value: 400 })));
    await db.query(`update series set created_at = '2020-01-01' where id = $1`, [old.seriesId]);
    expect(await deviceCost(batteries[0], 'down')).toEqual([['06:00', 150], ['07:00', 0]]);
    await db.query('delete from series where id = $1', [old.seriesId]);
  });

  it('refuses by name what it cannot read', async () => {
    expect(await refusal(() => deviceCost(batteries[0], 'sideways'))).toBe('direction_invalid');
    expect(await refusal(() => deviceCost(batteries[0], 'down', hour(8), hour(6)))).toBe('period_invalid');
    expect(await refusal(() => deviceCost(batteries[0], 'down', hour(6), hour(8), '7 minutes'))).toBe('step_unsupported');
    expect(await refusal(() => deviceCost('00000000-0000-4000-8000-000000000000', 'down'))).toBe('device_not_found');
    await db.query(`update participants set time_zone = null where id = $1`, [houses[0]]);
    expect(await refusal(() => deviceCost(batteries[0], 'down'))).toBe('time_zone_required');
    await db.query(`update participants set time_zone = 'UTC' where id = $1`, [houses[0]]);
    // Another company reads no device of the supplier.
    expect(await refusal(() => asUser(db, USER_B, () => deviceCost(batteries[0], 'down')))).toBe('device_not_found');
  });
});

describe('the cost of flexibility of an offer', () => {
  it('gives, on the grid of the forecast, the lowest and the highest cost of the devices that take part', async () => {
    expect(await costOf(offer)).toEqual([
      ['06:00', 2, 0, 150, 'ZZZ'],
      ['07:00', 2, 0, 0, 'ZZZ'],
    ]);
    // A household that leaves takes no part: House 2 gone, House 1 alone.
    await db.query(`update participants set leave_date = '2026-05-31' where id = $1`, [houses[1]]);
    expect(await costOf(offer)).toEqual([
      ['06:00', 1, 150, 150, 'ZZZ'],
      ['07:00', 1, 0, 0, 'ZZZ'],
    ]);
    await db.query(`update participants set leave_date = null where id = $1`, [houses[1]]);
    // A device whose cost is undecided leaves the bucket undecided.
    await db.query(`update attributes set attribute_type = 'electricity_excise' where object_id = $1 and attribute_type = 'energy_price_household'`, [houses[1]]);
    expect(await costOf(offer)).toEqual([
      ['06:00', 2, null, null, 'ZZZ'],
      ['07:00', 2, null, null, 'ZZZ'],
    ]);
    await db.query(`update attributes set attribute_type = 'energy_price_household' where object_id = $1 and attribute_type = 'electricity_excise'`, [houses[1]]);
  });

  it('is read by whoever reads the offer and the prices of its households, never by another or by a key', async () => {
    const asOwner = await asUser(db, USER_A, () => costOf(offer));
    expect(asOwner).toEqual(await costOf(offer));
    const key = await asUser(db, USER_A, async () => {
      const k = await one<{ api_key_id: string; secret: string }>(db,
        `select * from create_api_key($1, 'Balance responsible party', '{flexibility.read}')`, [org]);
      await db.query('select * from delegate_api_key($1, $2)', [k.api_key_id, group]);
      return k;
    });
    await db.exec('begin');
    try {
      await db.query('select use_api_key($1)', [key.secret]);
      await db.exec('set local role authenticated');
      // A key that holds flexibility.read alone reads no series: not the prices of the households.
      expect(await refusal(() => costOf(offer))).toBe('not_allowed');
      await db.exec('rollback');
      await db.exec('begin');
      await db.query('select use_api_key($1)', [key.secret]);
      await db.exec('set local role authenticated');
      // Nor a device of a household.
      expect(await refusal(() => deviceCost(batteries[0], 'down'))).toBe('device_not_found');
    } finally {
      await db.exec('rollback');
    }
    expect(await refusal(() => asUser(db, USER_B, () => costOf(offer)))).toBe('offer_not_found');
    expect(await refusal(() => costOf(offer, '7 minutes'))).toBe('step_unsupported');
    expect(await refusal(() => costOf('00000000-0000-4000-8000-000000000000'))).toBe('offer_not_found');
  });
});

describe('an order split by merit order', () => {
  const order = async (from: string, to: string, kw: number, split?: string) =>
    (await db.query<{ device_id: string; requested_kw: string }>(
      split === undefined
        ? `select device_id, requested_kw from flexibility.activate_offer($1, $2, $3, $4, null, 'balance_responsible', null)`
        : `select device_id, requested_kw from flexibility.activate_offer($1, $2, $3, $4, null, 'balance_responsible', null, 'person', $5)`,
      split === undefined ? [offer, from, to, kw] : [offer, from, to, kw, split])).rows
      .map((r) => [batteries.indexOf(r.device_id), Number(r.requested_kw)])
      .sort((a, b) => a[0]! - b[0]!);
  const at = (minutes: number) => new Date(DAY + 6 * 3_600_000 + minutes * 60_000).toISOString();

  beforeAll(async () => {
    await db.query(`update flexibility.offers set status = 'accepted' where id = $1`, [offer]);
  });

  it('asks first the device whose household gives up least, as much as it can give', async () => {
    // At 06:00 asking House 1 down costs 150 per MWh, House 2 nothing: House 2
    // gives all it can, 3 kW, House 1 the rest.
    expect(await order(at(0), at(15), 4, 'merit_order')).toEqual([[0, 1], [1, 3]]);
  });

  it('splits pro rata by default, as before', async () => {
    expect(await order(at(60), at(90), 4)).toEqual([[0, 2], [1, 2]]);
    expect(await order(at(90), at(105), 4, 'pro_rata')).toEqual([[0, 2], [1, 2]]);
  });

  it('asks last a device whose cost is undecided', async () => {
    // House 2 without a price: its cost is undecided, House 1 is asked first even at 150.
    await db.query(`update attributes set attribute_type = 'electricity_excise' where object_id = $1 and attribute_type = 'energy_price_household'`, [houses[1]]);
    expect(await order(at(30), at(45), 4, 'merit_order')).toEqual([[0, 3], [1, 1]]);
    await db.query(`update attributes set attribute_type = 'energy_price_household' where object_id = $1 and attribute_type = 'electricity_excise'`, [houses[1]]);
  });

  it('keeps every limit: what is already asked, the volume, a way it does not know', async () => {
    // 06:00 to 06:15 is fully asked: the volume of 4 kW holds by merit order too.
    expect(await refusal(() => order(at(0), at(15), 1, 'merit_order'))).toBe('offer_volume_exceeded');
    expect(await refusal(() => order(at(45), at(60), 1, 'cheapest'))).toBe('split_method_unknown');
    expect(await refusal(() => order(at(45), at(60), 1, null as unknown as string))).toBe('split_method_unknown');
  });

  it('is asked by whoever reads the prices of the households, never by a key that reads none', async () => {
    // The supplier, under row level security: House 2 first, as above.
    const shares = await asUser(db, USER_A, () => order(at(15), at(30), 4, 'merit_order'));
    expect(shares).toEqual([[0, 1], [1, 3]]);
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
      // The party the offer is made to reads no price: merit order is refused, pro rata holds.
      expect(await refusal(() => order(at(45), at(60), 2, 'merit_order'))).toBe('not_allowed');
      await db.exec('rollback');
      await db.exec('begin');
      await db.query('select use_api_key($1)', [key.secret]);
      await db.exec('set local role authenticated');
      expect(await order(at(105), at(120), 2)).toEqual([[0, 1], [1, 1]]);
    } finally {
      await db.exec('rollback');
    }
  });
});
