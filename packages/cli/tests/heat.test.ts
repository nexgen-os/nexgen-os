// The heat commands, as the person: the balance of a district loop computed
// and read back, the seasonal performance of its recovery and the energy
// reuse factor of the data centre read — the same gestures the MCP server's
// heat tools call, worked by hand on two winter days.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { store } from '@nexgen-os/core';
import { main } from '../src/index.js';
import { USER_A, USER_B, freshDatabase, insert, one, organisation, sqlClient } from '../../../tests/helpers/db.js';

let db: PGlite;
let network: string;
let centre: string;
let recovery: string;

const FROM = '2026-01-12T00:00:00Z';
const TO = '2026-01-14T00:00:00Z';

async function run(argv: string[], env: Record<string, string> = { NEXGEN_ACT_AS_USER_ID: USER_A }) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    out: (l) => out.push(l), err: (l) => err.push(l),
    env: { NEXGEN_DB_URL: 'pglite://', ...env }, open: async () => sqlClient(db),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const json = async (argv: string[]) => {
  const r = await run([...argv, '--json']);
  expect(r.err).toBe('');
  return JSON.parse(r.out);
};

beforeAll(async () => {
  db = await freshDatabase(['heat']);
  const org = await organisation(db, 'A heat cooperative', USER_A);
  await organisation(db, 'Another company', USER_B);
  await db.query(`insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing`);
  await db.query(`insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
                  values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz')`);
  const project = await insert(db, 'projects', { organisation_id: org, name: 'District heat', country: 'ZZ' });
  const member = (name: string) => insert(db, 'participants', { organisation_id: org, project_id: project, name, country: 'ZZ', time_zone: 'UTC' });
  centre = await member('Data centre');
  const school = await member('School');
  const install = async (participantId: string, type: string, name: string) =>
    (await one<{ id: string }>(db, `select install_device($1, $2, $3, null, null, '2025-01-01') id`, [participantId, type, name])).id;
  recovery = await install(centre, 'waste_heat', 'Heat recovery');
  const plant = await install(school, 'boiler', 'School substation');
  await db.query(`insert into heat.devices (id, role, carrier) values ($1, 'source', 'water'), ($2, 'sink', 'water')`, [recovery, plant]);
  network = await insert(db, 'heat.networks', { organisation_id: org, project_id: project, name: 'Low temperature loop', carrier: 'water' });
  for (const p of [centre, school]) {
    await db.query(`insert into heat.network_participants (network_id, participant_id) values ($1, $2)`, [network, p]);
  }
  const daily = (kind: 'device' | 'meter', id: string, quantity: string, days: number[]) =>
    store(db, { object_kind: kind, object_id: id, quantity_code: quantity, step: '1 day' },
      days.map((value, i) => ({ at: `2026-01-${12 + i}T00:00:00Z`, value })));
  await daily('device', recovery, 'heat_energy', [100, 80]);
  await daily('device', plant, 'heat_energy', [60, 90]);
  // What the recovery's heat pump drew, sub-metered, and what the data centre drew through its meter.
  await daily('device', recovery, 'consumption_energy', [40, 40]);
  const meter = (await one<{ id: string }>(db, `select declare_meter($1, '871000000000000001', 'gs1_gsrn', p_valid_from => '2025-01-01') id`, [centre])).id;
  await daily('meter', meter, 'consumption_energy', [900, 900]);
});

afterAll(async () => {
  await db.close();
});

describe('the heat commands', () => {
  it('compute the balance of a network, and read it back', async () => {
    // Worked by hand: 100 + 80 = 180 kWh supplied, 60 + 90 = 150 delivered, 30 lost, 16.67 % of the supply.
    const balance = await json(['heat', 'balance', '--network', network, '--from', FROM, '--to', TO]);
    expect(balance).toMatchObject({ network_id: network, provenance: 'heat.balance 0.14.0',
      results: { supplied_kwh: 180, delivered_kwh: 150, lost_kwh: 30, lost_pct: 16.67, missing: [] } });
    expect(await json(['heat', 'balances', '--network', network])).toMatchObject([{ id: balance.id }]);
    const human = await run(['heat', 'balances', '--network', network]);
    expect(human.code).toBe(0);
    expect(human.out).toContain('"lost_kwh":30');
  });

  it('read the seasonal performance of the recovery and the energy reuse factor of the data centre', async () => {
    // Worked by hand: 180 kWh of heat for 40 + 40 = 80 kWh of electricity, 2.25;
    // 180 kWh handed over for 900 + 900 = 1 800 kWh drawn through the meter, 0.10,
    // the sub-metered pump never counted twice.
    expect(await json(['heat', 'performance', '--device', recovery, '--from', FROM, '--to', TO]))
      .toMatchObject({ spf: 2.25, heat_kwh: 180, electricity_kwh: 80 });
    expect(await json(['heat', 'reuse', '--participant', centre, '--from', FROM, '--to', TO]))
      .toMatchObject({ erf: 0.1, reused_kwh: 180, consumed_kwh: 1800 });
  });

  it('read the heat the data centre recovered against what its recovery could give', async () => {
    await db.query(`update heat.devices set thermal_power_kw = 10 where id = $1`, [recovery]);
    // Worked by hand: 180 kWh recovered of 10 kW × 48 h = 480, 0.375; 180 / 10 = 18 full load hours.
    expect(await json(['heat', 'recovered', '--participant', centre, '--from', FROM, '--to', TO]))
      .toMatchObject({ recovered_kwh: 180, recoverable_kwh: 480, capacity_factor: 0.375, devices: [{ full_load_hours: 18 }] });
    const other = await run(['heat', 'recovered', '--participant', centre, '--from', FROM, '--to', TO], { NEXGEN_ACT_AS_USER_ID: USER_B });
    expect(other.err).toContain('participant_not_found');
  });

  it('read the cost of a MWh of heat delivered, and name a refusal', async () => {
    // Worked by hand: 30 000 000 over 40 years at 4 % (CRF 0.050523), 300 000 of upkeep, 2 400 000 of heat bought, 60 000 MWh: 70.26 per MWh.
    expect(await json(['heat', 'cost', '--investment', '30000000', '--fixed-cost', '300000', '--energy-cost', '2400000',
      '--delivered-kwh', '60000000', '--discount-rate', '0.04', '--lifetime', '40'])).toMatchObject({ cost_per_mwh: 70.26 });
    const refused = await run(['heat', 'cost', '--investment', '1000', '--fixed-cost', '0', '--energy-cost', '0',
      '--delivered-kwh', '0', '--discount-rate', '0.04', '--lifetime', '20']);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain('delivered_invalid');
  });

  it('act as the person: another company does not see the network', async () => {
    const r = await run(['heat', 'balance', '--network', network, '--from', FROM, '--to', TO], { NEXGEN_ACT_AS_USER_ID: USER_B });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('network_not_found');
  });
});
