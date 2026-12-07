// Signing in as a person and inviting one: `login`, `whoami`, `logout`, `mcp`,
// and the invitations, from the address invited to the member who reads.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { main } from '../src/index.js';
import { verification } from '../src/login.js';
import { USER_A, USER_B, freshDatabase, organisation, sqlClient } from '../../../tests/helpers/db.js';

const URL_ = 'https://installation.example.test';
const ANON = 'sb_publishable_test';
const INVITED = 'invited@example.org';
const HOSTED = 'https://mcp.example.test/mcp';

let db: PGlite;
let org: string;
let dir: string;

/** What the installation's auth and API answered, and what they were asked. */
interface Asked { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> }
let asked: Asked[];
let expiresIn: number;

const session = (n: number) => ({
  access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: expiresIn, user: { id: USER_B, email: INVITED },
});

const fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const body = typeof init?.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) as Record<string, unknown> : {};
  asked.push({ url, method: init?.method ?? 'GET', headers, body });
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
  if (url.endsWith('/auth/v1/otp')) return json({});
  if (url.endsWith('/auth/v1/verify')) return body.token === '123456' || body.token_hash === 'hash-of-the-link' ? json(session(1)) : json({ msg: 'Token has expired or is invalid' }, 403);
  if (url.endsWith('grant_type=password')) return body.password === 'right' ? json(session(2)) : json({ error_description: 'Invalid login credentials' }, 400);
  if (url.endsWith('grant_type=refresh_token')) return json(session(3));
  if (url.endsWith('/auth/v1/user')) return /^Bearer access-/.test(headers.Authorization ?? '') ? json({ id: USER_B, email: INVITED }) : json({}, 401);
  if (url.endsWith('/rest/v1/rpc/accept_invitations')) return json({ message: 'schema not exposed' }, 406);
  if (url.endsWith('/auth/v1/logout?scope=local')) return json({});
  if (url === HOSTED) {
    const bearer = headers.Authorization ?? '';
    if (!/^Bearer access-/.test(bearer)) return json({ jsonrpc: '2.0', error: { code: -32001, message: 'invalid_token: the bearer was not recognised by this installation.' }, id: null }, 401);
    // A notification is accepted without an answer.
    if (body.id === undefined) return new Response(null, { status: 202 });
    return json({ jsonrpc: '2.0', id: body.id, result: { asked: body.method, as: bearer } });
  }
  return json({}, 404);
}) as typeof globalThis.fetch;

async function run(argv: string[], env: Record<string, string> = {}, stdin: string[] = []) {
  const out: string[] = [];
  const answered: Record<string, unknown>[] = [];
  const err: string[] = [];
  const spawned: { command: string; args: string[]; env: Record<string, string | undefined> }[] = [];
  const code = await main(argv, {
    out: (l) => out.push(l), err: (l) => err.push(l), fetch,
    env: { NEXGEN_DB_URL: 'pglite://', NEXGEN_CONFIG_DIR: dir, ...env }, open: async () => sqlClient(db),
    spawn: async (command, args, e) => { spawned.push({ command, args, env: e }); return 0; },
    stdin: (async function* () { yield* stdin; })(), stdout: (line) => answered.push(JSON.parse(line) as Record<string, unknown>),
  });
  return { code, out: out.join('\n'), err: err.join('\n'), spawned, answered };
}

const json = async (argv: string[], env?: Record<string, string>) => {
  const r = await run([...argv, '--json'], env);
  expect(r.err).toBe('');
  return JSON.parse(r.out);
};

const stored = async () => JSON.parse(await readFile(join(dir, 'session.json'), 'utf8'));

beforeAll(async () => {
  db = await freshDatabase();
  org = await organisation(db, 'A cooperative', USER_A);
  await db.query(`insert into auth.users (id) values ($1) on conflict do nothing`, [USER_B]);
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nexgen-login-'));
  asked = [];
  expiresIn = 3600;
});

describe('signing in', () => {
  it('sends a code to the address, then signs in with the code and keeps the session to the person alone', async () => {
    const sent = await run(['login', '--supabase-url', `${URL_}/`, '--anon-key', ANON, '--email', 'Invited@Example.org']);
    expect(sent.code).toBe(0);
    expect(sent.out).toMatch(/a code was sent to invited@example\.org/);
    expect(asked[0]).toMatchObject({ url: `${URL_}/auth/v1/otp`, body: { email: INVITED, create_user: true } });
    expect(asked[0]!.headers.apikey).toBe(ANON);
    expect((await stored()).access_token).toBeUndefined();

    const done = await json(['login', '--code', '123456']);
    expect(done).toMatchObject({ signed_in: true, user_id: USER_B, email: INVITED, supabase_url: URL_ });
    expect(asked.find((a) => a.url.endsWith('/auth/v1/verify'))!.body).toEqual({ type: 'email', email: INVITED, token: '123456' });
    expect(await stored()).toMatchObject({ access_token: 'access-1', refresh_token: 'refresh-1', user_id: USER_B });
    expect((await stat(join(dir, 'session.json'))).mode & 0o777).toBe(0o600);

    expect((await run(['whoami'])).out).toBe(`${INVITED} on ${URL_}`);
  });

  it('reads the link of the e-mail where the installation sends a link instead of a code', async () => {
    expect(verification(`${URL_}/auth/v1/verify?token=hash-of-the-link&type=magiclink&redirect_to=https://example.org`, undefined))
      .toEqual({ type: 'magiclink', token_hash: 'hash-of-the-link' });
    expect(verification(`${URL_}/auth/v1/verify?token=abc&type=signup`, undefined)).toEqual({ type: 'signup', token_hash: 'abc' });
    const done = await json(['login', '--supabase-url', URL_, '--anon-key', ANON, '--code', `${URL_}/auth/v1/verify?token=hash-of-the-link&type=magiclink`]);
    expect(done.signed_in).toBe(true);
  });

  it('signs in at once with a password from the environment, and names what the installation refused', async () => {
    const done = await json(['login', '--supabase-url', URL_, '--anon-key', ANON, '--email', INVITED], { NEXGEN_PASSWORD: 'right' });
    expect(done.signed_in).toBe(true);
    const wrong = await run(['login', '--supabase-url', URL_, '--anon-key', ANON, '--email', INVITED], { NEXGEN_PASSWORD: 'wrong' });
    expect(wrong.code).toBe(1);
    expect(wrong.err).toBe('sign_in_failed: Invalid login credentials');
    const expired = await run(['login', '--supabase-url', URL_, '--anon-key', ANON, '--email', INVITED, '--code', '000000']);
    expect(expired.err).toBe('sign_in_failed: Token has expired or is invalid');
  });

  it('refuses a service_role key, and says what it needs', async () => {
    const secret = await run(['login', '--supabase-url', URL_, '--anon-key', 'sb_secret_abc', '--email', INVITED]);
    expect(secret.code).toBe(1);
    expect(secret.err).toMatch(/^service_role_refused:/);
    expect(asked).toHaveLength(0);
    expect((await run(['login', '--email', INVITED])).err).toMatch(/^usage: login needs the installation/);
    expect((await run(['whoami'])).err).toMatch(/^sign_in_required:/);
  });

  it('signs out of this session only', async () => {
    await run(['login', '--supabase-url', URL_, '--anon-key', ANON, '--email', INVITED], { NEXGEN_PASSWORD: 'right' });
    expect((await run(['logout'])).out).toBe('signed out');
    expect(asked.at(-1)).toMatchObject({ url: `${URL_}/auth/v1/logout?scope=local`, headers: { Authorization: 'Bearer access-2' } });
    expect((await run(['whoami'])).code).toBe(1);
  });

  it('starts the MCP server of its own version as the person signed in, renewing a session about to end', async () => {
    expiresIn = 10;
    await run(['login', '--supabase-url', URL_, '--anon-key', ANON, '--email', INVITED], { NEXGEN_PASSWORD: 'right' });
    const { code, spawned } = await run(['mcp']);
    expect(code).toBe(0);
    expect(spawned[0]!.command).toBe('npx');
    expect(spawned[0]!.args[1]).toMatch(/^@nexgen-os\/mcp@\d+\.\d+\.\d+/);
    expect(spawned[0]!.env).toMatchObject({ NEXGEN_ACCESS_TOKEN: 'access-3', SUPABASE_URL: URL_, SUPABASE_ANON_KEY: ANON, NEXGEN_DB_URL: 'pglite://' });
    expect((await stored()).refresh_token).toBe('refresh-3');

    // Somebody the environment names is not replaced by the session kept.
    const named = await run(['mcp'], { NEXGEN_ACT_AS_USER_ID: USER_A });
    expect(named.spawned[0]!.env.NEXGEN_ACCESS_TOKEN).toBeUndefined();
  });
});

describe('reaching the hosted MCP server', () => {
  const request = (id: number, method: string) => JSON.stringify({ jsonrpc: '2.0', id, method });
  const withoutDb = { NEXGEN_DB_URL: '' };

  it('relays the protocol to the server kept at sign-in, as the person, with no connection string', async () => {
    expiresIn = 10;
    await run(['login', '--supabase-url', URL_, '--anon-key', ANON, '--email', INVITED, '--mcp-url', HOSTED], { NEXGEN_PASSWORD: 'right' });
    expect((await stored()).mcp_url).toBe(HOSTED);
    expect((await json(['whoami'])).mcp_url).toBe(HOSTED);

    const { code, answered, spawned, out } = await run(['mcp'], withoutDb, [
      request(1, 'initialize'), JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), '', request(2, 'tools/list'),
    ]);
    expect(code).toBe(0);
    // Nothing is started here and nothing but the protocol is written.
    expect(spawned).toEqual([]);
    expect(out).toBe('');
    // The session about to end was renewed once, and its token is the bearer of every request.
    expect(answered).toEqual([
      { jsonrpc: '2.0', id: 1, result: { asked: 'initialize', as: 'Bearer access-3' } },
      { jsonrpc: '2.0', id: 2, result: { asked: 'tools/list', as: 'Bearer access-3' } },
    ]);
    expect(asked.filter((a) => a.url === HOSTED)).toHaveLength(3);
    // The address is kept when the person signs in again on the same installation.
    await run(['login', '--email', INVITED], { NEXGEN_PASSWORD: 'right' });
    expect((await stored()).mcp_url).toBe(HOSTED);
  });

  it('answers a request it could not relay with its own id, and starts the server here when a connection string is set', async () => {
    // Nobody signed in: the client is told, by name, under the id it asked with.
    const nobody = await run(['mcp'], { ...withoutDb, NEXGEN_MCP_URL: HOSTED }, [request(7, 'tools/list')]);
    expect(nobody.answered).toEqual([{ jsonrpc: '2.0', id: 7, error: { code: -32001, message: 'sign_in_required: nobody is signed in; run nexgen-os login' } }]);

    // A bearer the server refuses comes back under the id of the request.
    const refused = await run(['mcp'], { ...withoutDb, NEXGEN_MCP_URL: HOSTED, NEXGEN_ACCESS_TOKEN: 'stale' }, [request(8, 'tools/list')]);
    expect(refused.answered[0]).toMatchObject({ id: 8, error: { message: expect.stringMatching(/^invalid_token/) } });

    // With a connection string the server runs here, as before.
    const here = await run(['mcp'], { NEXGEN_MCP_URL: HOSTED });
    expect(here.spawned[0]!.command).toBe('npx');
    expect(here.answered).toEqual([]);

    // A session is never sent in clear.
    const clear = await run(['login', '--supabase-url', URL_, '--anon-key', ANON, '--email', INVITED, '--mcp-url', 'http://mcp.example.test/mcp'], { NEXGEN_PASSWORD: 'right' });
    expect(clear.code).toBe(2);
    expect(clear.err).toMatch(/^usage: --mcp-url takes an https address/);
  });
});

describe('inviting', () => {
  it('invites an address, lists it without its token, and the person joins as they sign in', async () => {
    const owner = { NEXGEN_ACT_AS_USER_ID: USER_A };
    const invited = await json(['member', 'invite', '--organisation', org, '--email', INVITED, '--role', 'viewer'], owner);
    expect(invited.token).toMatch(/^[0-9a-f]{64}$/);
    const open = await json(['invitation', 'list', '--organisation', org], owner);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ id: invited.invitation_id, email: INVITED, role: 'viewer', project_id: null });
    expect(JSON.stringify(open)).not.toContain(invited.token);

    // A person named by their id alone carries no address: nothing to take an invitation by.
    const nobody = await run(['invitation', 'accept'], { NEXGEN_ACT_AS_USER_ID: USER_B });
    expect(nobody.err).toMatch(/^sign_in_required:/);

    // Signed in, the first gesture takes the invitation on its own connection: the member reads.
    await run(['login', '--supabase-url', URL_, '--anon-key', ANON, '--email', INVITED], { NEXGEN_PASSWORD: 'right' });
    const members = await json(['member', 'list', '--organisation', org]);
    expect(members.map((m: { user_id: string; role: string }) => [m.user_id, m.role])).toContainEqual([USER_B, 'viewer']);
    expect(await json(['invitation', 'list', '--organisation', org], owner)).toEqual([]);
    expect(await json(['invitation', 'accept'])).toEqual({ accepted: 0 });
  });

  it('withdraws an invitation, and offers a participant its account', async () => {
    const owner = { NEXGEN_ACT_AS_USER_ID: USER_A };
    const invited = await json(['member', 'invite', '--organisation', org, '--email', 'other@example.org', '--role', 'editor'], owner);
    expect(await json(['invitation', 'revoke', invited.invitation_id], owner)).toMatchObject({ id: invited.invitation_id, email: 'other@example.org' });
    expect(await json(['invitation', 'list', '--organisation', org], owner)).toEqual([]);

    const project = await json(['project', 'create', '--organisation', org, '--name', 'Customers', '--country', 'ZZ'], owner);
    const participant = await json(['participant', 'add', '--project', project.id, '--name', 'A household', '--time-zone', 'Europe/Brussels',
      '--place', JSON.stringify({ country: 'ZZ', geometry: { type: 'Point', coordinates: [4.35, 50.85, 0] }, location_precision: 'street' })], owner);
    await json(['participant', 'invite', '--participant', participant.id, '--email', 'household@example.org'], owner);
    const open = await json(['invitation', 'list', '--organisation', org], owner);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ email: 'household@example.org', role: 'participant', participant_id: participant.id });

    // Only whoever may share invites: a viewer is answered as if the organisation were not there.
    const viewer = await run(['member', 'invite', '--organisation', org, '--email', 'x@example.org', '--role', 'viewer'], { NEXGEN_ACT_AS_USER_ID: USER_B });
    expect(viewer.code).toBe(1);
    expect(viewer.err).toMatch(/^organisation_not_found/);
  });
});
