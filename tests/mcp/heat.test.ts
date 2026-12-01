// The heat tools through the server, acting as the person: the networks of
// a project read back, the heat shared on one settled by the sharing engine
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
  const recovery = await install(centre, 'waste_heat', 'Heat recovery');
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
