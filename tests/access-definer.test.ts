// The functions that run with the rights of their owner go past row level
// security: each one checks by itself who calls it. Every one of them a
// signed-in person may call is called here on the objects of an
// organisation, by its owner, then by a person without a right and by the
// owner of another organisation: what the first is answered, the others
// never are. A function added without a call here fails the first test.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { freshDatabase, insert, one, organisation, shippedModules } from './helpers/db.js';

const user = (n: number) => `00000000-0000-4000-8000-0000000003${String(n).padStart(2, '0')}`;
const OWNER = user(1);
const STRANGER = user(2);
const ELSEWHERE = user(3);

const FROM = '2026-06-01T00:00:00Z';
const TO = '2026-06-02T00:00:00Z';
const PERIOD = `'${FROM}', '${TO}'`;

/** The functions that name no object of an organisation, or that say nothing of it, and why. */
const APART: Record<string, string> = {
  'nexgen.accept_invitation': 'opens what the token it is given was sent for (project-sharing.test.ts)',
  'nexgen.accept_invitations': 'opens what was sent to the address of the caller (project-sharing.test.ts)',
  'nexgen.use_api_key': 'opens what the secret it is given opens (api-keys.test.ts)',
  'nexgen.participant_of': 'read by the policies themselves: the id of a participant, nothing of it',
  'nexgen.project_of': 'read by the policies themselves: the id of a project, nothing of it',
};

let db: PGlite;
/** A call of each function, on the objects of the organisation. */
let calls: Record<string, string>;

/** What a call answers a person, in a transaction that is rolled back: its rows, or the name of its refusal. */
async function answer(userId: string, sql: string): Promise<string> {
  await db.exec('begin');
  try {
    await db.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: userId, role: 'authenticated' })]);
    await db.exec('set local role authenticated');
    const values = (await db.query<Record<string, unknown>>(sql)).rows.flatMap((r) => Object.values(r));
    return values.every((v) => v === null || v === false) ? 'nothing' : 'answered';
  } catch (e) {
    return (e as Error).message.split(':')[0];
  } finally {
    await db.exec('rollback');
  }
}

beforeAll(async () => {
  db = await freshDatabase(shippedModules);
  const org = await organisation(db, 'A supplier', OWNER);
  await organisation(db, 'Another supplier', ELSEWHERE);
  await db.query('insert into auth.users (id) values ($1)', [STRANGER]);

  // A country is data: Testland and the product its pack publishes.
  await db.exec(`
    insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing;
    insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
      values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz');
    insert into sources (code, name, license, attribution, redistributable) values ('zz_open', 'Testland register', 'CC-BY-4.0', 'The register', true);
    insert into flexibility.products (code, country, name, source_code, reference, published_by)
      values ('zz_reserve', 'ZZ', 'Reserve', 'zz_open', 'Article 1', 'pack:zz');`);

  const project = await insert(db, 'projects', { organisation_id: org, name: 'Households', country: 'ZZ' });
  const home = (await one<{ id: string }>(db, `select join_project($1, 'Home', '{"country": "ZZ"}') id`, [project])).id;
  const meter = (await one<{ id: string }>(db, `select declare_meter($1, '541448000000000101', 'gs1_gsrn') id`, [home])).id;
  const hours = Array.from({ length: 24 }, (_, i) => new Date(Date.parse(FROM) + i * 3_600_000).toISOString());
  const store = async (series: Record<string, unknown>, issuedAt: string | null = null) =>
    (await one<{ id: string }>(db, `select series_id id from store(null, $1::timestamptz[], $2::float8[], p_issued_at => $3, p_series => $4::jsonb)`,
      [hours, hours.map(() => 1), issuedAt, JSON.stringify({ step: '1 hour', ...series })])).id;
  const series = await store({ object_kind: 'meter', object_id: meter, quantity_code: 'offtake_energy' });
  const forecast = await store({ object_kind: 'meter', object_id: meter, quantity_code: 'offtake_energy', kind: 'forecast' }, '2026-05-31T00:00:00Z');

  const battery = (await one<{ id: string }>(db, `select install_device($1, 'battery', 'Battery', null, 5, '2025-01-01') id`, [home])).id;
  await insert(db, 'flexibility.devices', { id: battery, power_up_kw: 5, power_down_kw: 5 });
  const offer = await insert(db, 'flexibility.offers', {
    participant_id: home, product_code: 'zz_reserve', direction: 'down', window_start: FROM, window_end: TO, volume_kw: 5, status: 'accepted',
  });
  await db.query('insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2)', [offer, battery]);
  const activation = await insert(db, 'flexibility.activations', { device_id: battery, offer_id: offer, direction: 'down', start_at: FROM, end_at: TO, requested_kw: 1 });
  await insert(db, 'flexibility.settlements', {
    activation_id: activation, method: 'meter_before_meter_after', provenance: 'test',
    inputs: '{"step": "1 hour"}', results: JSON.stringify({ intervals: [{ at: FROM, delivered_kw: 1, ramped_kw: 1 }] }),
  });

  const settlement = await insert(db, 'community.settlements', {
    organisation_id: org, project_id: project, provenance: 'test', inputs: '{}', results: JSON.stringify({ participants: [{ id: home, received_kwh: 1 }] }),
  });
  const phase = (await one<{ code: string }>(db, 'select code from actions.phases order by code limit 1')).code;
  const action = await insert(db, 'actions.actions', {
    organisation_id: org, object_kind: 'participant', object_id: home, phase, name: 'A battery', kind: 'recommendation',
    estimate_kind: 'community.settlements', estimate_id: settlement,
  });

  const document = (await one<{ id: string }>(db,
    `select attach_document('organisation', $1, 'Study', 'report', 's3://studies/study.pdf', 'application/pdf', 'zz_open', null, null, 1024, $2) id`,
    [org, `sha256:${'a'.repeat(64)}`])).id;
  const webhook = await insert(db, 'webhooks', { organisation_id: org, url: 'https://integrator.example', events: ['import_job.done'], secret_ref: 'hook', created_by: OWNER });
  // A key and a publication are written by their gestures only, as their owner.
  const signedIn = async (sql: string, params: unknown[]) => {
    await db.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: OWNER, role: 'authenticated' })]);
    const row = await one<{ id: string }>(db, sql, params);
    await db.query(`select set_config('request.jwt.claims', '', false)`);
    return row.id;
  };
  const publication = await signedIn(`select publish($1, 'CC-BY-4.0') id`, [document]);
  await signedIn(`select secret id from create_api_key($1, 'Nightly', '{data.read}')`, [org]);
  const key = (await one<{ id: string }>(db, 'select id from api_keys where organisation_id = $1', [org])).id;

  calls = {
    'actions.decide': `select 'done' from actions.decide('${action}', 'validated')`,
    'community.settlement_share': `select community.settlement_share('${settlement}', '${home}')`,
    'flexibility.activate_offer': `select 'done' from flexibility.activate_offer('${offer}', ${PERIOD}, 1)`,
    'flexibility.offer_capacity': `select * from flexibility.offer_capacity('${offer}')`,
    'flexibility.offer_capacity_by_type': `select * from flexibility.offer_capacity_by_type('${offer}')`,
    'flexibility.offer_cost': `select * from flexibility.offer_cost('${offer}', '1 hour')`,
    'flexibility.offer_delivery': `select * from flexibility.offer_delivery('${offer}', 'meter_before_meter_after')`,
    'flexibility.offer_delivery_intervals': `select * from flexibility.offer_delivery_intervals('${offer}', 'meter_before_meter_after')`,
    'flexibility.offer_forecast': `select * from flexibility.offer_forecast('${offer}', '1 hour')`,
    'flexibility.offer_intervals_by_type': `select * from flexibility.offer_intervals_by_type('${offer}', '1 hour')`,
    'flexibility.offer_orders': `select * from flexibility.offer_orders('${offer}')`,
    'flexibility.offer_read': `select flexibility.offer_read('${offer}')`,
    'flexibility.offers_monthly': `select * from flexibility.offers_monthly('${home}', ${PERIOD}, 'meter_before_meter_after')`,
    'flexibility.offers_monthly_intervals': `select * from flexibility.offers_monthly_intervals('${home}', ${PERIOD}, '1 hour')`,
    'nexgen.aggregate': `select * from aggregate(array['${series}']::uuid[], ${PERIOD}, '1 hour')`,
    'nexgen.coverage': `select * from coverage('${series}', '${FROM}', '2026-06-03T00:00:00Z')`,
    'nexgen.create_api_key': `select * from create_api_key('${org}', 'Another', '{data.read}')`,
    'nexgen.delegate_api_key': `select 'done' from delegate_api_key('${key}', '${home}')`,
    'nexgen.export_rows': `select * from export_rows(array['${series}']::uuid[], ${PERIOD})`,
    'nexgen.fill': `select * from fill('${series}', ${PERIOD}, '1 hour', 'zero')`,
    'nexgen.forecast_at': `select * from forecast_at('${forecast}', ${PERIOD}, '2026-06-01T00:00:00Z')`,
    'nexgen.has_capability': `select has_capability('participant', '${home}', 'data.read')`,
    'nexgen.latest': `select * from latest(array['${series}']::uuid[])`,
    'nexgen.organisation_role': `select organisation_role('${org}')`,
    'nexgen.publish': `select publish('${document}', 'CC-BY-4.0')`,
    'nexgen.record_webhook_attempt': `select * from record_webhook_attempt('${webhook}', 'import_job.done', '${home}', 200)`,
    'nexgen.resample': `select * from resample('${series}', ${PERIOD}, '1 hour')`,
    'nexgen.resample_once': `select * from resample_once(array['${series}']::uuid[], ${PERIOD}, '1 hour')`,
    'nexgen.restrict_api_key': `select 'done' from restrict_api_key('${key}', '{10.0.0.0/8}')`,
    'nexgen.revoke_api_key': `select 'done' from revoke_api_key('${key}')`,
    'nexgen.rotate_api_key': `select * from rotate_api_key('${key}', '1 hour')`,
    'nexgen.row_has_capability': `select row_has_capability('${org}', '${project}', '${home}', 'data.read')`,
    'nexgen.store': `select * from store('${series}', array['${FROM}']::timestamptz[], array[2]::float8[])`,
    'nexgen.window': `select * from "window"('${series}', ${PERIOD})`,
    'nexgen.withdraw': `select 'done' from withdraw('${publication}')`,
  };
});

afterAll(async () => {
  await db.close();
});

describe('a function that runs with the rights of its owner', () => {
  it('is called here, or named with the reason it is not', async () => {
    const callable = await db.query<{ name: string }>(`
      select distinct n.nspname || '.' || p.proname as name
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where p.prosecdef and p.prorettype <> 'trigger'::regtype and n.nspname = any ($1)
         and has_function_privilege('authenticated', p.oid, 'execute')
       order by 1`, [['nexgen', ...shippedModules]]);
    expect(callable.rows.map((r) => r.name).sort()).toEqual([...Object.keys(calls), ...Object.keys(APART)].sort());
  });

  it('answers the owner of the organisation', async () => {
    const refused: Record<string, string> = {};
    for (const [name, sql] of Object.entries(calls)) {
      const said = await answer(OWNER, sql);
      if (said !== 'answered') refused[name] = said;
    }
    expect(refused).toEqual({});
  });

  it('answers nobody without a right on the organisation: it refuses by name, or says nothing', async () => {
    const said: Record<string, string[]> = {};
    for (const [name, sql] of Object.entries(calls)) said[name] = [await answer(STRANGER, sql), await answer(ELSEWHERE, sql)];
    const told = Object.entries(said).filter(([, answers]) => !answers.every((a) => /^(\w+_not_found|\w+_unknown|not_allowed|nothing)$/.test(a)));
    expect(told).toEqual([]);
  });
});
