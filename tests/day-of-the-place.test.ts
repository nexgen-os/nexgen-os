// What a country decides changes at midnight where it applies: a price, a
// tax, a cap or a support contract asked at a moment is the one of the day it
// is there, whatever the time zone of the session, and a day asked is that
// day on both sides of UTC.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { authoriseReading, setDeviceStatus } from '@nexgen-os/core';
import { freshDatabase, insert, one, organisation } from './helpers/db.js';

let db: PGlite;
let org: string;
let project: string;
let home: string;
let island: string;

const SESSIONS = ['UTC', 'Asia/Tokyo', 'America/Los_Angeles'];
/** The same question from sessions of several time zones: one answer. */
const everywhere = async <T>(ask: () => Promise<T>): Promise<T> => {
  const answers: T[] = [];
  try {
    for (const session of SESSIONS) {
      await db.exec(`set time zone '${session}'`);
      answers.push(await ask());
    }
  } finally {
    await db.exec(`set time zone 'UTC'`);
  }
  for (const a of answers) expect(a).toEqual(answers[0]);
  return answers[0]!;
};
const priceAt = (kind: string, id: string, at: string) =>
  everywhere(async () => (await one<{ v: number }>(db, `select (parameter_of($1, $2, 'energy_price_household', $3)->>'value')::float8 v`, [kind, id, at])).v);
const place = (name: string, zone: string | null, fields: Record<string, unknown> = {}) =>
  insert(db, 'participants', { organisation_id: org, project_id: project, name, country: 'ZZ', time_zone: zone, ...fields });

beforeAll(async () => {
  db = await freshDatabase(['billing', 'community', 'energy_contracts', 'grid', 'kpis']);
  org = await organisation(db, 'A cooperative');
  await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                  values ('ZZ', 'Testland', 'EUR', '{Europe/Brussels,America/Guadeloupe}', 'region', '0.1.0', 'pack:zz')`);
  await db.query(`insert into sources (code, name, kind, published_by) values ('zz_law', 'Testland law', 'text', 'pack:zz')`);
  const decide = (type: string, before: string, after: string) =>
    db.query(`insert into defaults (attribute_type, country, value, valid_from, valid_to, source_code, published_by) values
                ($1, 'ZZ', $2, '2024-01-01', '2025-01-01', 'zz_law', 'pack:zz'), ($1, 'ZZ', $3, '2025-01-01', null, 'zz_law', 'pack:zz')`, [type, before, after]);
  await decide('energy_price_household', '150', '200');
  await decide('grid_fees_and_taxes', '50', '100');
  await decide('vat_rate_electricity', '0.21', '0.06');
  await decide('vat_code_electricity', '"ZZ-21"', '"ZZ-06"');
  await decide('sharing_max_power_kw', '500', '1000');
  await decide('sharing_perimeter', '["same_region"]', '["same_municipality"]');
  project = await insert(db, 'projects', { organisation_id: org, name: 'Two shores', country: 'ZZ' });
  home = await place('Home', 'Europe/Brussels', { category: 'prosumer' });
  island = await place('Island', 'America/Guadeloupe');
});

afterAll(async () => {
  await db?.close();
});

describe('a value of a country', () => {
  it('changes at midnight of the place, east and west of UTC', async () => {
    expect(await priceAt('participant', home, '2024-12-31T22:59:59Z')).toBe(150);
    expect(await priceAt('participant', home, '2024-12-31T23:00:00Z')).toBe(200);
    expect(await priceAt('participant', island, '2025-01-01T03:59:59Z')).toBe(150);
    expect(await priceAt('participant', island, '2025-01-01T04:00:00Z')).toBe(200);
  });

  it('is read for a device where its participant is, for a project in the time zone its participants share, in UTC when none is known', async () => {
    const device = await insert(db, 'devices', { organisation_id: org, participant_id: home, name: 'Roof', device_type: 'solar' });
    expect(await priceAt('device', device, '2024-12-31T23:00:00Z')).toBe(200);
    // Two time zones in the project: none is its own.
    expect(await priceAt('project', project, '2024-12-31T23:00:00Z')).toBe(150);
    expect(await priceAt('project', project, '2025-01-01T00:00:00Z')).toBe(200);
    const other = await insert(db, 'projects', { organisation_id: org, name: 'One shore', country: 'ZZ' });
    await insert(db, 'participants', { organisation_id: org, project_id: other, name: 'Next door', country: 'ZZ', time_zone: 'Europe/Brussels' });
    expect(await priceAt('project', other, '2024-12-31T23:00:00Z')).toBe(200);
    const nowhere = await place('No time zone', null);
    expect(await priceAt('participant', nowhere, '2024-12-31T23:00:00Z')).toBe(150);
    await db.query('delete from participants where id = $1', [nowhere]);
  });

  it('names one day for a moment and one moment for a day', async () => {
    const days = await everywhere(() => one(db,
      `select day_at('participant', $1, '2025-03-30T22:30:00Z')::text home, day_at('participant', $2, '2025-03-30T22:30:00Z')::text island,
              day_start('participant', $1, '2025-03-31') = '2025-03-30T22:00:00Z' home_start, day_start('participant', $2, '2025-03-31') = '2025-03-31T04:00:00Z' island_start`,
      [home, island]));
    expect(days).toEqual({ home: '2025-03-31', island: '2025-03-30', home_start: true, island_start: true });
  });
});

describe('the moments a parameter may change', () => {
  it('are the days a country decides and the periods of the attributes, on the object, its parents and its organisation', async () => {
    const changes = (id: string, types: string[], from: string, to: string) => everywhere(async () => (await db.query<{ at: Date }>(
      `select parameter_changes('participant', $1, $2, $3, $4) at`, [id, types, from, to])).rows.map((r) => r.at.toISOString()));
    const prices = ['energy_price_household', 'grid_fees_and_taxes'];
    // Midnight of 1 January where each is, once for two parameters.
    expect(await changes(home, prices, '2024-06-01T00:00Z', '2025-06-01T00:00Z')).toEqual(['2024-12-31T23:00:00.000Z']);
    expect(await changes(island, prices, '2024-06-01T00:00Z', '2025-06-01T00:00Z')).toEqual(['2025-01-01T04:00:00.000Z']);
    // The bounds of the period are not within it.
    expect(await changes(home, prices, '2024-12-31T23:00Z', '2025-06-01T00:00Z')).toEqual([]);
    const own = await place('With a contract', 'Europe/Brussels');
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, valid_from, valid_to, source) values
                      ('participant', $1, 'energy_price_household', '180', '2025-03-10T23:00Z', '2025-04-10T22:00Z', 'its contract'),
                      ('project', $2, 'energy_price_household', '190', '2025-05-01T00:00Z', '2025-05-02T00:00Z', 'the project')`, [own, project]);
    expect(await changes(own, prices, '2025-01-01T00:00Z', '2025-06-01T00:00Z')).toEqual(
      ['2025-03-10T23:00:00.000Z', '2025-04-10T22:00:00.000Z', '2025-05-01T00:00:00.000Z', '2025-05-02T00:00:00.000Z']);
    expect(await changes(own, ['grid_fees_and_taxes'], '2025-01-01T00:00Z', '2025-06-01T00:00Z')).toEqual([]);
    await db.query(`delete from attributes where source = 'the project'`);
  });

  it('are also those of what a condition reads, and the days a device is removed for the installed power', async () => {
    const mill = await place('Mill', 'Europe/Brussels');
    await db.query(`insert into defaults (attribute_type, country, value, condition, source_code, published_by) values
                      ('electricity_excise', 'ZZ', '10', '{}', 'zz_law', 'pack:zz'),
                      ('electricity_excise', 'ZZ', '5', '{"attribute": {"attribute_type": "annual_consumption", "op": ">", "value": 1000}}', 'zz_law', 'pack:zz')`);
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, valid_from, source) values
                      ('participant', $1, 'annual_consumption', '500', '2025-01-01T00:00Z', 'said'),
                      ('project', $2, 'grid_fees_and_taxes', '70', null, 'the project')`, [mill, project]);
    await db.query(`update attributes set valid_to = '2025-05-10T00:00Z' where object_id = $1`, [mill]);
    await db.query(`insert into attributes (object_kind, object_id, attribute_type, value, valid_from, source) values ('participant', $1, 'annual_consumption', '5000', '2025-05-10T00:00Z', 'said')`, [mill]);
    const changes = async (type: string) => (await db.query<{ at: Date }>(`select parameter_changes('participant', $1, array[$2], '2025-02-01T00:00Z', '2025-12-01T00:00Z') at`, [mill, type])).rows.map((r) => r.at.toISOString());
    const excise = async (at: string) => Number((await one<{ v: string }>(db, `select parameter_of('participant', $1, 'electricity_excise', $2)->>'value' v`, [mill, at])).v);
    expect([await excise('2025-05-09T23:59Z'), await excise('2025-05-10T00:00Z')]).toEqual([10, 5]);
    expect(await changes('electricity_excise')).toEqual(['2025-05-10T00:00:00.000Z']);
    for (const removed of ['2025-06-01', null]) {
      await insert(db, 'devices', { organisation_id: org, participant_id: mill, name: `Panels ${removed}`, device_type: 'solar', rated_power_kw: 5, removal_date: removed, status: removed ? 'removed' : 'in_service' });
    }
    expect(await changes('installed_power')).toEqual(['2025-05-31T22:00:00.000Z']);
    // The day one is installed too, not the one a device is planned for.
    for (const [day, status] of [['2025-03-01', 'in_service'], ['2025-04-01', 'planned']]) {
      await insert(db, 'devices', { organisation_id: org, participant_id: mill, name: `Panels of ${day}`, device_type: 'solar', rated_power_kw: 5, installation_date: day, status });
    }
    expect(await changes('installed_power')).toEqual(['2025-02-28T23:00:00.000Z', '2025-05-31T22:00:00.000Z']);
    await db.query(`delete from defaults where attribute_type = 'electricity_excise'`);
    await db.query(`delete from attributes where source = 'the project'`);
  });
});

describe('what is computed with it', () => {
  it('an indicator of a year asked from its first midnight reads the prices of that year', async () => {
    await db.query(`select store(null, array(select generate_series('2024-12-31T23:00Z'::timestamptz, '2025-01-01T22:00Z', '1 hour')), array_fill(1.0::float8, array[24]), null, null, null,
                                 jsonb_build_object('object_kind', 'participant', 'object_id', $1::uuid, 'quantity_code', 'self_consumption_energy', 'step', '1 hour'))`, [home]);
    const day = await everywhere(async () => (await one<{ m: { total: { value: number } } }>(db,
      `select kpis.measure('participant', $1, 'self_consumption_savings', '2025-01-01T00:00:00+01:00', '2025-01-02T00:00:00+01:00') m`, [home])).m.total.value);
    // 24 kWh at 200 + 100 per MWh; at the prices of the year before, 4.8.
    expect(day).toBeCloseTo(7.2, 9);
  });

  it('the tax of a day is the one of that day, on both sides of UTC', async () => {
    for (const participant of [home, island]) {
      const tax = (on: string) => everywhere(() => one(db, `select tax_code, rate::float8 rate from billing.tax_of($1, $2)`, [participant, on]));
      expect(await tax('2024-12-31')).toEqual({ tax_code: 'ZZ-21', rate: 0.21 });
      expect(await tax('2025-01-01')).toEqual({ tax_code: 'ZZ-06', rate: 0.06 });
    }
  });

  it('the cap and the perimeter of an operation are the ones of the day asked', async () => {
    for (const zone of ['Europe/Brussels', 'America/Guadeloupe']) {
      const p = await insert(db, 'projects', { organisation_id: org, name: `An operation, ${zone}`, country: 'ZZ' });
      await insert(db, 'participants', { organisation_id: org, project_id: p, name: 'Plant', country: 'ZZ', category: 'producer', time_zone: zone });
      const rules = (on: string) => everywhere(() => one(db,
        `select (community.check_power($1, $2)->>'max_kw')::float8 cap, (select rule->'criteria' from community.check_perimeter($1, $2)) criteria`, [p, on]));
      expect(await rules('2024-12-31'), zone).toEqual({ cap: 500, criteria: ['same_region'] });
      expect(await rules('2025-01-01'), zone).toEqual({ cap: 1000, criteria: ['same_municipality'] });
    }
  });

  it('a device removed on a day counts until that day starts where it is', async () => {
    const old = await place('Old roof', 'Europe/Brussels');
    await insert(db, 'devices', { organisation_id: org, participant_id: old, name: 'Old PV', device_type: 'solar', rated_power_kw: 5, removal_date: '2025-06-01', status: 'removed' });
    const power = (at: string) => everywhere(async () => (await one<{ p: string | null }>(db, 'select installed_power($1, $2) p', [old, at])).p);
    expect(Number(await power('2025-05-31T21:59:59Z'))).toBe(5);
    expect(await power('2025-05-31T22:00:00Z')).toBeNull();
    // Its successor counts from that same moment.
    await insert(db, 'devices', { organisation_id: org, participant_id: old, name: 'New PV', device_type: 'solar', rated_power_kw: 8, installation_date: '2025-06-01', status: 'in_service' });
    expect(Number(await power('2025-05-31T21:59:59Z'))).toBe(5);
    expect(Number(await power('2025-05-31T22:00:00Z'))).toBe(8);
  });

  it('the injection of a period is paid by the contract in force on its first day', async () => {
    await db.query(`insert into grid.support_schemes (code, country, name, kind, device_types, duration_years, source_code, reference, published_by)
                    values ('zz_tariff', 'ZZ', 'Testland feed-in tariff', 'feed_in_tariff', '{solar}', 20, 'zz_law', 'Article 1', 'pack:zz')`);
    const pv = await insert(db, 'devices', { organisation_id: org, participant_id: home, name: 'Field', device_type: 'solar', rated_power_kw: 10 });
    await insert(db, 'grid.support_contracts', { device_id: pv, scheme: 'zz_tariff', valid_from: '2025-01-01', valid_to: '2025-07-01', tariff: 100 });
    await insert(db, 'grid.support_contracts', { device_id: pv, scheme: 'zz_tariff', valid_from: '2025-07-01', tariff: 80 });
    const injection = (await one<{ id: string }>(db, `select series_id id from store(null, '{2025-06-30T22:00Z}', '{1000}', null, null, null,
      jsonb_build_object('object_kind', 'device', 'object_id', $1::uuid, 'quantity_code', 'injection_energy', 'step', '1 hour'))`, [pv])).id;
    const paid = (from: string, to: string) => everywhere(async () => (await one<{ r: Record<string, unknown> }>(db,
      `select grid.injection_revenue($1, $2, $3, $4) r`, [pv, injection, from, to])).r);
    expect(await paid('2025-07-01T00:00:00+02:00', '2025-08-01T00:00:00+02:00')).toMatchObject({ tariff: 80, injected_kwh: 1000, revenue: 80 });
    expect(await paid('2025-01-01T00:00:00+01:00', '2025-07-01T00:00:00+02:00')).toMatchObject({ tariff: 100, injected_kwh: 0 });
    await expect(paid('2024-12-31T23:00:00+01:00', '2025-01-02T00:00:00+01:00')).rejects.toThrow(/^support_not_found: .* on 2024-12-31$/);
    // One contract gives way to another on 1 July: the year is not paid at the first one's tariff, nor what follows the last.
    await expect(paid('2025-01-01T00:00:00+01:00', '2026-01-01T00:00:00+01:00')).rejects.toThrow(/^support_changes_in_period: .* on 2025-01-01 and on 2025-12-31; price each period apart$/);
    await expect(paid('2025-07-01T00:00:00+02:00', '2046-01-01T00:00:00+01:00')).rejects.toThrow(/^support_changes_in_period/);
  });
});

// At any moment one of these two islands is on another day than UTC: the
// first from 10:00 UTC on, the second until 11:00 UTC.
describe.each(['Pacific/Kiritimati', 'Pacific/Pago_Pago'])('no day given is today where the object is, in %s', (zone) => {
  let there: string;
  /** A day there, counted from today. */
  const day = async (offset = 0) => (await one<{ d: string }>(db, `select ((now() at time zone $1)::date + $2::int)::text d`, [zone, offset])).d;
  const device = async (name: string, on: string | null = null) =>
    (await one<{ id: string }>(db, `select install_device($1, 'solar', $2, null, 5, $3::date) id`, [there, name, on])).id;
  const deviceOf = (id: string) => one<{ status: string; installed: string | null; removed: string | null }>(db,
    'select status, installation_date::text installed, removal_date::text removed from devices where id = $1', [id]);
  let serial = 0;
  const meterThere = async () =>
    (await one<{ id: string }>(db, `select declare_meter($1, $2, 'gs1_gsrn') id`, [there, `54${zone.length}${++serial}`.padEnd(18, '0')])).id;

  beforeAll(async () => {
    there = await place(`Atoll, ${zone}`, zone);
  });

  it('a device is retired, replaced and moved today, and never on a day that has not started there', async () => {
    const today = await day();
    const retired = await device('Retired');
    await db.query('select retire_device($1)', [retired]);
    expect(await deviceOf(retired)).toMatchObject({ status: 'removed', removed: today });

    const old = await device('Replaced');
    const next = (await one<{ id: string }>(db, 'select replace_device($1) id', [old])).id;
    expect(await deviceOf(old)).toMatchObject({ status: 'removed', removed: today });
    expect(await deviceOf(next)).toMatchObject({ status: 'in_service', installed: today });

    const moved = await device('Moved');
    await expect(setDeviceStatus(db, { device_id: moved, status: 'installed', on: await day(1) })).rejects.toThrow(/^device_day_invalid/);
    expect(await setDeviceStatus(db, { device_id: moved, status: 'installed' })).toMatchObject({ status: 'installed', installation_date: today });
    expect(await setDeviceStatus(db, { device_id: await device('Moved today'), status: 'installed', on: today })).toMatchObject({ installation_date: today });
    expect((await deviceOf(await device('Installed today', today))).status).toBe('in_service');
    expect((await deviceOf(await device('Installed tomorrow', await day(1)))).status).toBe('planned');
  });

  it('a device is replaced by a product that exists, or refused by name', async () => {
    const kept = await device('Kept');
    await expect(db.query('select replace_device($1, p_product_id => gen_random_uuid())', [kept])).rejects.toThrow(/^product_not_found/);
    await expect(db.query(`select install_device($1, 'solar', 'Unknown', gen_random_uuid())`, [there])).rejects.toThrow(/^product_not_found/);
    expect(await deviceOf(kept)).toMatchObject({ status: 'planned', removed: null });
  });

  it('a participant leaves and a meter closes today', async () => {
    const leaver = await place(`Leaver, ${zone}`, zone);
    await db.query('select leave_project($1)', [leaver]);
    expect(await one(db, 'select leave_date::text d from participants where id = $1', [leaver])).toEqual({ d: await day() });
    const meter = await meterThere();
    await db.query('select close_meter($1)', [meter]);
    expect(await one(db, 'select valid_to::text d from meters where id = $1', [meter])).toEqual({ d: await day() });
  });

  it('a mandate allows a reading from the day it starts to the day it ends where the meter is', async () => {
    await db.query(`insert into sources (code, name, kind, auth, published_by) values ('zz_hub', 'Testland hub', 'api', 'mandate', 'pack:zz') on conflict do nothing`);
    const connector = await insert(db, 'connectors', { organisation_id: org, source_code: 'zz_hub', name: `Hub, ${zone}` });
    const reading = async (from: number, to: number) => {
      const meter = await meterThere();
      const mandate = await insert(db, 'grid.mandates', {
        organisation_id: org, meter_id: meter, operator: 'zz_operator', scope: ['load_curve'], granularity: 'PT15M', purpose: 'study',
        status: 'approved', valid_from: await day(from), valid_to: await day(to), decided_at: new Date().toISOString(),
      });
      return { mandate, ask: () => authoriseReading(db, { connectorId: connector, meterId: meter, from: '2025-01-01', to: '2025-02-01' }) };
    };
    await db.query(`insert into grid.operators (code, country, name, kind, published_by) values ('zz_operator', 'ZZ', 'Testland grid', 'dso', 'pack:zz') on conflict do nothing`);
    const ended = await reading(-10, 0);
    await expect(ended.ask()).rejects.toThrow(/^mandate_expired/);
    const toCome = await reading(1, 10);
    await expect(toCome.ask()).rejects.toThrow(/^mandate_missing/);
    const lastDay = await reading(0, 1);
    expect(await lastDay.ask()).toMatchObject({ id: lastDay.mandate });
  });

  it('the contracts and the support in force are the ones of today', async () => {
    const contract = (from: string, to: string | null, name: string) => insert(db, 'energy_contracts.contracts', {
      participant_id: there, kind: 'supply', flow: 'offtake', valid_from: from, valid_to: to, reference: name,
    });
    await contract(await day(-10), await day(), 'until today');
    await contract(await day(), await day(1), 'today');
    await contract(await day(1), null, 'from tomorrow');
    expect((await db.query(`select reference from energy_contracts.in_force($1, 'offtake')`, [there])).rows).toEqual([{ reference: 'today' }]);

    const pv = await device('Supported');
    await db.query(`insert into grid.support_schemes (code, country, name, kind, device_types, duration_years, source_code, reference, published_by)
                    values ('zz_today', 'ZZ', 'Testland tariff', 'feed_in_tariff', '{solar}', 20, 'zz_law', 'Article 2', 'pack:zz') on conflict do nothing`);
    await insert(db, 'grid.support_contracts', { device_id: pv, scheme: 'zz_today', valid_from: await day(-10), valid_to: await day(), tariff: 100 });
    await insert(db, 'grid.support_contracts', { device_id: pv, scheme: 'zz_today', valid_from: await day(), valid_to: await day(1), tariff: 80 });
    await insert(db, 'grid.support_contracts', { device_id: pv, scheme: 'zz_today', valid_from: await day(1), tariff: 60 });
    expect((await one<{ s: { tariff: number } }>(db, 'select grid.support_of($1) s', [pv])).s.tariff).toBe(80);
  });
});
