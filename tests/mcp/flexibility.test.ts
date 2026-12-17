// The flexibility tools through the server, acting as the person: a house
// offers its two batteries downwards, 3 kW and 2 kW; the tools read what the
// offer can give, what it can still give hour by hour, and an order the
// agent asks of the pool, split over the batteries as commands it never
// validates itself; then what the offer delivered and the share of the house.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { personSession, store } from '@nexgen-os/core';
import { buildServer } from '@nexgen-os/mcp';
import { MODULE_COMPUTATIONS } from '../../modules/computations.js';
import { USER_A, asUser, freshDatabase, one, organisation, participant, sqlClient } from '../helpers/db.js';

let db: PGlite;
let client: Client;
let house: string;
let offer: string;
let batteries: string[];
let org: string;

const call = async (name: string, args: Record<string, unknown>) => {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  expect(r.isError, r.content[0]!.text).toBeFalsy();
  return JSON.parse(r.content[0]!.text);
};
const refused = async (name: string, args: Record<string, unknown>) => {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  expect(r.isError).toBe(true);
  return r.content[0]!.text;
};
const numbers = (row: Record<string, unknown>, keys: string[]) =>
  keys.map((k) => (row[k] === null ? null : Number(row[k])));

beforeAll(async () => {
  db = await freshDatabase(['actions', 'flexibility', 'kpis']);
  org = await organisation(db, 'A supplier', USER_A);
  // A country is data: Testland, its currency, its grid operator and a product it buys downwards.
  await db.query(`insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing`);
  await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                  values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz')`);
  await db.query(`insert into sources (code, name) values ('zz_tso', 'The grid operator of Testland') on conflict do nothing`);
  await db.query(`insert into flexibility.products (code, country, name, direction, min_volume_kw, source_code, reference, published_by)
                  values ('zz_reserve_down', 'ZZ', 'Downward reserve', 'down', 2, 'zz_tso', 'Rules of the reserve, article 4', 'pack:zz')`);
  house = await participant(db, { organisation_id: org, name: 'House', country: 'ZZ', time_zone: 'UTC' });
  batteries = [];
  for (const [name, kw] of [['Battery 1', 3], ['Battery 2', 2]] as const) {
    const id = (await one<{ id: string }>(db, `select install_device($1, 'battery', $2, null, 5, '2025-01-01') id`, [house, name])).id;
    await db.query(`insert into flexibility.devices (id, power_down_kw) values ($1, $2)`, [id, kw]);
    batteries.push(id);
  }
  offer = (await one<{ id: string }>(db,
    `insert into flexibility.offers (participant_id, product_code, direction, window_start, window_end, volume_kw, price_per_mwh)
     values ($1, 'zz_reserve_down', 'down', '2026-06-01T06:00:00Z', '2026-06-01T08:00:00Z', 5, 120) returning id`, [house])).id;
  for (const battery of batteries) await db.query(`insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2)`, [offer, battery]);
  await db.query(`update flexibility.offers set status = 'accepted' where id = $1`, [offer]);

  const modules = (await db.query<{ code: string }>('select code from modules')).rows.map((m) => m.code);
  const server = buildServer(personSession(sqlClient(db), { kind: 'user', userId: USER_A }, { writable: true }), { modules, computations: MODULE_COMPUTATIONS });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
});

afterAll(async () => {
  await db.close();
});

describe('the flexibility tools', () => {
  it('are offered when the module is installed', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['flexibility_offer_capacity', 'flexibility_offer_forecast',
      'flexibility_offer_delivery', 'flexibility_offer_shares', 'flexibility_activate_offer', 'flexibility_offers',
      'flexibility_offer_orders', 'flexibility_offer_delivery_intervals', 'flexibility_offers_monthly',
      'flexibility_offers_monthly_shares', 'flexibility_offer_cost', 'flexibility_offer_activations', 'flexibility_settle', 'flexibility_device_cost', 'flexibility_offer_intervals',
      'flexibility_offers_monthly_intervals', 'flexibility_prequalified',
      'flexibility_device_monthly', 'flexibility_power_down_available', 'flexibility_device_asked']));
  });

  it('read the power the offer can give, and what it can still give hour by hour', async () => {
    const capacity = await call('flexibility_offer_capacity', { offer_id: offer });
    expect([capacity.devices, ...numbers(capacity, ['capacity_kw', 'volume_kw'])]).toEqual([2, 5, 5]);
    // The same, device type by device type: two batteries, rows that sum to the pool.
    expect(capacity.by_type.map((t: Record<string, unknown>) => [t.device_type, t.devices, Number(t.capacity_kw)]))
      .toEqual([['battery', 2, 5]]);
    // How long each kind of device was there: two batteries, eight quarter hours each, members and available.
    const intervals = await call('flexibility_offer_intervals', { offer_id: offer });
    expect(intervals.map((t: Record<string, unknown>) => [t.device_type, t.devices, t.intervals, t.member_intervals, t.available_intervals]))
      .toEqual([['battery', 2, 8, 16, 16]]);
    expect(await refused('flexibility_offer_intervals', { offer_id: offer, step: '7 minutes' })).toMatch(/step_unsupported/);
    const forecast = await call('flexibility_offer_forecast', { offer_id: offer, step: '1 hour' });
    expect(forecast.map((r: Record<string, unknown>) => numbers(r, ['capacity_kw', 'asked_kw', 'available_kw', 'cumulative_kwh'])))
      .toEqual([[5, 0, 5, 5], [5, 0, 5, 10]]);
    expect(await refused('flexibility_offer_forecast', { offer_id: offer, step: '7 minutes' })).toMatch(/step_unsupported/);
  });

  it('ask an order of the pool as commands of the agent, left for the person to validate', async () => {
    // 4 kW from 06:00 to 06:30: 4 x 3/5 = 2.4 of the first battery, 1.6 of the second.
    const order = await call('flexibility_activate_offer', {
      offer_id: offer, start_at: '2026-06-01T06:00:00Z', end_at: '2026-06-01T06:30:00Z', requested_kw: 4,
      requested_role: 'balance_responsible', external_ref: 'ORDER-1',
    });
    expect(Object.fromEntries(order.map((r: Record<string, unknown>) => [r.device_id, Number(r.requested_kw)])))
      .toEqual({ [batteries[0]!]: 2.4, [batteries[1]!]: 1.6 });
    const commands = await db.query(`select c.status, c.source from flexibility.activations a join actions.actions c on c.id = a.command_id
                                      where a.external_ref = 'ORDER-1'`);
    expect(commands.rows).toEqual([{ status: 'proposed', source: 'agent' }, { status: 'proposed', source: 'agent' }]);
    // The first hour is asked 4 kW for half of it: 3 - 1.2 + 2 - 0.8 = 3 kW left.
    const forecast = await call('flexibility_offer_forecast', { offer_id: offer, step: '1 hour' });
    expect(numbers(forecast[0], ['asked_kw', 'available_kw'])).toEqual([2, 3]);
    expect(await refused('flexibility_activate_offer', {
      offer_id: offer, start_at: '2026-06-01T06:00:00Z', end_at: '2026-06-01T06:30:00Z', requested_kw: 6,
    })).toMatch(/activation_power_invalid/);
    expect(await refused('flexibility_activate_offer', {
      offer_id: offer, start_at: '2026-06-01T06:30:00Z', end_at: '2026-06-01T07:00:00Z', requested_kw: 1, split: 'cheapest',
    })).toMatch(/merit_order/);
  });

  it('read what the offer delivered, and the share of the house in it', async () => {
    const delivery = await call('flexibility_offer_delivery', { offer_id: offer });
    expect([delivery.activations, delivery.devices, delivery.settled, delivery.currency]).toEqual([2, 2, 0, 'ZZZ']);
    const shares = await call('flexibility_offer_shares', { offer_id: offer });
    expect(shares.map((s: Record<string, unknown>) => [s.participant_id, s.activations])).toEqual([[house, 2]]);
    expect(await refused('flexibility_offer_delivery', { offer_id: offer, method: 'day_matching' })).toMatch(/baseline_method_unknown/);
  });

  it('read what the offer delivered interval by interval, once an activation is settled', async () => {
    expect(await call('flexibility_offer_delivery_intervals', { offer_id: offer })).toEqual([]);
    // What is left to settle: the two activations of ORDER-1, one per battery, none settled.
    const asked = await call('flexibility_offer_activations', { offer_id: offer });
    expect(asked.map((r: Record<string, unknown>) => [r.device_id, r.direction, Number(r.requested_kw), r.external_ref, r.settlement_id]))
      .toEqual([[batteries[0], 'down', 2.4, 'ORDER-1', null], [batteries[1], 'down', 1.6, 'ORDER-1', null]]
        .sort((x, y) => String(x[0]).localeCompare(String(y[0]))));
    // Each battery injected 3 kW, then 1.8 and 2.2 kW while ORDER-1 asked 2.4 and 1.6 kW less from 06:00 to 06:30.
    for (const [battery, during] of [[batteries[0]!, 0.6], [batteries[1]!, 1.4]] as const) {
      const { seriesId } = await store(db, { object_kind: 'device', object_id: battery, quantity_code: 'production_power', step: '15 minutes' },
        [3, during, during, 3].map((value, i) => ({ at: new Date(Date.parse('2026-06-01T05:45:00Z') + i * 900_000).toISOString(), value })));
      const activation = asked.find((r: Record<string, unknown>) => r.device_id === battery);
      if (battery === batteries[1]) {
        // A series without the bucket before the activation has no baseline: refused by name, never filled.
        const { seriesId: late } = await store(db, { object_kind: 'device', object_id: battery, quantity_code: 'production_power', step: '15 minutes', name: 'Late' },
          [during, during].map((value, i) => ({ at: new Date(Date.parse('2026-06-01T06:00:00Z') + i * 900_000).toISOString(), value })));
        expect(await refused('flexibility_settle', { activation_id: activation.activation_id, series_id: late })).toMatch(/baseline_values_required/);
      }
      const settlement = await call('flexibility_settle', { activation_id: activation.activation_id, series_id: seriesId });
      // Computed by the module, kept with its provenance: 3 kW before, the power asked delivered.
      expect([settlement.activation_id, settlement.device_id, settlement.method]).toEqual([activation.activation_id, battery, 'meter_before_meter_after']);
      expect(settlement.provenance).toMatch(/flexibility/);
      expect(Number(settlement.results.adjusted_kwh)).toBeCloseTo(Number(activation.requested_kw) / 2);
    }
    const settled = await call('flexibility_offer_activations', { offer_id: offer });
    expect(settled.every((r: Record<string, unknown>) => typeof r.settlement_id === 'string')).toBe(true);
    expect(await refused('flexibility_settle', { activation_id: asked[0].activation_id, series_id: asked[0].activation_id })).toMatch(/series_not_found/);
    const intervals = await call('flexibility_offer_delivery_intervals', { offer_id: offer });
    expect(intervals.map((r: Record<string, unknown>) => [new Date(r.interval_start as string).toISOString(), r.activations, ...numbers(r, ['requested_kw', 'delivered_kw', 'deviation_kw'])]))
      .toEqual([['2026-06-01T06:00:00.000Z', 2, 4, 4, 0], ['2026-06-01T06:15:00.000Z', 2, 4, 4, 0]]);
    expect(Object.keys(intervals[0])).not.toContain('device_id');
    expect(await refused('flexibility_offer_delivery_intervals', { offer_id: offer, method: 'day_matching' })).toMatch(/baseline_method_unknown/);
  });

  it('read what the offers of the house delivered, month by month, which sums to what its offer delivered', async () => {
    const year = { from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' };
    const months = await call('flexibility_offers_monthly', { participant_id: house, ...year });
    const delivery = await call('flexibility_offer_delivery', { offer_id: offer });
    expect(months.map((r: Record<string, unknown>) => [String(r.month).slice(0, 10), r.direction, r.currency, r.offers, r.activations, r.settled]))
      .toEqual([['2026-06-01', 'down', 'ZZZ', 1, delivery.activations, delivery.settled]]);
    expect(numbers(months[0], ['adjusted_kwh', 'remuneration'])).toEqual(numbers(delivery, ['adjusted_kwh', 'remuneration']));
    expect(Object.keys(months[0])).not.toContain('device_id');
    expect(await refused('flexibility_offers_monthly', { participant_id: house, from: year.to, to: year.from })).toMatch(/period_invalid/);
  });

  it('read the quarter hours each device type was a member and available, month by month, as the offer reads them', async () => {
    const year = { from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' };
    const months = await call('flexibility_offers_monthly_intervals', { participant_id: house, ...year });
    const byOffer = await call('flexibility_offer_intervals', { offer_id: offer });
    // June holds the whole window of the offer: two batteries, eight quarter hours each, the figures the offer reads.
    expect(months.map((r: Record<string, unknown>) => [String(r.month).slice(0, 10), r.device_type, r.offers, r.devices, r.member_intervals, r.available_intervals]))
      .toEqual([['2026-06-01', 'battery', 1, 2, byOffer[0].member_intervals, byOffer[0].available_intervals]]);
    expect(byOffer[0].member_intervals).toBe(16);
    expect(Object.keys(months[0]).sort()).toEqual(['available_intervals', 'device_type', 'devices', 'member_intervals', 'month', 'offers']);
    // An hourly step: two hours of each battery.
    const hourly = await call('flexibility_offers_monthly_intervals', { participant_id: house, ...year, step: '1 hour' });
    expect(hourly.map((r: Record<string, unknown>) => [r.member_intervals, r.available_intervals])).toEqual([[4, 4]]);
    expect(await call('flexibility_offers_monthly_intervals', { participant_id: house, from: '2026-05-01T00:00:00Z', to: '2026-06-01T00:00:00Z' })).toEqual([]);
    expect(await refused('flexibility_offers_monthly_intervals', { participant_id: house, from: year.to, to: year.from })).toMatch(/period_invalid/);
    expect(await refused('flexibility_offers_monthly_intervals', { participant_id: house, ...year, step: '7 minutes' })).toMatch(/step_unsupported/);
  });

  it('read the capacity the house is prequalified for, two prequalifications that follow each other joined', async () => {
    // The operator granted 6 kW, then lowered it to 4 kW at 07:00: the earlier closed, the later open.
    await db.query(`insert into flexibility.prequalifications (participant_id, product_code, direction, capacity_kw, valid_from, valid_to, reference)
                    values ($1, 'zz_reserve_down', 'down', 6, '2026-05-01T00:00:00Z', '2026-06-01T07:00:00Z', 'PQ-1'),
                           ($1, 'zz_reserve_down', 'down', 4, '2026-06-01T07:00:00Z', null, 'PQ-2')`, [house]);
    const window = { participant_id: house, product_code: 'zz_reserve_down', direction: 'down' };
    const before = await call('flexibility_prequalified', { ...window, from: '2026-06-01T06:00:00Z', to: '2026-06-01T07:00:00Z' });
    expect(Number(before.capacity_kw)).toBe(6);
    // Over the window of the offer, the capacity that holds at every instant: the lower of the two.
    const offered = await call('flexibility_prequalified', { ...window, from: '2026-06-01T06:00:00Z', to: '2026-06-01T08:00:00Z' });
    expect(Number(offered.capacity_kw)).toBe(4);
    // An instant without a prequalification: null, never filled.
    expect((await call('flexibility_prequalified', { ...window, from: '2026-04-30T00:00:00Z', to: '2026-05-02T00:00:00Z' })).capacity_kw).toBeNull();
    expect((await call('flexibility_prequalified', { ...window, direction: 'up', from: '2026-06-01T06:00:00Z', to: '2026-06-01T08:00:00Z' })).capacity_kw).toBeNull();
    expect(await refused('flexibility_prequalified', { ...window, direction: 'sideways', from: '2026-06-01T06:00:00Z', to: '2026-06-01T08:00:00Z' })).toMatch(/direction/);
  });

  it('read what each battery gave month by month, the two summing to the month of the offers of the house', async () => {
    const year = { from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' };
    const months = await call('flexibility_offers_monthly', { participant_id: house, ...year });
    const each = await Promise.all(batteries.map((battery) => call('flexibility_device_monthly', { device_id: battery, ...year })));
    // One month, June, downwards, in the currency of the country of the product; each battery settled once.
    for (const rows of each) {
      expect(rows.map((r: Record<string, unknown>) => [String(r.month).slice(0, 10), r.direction, r.currency, r.activations, r.settled]))
        .toEqual([['2026-06-01', 'down', 'ZZZ', 1, 1]]);
    }
    // The power each can be asked: 3 kW and 2 kW, as declared.
    expect(each.map((rows) => Number(rows[0].capacity_kw))).toEqual([3, 2]);
    const sum = (k: string) => each.reduce((t, rows) => t + Number(rows[0][k]), 0);
    expect(sum('adjusted_kwh')).toBeCloseTo(Number(months[0].adjusted_kwh));
    expect(sum('remuneration')).toBeCloseTo(Number(months[0].remuneration));
    expect(await call('flexibility_device_monthly', { device_id: batteries[0], from: '2026-01-01T00:00:00Z', to: '2026-06-01T00:00:00Z' })).toEqual([]);
    expect(await refused('flexibility_device_monthly', { device_id: batteries[0], from: year.to, to: year.from })).toMatch(/period_invalid/);
    expect(await refused('flexibility_device_monthly', { device_id: batteries[0], ...year, method: 'day_matching' })).toMatch(/baseline_method_unknown/);
  });

  it('read the power a device can give up from its production series, capped by what it declares', async () => {
    // Battery 1 declares 3 kW downwards; its production a day of July: 5, 1 and 0 kW, a quarter hour each.
    const { seriesId } = await store(db, { object_kind: 'device', object_id: batteries[0]!, quantity_code: 'production_power', step: '15 minutes', name: 'July' },
      [5, 1, 0].map((value, i) => ({ at: new Date(Date.parse('2026-07-01T10:00:00Z') + i * 900_000).toISOString(), value })));
    const period = { series_id: seriesId, from: '2026-07-01T10:00:00Z', to: '2026-07-01T11:00:00Z' };
    const rows = await call('flexibility_power_down_available', period);
    // The fourth quarter hour has no value: left out, never filled.
    expect(rows.map((r: Record<string, unknown>) => [new Date(r.bucket as string).toISOString(), ...numbers(r, ['operating_kw', 'available_kw'])]))
      .toEqual([['2026-07-01T10:00:00.000Z', 5, 3], ['2026-07-01T10:15:00.000Z', 1, 1], ['2026-07-01T10:30:00.000Z', 0, 0]]);
    // A half hour: the mean of its quarter hours, capped.
    const halves = await call('flexibility_power_down_available', { ...period, step: '30 minutes' });
    expect(halves.map((r: Record<string, unknown>) => numbers(r, ['operating_kw', 'available_kw']))).toEqual([[3, 3], [0, 0]]);
    // A series that is not a production is refused by name.
    const { seriesId: offtake } = await store(db, { object_kind: 'device', object_id: batteries[0]!, quantity_code: 'consumption_power', step: '15 minutes', name: 'Taken' },
      [{ at: '2026-07-01T10:00:00Z', value: 1 }]);
    expect(await refused('flexibility_power_down_available', { ...period, series_id: offtake })).toMatch(/production_series_required/);
  });

  it('read the share of the house in the month, which sums to the month of its offers', async () => {
    const year = { from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' };
    const shares = await call('flexibility_offers_monthly_shares', { participant_id: house, ...year });
    const months = await call('flexibility_offers_monthly', { participant_id: house, ...year });
    expect(shares.map((r: Record<string, unknown>) => [String(r.month).slice(0, 10), r.participant_id, r.direction, r.currency, r.activations, r.settled]))
      .toEqual([['2026-06-01', house, 'down', 'ZZZ', months[0].activations, months[0].settled]]);
    expect(numbers(shares[0], ['adjusted_kwh', 'remuneration'])).toEqual(numbers(months[0], ['adjusted_kwh', 'remuneration']));
    expect(await refused('flexibility_offers_monthly_shares', { participant_id: house, from: year.to, to: year.from })).toMatch(/period_invalid/);
  });
});

describe('the cost of the flexibility of an offer', () => {
  it('reads what giving it costs the house, zero at a price that does not change in the day, undecided without one', async () => {
    // No price: undecided, never filled.
    const none = await call('flexibility_offer_cost', { offer_id: offer, step: '1 hour' });
    expect(none.map((r: Record<string, unknown>) => [r.devices, r.min_cost_per_mwh, r.max_cost_per_mwh, r.currency]))
      .toEqual([[2, null, null, 'ZZZ'], [2, null, null, 'ZZZ']]);
    // The energy price of its segment, the same at every hour: nothing to lose.
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, valid_from, source)
                    values ('participant', $1, 'energy_price_household', '250', '2026-01-01T00:00:00Z', 'its contract')`, [house]);
    const flat = await call('flexibility_offer_cost', { offer_id: offer });
    expect(flat).toHaveLength(8);
    expect(flat.map((r: Record<string, unknown>) => [r.min_cost_per_mwh, r.max_cost_per_mwh])[0]).toEqual([0, 0]);
    expect(await refused('flexibility_offer_cost', { offer_id: offer, step: '7 minutes' })).toMatch(/step_unsupported/);
  });

  it('reads what asking one device costs its household, the figure the cost of the offer bounds', async () => {
    const period = { device_id: batteries[0], direction: 'down', from: '2026-06-01T06:00:00Z', to: '2026-06-01T08:00:00Z', step: '1 hour' };
    expect((await call('flexibility_device_cost', period)).map((r: Record<string, unknown>) => r.cost_per_mwh)).toEqual([0, 0]);
    // A price that changes hour by hour, a series of the house: 180 at 06:00, 30 at 07:00, 100 otherwise.
    await store(db, { object_kind: 'participant', object_id: house, quantity_code: 'energy_price', step: '1 hour' },
      Array.from({ length: 24 }, (_, h) => ({ at: new Date(Date.parse('2026-06-01T00:00:00Z') + h * 3_600_000).toISOString(), value: h === 6 ? 180 : h === 7 ? 30 : 100 })));
    const down = await call('flexibility_device_cost', period);
    expect(down.map((r: Record<string, unknown>) => [new Date(r.bucket as string).toISOString().slice(11, 16), r.cost_per_mwh]))
      .toEqual([['06:00', 150], ['07:00', 0]]);
    const offerCost = await call('flexibility_offer_cost', { offer_id: offer, step: '1 hour' });
    expect(offerCost.map((r: Record<string, unknown>) => r.max_cost_per_mwh)).toEqual(down.map((r: Record<string, unknown>) => r.cost_per_mwh));
    expect(await refused('flexibility_device_cost', { ...period, step: '7 minutes' })).toMatch(/step_unsupported/);
    expect(await refused('flexibility_device_cost', { ...period, from: period.to, to: period.from })).toMatch(/period_invalid/);
  });

  it('reads the energy already asked of a device, which a dismissed command no longer counts', async () => {
    const asked = async (direction = 'down') =>
      Number((await call('flexibility_device_asked', { device_id: batteries[1], direction }))[0].asked_kwh);
    const before = await asked();
    // Battery 2 asked 2 kW downwards for half an hour, outside any offer: 1 kWh more.
    const { id } = await one<{ id: string }>(db,
      `select flexibility.activate($1, 'down', '2027-03-01T10:00:00Z', '2027-03-01T10:30:00Z', 2, null, 'aggregator', 'ASKED') id`, [batteries[1]]);
    expect(await asked()).toBeCloseTo(before + 1, 6);
    expect(await asked('up')).toBe(0);
    // Its command dismissed, the activation was never carried out: it no longer counts.
    await db.query(`update actions.actions set status = 'dismissed'
                     where id = (select command_id from flexibility.activations where id = $1)`, [id]);
    expect(await asked()).toBeCloseTo(before, 6);
    // A participant is not a flexible device: refused by name, never read as nothing asked.
    expect(await refused('flexibility_device_asked', { device_id: house, direction: 'down' })).toMatch(/device_not_flexible/);
  });
});

describe('the party an offer is made to, through the server with its key', () => {
  let brp: Client;

  beforeAll(async () => {
    // The supplier issues the key of its balance responsible party: it reads
    // the offers and orders on them, delegated to the house that offers.
    const key = await asUser(db, USER_A, async () => {
      const k = await one<{ api_key_id: string; secret: string }>(db,
        `select * from create_api_key($1, 'Balance responsible party', '{flexibility.read,flexibility.order}')`, [org]);
      await db.query('select * from delegate_api_key($1, $2)', [k.api_key_id, house]);
      return k;
    });
    const modules = (await db.query<{ code: string }>('select code from modules')).rows.map((m) => m.code);
    const server = buildServer(personSession(sqlClient(db), { kind: 'key', secret: key.secret }, { writable: true }),
      { modules, computations: MODULE_COMPUTATIONS });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    brp = new Client({ name: 'brp', version: '1' });
    await brp.connect(b);
  });

  const as = async (name: string, args: Record<string, unknown> = {}) =>
    (await brp.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };

  it('finds its offers, with the currency of their price', async () => {
    const r = await as('flexibility_offers', { status: 'accepted' });
    expect(r.isError, r.content[0]!.text).toBeFalsy();
    const offers = JSON.parse(r.content[0]!.text) as Record<string, unknown>[];
    expect(offers.map((o) => [o.id, o.product_code, o.country, o.direction, Number(o.volume_kw), Number(o.price_per_mwh), o.currency]))
      .toEqual([[offer, 'zz_reserve_down', 'ZZ', 'down', 5, 120, 'ZZZ']]);
    expect(JSON.parse((await as('flexibility_offers', { status: 'draft' })).content[0]!.text)).toEqual([]);
  });

  it('reads the power of the pool device type by device type, never a device', async () => {
    const r = await as('flexibility_offer_capacity', { offer_id: offer });
    expect(r.isError, r.content[0]!.text).toBeFalsy();
    const capacity = JSON.parse(r.content[0]!.text) as { devices: number; by_type: Record<string, unknown>[] };
    expect(capacity.devices).toBe(2);
    expect(capacity.by_type.map((t) => [t.device_type, t.devices])).toEqual([['battery', 2]]);
    expect(Object.keys(capacity.by_type[0]!).sort()).toEqual(['capacity_kw', 'device_type', 'devices']);
  });

  it('reads the quarter hours each device type was a member and available, never a device', async () => {
    const r = await as('flexibility_offer_intervals', { offer_id: offer, step: '1 hour' });
    expect(r.isError, r.content[0]!.text).toBeFalsy();
    const rows = JSON.parse(r.content[0]!.text) as Record<string, unknown>[];
    expect(rows.map((t) => [t.device_type, t.devices, t.intervals, t.member_intervals, t.available_intervals]))
      .toEqual([['battery', 2, 2, 4, 4]]);
    expect(Object.keys(rows[0]!).sort()).toEqual(['available_intervals', 'device_type', 'devices', 'intervals', 'member_intervals']);
  });

  it('reads the same quarter hours month by month over the offers of the house, never a device', async () => {
    const r = await as('flexibility_offers_monthly_intervals', { participant_id: house, from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z', step: '1 hour' });
    expect(r.isError, r.content[0]!.text).toBeFalsy();
    const rows = JSON.parse(r.content[0]!.text) as Record<string, unknown>[];
    expect(rows.map((t) => [String(t.month).slice(0, 10), t.device_type, t.offers, t.devices, t.member_intervals, t.available_intervals]))
      .toEqual([['2026-06-01', 'battery', 1, 2, 4, 4]]);
    expect(Object.keys(rows[0]!)).not.toContain('device_id');
  });

  it('reads the forecast and orders on it, and reads no household', async () => {
    const forecast = await as('flexibility_offer_forecast', { offer_id: offer, step: '1 hour' });
    expect(forecast.isError, forecast.content[0]!.text).toBeFalsy();
    expect(JSON.parse(forecast.content[0]!.text)).toHaveLength(2);
    const order = await as('flexibility_activate_offer', {
      offer_id: offer, start_at: '2026-06-01T07:00:00Z', end_at: '2026-06-01T07:15:00Z', requested_kw: 1,
      requested_role: 'balance_responsible', external_ref: 'BRP-1',
    });
    expect(order.isError, order.content[0]!.text).toBeFalsy();
    const commands = await db.query<{ status: string }>(`select c.status from flexibility.activations a join actions.actions c on c.id = a.command_id
                                                          where a.external_ref = 'BRP-1'`);
    expect(commands.rows.map((c) => c.status)).toEqual(['proposed', 'proposed']);
    // By merit order the split reads the prices of the households, which the key does not read.
    const merit = await as('flexibility_activate_offer', {
      offer_id: offer, start_at: '2026-06-01T07:15:00Z', end_at: '2026-06-01T07:30:00Z', requested_kw: 1,
      requested_role: 'balance_responsible', external_ref: 'BRP-2', split: 'merit_order',
    });
    expect(merit.isError).toBeTruthy();
    expect(merit.content[0]!.text).toMatch(/not_allowed/);
    // Where its order stands: two commands proposed, no device named.
    const orders = await as('flexibility_offer_orders', { offer_id: offer });
    expect(orders.isError, orders.content[0]!.text).toBeFalsy();
    const standing = (JSON.parse(orders.content[0]!.text) as Record<string, unknown>[]).find((o) => o.external_ref === 'BRP-1');
    expect(standing).toMatchObject({ requested_role: 'balance_responsible', devices: 2, proposed: 2, validated: 0 });
    expect(Number(standing!.requested_kw)).toBe(1);
    expect(Object.keys(standing!)).not.toContain('device_id');
    for (const tool of ['list_participants', 'list_devices']) {
      const r = await as(tool, tool === 'list_devices' ? { participant_id: house } : {});
      expect(r.isError, r.content[0]!.text).toBeFalsy();
      expect(JSON.parse(r.content[0]!.text)).toEqual([]);
    }
    const shares = await as('flexibility_offer_shares', { offer_id: offer });
    expect(JSON.parse(shares.content[0]!.text)).toEqual([]);
    // Nor the activations of the households, one per device.
    const activations = await as('flexibility_offer_activations', { offer_id: offer });
    expect(activations.isError).toBeTruthy();
    expect(activations.content[0]!.text).toMatch(/not_allowed/);
    // Nor what asking a device costs its household.
    const cost = await as('flexibility_device_cost', { device_id: batteries[0], direction: 'down', from: '2026-06-01T06:00:00Z', to: '2026-06-01T08:00:00Z' });
    expect(cost.isError).toBeTruthy();
    expect(cost.content[0]!.text).toMatch(/device_not_found/);
    // Nor what one device gave month by month.
    const device = await as('flexibility_device_monthly', { device_id: batteries[0], from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' });
    expect(device.isError).toBeTruthy();
    expect(device.content[0]!.text).toMatch(/device_not_flexible/);
    // The share of each household in the month it does not read.
    const monthly = await as('flexibility_offers_monthly_shares', { participant_id: house, from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' });
    expect(monthly.isError).toBeTruthy();
    expect(monthly.content[0]!.text).toMatch(/participant_not_found/);
    // What the pool delivered, interval by interval, it reads: a figure of the pool.
    const intervals = await as('flexibility_offer_delivery_intervals', { offer_id: offer });
    expect(intervals.isError, intervals.content[0]!.text).toBeFalsy();
    expect(JSON.parse(intervals.content[0]!.text)).toHaveLength(2);
    // What its offers delivered, month by month, it reads too: a figure of the pool.
    const months = await as('flexibility_offers_monthly', { participant_id: house, from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' });
    expect(months.isError, months.content[0]!.text).toBeFalsy();
    expect(JSON.parse(months.content[0]!.text)).toHaveLength(1);
  });
});
