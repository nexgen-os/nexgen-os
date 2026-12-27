// The rights of the modules, table by table: one row in every table a module
// keeps for an organisation, written for a household, its neighbour and a
// site of another organisation, then what each person reads and writes of
// them. A table a module adds without a row here fails the first test, so
// that no table of a module goes without its rights being read.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { freshDatabase, insert, one, organisation, shippedModules } from './helpers/db.js';

const user = (n: number) => `00000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`;
const OWNER = user(1);
const EDITOR = user(2);
const VIEWER = user(3);
const SHARED_VIEWER = user(4);
const SHARED_EDITOR = user(5);
const HOUSEHOLD = user(6);
const STRANGER = user(7);
const ELSEWHERE = user(8);

const FROM = '2026-06-01T00:00:00Z';
const TO = '2026-06-02T00:00:00Z';
const FIGURE = { provenance: 'test', inputs: '{}', results: '{}' };

let db: PGlite;
/** The tables of the modules whose rows belong to an organisation, with the columns of their key. */
let tables: { name: string; key: string }[];
/** Whose row it is, by table and key. */
const owners = new Map<string, string>();

const keys = async (table: { name: string; key: string }) =>
  (await db.query<{ k: string }>(`select ${table.key} k from ${table.name}`)).rows.map((r) => `${table.name} ${r.k}`);

/** One row of every table of the modules about one participant, and what it hangs on. */
async function fill(org: string, project: string, participant: string, owner: string, n: number) {
  const device = async (type: string) =>
    (await one<{ id: string }>(db, `select install_device($1, $2, $3, null, 10, '2025-01-01') id`, [participant, type, `${type} of ${owner}`])).id;
  const meter = (await one<{ id: string }>(db, `select declare_meter($1, $2, 'gs1_gsrn') id`, [participant, `54144800000000010${n}`])).id;
  const series = async (id: string, kind: string, quantity: string) =>
    (await one<{ id: string }>(db, `select (store(null, array[$1]::timestamptz[], array[1]::float8[], p_series => $2::jsonb)).series_id id`,
      [FROM, JSON.stringify({ object_kind: kind, object_id: id, quantity_code: quantity, step: '1 hour' })])).id;
  const pv = await device('solar');
  const battery = await device('battery');
  const charger = await device('charger');
  const heatPump = await device('heat_pump');
  const contact = await insert(db, 'contacts', { organisation_id: org, name: `Contact of ${owner}` });
  const product = (type: string) => insert(db, 'products', { organisation_id: org, device_type: type, manufacturer: 'Test', model: `${type} of ${owner}` });
  const offtake = await series(meter, 'meter', 'offtake_energy');
  await insert(db, 'documents', { organisation_id: org, object_kind: 'participant', object_id: participant, name: 'Signed text', uri: 'files/signed.pdf' });
  await db.query(`insert into connectors (organisation_id, source_code, name) select $1, min(code), 'Reader' from sources`, [org]);

  const action = await insert(db, 'actions.actions', { organisation_id: org, object_kind: 'participant', object_id: participant, phase, name: 'Visit' });

  await insert(db, 'battery.devices', { id: battery });
  await insert(db, 'battery.estimates', { participant_id: participant, ...FIGURE });
  await insert(db, 'battery.products', { id: await product('battery'), organisation_id: org });

  await insert(db, 'billing.contacts', { id: contact });
  await db.query(`insert into billing.invoices (id, participant_id, kind, period_from, period_to) values (gen_random_uuid(), $1, 'sale', '2026-06-01', '2026-06-30')`, [participant]);

  const site = await insert(db, 'building.sites', { organisation_id: org, participant_id: participant, name: 'Site' });
  const building = await insert(db, 'building.buildings', { organisation_id: org, participant_id: participant, site_id: site, name: 'House' });
  await db.query(`insert into building.models (organisation_id, building_id, name, format, uri, origin) values ($1, $2, 'Model', 'ifc', 'models/house.ifc', 'SRID=4326;POINT Z (4 50 0)')`, [org, building]);
  await insert(db, 'building.spaces', { organisation_id: org, building_id: building, kind: 'room', name: 'Kitchen' });
  await insert(db, 'building.surfaces', { organisation_id: org, building_id: building, kind: 'roof', name: 'South' });

  await insert(db, 'charging.devices', { id: charger });
  await insert(db, 'charging.connectors', { device_id: charger, evse_id: 1, standard: 'iec_62196_type_2', current_type: 'ac', phases: 3 });
  await insert(db, 'charging.estimates', { participant_id: participant, criterion, ...FIGURE });
  await insert(db, 'charging.profiles', {
    device_id: charger, purpose: 'station_max', rate_unit: 'A', starts_at: FROM, periods: '[{"start_s": 0, "limit": 16}]',
    series_id: await series(charger, 'device', 'power'), action_id: action,
  });
  await insert(db, 'charging.sessions', { device_id: charger, transaction_id: `t${n}`, started_at: FROM });

  await insert(db, 'community.consents', { participant_id: participant, purpose: 'sharing', valid_from: FROM });
  await insert(db, 'community.settlements', { organisation_id: org, project_id: project, ...FIGURE });

  await insert(db, 'consumption.activity_hours', { object_kind: 'participant', object_id: participant, weekday: 1, opens: '08:00', closes: '18:00' });
  await insert(db, 'consumption.estimates', { organisation_id: org, participant_id: participant, ...FIGURE });

  const contract = await insert(db, 'energy_contracts.contracts', { participant_id: participant, kind: 'supply', flow: 'offtake', valid_from: '2026-01-01' });
  await insert(db, 'energy_contracts.price_signals', { contract_id: contract, component: price, form: 'fixed', value: 0.1, valid_from: FROM });

  await insert(db, 'flexibility.devices', { id: battery, power_up_kw: 5, power_down_kw: 5 });
  const offer = await insert(db, 'flexibility.offers', {
    participant_id: participant, product_code: 'zz_reserve', direction: 'down', window_start: FROM, window_end: TO, volume_kw: 5,
  });
  await db.query('insert into flexibility.offer_devices (offer_id, device_id) values ($1, $2)', [offer, battery]);
  await insert(db, 'flexibility.prequalifications', {
    participant_id: participant, product_code: 'zz_reserve', direction: 'down', capacity_kw: 5, valid_from: FROM, reference: 'Letter 1',
  });
  const activation = await insert(db, 'flexibility.activations', { device_id: battery, direction: 'down', start_at: FROM, end_at: TO, requested_kw: 1 });
  await insert(db, 'flexibility.settlements', { activation_id: activation, method: 'meter_before_meter_after', ...FIGURE });

  await insert(db, 'forecast.forecasts', { series_id: offtake, method: 'naive', horizon: '1 day' });

  await insert(db, 'grid.meters', { id: meter });
  await insert(db, 'grid.mandates', {
    meter_id: meter, operator: 'zz_grid', granularity: 'PT15M', valid_from: '2026-01-01', scope: '{load_curve}', purpose: 'study',
  });
  await insert(db, 'grid.market_parties', { organisation_id: org, contact_id: contact, role: 'supplier' });
  await insert(db, 'grid.support_contracts', { device_id: pv, scheme: 'zz_tariff', valid_from: '2026-01-01' });

  const network = await insert(db, 'heat.networks', { organisation_id: org, project_id: project, name: `Network of ${owner}` });
  await insert(db, 'heat.balances', { network_id: network, period_from: FROM, period_to: TO, method: 'supply_minus_delivery', ...FIGURE });
  await insert(db, 'heat.settlements', { network_id: network, period_from: FROM, period_to: TO, ...FIGURE });
  await insert(db, 'heat.devices', { id: heatPump, role: 'source' });
  await db.query('insert into heat.network_participants (network_id, participant_id) values ($1, $2)', [network, participant]);

  const about = { object_kind: 'participant', object_id: participant, indicator_code: 'self_consumption_rate' };
  await insert(db, 'kpis.figures', { ...about, period_from: FROM, period_to: TO, ...FIGURE });
  await insert(db, 'kpis.targets', { ...about, value: 0.5 });

  await insert(db, 'solar.devices', { id: pv });
  await insert(db, 'solar.pv_arrays', { organisation_id: org, device_id: pv, name: 'South' });
  const estimate = await insert(db, 'solar.estimates', { device_id: pv, kind: 'yield', ...FIGURE });
  await db.query('insert into solar.estimate_levels (estimate_id, probability, energy_kwh) values ($1, 90, 1000)', [estimate]);
  await db.query(`insert into solar.estimate_losses (estimate_id, position, code, quality) values ($1, 1, 'soiling', 'assumed')`, [estimate]);
  await insert(db, 'solar.horizons', { object_kind: 'participant', object_id: participant, profile: '[[0, 5], [180, 5]]' });
  await insert(db, 'solar.inverter_products', { id: await product('inverter'), model: 'pvwatts', parameters: '{"pdc0": 1, "eta_inv_nom": 0.96}' });
  await insert(db, 'solar.module_products', { id: await product('solar'), model: 'pvwatts', parameters: '{"pdc0": 1, "gamma_pdc": -0.003}' });
  await insert(db, 'solar.variants', { organisation_id: org, participant_id: participant, name: 'As built' });

  const point = (await one<{ id: string }>(db, `insert into weather.points (organisation_id, name, source_code, geometry)
    values ($1, 'Point', 'pvgis', $2) returning id`, [org, `SRID=4326;POINT Z (${n} 50 0)`])).id;
  await db.query('insert into weather.participants (participant_id, point_id, organisation_id) values ($1, $2, $3)', [participant, point, org]);

  for (const t of tables) for (const k of await keys(t)) if (!owners.has(k)) owners.set(k, owner);
}

let org: string;
let other: string;
let phase: string;
let criterion: string;
let price: string;

/** Every label the fixture wrote. */
let present: Set<string>;

/** The secrets of three keys of the owner: reading, writing, and writing for the household alone. */
let readKey: string;
let writeKey: string;
let homeKey: string;

/** Runs `run` as a person, or as a key, in a transaction that is rolled back: what it shows, nothing it leaves. */
async function as(who: string | { key: string }, run: () => Promise<string[]>): Promise<string[]> {
  await db.exec('begin');
  try {
    if (typeof who !== 'string') await db.query('select use_api_key($1)', [who.key]);
    else await db.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: who, role: 'authenticated' })]);
    await db.exec('set local role authenticated');
    return await run();
  } finally {
    await db.exec('rollback');
  }
}

const label = (key: string) => `${key.split(' ')[0]} of ${owners.get(key) ?? '?'}`;

/** The rows of every table of the modules a person reads. */
const reads = (who: string | { key: string }) => as(who, async () => {
  const seen: string[] = [];
  for (const t of tables) seen.push(...(await keys(t)).map(label));
  return seen.sort();
});

/** The rows of every table of the modules a person may delete, under the write rules alone. */
const writes = (who: string | { key: string }) => as(who, async () => {
  const seen: string[] = [];
  for (const t of tables) {
    // Each table apart: a row deleted takes with it the rows that hang on it.
    await db.exec('savepoint before');
    seen.push(...(await db.query<{ k: string }>(`delete from ${t.name} returning ${t.key} k`)).rows.map((r) => label(`${t.name} ${r.k}`)));
    await db.exec('rollback to savepoint before');
  }
  return seen.sort();
});

/** Every row of the modules written for these owners. */
const every = (...owner: string[]) => tables.flatMap((t) => owner.map((o) => `${t.name} of ${o}`)).filter((l) => present.has(l)).sort();

beforeAll(async () => {
  db = await freshDatabase(shippedModules);
  tables = (await db.query<{ name: string; key: string }>(`
    select n.nspname || '.' || c.relname as name,
           (select string_agg(a.attname || '::text', $$ || '/' || $$ order by a.attnum)
              from pg_attribute a where a.attrelid = c.oid and a.attnum = any (k.conkey)) as key
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join pg_constraint k on k.conrelid = c.oid and k.contype = 'p'
     where c.relkind = 'r' and n.nspname = any ($1)
       and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'organisation_id' and not a.attisdropped)
     order by 1`, [shippedModules])).rows;

  // A country is data: Testland and what its pack publishes.
  await db.exec(`
    insert into currencies (code, name) values ('ZZZ', 'Testland currency') on conflict do nothing;
    insert into countries (code, name, currency, time_zones, region_level, pack_version, published_by)
      values ('ZZ', 'Testland', 'ZZZ', '{UTC}', 'region', '0.1.0', 'pack:zz');
    insert into grid.operators (code, name, kind, country, published_by) values ('zz_grid', 'Grid', 'dso', 'ZZ', 'pack:zz');`);
  const source = (await one<{ code: string }>(db, 'select code from sources order by code limit 1')).code;
  await db.query(`insert into grid.support_schemes (code, country, name, kind, source_code, reference, published_by)
                  values ('zz_tariff', 'ZZ', 'Tariff', 'feed_in_tariff', $1, 'Article 1', 'pack:zz')`, [source]);
  await db.query(`insert into flexibility.products (code, country, name, source_code, reference, published_by)
                  values ('zz_reserve', 'ZZ', 'Reserve', $1, 'Article 2', 'pack:zz')`, [source]);
  phase = (await one<{ code: string }>(db, 'select code from actions.phases order by code limit 1')).code;
  criterion = (await one<{ code: string }>(db, 'select code from sizing_criteria order by code limit 1')).code;
  price = (await one<{ code: string }>(db, 'select code from quantities where quantity_priced(code) order by code limit 1')).code;

  org = await organisation(db, 'A cooperative', OWNER);
  other = await organisation(db, 'Another cooperative', ELSEWHERE);
  for (const u of [EDITOR, VIEWER, SHARED_VIEWER, SHARED_EDITOR, HOUSEHOLD, STRANGER]) await db.query('insert into auth.users (id) values ($1)', [u]);
  await db.query(`insert into organisation_members (organisation_id, user_id, role) values ($1, $2, 'editor'), ($1, $3, 'viewer')`, [org, EDITOR, VIEWER]);

  const join = async (project: string, name: string) => (await one<{ id: string }>(db, `select join_project($1, $2, '{"country": "ZZ"}') id`, [project, name])).id;
  const shared = await insert(db, 'projects', { organisation_id: org, name: 'Shared', country: 'ZZ' });
  const apart = await insert(db, 'projects', { organisation_id: org, name: 'Apart', country: 'ZZ' });
  const abroad = await insert(db, 'projects', { organisation_id: other, name: 'Abroad', country: 'ZZ' });
  const home = await join(shared, 'Home');
  await fill(org, shared, home, 'Home', 1);
  await fill(org, apart, await join(apart, 'Apart'), 'Apart', 2);
  await fill(other, abroad, await join(abroad, 'Far'), 'Far', 3);
  // One row per organisation, not per participant.
  await db.query('insert into billing.organisations (organisation_id, ekwo_company_id) values ($1, gen_random_uuid()), ($2, gen_random_uuid())', [org, other]);
  owners.set(`billing.organisations ${org}`, 'Home');
  owners.set(`billing.organisations ${other}`, 'Far');
  present = new Set([...owners.keys()].map(label));

  await db.query(`insert into project_shares (project_id, user_id, role) values ($1, $2, 'viewer'), ($1, $3, 'editor')`, [shared, SHARED_VIEWER, SHARED_EDITOR]);
  await db.query('update participants set user_id = $2 where id = $1', [home, HOUSEHOLD]);

  // The keys, issued by the owner signed in.
  await db.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: OWNER, role: 'authenticated' })]);
  const key = async (capabilities: string) =>
    (await one<{ api_key_id: string; secret: string }>(db, `select * from create_api_key($1, 'Nightly', $2::text[])`, [org, capabilities]));
  readKey = (await key('{data.read}')).secret;
  writeKey = (await key('{data.read,data.write}')).secret;
  const delegated = await key('{data.read,data.write}');
  await db.query('select delegate_api_key($1, $2)', [delegated.api_key_id, home]);
  homeKey = delegated.secret;
  await db.query(`select set_config('request.jwt.claims', '', false)`);
});

afterAll(async () => {
  await db.close();
});

describe('the tables of the modules', () => {
  it('each have a row here for either organisation', () => {
    expect(tables.map((t) => t.name).filter((t) => !present.has(`${t} of Home`) || !present.has(`${t} of Far`))).toEqual([]);
  });

  it('have row level security, those of a vocabulary included, and show nothing to whoever is not signed in', async () => {
    const open = await db.query(`
      select n.nspname || '.' || c.relname as name
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind in ('r', 'p') and n.nspname = any ($1)
         and (not c.relrowsecurity or has_table_privilege('anon', c.oid, 'select, insert, update, delete'))`, [shippedModules]);
    expect(open.rows).toEqual([]);
  });

  it('are reached by no function that runs with the rights of its owner on a search path of the caller', async () => {
    const loose = await db.query(`
      select n.nspname || '.' || p.proname as name
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where p.prosecdef and n.nspname = any ($1)
         and not coalesce(array_to_string(p.proconfig, ',') like '%search_path=%', false)`, [shippedModules]);
    expect(loose.rows).toEqual([]);
  });
});

/** The tables whose rows about a participant its account reads. The others are read by the members of the organisation only. */
const ACCOUNT = [
  'actions.actions', 'battery.estimates', 'billing.invoices', 'charging.estimates', 'community.consents', 'consumption.estimates',
  'energy_contracts.contracts', 'energy_contracts.price_signals', 'flexibility.activations', 'flexibility.devices',
  'flexibility.offer_devices', 'flexibility.offers', 'flexibility.prequalifications', 'flexibility.settlements', 'forecast.forecasts',
  'grid.mandates', 'grid.meters', 'heat.devices', 'heat.network_participants',
  'solar.estimate_levels', 'solar.estimate_losses', 'solar.estimates',
];
/** The tables whose rows a person a project is shared with reaches: those that name the project, or find it from what they describe. */
const SHARED = [
  'actions.actions', 'community.consents', 'community.settlements', 'energy_contracts.contracts', 'energy_contracts.price_signals',
  'forecast.forecasts', 'grid.mandates', 'grid.meters', 'heat.balances', 'heat.network_participants', 'heat.networks', 'heat.settlements',
  'solar.estimate_levels', 'solar.estimate_losses', 'solar.estimates',
];
const ofHome = (names: string[]) => names.map((t) => `${t} of Home`);

describe('who reads what of the modules', () => {
  it('lets every member of the organisation read all of it, whatever the preset', async () => {
    for (const member of [OWNER, EDITOR, VIEWER]) expect(await reads(member)).toEqual(every('Home', 'Apart'));
  });

  it('lets the account of a participant read the rows about it, never those of its organisation or of another participant', async () => {
    expect(await reads(HOUSEHOLD)).toEqual(ofHome(ACCOUNT));
  });

  it('lets a person a project is shared with read the rows of that project, never those of another', async () => {
    for (const shared of [SHARED_VIEWER, SHARED_EDITOR]) expect(await reads(shared)).toEqual(ofHome(SHARED));
  });

  it('shows a key what its issuer reads in its organisation, and a key delegated to a participant the rows about it', async () => {
    expect(await reads({ key: readKey })).toEqual(every('Home', 'Apart'));
    expect(await reads({ key: homeKey })).toEqual(ofHome(ACCOUNT));
  });

  it('shows nothing to a person without a right, and nothing of another organisation to anyone', async () => {
    expect(await reads(STRANGER)).toEqual([]);
    expect(await reads(ELSEWHERE)).toEqual(every('Far'));
  });
});

describe('who writes what of the modules', () => {
  it('lets an owner and an editor write all of the organisation, nothing of another', async () => {
    for (const member of [OWNER, EDITOR]) expect(await writes(member)).toEqual(every('Home', 'Apart'));
    expect(await writes(ELSEWHERE)).toEqual(every('Far'));
  });

  it('lets a person a project is shared with as editor write what they read of it', async () => {
    expect(await writes(SHARED_EDITOR)).toEqual(ofHome(SHARED));
  });

  it('lets the account of a participant write its consents only', async () => {
    expect(await writes(HOUSEHOLD)).toEqual(['community.consents of Home']);
  });

  it('lets a key that writes write its organisation, and a key delegated to a participant the rows about it, its consents aside', async () => {
    const consents = (l: string) => l.startsWith('community.consents ');
    expect(await writes({ key: writeKey })).toEqual(every('Home', 'Apart').filter((l) => !consents(l)));
    expect(await writes({ key: homeKey })).toEqual(ofHome(ACCOUNT).filter((l) => !consents(l)));
    await expect(writes({ key: readKey })).rejects.toThrow(/read-only transaction/);
  });

  it('names nothing of another organisation, in any reference to a row an organisation holds', async () => {
    const references = (await db.query<{ child: string; col: string; parent: string }>(`
      with owned as (select a.attrelid from pg_attribute a join pg_class c on c.oid = a.attrelid
                      where a.attname = 'organisation_id' and not a.attisdropped and c.relkind in ('r', 'p'))
      select f.conrelid::regclass::text child, a.attname col, f.confrelid::regclass::text parent
        from pg_constraint f join pg_attribute a on a.attrelid = f.conrelid and a.attnum = f.conkey[1]
        join pg_class c on c.oid = f.conrelid join pg_namespace n on n.oid = c.relnamespace
       where f.contype = 'f' and cardinality(f.conkey) = 1 and (n.nspname = any ($1) or a.attname = 'product_id')
         and f.conrelid in (select attrelid from owned) and f.confrelid in (select attrelid from owned)
       order by 1, 2`, [shippedModules])).rows;
    expect(references.map((r) => `${r.child}.${r.col}`)).toEqual(expect.arrayContaining(['devices.product_id', 'flexibility.offers.contact_id', 'solar.pv_arrays.module_product_id']));
    const named: string[] = [];
    for (const parent of new Set(references.map((r) => r.parent))) {
      expect((await db.query(`select 1 from ${parent} where organisation_id = $1`, [other])).rows, parent).not.toEqual([]);
    }
    for (const { child, col, parent } of references) {
      await db.exec('begin');
      try {
        await db.query(`update ${child} set ${col} = (select id from ${parent} where organisation_id = $1 limit 1) where organisation_id = $2`, [other, org]);
        // A row that reads its organisation from what it describes goes with it.
        const apart = await db.query(`select 1 from ${child} c join ${parent} p on p.id = c.${col} where p.organisation_id <> c.organisation_id`);
        if (apart.rows.length > 0) named.push(`${child}.${col}`);
      } catch {
        // Refused, by this rule or by a narrower one of the table.
      }
      await db.exec('rollback');
    }
    expect(named).toEqual([]);
  });

  it('names a product of the shared catalogue, and one of its own', async () => {
    const named = await as(OWNER, async () => {
      await db.query(`update devices set product_id = (select id from products where organisation_id = $1 limit 1)`, [org]);
      return (await db.query<{ n: number }>(`select count(*)::int n from devices where product_id is null`)).rows.map((r) => String(r.n));
    });
    expect(named).toEqual(['0']);
    await db.exec('begin');
    const shared = await insert(db, 'products', { device_type: 'solar', manufacturer: 'Test', model: 'Shared' });
    await db.query(`update devices set product_id = $1`, [shared]);
    await db.query(`update solar.pv_arrays set module_product_id = $1, inverter_product_id = $1`, [shared]);
    await db.exec('rollback');
  });

  it('gives no row to another organisation, whoever asks', async () => {
    const given = await as(OWNER, async () => {
      const moved: string[] = [];
      for (const t of tables) {
        await db.exec('savepoint before');
        try {
          await db.query(`update ${t.name} set organisation_id = $1`, [other]);
          // A table that reads its organisation from what it describes keeps it.
          const kept = await db.query(`select 1 from ${t.name} where organisation_id = $1`, [org]);
          if (kept.rows.length !== every('Home', 'Apart').filter((l) => l.startsWith(`${t.name} of`)).length) moved.push(t.name);
        } catch (e) {
          if (!/row-level security|other_organisation/.test((e as Error).message)) moved.push(`${t.name}: ${(e as Error).message}`);
        }
        await db.exec('rollback to savepoint before');
      }
      return moved;
    });
    expect(given).toEqual([]);
  });

  it('lets a viewer, a shared viewer and a stranger write nothing', async () => {
    for (const reader of [VIEWER, SHARED_VIEWER, STRANGER]) expect(await writes(reader)).toEqual([]);
  });
});
