// The heat tools through the server, acting as the person: the networks of
// a project read back, the balance of a network computed and read back, the
// seasonal performance of its recovery and the energy reuse factor of the
// data centre read, the heat shared on one settled by the sharing engine
// the person configured (its command in NEXGEN_ENGINE_SHARING_EXAMPLE), and
// the settlement read back. Without Python, the settlement is skipped and
// says so.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { personSession, store } from '@nexgen-os/core';
import { buildServer } from '@nexgen-os/mcp';
import { MODULE_COMPUTATIONS } from '../../modules/computations.js';
import { USER_A, freshDatabase, insert, one, organisation, sqlClient } from '../helpers/db.js';
import { installed as engineInstalled, sharingExample } from '../helpers/engines.js';

let db: PGlite;
let client: Client;
let project: string;
let network: string;
let centre: string;
let school: string;
let recovery: string;

const installed = await engineInstalled(sharingExample);
const skipped = installed ? '' : ' (skipped: python3 is not on the path)';

const call = async (name: string, args: Record<string, unknown>) => {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  expect(r.isError, r.content[0]!.text).toBeFalsy();
  return JSON.parse(r.content[0]!.text);
};

beforeAll(async () => {
  db = await freshDatabase(['heat']);
  const org = await organisation(db, 'A heat cooperative', USER_A);
  await db.query(`insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing`);
  await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                  values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz')`);
  project = await insert(db, 'projects', { organisation_id: org, name: 'District heat', country: 'ZZ' });
  const member = (name: string) => insert(db, 'participants', { organisation_id: org, project_id: project, name, country: 'ZZ', time_zone: 'UTC' });
  centre = await member('Data centre');
  school = await member('School');
  const install = async (participantId: string, type: string, name: string) =>
    (await one<{ id: string }>(db, `select install_device($1, $2, $3, null, null, '2025-01-01') id`, [participantId, type, name])).id;
  recovery = await install(centre, 'waste_heat', 'Heat recovery');
  const plant = await install(school, 'boiler', 'School substation');
  await db.query(`insert into heat.devices (id, role, carrier) values ($1, 'source', 'water'), ($2, 'sink', 'water')`, [recovery, plant]);
  network = await insert(db, 'heat.networks', { organisation_id: org, project_id: project, name: 'Low temperature loop', carrier: 'water' });
  for (const p of [centre, school]) {
    await db.query(`insert into heat.network_participants (network_id, participant_id) values ($1, $2)`, [network, p]);
  }
  const heat = (deviceId: string, days: number[]) =>
    store(db, { object_kind: 'device', object_id: deviceId, quantity_code: 'heat_energy', step: '1 day' },
      days.map((value, i) => ({ at: `2026-01-${12 + i}T00:00:00Z`, value })));
  await heat(recovery, [100, 80]);
  await heat(plant, [60, 90]);
  // What the recovery's heat pump drew, sub-metered, and what the data centre drew through its meter.
  const daily = (kind: 'device' | 'meter', id: string, days: number[]) =>
    store(db, { object_kind: kind, object_id: id, quantity_code: 'consumption_energy', step: '1 day' },
      days.map((value, i) => ({ at: `2026-01-${12 + i}T00:00:00Z`, value })));
  await daily('device', recovery, [40, 40]);
  const meter = (await one<{ id: string }>(db, `select declare_meter($1, '871000000000000001', 'gs1_gsrn', p_valid_from => '2025-01-01') id`, [centre])).id;
  await daily('meter', meter, [900, 900]);
  await db.query(
    `insert into attributes (object_kind, object_id, attribute_type, value, quality)
     values ('project', $1, 'heat_allocation_key', '{"method": "proportional", "parameters": {}}', 'published')`,
    [project],
  );
  process.env.NEXGEN_ENGINE_SHARING_EXAMPLE = JSON.stringify(sharingExample.command);

  const modules = (await db.query<{ code: string }>('select code from modules')).rows.map((m) => m.code);
  const server = buildServer(personSession(sqlClient(db), { kind: 'user', userId: USER_A }, { writable: true }), { modules, computations: MODULE_COMPUTATIONS });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
});

afterAll(async () => {
  delete process.env.NEXGEN_ENGINE_SHARING_EXAMPLE;
  await db.close();
});

describe('the heat tools', () => {
  it('read the networks of a project and the participants each joins', async () => {
    const networks = await call('heat_networks', { project_id: project });
    expect(networks).toMatchObject([{ id: network, name: 'Low temperature loop', carrier: 'water' }]);
    expect([...networks[0].participant_ids].sort()).toEqual([centre, school].sort());
  });

  it('compute the balance of a network, and read it back', async () => {
    const balance = await call('heat_balance', { network_id: network, from: '2026-01-12T00:00:00Z', to: '2026-01-14T00:00:00Z' });
    // Worked by hand: the recovery supplied 100 + 80 = 180 kWh, the school took
    // 60 + 90 = 150, 30 were lost, 30 / 180 = 16.67 % of the supply.
    expect(balance).toMatchObject({ network_id: network, method: 'supply_minus_delivery', provenance: 'heat.balance 0.14.0',
      results: { supplied_kwh: 180, delivered_kwh: 150, stored_kwh: 0, lost_kwh: 30, lost_pct: 16.67, missing: [] } });
    // Computed again, the balance of the same period is replaced, not added.
    const again = await call('heat_balance', { network_id: network, from: '2026-01-12T00:00:00Z', to: '2026-01-14T00:00:00Z' });
    expect(again.id).toBe(balance.id);
    expect(await call('heat_balances', { network_id: network })).toMatchObject([{ id: balance.id, results: { lost_kwh: 30 } }]);
  });

  it('read the seasonal performance of the recovery and the energy reuse factor of the data centre, measured', async () => {
    // Worked by hand: 180 kWh of heat for 40 + 40 = 80 kWh of electricity, 2.25.
    expect(await call('heat_seasonal_performance', { device_id: recovery, from: '2026-01-12T00:00:00Z', to: '2026-01-14T00:00:00Z' }))
      .toMatchObject({ spf: 2.25, heat_kwh: 180, electricity_kwh: 80, missing: [] });
    // Worked by hand: 180 kWh handed over for 900 + 900 = 1 800 kWh drawn through the meter, 0.10;
    // the sub-metered pump is already inside the meter and never counted twice.
    expect(await call('heat_energy_reuse_factor', { participant_id: centre, from: '2026-01-12T00:00:00Z', to: '2026-01-14T00:00:00Z' }))
      .toMatchObject({ erf: 0.1, reused_kwh: 180, consumed_kwh: 1800, missing: [] });
    // A day without a reading leaves the factor unknown and names what it lacks.
    expect(await call('heat_seasonal_performance', { device_id: recovery, from: '2026-01-12T00:00:00Z', to: '2026-01-15T00:00:00Z' }))
      .toMatchObject({ spf: null });
  });

  it('read the heat the data centre recovered against what its recovery could give, measured', async () => {
    // The design thermal power, written once on the device.
    await db.query(`update heat.devices set thermal_power_kw = 10 where id = $1`, [recovery]);
    // Worked by hand: 180 kWh recovered of 10 kW × 48 h = 480, 0.375; 180 / 10 = 18 full load hours.
    expect(await call('heat_recovered_heat', { participant_id: centre, from: '2026-01-12T00:00:00Z', to: '2026-01-14T00:00:00Z' }))
      .toMatchObject({ recovered_kwh: 180, recoverable_kwh: 480, capacity_factor: 0.375, hours: 48,
        devices: [{ device_id: recovery, full_load_hours: 18 }], missing: [] });
  });

  it('read the cost of a MWh of heat delivered from the amounts given', async () => {
    // Worked by hand: 1 000 000 over 25 years at 0 %, 40 000 a year, with 50 000 of upkeep, 90 000 over 1 000 MWh, 90 per MWh.
    expect(await call('heat_levelised_cost', { investment: 1_000_000, fixed_cost: 50_000, energy_cost: 0, delivered_kwh: 1_000_000, discount_rate: 0, lifetime_years: 25 }))
      .toMatchObject({ cost_per_mwh: 90, capital_recovery_factor: 0.04 });
  });

  it.skipIf(!installed)(`settle the heat shared on a network, and read the settlement back${skipped}`, async () => {
    const settled = await call('heat_settle', { networkId: network, from: '2026-01-12T00:00:00Z', to: '2026-01-14T00:00:00Z', step: '1 day', engine: { name: 'sharing_example' } });
    // Worked by hand: 12 January, 100 given, 60 taken, 60 shared; 13 January,
    // 80 given, 90 taken, 80 shared. The school took 150 and 140 of it from the network.
    expect(settled.sharedKwh).toBe(140);
    expect(settled.participants[school]).toEqual({ given_kwh: 0, taken_kwh: 150, shared_given_kwh: 0, shared_taken_kwh: 140 });
    const settlements = await call('heat_settlements', { network_id: network });
    expect(settlements).toMatchObject([{ id: settled.settlementId, network_id: network, provenance: 'sharing_example 0.3.0' }]);
  });
});
