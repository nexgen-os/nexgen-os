/**
 * `nexgen-os login`, `logout`, `whoami` and `mcp`: signing in to an
 * installation as yourself, and staying signed in — the commands of Ekwo OS
 * under the same names, so one person uses both the same way.
 *
 * A session is the person's own on the installation's Supabase Auth. It is
 * obtained with a password, or with the code — or the link — the
 * installation sends to an address, which is how an installation that signs
 * its people in without a password lets them in. It is kept in the person's
 * configuration directory, readable by them alone, renewed on its own, and
 * read by the gestures of this command line and by the MCP server it starts
 * (`nexgen-os mcp`) whenever the environment names nobody else.
 *
 * Somebody invited holds no connection string. Where the installation hosts
 * its MCP server (`login --mcp-url`), `nexgen-os mcp` relays the protocol
 * from stdio to that server with the person's session, so an MCP client that
 * starts a command reaches it as the person, with nothing but their sign-in.
 *
 * The exchange is a handful of requests to the auth endpoint, written out
 * over `fetch` rather than handed to a library: this program is given
 * passwords, and every package it loads could read them.
 *
 * An invitation is taken as the person signs in (`accept_invitations()`):
 * through the installation's API here when it exposes the schema, and on the
 * database connection of the first gesture otherwise.
 */
import { spawn as spawnProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { IDENTITY_ENV, isServiceRoleKey, serviceRoleRefusal } from '@nexgen-os/core';
import { NexgenError } from './errors.js';
import { PACKAGE_VERSION } from './version.js';

type Flags = Map<string, string | true>;
type Env = Record<string, string | undefined>;
type Fetch = typeof globalThis.fetch;

export const LOGIN_COMMANDS = ['login', 'logout', 'whoami', 'mcp'] as const;

export const LOGIN_USAGE = `
Signing in as yourself (the session is kept in your configuration directory, and read by the gestures below and by nexgen-os mcp):
  nexgen-os login --supabase-url <https://ref.supabase.co> --anon-key <publishable key> --email <address>
                                                                                    sends a code to the address; a password in NEXGEN_PASSWORD signs in at once
  nexgen-os login --code <code or link of the e-mail>                               finishes signing in, and takes the invitations open to the address
  nexgen-os whoami [--json]                                                         who the session is, and on which installation
  nexgen-os logout                                                                  ends the session
  nexgen-os login … --mcp-url <https://host/mcp>                                    where the installation hosts its MCP server, kept with the session
  nexgen-os mcp                                                                     the MCP server over stdio, as the person signed in: started here with NEXGEN_DB_URL,
                                                                                    relayed to the hosted server (--mcp-url, or NEXGEN_MCP_URL) without it
`;

export const LOGIN_FLAGS: Record<string, 'value' | 'switch'> = {
  'supabase-url': 'value', 'anon-key': 'value', email: 'value', password: 'value', code: 'value', 'mcp-url': 'value',
};

/** What is kept between two commands: the installation, the person, and their session once they hold one. */
export interface StoredSession {
  supabase_url: string;
  anon_key: string;
  email?: string;
  user_id?: string;
  access_token?: string;
  refresh_token?: string;
  /** Seconds since the epoch. */
  expires_at?: number;
  /** Where the installation hosts its MCP server, `https://host/mcp`. */
  mcp_url?: string;
}

export interface LoginIo {
  out: (line: string) => void;
  env: Env;
  fetch?: Fetch;
  /** Starts the MCP server; `npx` by default, a recorder in the tests. */
  spawn?: (command: string, args: string[], env: Env) => Promise<number>;
  /** The lines of the protocol `nexgen-os mcp` relays; the standard input by default. */
  stdin?: AsyncIterable<string>;
  /** Where an answer of the protocol is written; the standard output by default. */
  stdout?: (line: string) => void;
}

const PASSWORD_ENV = 'NEXGEN_PASSWORD';
const MCP_URL_ENV = 'NEXGEN_MCP_URL';
const MCP_PACKAGE = '@nexgen-os/mcp';
/** A session this close to its end is renewed before it is used. */
const RENEW_BEFORE_SECONDS = 60;

/** `$NEXGEN_CONFIG_DIR`, else `$XDG_CONFIG_HOME/nexgen-os`, else `~/.config/nexgen-os`. */
export function configDir(env: Env): string {
  if (env.NEXGEN_CONFIG_DIR) return env.NEXGEN_CONFIG_DIR;
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, 'nexgen-os');
  return join(env.HOME ?? homedir(), '.config', 'nexgen-os');
}

const sessionFile = (env: Env): string => join(configDir(env), 'session.json');

export async function readStoredSession(env: Env): Promise<StoredSession | undefined> {
  try {
    const stored = JSON.parse(await readFile(sessionFile(env), 'utf8')) as StoredSession;
    return typeof stored.supabase_url === 'string' && typeof stored.anon_key === 'string' ? stored : undefined;
  } catch {
    return undefined;
  }
}

async function writeStoredSession(env: Env, session: StoredSession): Promise<void> {
  await mkdir(configDir(env), { recursive: true, mode: 0o700 });
  await writeFile(sessionFile(env), `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
  await chmod(sessionFile(env), 0o600);
}

const base = (url: string): string => url.replace(/\/+$/, '');

function said(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null) {
    for (const key of ['msg', 'error_description', 'message', 'error']) {
      const value = (body as Record<string, unknown>)[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
  }
  return fallback;
}

async function post(fetchImpl: Fetch, instance: StoredSession, path: string, body: Record<string, unknown>, failure: string, bearer?: string): Promise<unknown> {
  const response = await fetchImpl(`${base(instance.supabase_url)}${path}`, {
    method: 'POST',
    headers: { apikey: instance.anon_key, 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(body),
  });
  const answer: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw new NexgenError(failure, said(answer, `the installation answered ${response.status}`));
  return answer;
}

/** The session an answer of the auth endpoint carries, or a refusal when it carries none. */
function sessionOf(instance: StoredSession, answer: unknown, failure: string): StoredSession {
  const record = (answer ?? {}) as Record<string, unknown>;
  const user = (record.user ?? {}) as Record<string, unknown>;
  if (typeof record.access_token !== 'string' || typeof record.refresh_token !== 'string' || typeof user.id !== 'string') {
    throw new NexgenError(failure, 'the installation answered without a session');
  }
  const now = Math.floor(Date.now() / 1000);
  return {
    supabase_url: instance.supabase_url,
    anon_key: instance.anon_key,
    user_id: user.id,
    ...(typeof user.email === 'string' ? { email: user.email } : instance.email ? { email: instance.email } : {}),
    access_token: record.access_token,
    refresh_token: record.refresh_token,
    expires_at: typeof record.expires_at === 'number' ? record.expires_at : now + (typeof record.expires_in === 'number' ? record.expires_in : 0),
    ...(instance.mcp_url ? { mcp_url: instance.mcp_url } : {}),
  };
}

/**
 * What `--code` was given: the code of the e-mail, with the address it was
 * sent to, or the link of the e-mail, which carries its own token and type.
 */
export function verification(code: string, email: string | undefined): Record<string, string> {
  if (/^https?:\/\//i.test(code)) {
    const link = new URL(code);
    const token = link.searchParams.get('token') ?? link.searchParams.get('token_hash');
    if (!token) throw new NexgenError('usage', '--code takes the code of the e-mail, or its sign-in link');
    return { type: link.searchParams.get('type') ?? 'magiclink', token_hash: token };
  }
  if (email === undefined) throw new NexgenError('usage', '--email is required with a code: nexgen-os login --email <address> --code <code>');
  return { type: 'email', email, token: code.trim() };
}

/** Takes the invitations open to the person through the installation's API; undefined where it does not expose the schema. */
async function takeInvitations(fetchImpl: Fetch, session: StoredSession): Promise<number | undefined> {
  try {
    const response = await fetchImpl(`${base(session.supabase_url)}/rest/v1/rpc/accept_invitations`, {
      method: 'POST',
      headers: { apikey: session.anon_key, Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json', 'Content-Profile': 'nexgen' },
      body: '{}',
    });
    if (!response.ok) return undefined;
    const taken: unknown = await response.json();
    return typeof taken === 'number' ? taken : undefined;
  } catch {
    return undefined;
  }
}

/** A hosted MCP server is reached over https; plain http only on this machine. */
function hostedMcpUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new NexgenError('usage', '--mcp-url takes the address of the hosted MCP server: https://host/mcp');
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new NexgenError('usage', '--mcp-url takes an https address: a session is never sent in clear');
  }
  return url.toString();
}

const flag = (flags: Flags, name: string): string | undefined => {
  const value = flags.get(name);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

/** `nexgen-os login`: with a password at once, otherwise in two commands — a code sent, then the code given back. */
export async function login(flags: Flags, io: LoginIo): Promise<unknown> {
  const fetchImpl = io.fetch ?? globalThis.fetch;
  const stored = await readStoredSession(io.env);
  const supabaseUrl = flag(flags, 'supabase-url') ?? io.env[IDENTITY_ENV.supabaseUrl] ?? stored?.supabase_url;
  const anonKey = flag(flags, 'anon-key') ?? io.env[IDENTITY_ENV.anonKey] ?? stored?.anon_key;
  if (!supabaseUrl || !anonKey) {
    throw new NexgenError('usage', 'login needs the installation: --supabase-url <https://ref.supabase.co> and --anon-key <publishable key>');
  }
  if (isServiceRoleKey(anonKey)) {
    throw new NexgenError('service_role_refused', serviceRoleRefusal('--anon-key', 'apikey', 'this command line', 'sign in with the publishable key and your own address').replace(/^service_role_refused: /, ''));
  }
  const sameInstance = stored !== undefined && base(stored.supabase_url) === base(supabaseUrl);
  const email = (flag(flags, 'email') ?? (sameInstance ? stored.email : undefined))?.trim().toLowerCase();
  const named = flag(flags, 'mcp-url') ?? io.env[MCP_URL_ENV];
  const mcpUrl = named !== undefined ? hostedMcpUrl(named) : sameInstance ? stored.mcp_url : undefined;
  const instance: StoredSession = { supabase_url: base(supabaseUrl), anon_key: anonKey, ...(email ? { email } : {}), ...(mcpUrl ? { mcp_url: mcpUrl } : {}) };

  const code = flag(flags, 'code');
  const password = flag(flags, 'password') ?? io.env[PASSWORD_ENV];
  let session: StoredSession;
  if (code !== undefined) {
    session = sessionOf(instance, await post(fetchImpl, instance, '/auth/v1/verify', verification(code, email), 'sign_in_failed'), 'sign_in_failed');
  } else if (password !== undefined) {
    if (email === undefined) throw new NexgenError('usage', '--email is required');
    session = sessionOf(instance, await post(fetchImpl, instance, '/auth/v1/token?grant_type=password', { email, password }, 'sign_in_failed'), 'sign_in_failed');
  } else {
    if (email === undefined) throw new NexgenError('usage', '--email is required');
    // An account is opened by an invitation: the installation decides whether this address may be created.
    await post(fetchImpl, instance, '/auth/v1/otp', { email, create_user: true }, 'sign_in_failed');
    await writeStoredSession(io.env, instance);
    io.out(`a code was sent to ${email}`);
    io.out('finish with: nexgen-os login --code <the code of the e-mail, or its sign-in link>');
    return { sent_to: email, signed_in: false };
  }
  await writeStoredSession(io.env, session);
  const accepted = await takeInvitations(fetchImpl, session);
  io.out(`signed in as ${session.email ?? session.user_id} on ${session.supabase_url}`);
  if (accepted !== undefined && accepted > 0) io.out(`invitations accepted: ${accepted}`);
  return { signed_in: true, user_id: session.user_id, email: session.email ?? null, supabase_url: session.supabase_url, invitations_accepted: accepted ?? null };
}

/** `nexgen-os logout`: tells the installation, best effort, and forgets the session either way. */
export async function logout(io: LoginIo): Promise<unknown> {
  const stored = await readStoredSession(io.env);
  if (stored?.access_token !== undefined) {
    // This session only: the person stays signed in on their other devices.
    await post(io.fetch ?? globalThis.fetch, stored, '/auth/v1/logout?scope=local', {}, 'sign_out_failed', stored.access_token).catch(() => {});
  }
  await rm(sessionFile(io.env), { force: true });
  io.out('signed out');
  return { signed_in: false };
}

/** `nexgen-os whoami`: the person of the session kept, or the refusal that says how to sign in. */
export async function whoami(io: LoginIo): Promise<unknown> {
  const stored = await readStoredSession(io.env);
  if (stored?.access_token === undefined) throw new NexgenError('sign_in_required', 'nobody is signed in; run nexgen-os login');
  io.out(`${stored.email ?? stored.user_id} on ${stored.supabase_url}`);
  return { user_id: stored.user_id, email: stored.email ?? null, supabase_url: stored.supabase_url, mcp_url: stored.mcp_url ?? null };
}

/**
 * The environment a gesture or the MCP server runs with: as it is when it
 * names somebody, with the session kept — renewed when it is about to end —
 * when it names nobody.
 */
export async function withStoredSession(env: Env, fetchImpl: Fetch = globalThis.fetch): Promise<Env> {
  if (env[IDENTITY_ENV.apiKey] || env[IDENTITY_ENV.accessToken] || env[IDENTITY_ENV.actAsUserId]) return env;
  let stored = await readStoredSession(env);
  if (stored?.access_token === undefined || stored.refresh_token === undefined) return env;
  if ((stored.expires_at ?? 0) - Math.floor(Date.now() / 1000) < RENEW_BEFORE_SECONDS) {
    // The installation rotates the refresh token: what comes back replaces what was sent.
    stored = sessionOf(stored, await post(fetchImpl, stored, '/auth/v1/token?grant_type=refresh_token', { refresh_token: stored.refresh_token }, 'sign_in_required')
      .catch(() => { throw new NexgenError('sign_in_required', 'the session ended; run nexgen-os login'); }), 'sign_in_required');
    await writeStoredSession(env, stored);
  }
  return { ...env, [IDENTITY_ENV.accessToken]: stored.access_token, [IDENTITY_ENV.supabaseUrl]: stored.supabase_url, [IDENTITY_ENV.anonKey]: stored.anon_key };
}

/** What `npx` is asked to run: the server released with this command line. */
export const mcpArguments = (): string[] => ['-y', `${MCP_PACKAGE}@${PACKAGE_VERSION}`];

function throughNpx(command: string, args: string[], env: Env): Promise<number> {
  const windows = process.platform === 'win32';
  // The streams are the protocol's: nothing of this program writes to them once the server runs.
  const child = spawnProcess(windows ? `${command}.cmd` : command, args, { stdio: 'inherit', env: env as NodeJS.ProcessEnv, shell: windows });
  const forward = (signal: NodeJS.Signals) => () => void child.kill(signal);
  process.on('SIGINT', forward('SIGINT'));
  process.on('SIGTERM', forward('SIGTERM'));
  return new Promise((resolve, reject) => {
    child.on('error', (error) => reject(new NexgenError('mcp_not_started', `could not start ${MCP_PACKAGE} with npx: ${error.message}`)));
    child.on('exit', (code, signal) => resolve(code ?? (signal === null ? 1 : 0)));
  });
}

async function* linesOf(stream: NodeJS.ReadableStream): AsyncIterable<string> {
  for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) yield line;
}

/**
 * Relays the protocol from stdio to the hosted server: each message read is
 * posted with the person's session — renewed when it is about to end — and
 * the answer written back. The hosted server keeps nothing between two
 * requests, so neither does this. A request that could not be relayed is
 * answered with its own id, so the client is never left waiting.
 */
export async function relay(url: string, io: LoginIo): Promise<number> {
  const fetchImpl = io.fetch ?? globalThis.fetch;
  const write = io.stdout ?? ((line: string) => void process.stdout.write(`${line}\n`));
  for await (const line of io.stdin ?? linesOf(process.stdin)) {
    if (line.trim().length === 0) continue;
    let id: unknown = null;
    try {
      const message: unknown = JSON.parse(line);
      if (typeof message === 'object' && message !== null && !Array.isArray(message)) id = (message as { id?: unknown }).id ?? null;
    } catch {
      // Not JSON: the server says so.
    }
    const refuse = (message: string): void => {
      if (id !== null) write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32001, message } }));
    };
    try {
      const env = await withStoredSession(io.env, fetchImpl);
      const bearer = env[IDENTITY_ENV.apiKey] ?? env[IDENTITY_ENV.accessToken];
      if (!bearer) {
        refuse('sign_in_required: nobody is signed in; run nexgen-os login');
        continue;
      }
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: line,
      });
      const text = await response.text();
      // A notification is accepted without an answer.
      if (text.trim().length === 0) continue;
      let answer: unknown;
      try {
        answer = JSON.parse(text);
      } catch {
        refuse(`mcp_not_reached: ${url} answered ${response.status}`);
        continue;
      }
      // A refusal the server could not tie to a request (an unknown bearer) takes the id of the one relayed.
      if (id !== null && typeof answer === 'object' && answer !== null && !Array.isArray(answer) && (answer as { id?: unknown }).id === null) {
        answer = { ...answer, id };
      }
      write(JSON.stringify(answer));
    } catch (error) {
      refuse(error instanceof NexgenError ? error.message : `mcp_not_reached: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return 0;
}

/**
 * `nexgen-os mcp`: the MCP server over stdio, as the person signed in (or as
 * the environment says). With a connection string it is started here; without
 * one, where the installation hosts its server, the protocol is relayed there.
 */
export async function mcp(io: LoginIo): Promise<number> {
  if (!io.env[IDENTITY_ENV.dbUrl]) {
    const url = io.env[MCP_URL_ENV] ?? (await readStoredSession(io.env))?.mcp_url;
    if (url) return relay(hostedMcpUrl(url), io);
  }
  const env = await withStoredSession(io.env, io.fetch);
  return (io.spawn ?? throughNpx)('npx', mcpArguments(), env);
}
