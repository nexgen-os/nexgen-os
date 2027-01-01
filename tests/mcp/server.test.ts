// The MCP server against the real schema in PGlite: the tools of the core
// and of the modules installed, called through the protocol as a client
// calls them, acting as a person under row level security; refusals by name.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { geocoderChain, geocoderNames, personSession, type Acting, type Geocoder } from '@nexgen-os/core';
import { buildServer, readConfig, serverFromEnvironment, SERVER_VERSION, SCHEMA_MIN } from '@nexgen-os/mcp';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { USER_A, USER_B, asUser, freshDatabase, one, organisation, repoRoot, sqlClient } from '../helpers/db.js';

let db: PGlite;
let org: string;

type Result = { isError?: boolean; content: { type: string; text: string }[] };

/** A client connected to a server acting as `acting`, with the modules of the database. */
async function clientAs(acting: Acting, writable = true, geocoder?: Geocoder): Promise<Client> {
  const session = personSession(sqlClient(db), acting, { writable });
  const modules = (await db.query<{ code: string }>('select code from nexgen.modules order by code')).rows.map((m) => m.code);
  const server = buildServer(session, { modules, ...(geocoder ? { geocoder } : {}) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ error: boolean; text: string; value: any }> {
  const r = (await client.callTool({ name, arguments: args })) as Result;
  const text = r.content[0]?.text ?? '';
  let value: unknown;
  try { value = JSON.parse(text); } catch { value = undefined; }
  return { error: r.isError === true, text, value };
}

let writer: Client;

beforeAll(async () => {
  db = await freshDatabase(['actions', 'kpis', 'solar']);
  org = await organisation(db, 'A cooperative', USER_A);
  await db.query(`insert into auth.users (id) values ($1) on conflict do nothing`, [USER_B]);
  await db.query(`insert into nexgen.sources (code, name, kind) values ('zz_meter_export', 'Testland meter export', 'file')`);
  writer = await clientAs({ kind: 'user', userId: USER_A });
});

afterAll(async () => {
  await db.close();
});

describe('the server', () => {
  it('says the version of its package and the floor of its schema', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'packages/mcp/package.json'), 'utf8'));
    expect(SERVER_VERSION).toBe(pkg.version);
    expect(SCHEMA_MIN).toBe(pkg.nexgenOs.schemaMin);
  });

  it('offers the tools of the core and of the modules installed, none of the others', async () => {
    const { tools } = await writer.listTools();
    const names = tools.map((t) => t.name);
    for (const name of ['status', 'list_organisations', 'list_projects', 'list_participants', 'list_meters', 'list_devices', 'list_series',
      'get_object', 'read_series', 'parameter_of', 'create_project', 'add_participant', 'declare_meter', 'install_device', 'set_device_status', 'import_project', 'import_project_sheet', 'submit_import_job', 'run_import_job', 'import_job', 'create_webhook', 'list_webhooks', 'delete_webhook', 'invite_member', 'invite_participant', 'list_invitations', 'revoke_invitation', 'store_series',
      'import_series', 'list_modules', 'kpis_of', 'kpis_compute', 'solar_size', 'solar_describe_system', 'solar_estimate_yield', 'solar_estimates',
      'actions_of_project', 'actions_propose', 'actions_validate']) {
      expect(names).toContain(name);
    }
    expect(names).not.toContain('battery_size');
    expect(names).not.toContain('community_settle');
    expect(tools.find((t) => t.name === 'read_series')?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === 'actions_validate')?.annotations?.destructiveHint).toBe(true);
  });

  it('describes a place as the person: a project, a participant, a meter, a device, values, read back', async () => {
    const status = await call(writer, 'status');
    expect(status.value.acting_as).toBe(USER_A);
    expect(status.value.organisations).toEqual([{ id: org, name: 'A cooperative', role: 'owner' }]);

    const project = await call(writer, 'create_project', { organisation_id: org, name: 'Rooftops', country: 'be' });
    expect(project.error).toBe(false);
    const participant = await call(writer, 'add_participant', {
      project_id: project.value.id, name: 'School', time_zone: 'Europe/Brussels',
      place: { country: 'BE', city: 'Brussels', geometry: { type: 'Point', coordinates: [4.35, 50.85, 0] }, location_precision: 'street', location_source_code: 'nominatim' },
    });
    expect(participant.error, participant.text).toBe(false);
    const pid = participant.value.id;
    const meter = await call(writer, 'declare_meter', { participant_id: pid, identifier: '541448000000000001', scheme: 'gs1_gsrn' });
    expect(meter.error, meter.text).toBe(false);
    const device = await call(writer, 'install_device', { participant_id: pid, device_type: 'solar', name: 'Roof array', rated_power_kw: 9 });
    expect(device.error, device.text).toBe(false);
    const installed = await call(writer, 'set_device_status', { device_id: device.value.id, status: 'installed', on: '2026-03-02' });
    expect(installed.value, installed.text).toEqual({ id: device.value.id, status: 'installed', installation_date: '2026-03-02' });
    const backwards = await call(writer, 'set_device_status', { device_id: device.value.id, status: 'installed', on: '2026-03-03' });
    expect(backwards.error).toBe(true);
    expect(backwards.text).toMatch(/^device_status_invalid/);
    expect((await call(writer, 'set_device_status', { device_id: device.value.id, status: 'in_service', on: '2026-03-09' })).value).toMatchObject({ status: 'in_service' });

    const stored = await call(writer, 'store_series', {
      organisation_id: org, object_kind: 'meter', object_id: meter.value.id, quantity_code: 'offtake_energy', source_code: 'zz_meter_export',
      step: '1 hour', unit: 'kWh', values: [{ at: '2026-01-01T00:00:00Z', value: 1.5 }, { at: '2026-01-01T01:00:00Z', value: 2 }],
    });
    expect(stored.error, stored.text).toBe(false);
    const read = await call(writer, 'read_series', { series_id: stored.value.seriesId, from: '2026-01-01T00:00:00Z', to: '2026-01-01T02:00:00Z', step: '1 hour' });
    expect(read.value.map((b: { value: number }) => b.value)).toEqual([1.5, 2]);

    expect((await call(writer, 'list_participants', { project_id: project.value.id })).value).toMatchObject([{ name: 'School', time_zone: 'Europe/Brussels' }]);
    expect((await call(writer, 'list_devices', { participant_id: pid })).value).toMatchObject([{ name: 'Roof array', device_type: 'solar' }]);
    const got = await call(writer, 'get_object', { kind: 'participant', id: pid });
    expect(got.value).toMatchObject({ kind: 'participant', name: 'School' });
  });

  it('finds an address through the geocoder the person configured, and refuses one without', async () => {
    const [project] = (await call(writer, 'list_projects', { organisation_id: org })).value;
    const without = await call(writer, 'add_participant', { project_id: project.id, name: 'Library', address: '1 Main Street' });
    expect(without.error).toBe(true);
    expect(without.text).toMatch(/^geocoder_not_configured:/);

    const geocoder: Geocoder = {
      source_code: 'nominatim',
      search: async () => [{ address: { country: 'BE', city: 'Town' }, lon: 4.4, lat: 50.8, precision: 'rooftop', source_code: 'nominatim', label: '1 Main Street' }],
      reverse: async () => null,
    };
    const placed = await call(await clientAs({ kind: 'user', userId: USER_A }, true, geocoder), 'add_participant',
      { project_id: project.id, name: 'Library', address: '1 Main Street', country: 'BE' });
    expect(placed.error, placed.text).toBe(false);
    expect(placed.value.place).toMatchObject({ country: 'BE', location_precision: 'rooftop', location_source_code: 'nominatim' });
  });

  it('gives the estimates of a participant with those of its devices, where a yield is kept', async () => {
    const [project] = (await call(writer, 'list_projects', { organisation_id: org })).value;
    const people = (await call(writer, 'list_participants', { project_id: project.id })).value as { id: string; name: string }[];
    const idOf = (name: string) => people.find((p) => p.name === name)!.id;
    const [library, school] = [idOf('Library'), idOf('School')];
    const [roof] = (await call(writer, 'list_devices', { participant_id: school })).value;
    for (const [subject, id, kind] of [['device_id', roof.id, 'yield'], ['participant_id', school, 'sizing'], ['participant_id', library, 'sizing']]) {
      await db.query(`insert into solar.estimates (${subject}, kind, provenance, inputs, results) values ($1, $2, 'a fake 1.0', '{}', '{}')`, [id, kind]);
    }
    const of = async (filters: Record<string, string>) => ((await call(writer, 'solar_estimates', filters)).value as { kind: string }[]).map((e) => e.kind).sort();
    expect(await of({ participant_id: school })).toEqual(['sizing', 'yield']);
    expect(await of({ participant_id: school, kind: 'yield' })).toEqual(['yield']);
    expect(await of({ participant_id: library })).toEqual(['sizing']);
    expect(await of({ device_id: roof.id })).toEqual(['yield']);
  });

  it('proposes an action as an agent and moves it on the person\'s word', async () => {
    const [project] = (await call(writer, 'list_projects', { organisation_id: org })).value;
    const [school] = (await call(writer, 'list_participants', { project_id: project.id })).value;
    const proposed = await call(writer, 'actions_propose', { object_kind: 'participant', object_id: school.id, phase: 'study', name: 'Heat pump study' });
    expect(proposed.error, proposed.text).toBe(false);
    const moved = await call(writer, 'actions_validate', { action_id: proposed.value.id, status: 'validated' });
    expect(moved.error, moved.text).toBe(false);
    const actions = (await call(writer, 'actions_of_project', { project_id: project.id })).value;
    expect(actions).toMatchObject([{ name: 'Heat pump study', source: 'agent', status: 'validated' }]);

    // A command is asked of a device: the person who validates it finds it there, with its value.
    const roof = (await call(writer, 'install_device', { participant_id: school.id, device_type: 'inverter', name: 'Inverter' })).value;
    const limit = (await one<{ id: string }>(db, `select nexgen.series_ensure('device', $1, 'power', 'setpoint', 'instant', null, $1, null, null, 'export limit') id`, [roof.id])).id;
    const command = (await one<{ id: string }>(db, `select actions.command($1, 4, '2026-07-01T12:00:00Z', 'Limit export to 4 kW', 'agent') id`, [limit])).id;
    const other = (await call(writer, 'create_project', { organisation_id: org, name: 'Waterfront', country: 'BE' })).value;
    expect((await call(writer, 'actions_of_project', { project_id: project.id })).value).toMatchObject([
      { name: 'Heat pump study' },
      { id: command, object_kind: 'device', object_id: roof.id, kind: 'command', status: 'proposed', series_id: limit, value: 4, due_at: '2026-07-01T12:00:00.000Z' },
    ]);
    expect((await call(writer, 'actions_of_project', { project_id: other.id })).value).toEqual([]);
    expect((await call(writer, 'kpis_of', { object_kind: 'participant', object_id: school.id, from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' })).error).toBe(false);
    expect((await call(writer, 'list_modules')).value).toContainEqual(expect.objectContaining({ code: 'solar', tools: expect.arrayContaining(['solar_size']) }));
  });

  it('imports a project described as data, after a dry run, and finds it the second time', async () => {
    const description = {
      name: 'Village hall', country: 'BE',
      participants: [{
        name: 'Hall', time_zone: 'Europe/Brussels',
        place: { country: 'BE', city: 'Namur', geometry: { type: 'Point', coordinates: [4.87, 50.47, 0] }, location_precision: 'city', location_source_code: 'nominatim' },
        meters: [{ identifier: '541448000000000099', scheme: 'gs1_gsrn' }],
        devices: [{ device_type: 'solar', name: 'Hall roof', rated_power_kw: 12 }],
      }],
    };
    const plan = await call(writer, 'import_project', { organisation_id: org, description, dry_run: true });
    expect(plan.error, plan.text).toBe(false);
    expect(plan.value.project_id).toBeNull();
    expect(plan.value.counts.meter).toEqual({ found: 0, created: 1 });
    const done = await call(writer, 'import_project', { organisation_id: org, description });
    expect(done.error, done.text).toBe(false);
    const again = await call(writer, 'import_project', { organisation_id: org, description });
    expect(again.value.project_id).toBe(done.value.project_id);
    expect(again.value.objects.every((o: { outcome: string }) => o.outcome === 'found')).toBe(true);
  });

  it('imports a project sheet, and refuses one with a cell it cannot read', async () => {
    const sheet = (power: string) => 'project,country,participant,time_zone,participant_country,city,latitude,longitude,location_precision,device_type,device_name,device_rated_power_kw\n'
      + `Sports hall,BE,Hall,Europe/Brussels,BE,Namur,50.47,4.87,city,solar,Hall roof,${power}\n`;
    const plan = await call(writer, 'import_project_sheet', { organisation_id: org, sheet: sheet('20'), dry_run: true });
    expect(plan.error, plan.text).toBe(false);
    expect(plan.value.projects[0].counts.device).toEqual({ found: 0, created: 1 });
    const refused = await call(writer, 'import_project_sheet', { organisation_id: org, sheet: sheet('20 kW') });
    expect(refused.error).toBe(true);
    expect(refused.text).toMatch(/sheet_unreadable: line 2 invalid_number device_rated_power_kw/);
  });

  it('submits an import job, runs it and shows the line that failed with its refusal', async () => {
    const line = (name: string) => JSON.stringify({ name, time_zone: 'Europe/Brussels', place: { city: 'Namur', country: 'BE' } });
    const submitted = await call(writer, 'submit_import_job', {
      organisation_id: org, project: { name: 'Customers', country: 'BE' }, lines: [line('Home 1'), 'not json', line('Home 2')].join('\n'),
    });
    expect(submitted.error, submitted.text).toBe(false);
    expect(submitted.value).toMatchObject({ status: 'queued', lines: 3, queued: 2, failed: 1 });
    const run = await call(writer, 'run_import_job', { job_id: submitted.value.id });
    expect(run.error, run.text).toBe(false);
    expect(run.value).toMatchObject({ status: 'done', written: 2, failed: 1 });
    const followed = await call(writer, 'import_job', { job_id: submitted.value.id });
    expect(followed.value.failures.map((f: { line: number; refusal: string }) => [f.line, f.refusal]))
      .toEqual([[2, 'line_unreadable: line 2 is not one JSON object']]);
  });

  it('names a webhook by the name of its secret, lists it and removes it', async () => {
    const refused = await call(writer, 'create_webhook', { organisation_id: org, url: 'http://integrator.example', events: ['import_job.done'], secret_ref: 'hook' });
    expect(refused.text).toMatch(/webhook_url_https/);
    const named = await call(writer, 'create_webhook', { organisation_id: org, url: 'https://integrator.example/hooks', events: ['import_job.done'], secret_ref: 'hook' });
    expect(named.error, named.text).toBe(false);
    expect(named.value).toMatchObject({ url: 'https://integrator.example/hooks', events: ['import_job.done'], secret_ref: 'hook' });
    const listed = await call(writer, 'list_webhooks', { organisation_id: org });
    expect(listed.value.map((w: { id: string }) => w.id)).toEqual([named.value.id]);
    expect((await call(writer, 'delete_webhook', { webhook_id: named.value.id })).value).toEqual({ id: named.value.id });
  });

  it('invites an address into an organisation, lists the invitation without its token and withdraws it', async () => {
    const invited = await call(writer, 'invite_member', { organisation_id: org, email: 'colleague@example.org', role: 'editor' });
    expect(invited.error, invited.text).toBe(false);
    expect(invited.value.token).toMatch(/^[0-9a-f]{64}$/);
    const listed = await call(writer, 'list_invitations', { organisation_id: org });
    expect(listed.value).toMatchObject([{ id: invited.value.invitation_id, email: 'colleague@example.org', role: 'editor', project_id: null, participant_id: null }]);
    expect(listed.text).not.toContain(invited.value.token);
    expect((await call(writer, 'invite_member', { organisation_id: org, email: 'not an address', role: 'viewer' })).error).toBe(true);
    expect((await call(writer, 'revoke_invitation', { invitation_id: invited.value.invitation_id })).value).toMatchObject({ id: invited.value.invitation_id });
    expect((await call(writer, 'list_invitations', { organisation_id: org })).value).toEqual([]);
    const { tools } = await writer.listTools();
    expect(tools.find((t) => t.name === 'revoke_invitation')?.annotations?.destructiveHint).toBe(true);
  });

  it('imports the .xlsx workbook of a project sheet handed in base64, its worksheet named', async () => {
    const workbook = readFileSync(new URL('../../packages/formats/project-sheet/tests/fixtures/community-libreoffice.xlsx', import.meta.url)).toString('base64');
    const plan = await call(writer, 'import_project_sheet', { organisation_id: org, workbook, worksheet: 'community', dry_run: true });
    expect(plan.error, plan.text).toBe(false);
    expect(plan.value.projects[0].counts.meter).toEqual({ found: 0, created: 2 });
    const missing = await call(writer, 'import_project_sheet', { organisation_id: org, workbook, worksheet: 'Budget', dry_run: true });
    expect(missing.text).toMatch(/^sheet_not_found: Budget/);
    const twice = await call(writer, 'import_project_sheet', { organisation_id: org, workbook, sheet: 'project,participant\n', dry_run: true });
    expect(twice.text).toMatch(/^sheet_required:/);
    const notBase64 = await call(writer, 'import_project_sheet', { organisation_id: org, workbook: 'not base64!', dry_run: true });
    expect(notBase64.text).toMatch(/Input validation error.* at workbook/);
  });
});

describe('keys and geocoders', () => {
  it('issues, lists and withdraws a key as an owner; the list never shows a secret', async () => {
    const issued = await call(writer, 'create_api_key', { organisation_id: org, name: 'Nightly import', capabilities: ['data.read', 'data.write'] });
    expect(issued.error, issued.text).toBe(false);
    expect(issued.value.secret).toMatch(/^ngk_/);
    const listed = await call(writer, 'list_api_keys', { organisation_id: org });
    expect(listed.text).not.toContain(issued.value.secret);
    expect(listed.value).toContainEqual(expect.objectContaining({ id: issued.value.api_key_id, capabilities: ['data.read', 'data.write'] }));
    const rotated = await call(writer, 'rotate_api_key', { api_key_id: issued.value.api_key_id, overlap: '1 hour' });
    expect(rotated.error, rotated.text).toBe(false);
    expect(rotated.value).toEqual(expect.objectContaining({ replaces: issued.value.api_key_id, capabilities: ['data.read', 'data.write'] }));
    expect((await call(await clientAs({ kind: 'key', secret: rotated.value.secret }), 'status')).error).toBe(false);
    expect((await call(writer, 'rotate_api_key', { api_key_id: issued.value.api_key_id })).text).toMatch(/^api_key_rotated:/);
    expect((await call(writer, 'revoke_api_key', { api_key_id: issued.value.api_key_id })).error).toBe(false);
    expect((await call(await clientAs({ kind: 'key', secret: issued.value.secret }), 'status')).text).toMatch(/^api_key_revoked:/);
  });

  it('keys the chain by the places the sources serve, the worldwide one last', async () => {
    await db.query(`insert into nexgen.sources (code, name, kind, regions) values ('zz_register', 'Testland register', 'api', array['ZZ-NOR'])`);
    const asked: string[] = [];
    const named = (code: string): Geocoder => ({
      source_code: code,
      search: async () => { asked.push(code); return code === 'nominatim' ? [{ address: { country: 'ZZ' }, lon: 1, lat: 2, precision: 'city', source_code: code, label: 'x' }] : []; },
      reverse: async () => null,
    });
    const chain = await asUser(db, USER_A, () => geocoderChain({ query: async (sql, params) => db.query(sql, params) as never }, { nominatim: named('nominatim'), zz_register: named('zz_register') }));
    const [place] = await chain!.search('1 Main Street', { country: 'ZZ' });
    expect(asked).toEqual(['zz_register', 'nominatim']);
    expect(place?.source_code).toBe('nominatim');
    expect(geocoderNames({ NEXGEN_GEOCODERS: 'ban, photon' })).toEqual(['ban', 'photon']);
    expect(() => geocoderNames({ NEXGEN_GEOCODERS: '../x' })).toThrow(/^bad_geocoder:/);
  });
});

describe('refusals, by name', () => {
  it('reads only, unless the person allows writing', async () => {
    const reader = await clientAs({ kind: 'user', userId: USER_A }, false);
    expect((await call(reader, 'list_organisations')).value).toHaveLength(1);
    const refused = await call(reader, 'create_project', { organisation_id: org, name: 'Not now', country: 'BE' });
    expect(refused.error).toBe(true);
    expect(refused.text).toMatch(/^read_only:/);
    expect(refused.text).toMatch(/NEXGEN_WRITE=1/);
  });

  it('acts as the person, who sees nothing of an organisation they were never invited to', async () => {
    const stranger = await clientAs({ kind: 'user', userId: USER_B });
    expect((await call(stranger, 'list_projects')).value).toEqual([]);
    const refused = await call(stranger, 'create_project', { organisation_id: org, name: 'Mine now', country: 'BE' });
    expect(refused.error).toBe(true);
    expect(refused.text).toMatch(/row-level security/);
  });

  it('acts as the issuer of a key, read only without write', async () => {
    const key = await asUser(db, USER_A, () => one<{ secret: string }>(db, `select secret from nexgen.create_api_key($1, 'Agent', array['data.read'])`, [org]));
    const agent = await clientAs({ kind: 'key', secret: key.secret });
    expect((await call(agent, 'status')).value.acting_as).toBe(USER_A);
    const refused = await call(agent, 'create_project', { organisation_id: org, name: 'By a key', country: 'BE' });
    expect(refused.text).toMatch(/^read_only:/);
    const revoked = await clientAs({ kind: 'key', secret: 'ngk_unknown_00' });
    expect((await call(revoked, 'status')).text).toMatch(/^api_key_unknown:/);
  });

  it('names a country never assumed, a computation not loaded, and invalid arguments', async () => {
    expect((await call(writer, 'create_project', { organisation_id: org, name: 'Nowhere', country: '' })).text).toMatch(/Input validation error|^invalid_arguments:/);
    const [project] = (await call(writer, 'list_projects', { organisation_id: org })).value;
    const [school] = (await call(writer, 'list_participants', { project_id: project.id })).value;
    const sized = await call(writer, 'solar_size', {
      participantId: school.id, criterion: 'self_consumption_rate', target: 0.6, from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z',
      step: '1 hour', shape: { seriesId: school.id, kwp: 1 },
    });
    expect(sized.text).toMatch(/^computation_not_loaded:/);
  });
});

describe('the configuration', () => {
  const SERVICE_ROLE = `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"role":"service_role"}').toString('base64url')}.sig`;

  it('refuses a service_role key in every slot', () => {
    for (const name of ['SUPABASE_ANON_KEY', 'NEXGEN_ACCESS_TOKEN', 'NEXGEN_API_KEY']) {
      expect(() => readConfig({ NEXGEN_DB_URL: 'postgresql://localhost/x', NEXGEN_ACT_AS_USER_ID: USER_A, [name]: SERVICE_ROLE }))
        .toThrow(/^service_role_refused:/);
    }
    expect(() => readConfig({ NEXGEN_API_KEY: 'sb_secret_abc' })).toThrow(/^service_role_refused:/);
  });

  it('wants one person to act as, and the session a token is verified with', () => {
    expect(() => readConfig({ NEXGEN_DB_URL: 'postgresql://localhost/x' })).toThrow(/^missing_credentials:/);
    expect(() => readConfig({ NEXGEN_DB_URL: 'postgresql://localhost/x', NEXGEN_ACT_AS_USER_ID: USER_A, NEXGEN_API_KEY: 'ngk_a_b' })).toThrow(/^two_credentials:/);
    expect(() => readConfig({ NEXGEN_DB_URL: 'postgresql://localhost/x', NEXGEN_ACCESS_TOKEN: 'a.b.c' })).toThrow(/^missing_configuration:/);
    expect(() => readConfig({ NEXGEN_DB_URL: 'postgresql://localhost/x', NEXGEN_ACT_AS_USER_ID: 'admin' })).toThrow(/^bad_act_as_user:/);
    expect(() => readConfig({ NEXGEN_DB_URL: 'postgresql://localhost/x', NEXGEN_API_KEY: 'secret' })).toThrow(/^bad_api_key:/);
    expect(readConfig({ NEXGEN_DB_URL: 'postgresql://localhost/x', NEXGEN_API_KEY: 'ngk_a_b', NEXGEN_WRITE: '1' }))
      .toEqual({ dbUrl: 'postgresql://localhost/x', acting: { kind: 'key', secret: 'ngk_a_b' }, writable: true });
  });

  it('starts with nothing set, lists its tools, and every call says what to configure', async () => {
    const { server, summary } = await serverFromEnvironment({});
    expect(summary).toMatch(/started without a database/);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(b);
    expect((await client.listTools()).tools.length).toBeGreaterThan(10);
    const r = await call(client, 'list_organisations');
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/^not_configured:/);
    expect(r.text).toMatch(/NEXGEN_DB_URL/);
    await expect(serverFromEnvironment({ SUPABASE_ANON_KEY: SERVICE_ROLE })).rejects.toThrow(/^service_role_refused:/);
  });
});
